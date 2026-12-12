"""
Per-page text engine routing for the Balanced tier.

Each complexity reason maps to one ``TextEngine`` (`NONE`, `PYMUPDF`, or
`LLAMAPARSE`). Multiple reasons on the same page resolve via ``max(...)`` so
the strongest required engine wins. Pages routed to ``PYMUPDF`` have their
embedded/rasterized images written by PyMuPDF4LLM and enriched in batches via
the VLM.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from enum import IntEnum

from ..schemas.parsing import PageComplexity
from ..utils.logger import get_logger

logger = get_logger("parse_router")


class TextEngine(IntEnum):
    """Where a page's text comes from. Higher wins when reasons combine."""

    NONE = 0  # empty page, nothing to extract
    PYMUPDF = 1  # digital text + write_images VLM enrichment, free text lane
    LLAMAPARSE = 2  # complex layout/OCR/dense tables/vector graphics, paid per page


_ENGINE_NAMES = {
    "none": TextEngine.NONE,
    "pymupdf": TextEngine.PYMUPDF,
    "llamaparse": TextEngine.LLAMAPARSE,
}

DEFAULT_REASON_POLICY: dict[str, TextEngine] = {
    "empty": TextEngine.NONE,
    "garbled": TextEngine.LLAMAPARSE,
    "scanned": TextEngine.LLAMAPARSE,
    "no-text": TextEngine.LLAMAPARSE,
    "sparse-vector": TextEngine.LLAMAPARSE,
    "sparse-raster": TextEngine.PYMUPDF,
    "vector-graphic": TextEngine.LLAMAPARSE,
    "dense-vector-table": TextEngine.LLAMAPARSE,
    "vector-table": TextEngine.PYMUPDF,
    "embedded-images": TextEngine.PYMUPDF,
}

# A reason the policy does not know (e.g. from a newer classifier) routes conservatively.
_UNKNOWN_REASON_ENGINE = TextEngine.LLAMAPARSE


@dataclass
class PagePlan:
    page_number: int  # 0-indexed
    reasons: list[str]
    text_engine: TextEngine


def parse_text_engine(name: str) -> TextEngine:
    """Parse a configured engine name ("none" | "pymupdf" | "llamaparse")."""
    try:
        return _ENGINE_NAMES[name.strip().lower()]
    except KeyError:
        raise ValueError(
            f"Unknown text engine {name!r}; expected one of {sorted(_ENGINE_NAMES)}"
        ) from None


def load_reason_policy(overrides_json: str | None) -> dict[str, TextEngine]:
    """
    Default policy with optional JSON overrides merged over it. Each override is
    either ``{"<reason>": "pymupdf"}`` or ``{"<reason>": {"text_engine": "pymupdf"}}``.
    """
    policy = dict(DEFAULT_REASON_POLICY)
    if not overrides_json or not overrides_json.strip():
        return policy

    try:
        overrides = json.loads(overrides_json)
    except json.JSONDecodeError as e:
        raise ValueError(f"PARSE_ROUTE_POLICY is not valid JSON: {e}") from e
    if not isinstance(overrides, dict):
        raise ValueError("PARSE_ROUTE_POLICY must be a JSON object keyed by reason")

    for reason, spec in overrides.items():
        if isinstance(spec, str):
            raw_engine = spec
        elif isinstance(spec, dict):
            if "text_engine" not in spec:
                continue
            raw_engine = str(spec["text_engine"])
        else:
            raise ValueError(
                f"PARSE_ROUTE_POLICY[{reason!r}] must be a string or an object with text_engine"
            )
        try:
            policy[reason] = parse_text_engine(raw_engine)
        except ValueError:
            raise ValueError(
                f"PARSE_ROUTE_POLICY[{reason!r}].text_engine must be one of {sorted(_ENGINE_NAMES)}"
            ) from None
    return policy


def plan_page(
    c: PageComplexity,
    policy: dict[str, TextEngine] | None = None,
) -> PagePlan:
    """Route one page: empty -> NONE, clean -> PYMUPDF, else max engine over reasons."""
    if policy is None:
        policy = DEFAULT_REASON_POLICY

    if c.is_empty or "empty" in c.reasons:
        return PagePlan(c.page_number, list(c.reasons), TextEngine.NONE)
    if not c.reasons:
        return PagePlan(c.page_number, [], TextEngine.PYMUPDF)

    engine = TextEngine.PYMUPDF
    for reason in c.reasons:
        reason_engine = policy.get(reason)
        if reason_engine is None:
            logger.warning(f"No route for complexity reason {reason!r}; using LlamaParse")
            reason_engine = _UNKNOWN_REASON_ENGINE
        engine = max(engine, reason_engine)

    return PagePlan(c.page_number, list(c.reasons), engine)
