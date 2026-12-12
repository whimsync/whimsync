import io
import tempfile
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pymupdf
import pytest
from PIL import Image

from src.config import settings
from src.parsing.engine import ParsingEngine
from src.parsing.strategies.balanced import BalancedParsingStrategy, _clean_llamaparse
from src.schemas.parsing import FigureDescription, ParsedDocument, ParseOptions, ParseTier
from src.services.llamaparse_service import LlamaParseResult, LlamaParseService
from src.services.vlm_service import VLMService

BODY = (
    "Whimsync is an agentic memory infrastructure designed for ultra-low latency "
    "retrieval and atomic status transitions across tenants and namespaces."
)


def _png(size: int = 300, color=(30, 120, 200)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (size, size), color).save(buf, format="PNG")
    return buf.getvalue()


def _make_pdf(path: Path) -> None:
    """
    p1: clean text (PyMuPDF)
    p2: compact 4x4 ruled table (PyMuPDF)
    p3: digital text + embedded photo (PyMuPDF + batched VLM image enrichment)
    p4: dense 16x4 ruled table (LlamaParse)
    p5: vector line chart (LlamaParse)
    p6: empty (skipped)
    """
    doc = pymupdf.open()

    p1 = doc.new_page(width=600, height=800)
    for i in range(8):
        p1.insert_text((50, 80 + i * 20), BODY[:90], fontsize=10)

    p2 = doc.new_page(width=600, height=800)
    p2.insert_text((50, 80), "Compact quarterly table", fontsize=14)
    shape = p2.new_shape()
    for k in range(5):
        shape.draw_line((50, 120 + k * 35), (530, 120 + k * 35))
        shape.draw_line((50 + k * 120, 120), (50 + k * 120, 260))
    shape.finish(color=(0, 0, 0), width=1)
    shape.commit()
    for r in range(4):
        for c in range(4):
            p2.insert_text((60 + c * 120, 142 + r * 35), f"r{r}c{c}", fontsize=9)

    p3 = doc.new_page(width=600, height=800)
    for i in range(6):
        p3.insert_text((50, 60 + i * 18), BODY[:90], fontsize=10)
    p3.insert_image(pymupdf.Rect(150, 200, 450, 500), stream=_png())
    p3.insert_text((150, 520), "Figure 1: Ingestion pipeline overview.", fontsize=10)

    p4 = doc.new_page(width=600, height=800)
    p4.insert_text((50, 50), "Dense financial schedule", fontsize=14)
    shape4 = p4.new_shape()
    for r in range(17):
        shape4.draw_line((50, 80 + r * 30), (530, 80 + r * 30))
    for c in range(5):
        shape4.draw_line((50 + c * 120, 80), (50 + c * 120, 560))
    shape4.finish(color=(0, 0, 0), width=1)
    shape4.commit()
    for r in range(16):
        for c in range(4):
            p4.insert_text((58 + c * 120, 100 + r * 30), f"d{r}{c}", fontsize=8)

    p5 = doc.new_page(width=600, height=800)
    p5.insert_text((50, 50), "Performance chart", fontsize=14)
    p5.draw_line(pymupdf.Point(80, 650), pymupdf.Point(540, 650))
    p5.draw_line(pymupdf.Point(80, 650), pymupdf.Point(80, 200))
    pts = [(80, 620), (160, 540), (240, 580), (320, 400), (400, 460), (480, 280)]
    for a, b in zip(pts, pts[1:]):
        p5.draw_line(pymupdf.Point(*a), pymupdf.Point(*b))

    doc.new_page(width=600, height=800)
    doc.save(str(path))
    doc.close()


class Calls:
    def __init__(self):
        self.lp_pages: list[list[int]] = []
        self.full_page: list[str] = []
        self.figures: list[str] = []
        self.models_seen: list[str | None] = []
        self.lp_fail: set[int] = set()
        self.vlm_text = "# VLM transcription"
        self.decorative: set[str] = set()


@pytest.fixture
def pdf(tmp_path):
    path = tmp_path / "mixed.pdf"
    _make_pdf(path)
    return path


