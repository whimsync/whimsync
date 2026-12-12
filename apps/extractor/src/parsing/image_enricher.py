"""
Filtering, deduplication, compression, and inline replacement for images
written by ``pymupdf4llm.to_markdown(..., write_images=True)`` on PyMuPDF-routed
pages.
"""

from __future__ import annotations

import hashlib
import io
import re
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

from PIL import Image

from ..config import settings
from ..schemas.parsing import FigureDescription, FigureImage
from ..utils.logger import get_logger

logger = get_logger("image_enricher")

_MD_IMAGE_RE = re.compile(r"!\[[^\]]*\]\(([^)]+)\)")
_CAPTION_RE = re.compile(r"^[\s*_#>-]*(figure|fig\.?|scheme|chart)\s*\d", re.IGNORECASE)
_CAPTION_MAX_CHARS = 300
_MAX_REENCODE_STEPS = 6
_MIN_JPEG_QUALITY = 50


@dataclass(frozen=True)
class ImageFilterConfig:
    min_side_px: int = 60
    min_area_px: int = 3600
    max_aspect: float = 10.0
    furniture_page_ratio: float = 0.30
    furniture_min_pages: int = 3
    max_edge_px: int = 1536
    jpeg_quality: int = 85
    max_bytes: int = 1_000_000

    @classmethod
    def from_settings(cls) -> ImageFilterConfig:
        return cls(
            min_side_px=settings.IMAGE_MIN_SIDE_PX,
            min_area_px=settings.IMAGE_MIN_AREA_PX,
            max_aspect=settings.IMAGE_MAX_ASPECT,
            furniture_page_ratio=settings.IMAGE_FURNITURE_PAGE_RATIO,
            furniture_min_pages=settings.IMAGE_FURNITURE_MIN_PAGES,
            max_edge_px=settings.IMAGE_MAX_EDGE_PX,
            jpeg_quality=settings.IMAGE_JPEG_QUALITY,
            max_bytes=settings.IMAGE_MAX_BYTES,
        )


@dataclass
class _InspectedFile:
    drop_reason: str | None = None
    content_hash: str = ""
    rgb: Image.Image | None = None


@dataclass
class _CandidateOccurrence:
    page_number: int
    placeholder: str
    path: Path
    caption: str | None
    detail_level: Literal["standard", "high"]
    inspected: _InspectedFile


@dataclass
class ImageOccurrence:
    placeholder: str
    unique_id: str | None = None
    drop_reason: str | None = None


@dataclass
class PreparedImages:
    unique_images: list[FigureImage] = field(default_factory=list)
    occurrences_by_page: dict[int, list[ImageOccurrence]] = field(default_factory=dict)
    filtered: Counter[str] = field(default_factory=Counter)
    total_occurrences: int = 0
    duplicate_count: int = 0
    skipped_ids: list[str] = field(default_factory=list)


def _resolve_image_path(raw_target: str, images_dir: Path) -> Path | None:
    target = Path(raw_target.strip())
    if not target.is_absolute():
        target = images_dir / target.name
    elif not target.exists():
        alt = images_dir / target.name
        if alt.exists():
            target = alt
    if target.exists() and target.is_file():
        return target
    return None


def _nearby_caption(md_text: str, start: int, end: int) -> str | None:
    """Find a nearby 'Figure N ...' line immediately after or before the placeholder."""
    after_lines = [ln.strip() for ln in md_text[end:].splitlines() if ln.strip()][:2]
    before_lines = [ln.strip() for ln in md_text[:start].splitlines() if ln.strip()][-2:]
    for line in (*after_lines, *reversed(before_lines)):
        if _CAPTION_RE.match(line):
            cleaned = re.sub(r"[*_`]+", "", line).strip()
            return cleaned[:_CAPTION_MAX_CHARS]
    return None


def _to_rgb(img: Image.Image) -> Image.Image:
    """Flatten transparency onto white and normalize to RGB."""
    if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
        rgba = img.convert("RGBA")
        bg = Image.new("RGB", rgba.size, (255, 255, 255))
        bg.paste(rgba, mask=rgba.split()[3])
        return bg
    return img.convert("RGB")


def _inspect_file(path: Path, cfg: ImageFilterConfig) -> _InspectedFile:
    try:
        with Image.open(path) as raw:
            w, h = raw.size
            short, long = sorted((w, h))
            if short < cfg.min_side_px or (w * h) < cfg.min_area_px:
                return _InspectedFile(drop_reason="too-small")
            if short > 0 and (long / short) > cfg.max_aspect:
                return _InspectedFile(drop_reason="divider")
            rgb = _to_rgb(raw)
    except Exception as e:
        logger.warning(f"Failed to read written image {path.name}: {e}")
        return _InspectedFile(drop_reason="read-error")

    content_hash = hashlib.sha256(rgb.tobytes()).hexdigest()
    return _InspectedFile(content_hash=content_hash, rgb=rgb)


