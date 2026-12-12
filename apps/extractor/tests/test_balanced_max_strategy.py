"""Strategy-level tests for Balanced and Max tier routing and scoped digital extraction."""

from pathlib import Path

import pymupdf
import pytest

from src.parsing.strategies.balanced import BalancedParsingStrategy
from src.parsing.strategies.max import MaxParsingStrategy
from src.services.llamaparse_service import LlamaParseService
from src.services.vlm_service import VLMService


@pytest.fixture(autouse=True)
def _disable_llamaparse(monkeypatch):
    monkeypatch.setattr(LlamaParseService, "is_available", lambda self: False)


TEXT = (
    "Whimsync is an agentic memory infrastructure designed for ultra-low latency "
    "retrieval and atomic status transitions. It utilizes PostgreSQL with pgvector, "
    "Redis with BullMQ, and S3-compatible storage. "
)


def _make_pdf(tmp_path: Path) -> Path:
    """Page 1: clean digital text. Page 2: four tiled images, no text."""
    doc = pymupdf.open()
    page1 = doc.new_page(width=600, height=800)
    for i in range(8):
        page1.insert_text(pymupdf.Point(50, 60 + (i * 40)), TEXT)

    page2 = doc.new_page(width=600, height=800)
    pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 120, 120))
    tiles = [
        pymupdf.Rect(0, 0, 295, 395),
        pymupdf.Rect(305, 0, 595, 395),
        pymupdf.Rect(0, 405, 295, 795),
        pymupdf.Rect(305, 405, 595, 795),
    ]
    for rect in tiles:
        page2.insert_image(rect, pixmap=pix)

    pdf_path = tmp_path / "sample.pdf"
    doc.save(str(pdf_path))
    doc.close()
    return pdf_path


@pytest.fixture
def pdf_path(tmp_path):
    return _make_pdf(tmp_path)


@pytest.fixture
def work_dir(tmp_path):
    d = tmp_path / "work"
    d.mkdir()
    return d


class _FakeVLM:
    """Stands in for the Gemini VLM: available, and echoes a marker per page."""

    def __init__(self):
        self.calls: list[Path] = []

    def is_available(self) -> bool:
        return True

    async def process_image(self, path: Path, model: str | None = None) -> str:
        self.calls.append(path)
        page_no = int(path.stem.split("_")[1])
        return f"VLM-EXTRACTED-PAGE-{page_no}"


@pytest.mark.asyncio
async def test_balanced_routes_tiled_no_text_page_to_vlm(pdf_path, work_dir, monkeypatch):
    fake = _FakeVLM()
    monkeypatch.setattr(VLMService, "is_available", lambda self: fake.is_available())
    monkeypatch.setattr(
        VLMService,
        "process_image",
        lambda self, path, model=None: fake.process_image(path, model),
    )

    doc = pymupdf.open(str(pdf_path))
    result = await BalancedParsingStrategy().parse(doc, pdf_path, work_dir)
    doc.close()

    # Page 1 stays digital, page 2 (tiled images, no text) goes to the VLM.
    assert result.metadata["vlm_pages"] == [1]
    assert "agentic memory infrastructure" in result.markdown
    assert "VLM-EXTRACTED-PAGE-2" in result.markdown
    # Only the routed page was rendered to a scan image.
    assert [c.stem for c in fake.calls] == ["page_2"]


@pytest.mark.asyncio
async def test_max_routes_tiled_no_text_page_to_vlm(pdf_path, work_dir, monkeypatch):
    fake = _FakeVLM()
    monkeypatch.setattr(VLMService, "is_available", lambda self: fake.is_available())
    monkeypatch.setattr(
        VLMService,
        "process_image",
        lambda self, path, model=None: fake.process_image(path, model),
    )

    doc = pymupdf.open(str(pdf_path))
    result = await MaxParsingStrategy().parse(doc, pdf_path, work_dir)
    doc.close()

    assert result.metadata["vlm_pages"] == [1]
    assert "agentic memory infrastructure" in result.markdown
    assert "VLM-EXTRACTED-PAGE-2" in result.markdown


@pytest.mark.asyncio
async def test_balanced_falls_back_to_digital_when_vlm_fails(pdf_path, work_dir, monkeypatch):
    class _FailingVLM(_FakeVLM):
        async def process_image(self, path: Path, model: str | None = None) -> str:
            return ""  # simulate VLM failure

    fake = _FailingVLM()
    monkeypatch.setattr(VLMService, "is_available", lambda self: fake.is_available())
    monkeypatch.setattr(
        VLMService,
        "process_image",
        lambda self, path, model=None: fake.process_image(path, model),
    )

    doc = pymupdf.open(str(pdf_path))
    result = await BalancedParsingStrategy().parse(doc, pdf_path, work_dir)
    doc.close()

    # Page 2 was routed, failed, then recovered via the digital fallback:
    # the tiled-image page has no text, but the page must still be processed
    # without crashing and page 1 must remain fully digital.
    assert result.metadata["pages_by_source"]["gemini"] == []
    assert result.metadata["pages_by_source"]["pymupdf"] == [0, 1]
    assert "agentic memory infrastructure" in result.markdown