@pytest.fixture
def calls(monkeypatch):
    """Fake LlamaParse + Gemini patched on classes."""
    c = Calls()

    async def parse_pages(self, pdf_path, pages):
        c.lp_pages.append(list(pages))
        ok = {i: f"# LP page {i + 1}\n\n![chart](img_{i}.png)\n\nLP body {i + 1}" for i in pages}
        failed = [i for i in pages if i in c.lp_fail]
        return LlamaParseResult(
            pages={i: t for i, t in ok.items() if i not in c.lp_fail}, failed=failed, jobs=1
        )

    async def process_image(self, image_path, model=None):
        c.full_page.append(image_path.name)
        c.models_seen.append(model)
        return c.vlm_text

    async def describe_figures(self, images, model=None):
        c.figures.extend(img.id for img in images)
        c.models_seen.append(model)
        return {
            img.id: FigureDescription(
                id=img.id,
                decorative=img.id in c.decorative,
                kind="diagram",
                description=f"A diagram for {img.id}.",
                text_in_image="Ingest -> Parse",
            )
            for img in images
        }

    monkeypatch.setattr(LlamaParseService, "is_available", lambda self: True)
    monkeypatch.setattr(LlamaParseService, "parse_pages", parse_pages)
    monkeypatch.setattr(VLMService, "is_available", lambda self: True)
    monkeypatch.setattr(VLMService, "process_image", process_image)
    monkeypatch.setattr(VLMService, "describe_figures", describe_figures)
    monkeypatch.setattr(settings, "PARSE_ROUTE_POLICY", None)
    monkeypatch.setattr(settings, "PARSE_MAX_PAID_PAGES", 0)
    monkeypatch.setattr(settings, "PARSE_MAX_IMAGES", 0)
    monkeypatch.setattr(settings, "VLM_BALANCED_MODEL", "gemini-3.1-flash-lite")
    return c


async def _parse(pdf, tmp_path, options=None):
    doc = pymupdf.open(str(pdf))
    try:
        return await BalancedParsingStrategy().parse(doc, pdf, tmp_path, options)
    finally:
        doc.close()


async def test_routes_pages_between_pymupdf_and_llamaparse_and_enriches_images(
    pdf, tmp_path, calls
):
    result = await _parse(pdf, tmp_path)
    md = result.markdown
    meta = result.metadata

    assert meta["strategy"] == "balanced"
    assert meta["vlm_model"] == "gemini-3.1-flash-lite"
    assert meta["pages_by_source"] == {"pymupdf": [0, 1, 2], "llamaparse": [3, 4], "gemini": []}
    assert calls.lp_pages == [[3, 4]]
    assert calls.full_page == []
    assert calls.figures == ["p3_img1"]
    assert "gemini-3.1-flash-lite" in calls.models_seen

    assert "r0c0" in md  # compact 4x4 table extracted by PyMuPDF
    assert "![chart]" not in md  # LlamaParse image placeholder stripped
    assert "> **[Figure (diagram)]**: A diagram for p3_img1." in md
    assert "Text in image: Ingest -> Parse" in md
    assert md.index("Whimsync is an agentic") < md.index("r0c0") < md.index("LP page 4")

    assert meta["images_sent"] == 1 and meta["images_described"] == 1
    assert meta["est_llamaparse_cost_usd"] == pytest.approx(2 * settings.LLAMAPARSE_COST_PER_PAGE)
    assert meta["est_image_tokens"] > 0


async def test_tenant_opt_out_falls_back_to_full_page_vlm(pdf, tmp_path, calls):
    result = await _parse(pdf, tmp_path, ParseOptions(allow_llamaparse=False))

    assert calls.lp_pages == [[]]
    assert result.metadata["llamaparse_enabled"] is False
    assert result.metadata["pages_by_source"]["gemini"] == [3, 4]
    assert sorted(calls.full_page) == ["page_4.png", "page_5.png"]


async def test_llamaparse_failure_falls_back_to_vlm_then_digital(pdf, tmp_path, calls):
    calls.lp_fail = {3}

    result = await _parse(pdf, tmp_path)
    assert result.metadata["pages_by_source"]["gemini"] == [3]
    assert result.metadata["llamaparse_failed_pages"] == [3]

    calls.vlm_text = ""  # VLM fails too -> falls back to digital extraction
    result = await _parse(pdf, tmp_path)
    assert 3 in result.metadata["pages_by_source"]["pymupdf"]
    assert "d00" in result.markdown


async def test_cost_guard_caps_paid_pages(pdf, tmp_path, calls, monkeypatch):
    monkeypatch.setattr(settings, "PARSE_MAX_PAID_PAGES", 1)

    result = await _parse(pdf, tmp_path)

    assert calls.lp_pages == [[3]]
    assert result.metadata["cost_guard_degraded_pages"] == [4]
    assert 4 in result.metadata["pages_by_source"]["pymupdf"]


async def test_decorative_figures_are_dropped_inline(pdf, tmp_path, calls):
    calls.decorative = {"p3_img1"}

    result = await _parse(pdf, tmp_path)

    assert "**[Figure" not in result.markdown
    assert ".png" not in result.markdown
    assert result.metadata["images_decorative"] == 1


class FakeStorage:
    def __init__(self):
        self.objects: dict[str, bytes] = {}
        self.fail_reads = False

    def install(self, monkeypatch):
        from src.services.storage_service import StorageService

        store = self

        def download_bytes(self, key):
            if store.fail_reads:
                raise RuntimeError("storage down")
            return store.objects.get(key)

        def upload_bytes(self, data, key, content_type=None):
            store.objects[key] = data
            return key

        monkeypatch.setattr(StorageService, "download_bytes", download_bytes)
        monkeypatch.setattr(StorageService, "upload_bytes", upload_bytes)
        return self


