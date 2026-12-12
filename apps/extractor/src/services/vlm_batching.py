"""Media resolution, image-token budgeting and batching for figure images."""

from __future__ import annotations

from ..config import settings
from ..schemas.parsing import FigureImage

# Gemini 3 image cost per media-resolution level (tokens per image, any size).
MEDIA_RESOLUTION_TOKENS = {"low": 280, "medium": 560, "high": 1120, "ultra_high": 2240}


def media_resolution_for(image: FigureImage) -> str:
    """Configured media resolution for a figure image's detail level."""
    level = (
        (
            settings.VLM_MEDIA_RESOLUTION_STANDARD
            if image.detail_level == "standard"
            else settings.VLM_MEDIA_RESOLUTION_HIGH
        )
        .strip()
        .lower()
    )
    if level not in MEDIA_RESOLUTION_TOKENS:
        raise ValueError(
            f"Unknown media resolution {level!r}; expected one of {sorted(MEDIA_RESOLUTION_TOKENS)}"
        )
    return level


def estimate_image_tokens(image: FigureImage) -> int:
    """Input tokens billed for `image` at its media resolution."""
    return MEDIA_RESOLUTION_TOKENS[media_resolution_for(image)]


def batch_images(
    images: list[FigureImage], max_images: int, token_budget: int
) -> list[list[FigureImage]]:
    """Group figure images in order into batches of at most `max_images` and `token_budget`."""
    batches: list[list[FigureImage]] = []
    current: list[FigureImage] = []
    tokens = 0
    for image in images:
        cost = estimate_image_tokens(image)
        if current and (len(current) >= max_images or tokens + cost > token_budget):
            batches.append(current)
            current, tokens = [], 0
        current.append(image)
        tokens += cost
    if current:
        batches.append(current)
    return batches