@pytest.mark.asyncio
async def test_balanced_all_digital_when_vlm_unavailable(pdf_path, work_dir, monkeypatch):
    monkeypatch.setattr(VLMService, "is_available", lambda self: False)

    doc = pymupdf.open(str(pdf_path))
    result = await BalancedParsingStrategy().parse(doc, pdf_path, work_dir)
    doc.close()

    assert result.metadata["vlm_page_count"] == 0
    assert "agentic memory infrastructure" in result.markdown


@pytest.mark.asyncio
async def test_balanced_reroutes_digital_page_with_missing_text(tmp_path, work_dir, monkeypatch):
    """A digital page whose extracted markdown loses most of its text re-routes to VLM."""
    fake = _FakeVLM()
    monkeypatch.setattr(VLMService, "is_available", lambda self: fake.is_available())
    monkeypatch.setattr(
        VLMService,
        "process_image",
        lambda self, path, model=None: fake.process_image(path, model),
    )

    doc = pymupdf.open()
    page = doc.new_page(width=600, height=800)
    for i in range(12):
        page.insert_text(pymupdf.Point(50, 60 + (i * 40)), TEXT)

    pdf_path = tmp_path / "text_only.pdf"
    doc.save(str(pdf_path))
    doc.close()

    import pymupdf4llm

    from src.parsing.strategies import balanced as balanced_mod

    real_to_markdown = pymupdf4llm.to_markdown

    def _gimped_to_markdown(*args, **kwargs):
        chunks = real_to_markdown(*args, **kwargs)
        # Simulate a broken digital extraction: nearly all text dropped.
        for c in chunks:
            c["text"] = "short"
        return chunks

    monkeypatch.setattr(balanced_mod.pymupdf4llm, "to_markdown", _gimped_to_markdown)

    doc = pymupdf.open(str(pdf_path))
    result = await BalancedParsingStrategy().parse(doc, pdf_path, work_dir)
    doc.close()

    # The page was re-routed after the short-output check and recovered via VLM.
    assert result.metadata["vlm_pages"] == [0]
    assert "VLM-EXTRACTED-PAGE-1" in result.markdown


def _make_chart_pdf(tmp_path: Path) -> Path:
    """Page 1: a vector line chart with axis labels. Page 2: clean digital text."""
    doc = pymupdf.open()
    chart = doc.new_page(width=600, height=800)
    chart.draw_line(pymupdf.Point(80, 700), pymupdf.Point(560, 700), color=(0, 0, 0))
    chart.draw_line(pymupdf.Point(80, 700), pymupdf.Point(80, 100), color=(0, 0, 0))
    xs = list(range(100, 550, 25))
    for x0, x1 in zip(xs, xs[1:]):
        y0 = 700 - (x0 - 100) * 1.1 % 500
        y1 = 700 - (x1 - 100) * 1.1 % 500
        chart.draw_line(pymupdf.Point(x0, y0), pymupdf.Point(x1, y1), color=(0, 0, 1))
    chart.insert_text(pymupdf.Point(300, 30), "Revenue by quarter")
    for label, x in zip(("Q1", "Q2", "Q3", "Q4"), (100, 200, 300, 400)):
        chart.insert_text(pymupdf.Point(x, 715), label)

    text_page = doc.new_page(width=600, height=800)
    for i in range(8):
        text_page.insert_text(pymupdf.Point(50, 60 + (i * 40)), TEXT)

    pdf_path = tmp_path / "chart.pdf"
    doc.save(str(pdf_path))
    doc.close()
    return pdf_path


@pytest.mark.asyncio
async def test_max_routes_vector_chart_page_to_vlm(tmp_path, work_dir, monkeypatch):
    """Bug guard: charts drawn as vector graphics must reach the VLM in Max tier."""
    fake = _FakeVLM()
    monkeypatch.setattr(VLMService, "is_available", lambda self: fake.is_available())
    monkeypatch.setattr(
        VLMService,
        "process_image",
        lambda self, path, model=None: fake.process_image(path, model),
    )

    pdf_path = _make_chart_pdf(tmp_path)
    doc = pymupdf.open(str(pdf_path))
    result = await MaxParsingStrategy().parse(doc, pdf_path, work_dir)
    doc.close()

    assert result.metadata["vlm_pages"] == [0]
    assert "VLM-EXTRACTED-PAGE-1" in result.markdown
    # The text page stays digital.
    assert "agentic memory infrastructure" in result.markdown