def _compress_jpeg(rgb: Image.Image, cfg: ImageFilterConfig) -> tuple[bytes, int, int]:
    """Resize down to `max_edge_px` and encode as JPEG within `max_bytes`."""
    img = rgb
    long_edge = max(img.size)
    if long_edge > cfg.max_edge_px:
        scale = cfg.max_edge_px / long_edge
        img = img.resize(
            (max(1, int(img.width * scale)), max(1, int(img.height * scale))),
            Image.LANCZOS,
        )

    quality = cfg.jpeg_quality
    data = b""
    for _ in range(_MAX_REENCODE_STEPS + 1):
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=quality, optimize=True)
        data = buf.getvalue()
        if len(data) <= cfg.max_bytes:
            break
        if quality - 15 >= _MIN_JPEG_QUALITY:
            quality -= 15
        else:
            img = img.resize(
                (max(1, int(img.width * 0.75)), max(1, int(img.height * 0.75))),
                Image.LANCZOS,
            )
    return data, img.width, img.height


def prepare_markdown_images(
    digital_text: dict[int, str],
    images_dir: Path,
    total_pages: int,
    *,
    high_detail_pages: set[int] | None = None,
    max_images: int = 0,
    config: ImageFilterConfig | None = None,
) -> PreparedImages:
    """
    Inspect images written by PyMuPDF4LLM, filter out tiny icons/rules and
    repeating page furniture, deduplicate by pixel hash, and compress unique
    images as JPEG ready for batched VLM description.
    """
    cfg = config or ImageFilterConfig.from_settings()
    high_detail_pages = high_detail_pages or set()
    prepared = PreparedImages()
    file_cache: dict[Path, _InspectedFile] = {}
    hash_pages: dict[str, set[int]] = {}
    candidates: list[_CandidateOccurrence] = []

    for page_idx in sorted(digital_text):
        md = digital_text[page_idx]
        if not md:
            continue
        detail_level: Literal["standard", "high"] = (
            "high" if page_idx in high_detail_pages else "standard"
        )
        for m in _MD_IMAGE_RE.finditer(md):
            path = _resolve_image_path(m.group(1), images_dir)
            if path is None:
                continue
            prepared.total_occurrences += 1
            inspected = file_cache.get(path)
            if inspected is None:
                inspected = _inspect_file(path, cfg)
                file_cache[path] = inspected
            if inspected.drop_reason is None and inspected.content_hash:
                hash_pages.setdefault(inspected.content_hash, set()).add(page_idx)
            candidates.append(
                _CandidateOccurrence(
                    page_number=page_idx,
                    placeholder=m.group(0),
                    path=path,
                    caption=_nearby_caption(md, m.start(), m.end()),
                    detail_level=detail_level,
                    inspected=inspected,
                )
            )

    furniture_hashes = {
        h
        for h, pages in hash_pages.items()
        if len(pages) >= cfg.furniture_min_pages
        and total_pages > 0
        and (len(pages) / total_pages) > cfg.furniture_page_ratio
    }

    seen_hashes: dict[str, str] = {}
    per_page_count: Counter[int] = Counter()

    for cand in candidates:
        occ_list = prepared.occurrences_by_page.setdefault(cand.page_number, [])
        if cand.inspected.drop_reason is not None:
            prepared.filtered[cand.inspected.drop_reason] += 1
            occ_list.append(
                ImageOccurrence(
                    placeholder=cand.placeholder, drop_reason=cand.inspected.drop_reason
                )
            )
            continue

        h = cand.inspected.content_hash
        if h in furniture_hashes:
            prepared.filtered["furniture"] += 1
            occ_list.append(ImageOccurrence(placeholder=cand.placeholder, drop_reason="furniture"))
            continue

        existing_id = seen_hashes.get(h)
        if existing_id is not None:
            prepared.duplicate_count += 1
            occ_list.append(ImageOccurrence(placeholder=cand.placeholder, unique_id=existing_id))
            continue

        per_page_count[cand.page_number] += 1
        uid = f"p{cand.page_number + 1}_img{per_page_count[cand.page_number]}"
        seen_hashes[h] = uid
        occ_list.append(ImageOccurrence(placeholder=cand.placeholder, unique_id=uid))

        if max_images > 0 and len(prepared.unique_images) >= max_images:
            prepared.skipped_ids.append(uid)
            continue

        assert cand.inspected.rgb is not None
        jpeg_bytes, w_px, h_px = _compress_jpeg(cand.inspected.rgb, cfg)
        prepared.unique_images.append(
            FigureImage(
                id=uid,
                page_number=cand.page_number,
                detail_level=cand.detail_level,
                image=jpeg_bytes,
                mime_type="image/jpeg",
                width_px=w_px,
                height_px=h_px,
                content_hash=h,
                caption=cand.caption,
            )
        )

    return prepared


