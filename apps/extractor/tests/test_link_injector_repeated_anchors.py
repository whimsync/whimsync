"""Links whose anchor text occurs several times on the page."""

import pymupdf

from src.parsing.link_injector import inject_links_inline


def _reload(doc: pymupdf.Document) -> pymupdf.Document:
    pdf_bytes = doc.tobytes()
    doc.close()
    return pymupdf.open(stream=pdf_bytes, filetype="pdf")


def _add_uri(page: pymupdf.Page, rect: pymupdf.Rect, uri: str) -> None:
    page.insert_link({"kind": pymupdf.LINK_URI, "from": rect, "uri": uri})


def _word_rects(page: pymupdf.Page, text: str) -> list[pymupdf.Rect]:
    words = sorted(page.get_text("words"), key=lambda w: (w[5], w[6], w[7]))
    return [pymupdf.Rect(w[:4]) for w in words if w[4] == text]


REPEATED_ANCHOR_SENTENCES = [
    "Docs for version one are archived.",
    "Docs are also mirrored offline.",
    "Docs for version two are current.",
]


def _repeated_anchor_page() -> pymupdf.Document:
    """Three "Docs" occurrences on the page; only the first and third are links."""
    doc = pymupdf.open()
    page = doc.new_page(width=600, height=800)
    for i, sentence in enumerate(REPEATED_ANCHOR_SENTENCES):
        page.insert_text(pymupdf.Point(50, 65 + 15 * i), sentence)
    doc = _reload(doc)
    page = doc[0]

    first, _, third = _word_rects(page, "Docs")
    _add_uri(page, first, "https://docs.example.com/v1")
    _add_uri(page, third, "https://docs.example.com/v2")
    return _reload(doc)


def test_repeated_anchor_text_links_the_annotated_occurrence():
    doc = _repeated_anchor_page()

    result = inject_links_inline(doc[0], " ".join(REPEATED_ANCHOR_SENTENCES))

    assert result == (
        "[Docs](https://docs.example.com/v1) for version one are archived. "
        "Docs are also mirrored offline. "
        "[Docs](https://docs.example.com/v2) for version two are current."
    )
    doc.close()


def test_repeated_anchor_text_uses_context_when_markdown_drops_an_occurrence():
    """The Markdown lost the unlinked occurrence, so ordinals no longer line up."""
    doc = _repeated_anchor_page()

    md = "Docs for version one are archived.\n\nDocs for version two are current."
    result = inject_links_inline(doc[0], md)

    assert result == (
        "[Docs](https://docs.example.com/v1) for version one are archived.\n\n"
        "[Docs](https://docs.example.com/v2) for version two are current."
    )
    doc.close()


def test_repeated_anchor_text_uses_context_when_markdown_reorders_text():
    doc = _repeated_anchor_page()

    md = (
        "Docs for version two are current. "
        "Docs are also mirrored offline. "
        "Docs for version one are archived."
    )
    result = inject_links_inline(doc[0], md)

    assert result == (
        "[Docs](https://docs.example.com/v2) for version two are current. "
        "Docs are also mirrored offline. "
        "[Docs](https://docs.example.com/v1) for version one are archived."
    )
    doc.close()


def test_repeated_anchor_text_missing_linked_occurrence_does_not_steal_match():
    """The first link's sentence is missing; it must not take the second link's match."""
    doc = _repeated_anchor_page()

    md = "Docs are also mirrored offline.\n\nDocs for version two are current."
    result = inject_links_inline(doc[0], md)

    assert "[Docs](https://docs.example.com/v2) for version two are current." in result
    doc.close()
