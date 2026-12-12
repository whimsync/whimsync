import json
import re

import pytest

from src.config import settings
from src.schemas.parsing import FigureDescription, FigureImage
from src.services.vlm_batching import batch_images, estimate_image_tokens, media_resolution_for
from src.services.vlm_prompts import FIGURE_BATCH_PROMPT, FULL_PAGE_SCAN_PROMPT
from src.services.vlm_service import VLMService


def _image(n: int, w: int = 600, h: int = 400, detail: str = "standard") -> FigureImage:
    return FigureImage(
        id=f"p1_c{n}",
        page_number=0,
        detail_level=detail,
        image=b"\xff\xd8\xff" + bytes([n]),
        mime_type="image/jpeg",
        width_px=w,
        height_px=h,
        content_hash=str(n),
        caption=f"Figure {n}: test" if n == 1 else None,
    )


def _desc(image_id: str) -> dict:
    return {
        "id": image_id,
        "decorative": False,
        "kind": "chart",
        "description": f"Description of {image_id}.",
        "text_in_image": "",
        "data": "",
    }


class FakeModels:
    """Answers with descriptions for the ids in the prompt, minus `drop`."""

    def __init__(self, drop: set[str] | None = None, invalid_first: bool = False):
        self.drop = drop or set()
        self.invalid_first = invalid_first
        self.requests: list[list[str]] = []

    def generate_content(self, model, contents, config=None):
        self.parts = [c for c in contents if not isinstance(c, str)]
        ids = [
            m.group(1)
            for c in contents
            if isinstance(c, str)
            for m in [re.search(r"id=(\S+)", c)]
            if m
        ]
        self.requests.append(ids)
        assert config.response_mime_type == "application/json"
        if self.invalid_first and len(self.requests) == 1:
            text = "not json"
        else:
            keep = [i for i in ids if not (len(ids) > 1 and i in self.drop)]
            text = json.dumps([_desc(i) for i in keep])
        return type("Resp", (), {"text": text})()


def _service(models: FakeModels, monkeypatch) -> VLMService:
    svc = VLMService(api_key="k", delay_seconds=0, max_retries=0)
    monkeypatch.setattr(svc, "_get_client", lambda: type("C", (), {"models": models})())
    return svc


@pytest.fixture(autouse=True)
def _resolutions(monkeypatch):
    monkeypatch.setattr(settings, "VLM_MEDIA_RESOLUTION_STANDARD", "medium")
    monkeypatch.setattr(settings, "VLM_MEDIA_RESOLUTION_HIGH", "high")


def test_media_resolution_and_tokens_follow_detail_level(monkeypatch):
    photo, chart = _image(1), _image(2, detail="high")

    assert (media_resolution_for(photo), estimate_image_tokens(photo)) == ("medium", 560)
    assert (media_resolution_for(chart), estimate_image_tokens(chart)) == ("high", 1120)
    # Size doesn't matter on Gemini 3, only the level.
    assert estimate_image_tokens(_image(3, 4000, 4000)) == 560

    monkeypatch.setattr(settings, "VLM_MEDIA_RESOLUTION_STANDARD", "huge")
    with pytest.raises(ValueError, match="media resolution"):
        media_resolution_for(photo)


def test_batch_images_respects_count_and_token_budget():
    images = [_image(n) for n in range(1, 11)]  # 560 tokens each

    by_count = batch_images(images, max_images=4, token_budget=100_000)
    by_tokens = batch_images(images, max_images=8, token_budget=560 * 3)

    assert [len(b) for b in by_count] == [4, 4, 2]
    assert [len(b) for b in by_tokens] == [3, 3, 3, 1]
    # An image over the budget on its own still gets a batch.
    chart = _image(11, detail="high")
    assert batch_images([chart, images[1]], 8, 560) == [[chart], [images[1]]]


async def test_each_image_part_carries_its_media_resolution(monkeypatch):
    models = FakeModels()
    svc = _service(models, monkeypatch)

    await svc.describe_figures([_image(1), _image(2, detail="high")])

    levels = [p.media_resolution.level.value for p in models.parts]
    assert levels == ["MEDIA_RESOLUTION_MEDIUM", "MEDIA_RESOLUTION_HIGH"]