_FENCE_RE = re.compile(r"^\s*(```|~~~)[^\n]*\n(.*?)\n\s*\1\s*$", re.DOTALL)
_TABLE_SEPARATOR_RE = re.compile(r"^\|(\s*:?-+:?\s*\|)+$")
_MERMAID_HEADERS = ("flowchart", "graph", "sequenceDiagram", "stateDiagram", "erDiagram")


def _unfence(text: str) -> str:
    """Strip one enclosing code fence the model may have wrapped around its output."""
    text = text.strip()
    m = _FENCE_RE.match(text)
    return m.group(2).strip() if m else text


def _quote(label: str, text: str) -> list[str]:
    """Blockquote lines for a labelled field, prefixing every line with '> '."""
    first, *rest = text.splitlines()
    return [f"> {label}: {first}", *(f"> {line}" if line.strip() else ">" for line in rest)]


def _data_blocks(data: str) -> list[str]:
    """
    Split `data` into top-level Markdown blocks when it holds a GFM table: runs of
    table rows become their own block so a table never shares a paragraph.
    Returns [] when there is no table (the caller quotes it as plain text).
    """
    lines = [ln.strip() for ln in data.splitlines() if ln.strip()]
    has_table = any(
        lines[i].startswith("|") and _TABLE_SEPARATOR_RE.match(lines[i + 1].replace(" ", ""))
        for i in range(len(lines) - 1)
    )
    if not has_table:
        return []
    blocks: list[list[str]] = []
    for line in lines:
        is_row = line.startswith("|")
        if blocks and (blocks[-1][0].startswith("|") == is_row):
            blocks[-1].append(line)
        else:
            blocks.append([line])
    return ["\n".join(b) for b in blocks]


def _mermaid_header(source: str) -> str:
    """
    First word of the diagram declaration, skipping a leading `---` frontmatter
    block and `%%` comment/directive lines, which Mermaid allows before it.
    """
    lines = source.splitlines()
    i = 0
    if lines and lines[0].strip() == "---":
        end = next((j for j in range(1, len(lines)) if lines[j].strip() == "---"), None)
        if end is not None:
            i = end + 1
    for line in lines[i:]:
        stripped = line.strip()
        if stripped and not stripped.startswith("%%"):
            return stripped.split(maxsplit=1)[0]
    return ""


def _mermaid_block(mermaid: str) -> str | None:
    """Fenced Mermaid block, or None when the source is empty or not a supported diagram."""
    source = _unfence(mermaid)
    if not source or not _mermaid_header(source).startswith(_MERMAID_HEADERS):
        return None
    return f"```mermaid\n{source}\n```"


def format_inline_figure(desc: FigureDescription) -> str:
    """
    Format a FigureDescription as inline Markdown: the prose summary (and plain
    text fields) as a blockquote, followed by any Mermaid diagram or GFM table as
    top-level blocks, so Markdown parsers and the worker's chunker keep them intact.
    """
    quoted = [f"> **[Figure ({desc.kind})]**: {desc.description.strip()}"]
    blocks: list[str] = []
    if desc.text_in_image.strip():
        quoted.extend(_quote("Text in image", desc.text_in_image.strip()))
    data = _unfence(desc.data)
    if data:
        tables = _data_blocks(data)
        if tables:
            blocks.extend(tables)
        else:
            quoted.extend(_quote("Data", data))
    mermaid = _mermaid_block(desc.mermaid)
    if mermaid:
        blocks.insert(0, mermaid)
    return "\n\n" + "\n\n".join(["\n".join(quoted), *blocks]) + "\n\n"


def apply_figure_descriptions(
    digital_text: dict[int, str],
    prepared: PreparedImages,
    descriptions: dict[str, FigureDescription],
) -> tuple[dict[int, str], int]:
    """
    Replace image placeholders inline with VLM descriptions, removing filtered,
    decorative, or undescribed temporary-file placeholders.
    """
    updated = dict(digital_text)
    decorative = 0
    for page_idx, occs in prepared.occurrences_by_page.items():
        text = updated.get(page_idx, "")
        if not text:
            continue
        for occ in occs:
            desc = descriptions.get(occ.unique_id) if occ.unique_id else None
            if desc is not None and desc.decorative:
                decorative += 1
                replacement = ""
            elif desc is not None:
                replacement = format_inline_figure(desc)
            else:
                replacement = ""
            text = text.replace(occ.placeholder, replacement, 1)
        updated[page_idx] = re.sub(r"\n{3,}", "\n\n", text).strip()
    return updated, decorative
