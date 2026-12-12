"""
Gemini SDK calls used by `VLMService`.

The only module that knows the google-genai API. Prompts, batching, rate limiting
and retries live elsewhere, so another provider only has to offer these functions.
All of them block; callers run them in a worker thread.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from PIL import Image

from ..schemas.parsing import FigureDescription, FigureImage
from .vlm_batching import media_resolution_for


def create_client(api_key: str) -> Any:
    from google import genai

    return genai.Client(api_key=api_key)


def transcribe_page(client: Any, *, model: str, prompt: str, image_path: Path) -> str:
    """Markdown for one rendered page."""
    with Image.open(image_path) as img:
        response = client.models.generate_content(model=model, contents=[prompt, img])
        return (response.text or "").strip()


def describe_images(client: Any, *, model: str, prompt: str, images: list[FigureImage]) -> str:
    """Raw JSON list of `FigureDescription`, one per image, keyed by image id."""
    from google.genai import types

    contents: list[Any] = [prompt]
    for image in images:
        caption = f' Nearby caption: "{image.caption}"' if image.caption else ""
        contents.append(f"Image id={image.id} (page {image.page_number + 1}).{caption}")
        contents.append(
            types.Part.from_bytes(
                data=image.image,
                mime_type=image.mime_type,
                media_resolution=f"MEDIA_RESOLUTION_{media_resolution_for(image).upper()}",
            )
        )
    config = types.GenerateContentConfig(
        response_mime_type="application/json",
        response_schema=list[FigureDescription],
    )
    response = client.models.generate_content(model=model, contents=contents, config=config)
    return (response.text or "").strip()
