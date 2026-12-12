from dataclasses import dataclass
from enum import StrEnum
from typing import Any, Literal

from pydantic import BaseModel, Field


class ParseTier(StrEnum):
    BALANCED = "balanced"
    MAX = "max"


class PageComplexity(BaseModel):
    page_number: int  # 0-indexed
    needs_ocr: bool
    reasons: list[str] = Field(default_factory=list)
    is_garbled: bool = False
    full_page_image: bool = False
    is_empty: bool = False
    text_coverage: float = 0.0
    image_coverage: float = 0.0
    raster_coverage: float = 0.0
    vg_coverage: float = 0.0
    text_length: int = 0


class ParseOptions(BaseModel):
    """Per-document parse settings decided by the caller (tenant policy, eval overrides)."""

    # False when the org/workspace opted out of sending documents to LlamaParse.
    allow_llamaparse: bool = True
    # Storage prefix for this ingestion (uploads/{org}/{workspace}/{ingestion});
    # paid per-page results are cached under it so a job retry doesn't pay twice.
    # None disables caching (e.g. local eval runs).
    cache_prefix: str | None = None
    # Overrides the tier's configured VLM model (e.g. eval runs with --model).
    vlm_model: str | None = None


class FigureDescription(BaseModel):
    """One VLM description of a figure crop (structured-output schema)."""

    id: str = Field(description="The image id given in the prompt, e.g. p12_c2")
    decorative: bool = Field(
        description="True for logos, borders, ornaments and other images with no content"
    )
    kind: str = Field(description="One of: photo, diagram, chart, screenshot, table, other")
    description: str = Field(description="2-4 sentences on what the image shows, for retrieval")
    text_in_image: str = Field(
        default="", description="Verbatim labels and captions that are legible; empty if none"
    )
    data: str = Field(
        default="",
        description=(
            "For charts and tables: the legible values as a GitHub-Flavored Markdown table; "
            "else empty"
        ),
    )
    # Optional so figure JSON cached before this field existed still validates.
    mermaid: str = Field(
        default="",
        description=(
            "For diagrams with legible nodes and edges: Mermaid source without code fences "
            "(flowchart, sequenceDiagram, stateDiagram-v2 or erDiagram); else empty"
        ),
    )


@dataclass
class FigureImage:
    """Prepared image extracted from a digital page for batched VLM description."""

    id: str
    page_number: int  # 0-indexed
    detail_level: Literal["standard", "high"]  # picks the VLM media resolution
    image: bytes
    mime_type: str
    width_px: int
    height_px: int
    content_hash: str
    caption: str | None = None


class ParsedDocument(BaseModel):
    markdown: str
    total_pages: int
    tier_used: ParseTier
    metadata: dict[str, Any] = Field(default_factory=dict)
