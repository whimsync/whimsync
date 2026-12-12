import logging
from abc import ABC, abstractmethod
from pathlib import Path

import pymupdf

from ...config import settings
from ...schemas.parsing import PageComplexity, ParsedDocument, ParseOptions, ParseTier


def format_page_signals(c: PageComplexity) -> str:
    """Format detected complexity reasons and coverage metrics for console logs."""
    reasons = c.reasons or ["clean"]
    return (
        f"reasons={reasons}, text_len={c.text_length}, text_cov={c.text_coverage}, "
        f"raster_cov={c.raster_coverage}, vg_cov={c.vg_coverage}, "
        f"full_img={c.full_page_image}, garbled={c.is_garbled}"
    )


def log_routing_summary(
    logger: logging.Logger,
    tier_label: str,
    complexities: list[PageComplexity],
    final_routes: dict[int, str],
) -> None:
    """Log a per-page summary of detected reasons and final route."""
    logger.info(f"[{tier_label}] === Per-page routing summary ({len(complexities)} pages) ===")
    for c in complexities:
        route = final_routes.get(c.page_number, "unknown")
        logger.info(
            f"[{tier_label}]   Page {c.page_number + 1}: route={route} | {format_page_signals(c)}"
        )


def resolve_vlm_model(tier: ParseTier, override: str | None = None) -> str:
    """The caller's override, else the tier's model (the Max one if Balanced is blank)."""
    if override:
        return override
    if tier is ParseTier.BALANCED and settings.VLM_BALANCED_MODEL:
        return settings.VLM_BALANCED_MODEL
    return settings.VLM_MAX_MODEL


class BaseParsingStrategy(ABC):
    """Abstract base class for all tier-based PDF parsing strategies."""

    @abstractmethod
    async def parse(
        self,
        doc: pymupdf.Document,
        pdf_path: Path,
        work_dir: Path,
        options: ParseOptions | None = None,
    ) -> ParsedDocument:
        """Parses the PDF document and returns a structured ParsedDocument."""
        pass