async def test_describe_figures_batches_and_keys_by_id(monkeypatch):
    models = FakeModels()
    svc = _service(models, monkeypatch)
    images = [_image(n) for n in range(1, 4)]

    result = await svc.describe_figures(images)

    assert set(result) == {"p1_c1", "p1_c2", "p1_c3"}
    assert result["p1_c2"].description == "Description of p1_c2."
    assert models.requests == [["p1_c1", "p1_c2", "p1_c3"]]


async def test_missing_ids_are_retried_one_by_one(monkeypatch):
    models = FakeModels(drop={"p1_c2"})
    svc = _service(models, monkeypatch)

    result = await svc.describe_figures([_image(n) for n in range(1, 4)])

    assert set(result) == {"p1_c1", "p1_c2", "p1_c3"}
    assert models.requests[1:] == [["p1_c2"]]


async def test_invalid_json_falls_back_to_single_requests(monkeypatch):
    models = FakeModels(invalid_first=True)
    svc = _service(models, monkeypatch)

    result = await svc.describe_figures([_image(1), _image(2)])

    assert set(result) == {"p1_c1", "p1_c2"}
    assert sorted(models.requests[1:]) == [["p1_c1"], ["p1_c2"]]


async def test_describe_figures_without_key_returns_nothing():
    svc = VLMService(api_key="k", delay_seconds=0)
    svc.api_key = None  # constructor falls back to the env key for a falsy value

    assert await svc.describe_figures([_image(1)]) == {}


async def test_describe_figures_forwards_explicit_model(monkeypatch):
    seen_models: list[str] = []

    class TrackingModels(FakeModels):
        def generate_content(self, model, contents, config=None):
            seen_models.append(model)
            return super().generate_content(model, contents, config)

    models = TrackingModels()
    svc = _service(models, monkeypatch)

    await svc.describe_figures([_image(1)], model="gemini-3.1-flash-lite")

    assert seen_models == ["gemini-3.1-flash-lite"]


async def test_structured_mermaid_and_table_fields_round_trip(monkeypatch):
    mermaid = 'flowchart LR\n    A["Upload (PDF)"] --> B["Parse"]'
    table = "| Quarter | Revenue |\n|---|---|\n| Q1 | 100 |\n| Q2 | [illegible] |"

    class StructuredModels(FakeModels):
        def generate_content(self, model, contents, config=None):
            super().generate_content(model, contents, config)
            descs = [
                {**_desc("p1_c1"), "kind": "diagram", "mermaid": mermaid},
                {**_desc("p1_c2"), "kind": "chart", "data": table},
            ]
            return type("Resp", (), {"text": json.dumps(descs)})()

    svc = _service(StructuredModels(), monkeypatch)

    result = await svc.describe_figures([_image(1), _image(2)])

    assert result["p1_c1"].mermaid == mermaid
    assert result["p1_c1"].data == ""
    assert result["p1_c2"].data == table
    assert result["p1_c2"].mermaid == ""


def test_figure_json_cached_before_mermaid_field_still_parses():
    legacy = json.dumps(
        {
            "id": "p1_c1",
            "decorative": False,
            "kind": "chart",
            "description": "Old cached description.",
            "text_in_image": "",
            "data": "Series A",
        }
    )

    desc = FigureDescription.model_validate_json(legacy)

    assert desc.mermaid == ""
    assert desc.data == "Series A"


def test_prompts_ask_for_mermaid_and_gfm_tables():
    for prompt in (FIGURE_BATCH_PROMPT, FULL_PAGE_SCAN_PROMPT):
        assert "stateDiagram-v2" in prompt
        assert "GitHub-Flavored Markdown table" in prompt
        assert "[illegible]" in prompt
    assert "```mermaid" in FULL_PAGE_SCAN_PROMPT
    assert "1 short sentence when mermaid is provided" in FIGURE_BATCH_PROMPT
    assert "chemical reaction schemes" in FIGURE_BATCH_PROMPT