async def test_llamaparse_and_figure_results_are_cached_per_ingestion(
    pdf, tmp_path, calls, monkeypatch
):
    storage = FakeStorage().install(monkeypatch)
    options = ParseOptions(cache_prefix="uploads/t1/default/ing-1")

    first = await _parse(pdf, tmp_path, options)
    retry = await _parse(pdf, tmp_path, options)

    assert sorted(k for k in storage.objects if "/llamaparse/" in k) == [
        "uploads/t1/default/ing-1/llamaparse/cost_effective-latest/page_4.md",
        "uploads/t1/default/ing-1/llamaparse/cost_effective-latest/page_5.md",
    ]
    figure_keys = [k for k in storage.objects if "/figures/" in k]
    assert len(figure_keys) == 1 and figure_keys[0].endswith(".json")
    assert calls.lp_pages == [[3, 4], []]
    assert calls.figures == ["p3_img1"]
    assert retry.metadata["images_cached"] == 1
    assert retry.markdown == first.markdown
    assert retry.metadata["llamaparse_cached_pages"] == 2
    assert retry.metadata["est_llamaparse_cost_usd"] == 0
    assert first.metadata["llamaparse_cached_pages"] == 0


async def test_cache_errors_never_fail_the_parse(pdf, tmp_path, calls, monkeypatch):
    storage = FakeStorage().install(monkeypatch)
    storage.fail_reads = True

    result = await _parse(pdf, tmp_path, ParseOptions(cache_prefix="uploads/t1/default/ing-2"))

    assert calls.lp_pages == [[3, 4]]
    assert result.metadata["pages_by_source"]["llamaparse"] == [3, 4]


def test_llamaparse_table_padding_is_compacted():
    md = (
        "Intro ![img](page_1.jpg)\n\n"
        "| LISTA A        | O | LISTA B      |\n"
        "| -------------- | - | :----------: |\n"
        "| 1. Pasaporte   |   | 1. Licencia  |\n"
        "| 2. Tarjeta     | - | -            |\n\n"
        "```\n|  keep   |  code |\n```"
    )
    assert _clean_llamaparse(md) == (
        "Intro \n\n"
        "| LISTA A | O | LISTA B |\n"
        "| --- | --- | :---: |\n"
        "| 1. Pasaporte |  | 1. Licencia |\n"
        "| 2. Tarjeta | - | - |\n\n"
        "```\n|  keep   |  code |\n```"
    )


async def test_parsing_engine_dispatches_and_falls_back_to_balanced():
    with tempfile.TemporaryDirectory() as temp_dir:
        temp_path = Path(temp_dir)
        pdf_path = temp_path / "dispatch.pdf"
        doc = pymupdf.open()
        page = doc.new_page(width=600, height=800)
        page.insert_text(pymupdf.Point(50, 50), "Dispatch Test", fontsize=18)
        page.insert_text(pymupdf.Point(50, 90), "Sample text used to verify tier routing.")
        doc.save(str(pdf_path))
        doc.close()

        engine = ParsingEngine()
        balanced_mock = MagicMock()
        balanced_mock.parse = AsyncMock(
            return_value=ParsedDocument(
                markdown="balanced output",
                total_pages=1,
                tier_used=ParseTier.BALANCED,
            )
        )
        max_mock = MagicMock()
        max_mock.parse = AsyncMock(
            return_value=ParsedDocument(
                markdown="max output",
                total_pages=1,
                tier_used=ParseTier.MAX,
            )
        )
        engine._strategies = {
            ParseTier.BALANCED: balanced_mock,
            ParseTier.MAX: max_mock,
        }

        balanced_res = await engine.parse(pdf_path, temp_path, tier="balanced")
        max_res = await engine.parse(pdf_path, temp_path, tier="max")
        fallback_res = await engine.parse(pdf_path, temp_path, tier="unknown-tier")

        assert balanced_res.tier_used == ParseTier.BALANCED
        assert max_res.tier_used == ParseTier.MAX
        assert fallback_res.tier_used == ParseTier.BALANCED
        assert balanced_mock.parse.await_count == 2
        assert max_mock.parse.await_count == 1


async def test_vlm_model_option_overrides_the_balanced_model(pdf, tmp_path, calls):
    # The Max tier's default is a valid override too; it must not be mistaken for "unset".
    for model in ("some-other-model", settings.VLM_MAX_MODEL):
        calls.models_seen.clear()
        options = ParseOptions(allow_llamaparse=False, vlm_model=model)

        result = await _parse(pdf, tmp_path, options)

        assert result.metadata["vlm_model"] == model
        assert set(calls.models_seen) == {model}  # full pages and figures
