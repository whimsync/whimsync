"""
Balanced parsing strategy.

Each page is analyzed for complexity and routed to either ``PyMuPDF`` or
``LlamaParse`` (with full-page Gemini VLM as fallback when LlamaParse fails or
is disabled for a tenant).

Pages routed to ``PyMuPDF`` run ``pymupdf4llm.to_markdown(..., write_images=True)``
so embedded/rasterized figures remain inline in Markdown. Written images are
filtered (tiny icons, rules, repeating furniture), deduplicated by pixel hash,
compressed as JPEG, and described in batches via the configured balanced VLM
model before replacing placeholders inline. Link injection runs last per page.
"""

from __future__ import annotations

import asyncio
import hashlib
import re
from pathlib import Path

import pymupdf
import pymupdf4llm

from ...config import settings
from ...schemas.parsing import (
    FigureDescription,
    FigureImage,
    PageComplexity,
    ParsedDocument,
    ParseOptions,
    ParseTier,
)
from ...services.llamaparse_service import LlamaParseResult, llamaparse_service
from ...services.storage_service import storage_service
from ...services.vlm_batching import estimate_image_tokens, media_resolution_for
from ...services.vlm_prompts import FIGURE_PROMPT_VERSION
from ...services.vlm_service import vlm_service
from ...utils.logger import get_logger
from ..complexity import analyze_page_complexity
from ..image_enricher import apply_figure_descriptions, prepare_markdown_images
from ..link_injector import inject_links_inline
from ..router import PagePlan, TextEngine, load_reason_policy, plan_page
from .base import BaseParsingStrategy, format_page_signals, log_routing_summary, resolve_vlm_model

logger = get_logger("balanced_strategy")

_MIN_DIGITAL_TEXT_RATIO = 0.25
_MIN_TEXT_LENGTH_FOR_RATIO_CHECK = 40
_MIN_SCANNED_TEXT_CHARS = 30
_MARGINS = (0, 50, 0, 50)
_MD_IMAGE_RE = re.compile(r"!\[[^\]]*\]\([^)]*\)")
_TABLE_SEP_CELL_RE = re.compile(r"^\s*:?-+:?\s*$")


def _compact_table_row(line: str) -> str:
    """Collapse LlamaParse's padded table cells and separator dashes."""
    cells = [c.strip() for c in line.strip().strip("|").split("|")]
    if all(_TABLE_SEP_CELL_RE.match(c) for c in cells):
        cells = [
            (":" if c.startswith(":") else "")
            + "---"
            + (":" if c.endswith(":") and len(c) > 1 else "")
            for c in cells
        ]
    return "| " + " | ".join(cells) + " |"


def _clean_llamaparse(md: str) -> str:
    """Drop LlamaParse image placeholders and compact padded Markdown tables."""
    lines = []
    fenced = False
    for line in _MD_IMAGE_RE.sub("", md).splitlines():
        if line.lstrip().startswith("```"):
            fenced = not fenced
        elif not fenced and line.lstrip().startswith("|") and line.rstrip().endswith("|"):
            line = _compact_table_row(line)
        lines.append(line)
    return "\n".join(lines).strip()


def _extract_digital(
    doc: pymupdf.Document,
    pages: list[int],
    images_dir: Path,
    *,
    write_images: bool = True,
) -> dict[int, str]:
    if not pages:
        return {}
    chunks = pymupdf4llm.to_markdown(
        doc,
        page_chunks=True,
        pages=pages,
        write_images=write_images,
        image_path=str(images_dir),
        image_format="png",
        margins=_MARGINS,
    )
    out: dict[int, str] = {}
    if len(chunks) == len(pages):
        for page_idx, chunk in zip(pages, chunks):
            out[page_idx] = chunk.get("text", "")
    else:
        for chunk in chunks:
            page_no = (chunk.get("metadata") or {}).get("page")
            if page_no is not None:
                out[int(page_no) - 1] = chunk.get("text", "")
    return out


def _planned_lane_label(
    plan: PagePlan,
    *,
    use_llamaparse: bool,
    can_vlm: bool,
    degraded: set[int],
) -> str:
    """Describe the active text lane selected for `plan` after fallbacks and cost guards."""
    if plan.text_engine == TextEngine.NONE:
        return "EMPTY (skip)"
    if plan.text_engine == TextEngine.PYMUPDF:
        return "DIGITAL"
    if plan.page_number in degraded:
        return "DIGITAL (cost-guard)"
    if use_llamaparse:
        return "LLAMAPARSE"
    if can_vlm:
        return "VLM (LlamaParse unavailable)"
    return "DIGITAL (LlamaParse+VLM unavailable)"


def _log_page_plans(
    plans: list[PagePlan],
    complexities: list[PageComplexity],
    *,
    use_llamaparse: bool,
    can_vlm: bool,
    degraded: set[int],
) -> None:
    """Log the per-page routing plan, resolved lane, and complexity signals."""
    for plan in plans:
        i = plan.page_number
        lane = _planned_lane_label(
            plan,
            use_llamaparse=use_llamaparse,
            can_vlm=can_vlm,
            degraded=degraded,
        )
        logger.info(
            f"[BalancedTier] Page {i + 1} -> plan={plan.text_engine.name} "
            f"lane={lane} | {format_page_signals(complexities[i])}"
        )


class BalancedParsingStrategy(BaseParsingStrategy):
    """
    Balanced Tier: routes pages between PyMuPDF4LLM (with batched VLM image
    enrichment over filtered write_images output) and LlamaParse (with cheaper
    full-page VLM fallback).
    """

    async def parse(
        self,
        doc: pymupdf.Document,
        pdf_path: Path,
        work_dir: Path,
        options: ParseOptions | None = None,
    ) -> ParsedDocument:
        options = options or ParseOptions()
        total_pages = len(doc)
        policy = load_reason_policy(settings.PARSE_ROUTE_POLICY)
        vlm_model = resolve_vlm_model(ParseTier.BALANCED, options.vlm_model)
        logger.info(f"[BalancedTier] Planning {total_pages} pages for {pdf_path.name}")

        # 1. Classify and plan every page.
        complexities = [analyze_page_complexity(doc[i], page_number=i) for i in range(total_pages)]
        plans: list[PagePlan] = [plan_page(c, policy) for c in complexities]

        # 2. Resolve text lanes.
        use_llamaparse = options.allow_llamaparse and llamaparse_service.is_available()
        can_vlm = vlm_service.is_available()
        lp_pages: list[int] = []
        vlm_pages: list[int] = []
        digital_pages: list[int] = []
        for plan in plans:
            i = plan.page_number
            if plan.text_engine == TextEngine.NONE:
                continue
            if plan.text_engine == TextEngine.LLAMAPARSE:
                if use_llamaparse:
                    lp_pages.append(i)
                elif can_vlm:
                    vlm_pages.append(i)
                else:
                    digital_pages.append(i)
            else:
                digital_pages.append(i)

        # 3. Cost guard: paid pages past PARSE_MAX_PAID_PAGES degrade to digital.
        degraded_pages: list[int] = []
        paid = sorted(lp_pages + vlm_pages)
        if settings.PARSE_MAX_PAID_PAGES > 0 and len(paid) > settings.PARSE_MAX_PAID_PAGES:
            degraded_pages = paid[settings.PARSE_MAX_PAID_PAGES :]
            degraded = set(degraded_pages)
            lp_pages = [p for p in lp_pages if p not in degraded]
            vlm_pages = [p for p in vlm_pages if p not in degraded]
            digital_pages = sorted(digital_pages + degraded_pages)
            logger.warning(
                f"[BalancedTier] Cost guard: {len(degraded_pages)} pages of {pdf_path.name} "
                f"extracted digitally instead (cap {settings.PARSE_MAX_PAID_PAGES} paid pages)"
            )

        degraded_set = set(degraded_pages)
        _log_page_plans(
            plans,
            complexities,
            use_llamaparse=use_llamaparse,
            can_vlm=can_vlm,
            degraded=degraded_set,
        )

        # 4. Digital lane (scoped to digital_pages) with write_images=True.
        images_dir = work_dir / "images"
        images_dir.mkdir(parents=True, exist_ok=True)
        digital_text = await asyncio.to_thread(_extract_digital, doc, digital_pages, images_dir)

        rerouted_pages: set[int] = set()
        for i in list(digital_pages):
            if i in degraded_set or complexities[i].text_length < _MIN_TEXT_LENGTH_FOR_RATIO_CHECK:
                continue
            page = doc[i]
            expected = len(page.get_text(clip=page.rect + (0, 50, 0, -50)).strip())
            if expected < _MIN_TEXT_LENGTH_FOR_RATIO_CHECK:
                continue
            got = len(_MD_IMAGE_RE.sub("", digital_text.get(i, "")).strip())
            if got >= _MIN_DIGITAL_TEXT_RATIO * expected:
                continue
            target = lp_pages if use_llamaparse else vlm_pages if can_vlm else None
            if target is None:
                continue
            target.append(i)
            rerouted_pages.add(i)
            digital_text.pop(i, None)
            logger.warning(
                f"[BalancedTier] Page {i + 1} digital output too short ({got} vs {expected} "
                f"chars) - re-routing to {'LlamaParse' if target is lp_pages else 'VLM'}"
            )

        # Filter, hash-dedupe, and JPEG-compress images written on remaining digital pages.
        # Pages with only vector graphics hold charts and diagrams with small text.
        high_detail_pages = {
            c.page_number for c in complexities if c.vg_coverage > 0 and c.raster_coverage == 0
        }
        prepared = await asyncio.to_thread(
            prepare_markdown_images,
            digital_text,
            images_dir,
            total_pages,
            high_detail_pages=high_detail_pages,
            max_images=settings.PARSE_MAX_IMAGES,
        )
        if prepared.skipped_ids:
            logger.warning(
                f"[BalancedTier] Cost guard: {len(prepared.skipped_ids)} images of {pdf_path.name} "
                f"not described (cap {settings.PARSE_MAX_IMAGES})"
            )
        if prepared.filtered:
            logger.info(f"[BalancedTier] Filtered written images: {dict(prepared.filtered)}")

        # 5. LlamaParse, full-page VLM fallback, and batched image descriptions in parallel.
        scans_dir = work_dir / "scans"
        scans_dir.mkdir(parents=True, exist_ok=True)
        lp_result, vlm_text, (figures, figures_cached) = await asyncio.gather(
            self._llamaparse(pdf_path, lp_pages, options.cache_prefix),
            self._full_page_vlm(doc, sorted(vlm_pages), scans_dir, vlm_model),
            self._describe_figures(prepared.unique_images, options.cache_prefix, vlm_model),
        )
        lp_text = {i: _clean_llamaparse(t) for i, t in lp_result.pages.items()}

        # 6. Fallbacks: LlamaParse failures and near-empty scanned pages get a
        # full-page VLM pass; anything still without text falls back to digital.
        second_pass = sorted(
            set(lp_result.failed)
            | {
                i
                for i, t in lp_text.items()
                if "scanned" in plans[i].reasons and len(t) < _MIN_SCANNED_TEXT_CHARS
            }
        )
        second_pass_set = set(second_pass)
        if second_pass and can_vlm:
            vlm_text.update(await self._full_page_vlm(doc, second_pass, scans_dir, vlm_model))

        text_pages = set(lp_pages) | set(vlm_pages) | set(digital_pages)
        have_text = set(digital_text) | set(lp_text) | set(vlm_text)
        fallback_pages = sorted(text_pages - have_text)
        fallback_set = set(fallback_pages)
        if fallback_pages:
            logger.warning(
                f"[BalancedTier] Pages {[i + 1 for i in fallback_pages]} had no text from "
                "their lane - falling back to digital extraction"
            )
            digital_text.update(
                await asyncio.to_thread(
                    _extract_digital, doc, fallback_pages, images_dir, write_images=False
                )
            )

        # 7. Replace image placeholders inline and assemble pages in order.
        digital_text, decorative = apply_figure_descriptions(digital_text, prepared, figures)

        sources: dict[int, str] = {}
        final_routes: dict[int, str] = {}
        assembled: list[str] = []
        for plan in plans:
            i = plan.page_number
            if i in vlm_text and (i not in lp_text or len(vlm_text[i]) > len(lp_text[i])):
                text, sources[i] = vlm_text[i], "gemini"
                final_routes[i] = (
                    "gemini (2nd-pass)"
                    if i in second_pass_set
                    else "gemini (re-routed)"
                    if i in rerouted_pages
                    else "gemini"
                )
            elif i in lp_text:
                text, sources[i] = lp_text[i], "llamaparse"
                final_routes[i] = "llamaparse (re-routed)" if i in rerouted_pages else "llamaparse"
            elif i in digital_text:
                text, sources[i] = digital_text[i], "pymupdf"
                final_routes[i] = (
                    "pymupdf (fallback)"
                    if i in fallback_set
                    else "pymupdf (cost-guard)"
                    if i in degraded_set
                    else "pymupdf"
                )
            else:
                text = ""
                final_routes[i] = (
                    "empty (skipped)" if plan.text_engine == TextEngine.NONE else "empty"
                )

            page_md = text.strip()
            if not page_md:
                continue
            # Link injection as the ABSOLUTE LAST STEP
            assembled.append(inject_links_inline(doc[i], page_md).strip())

        log_routing_summary(logger, "BalancedTier", complexities, final_routes)
        full_markdown = "\n\n".join(part for part in assembled if part)

        # 8. Usage & cost telemetry.
        sent_images = prepared.unique_images
        image_bytes = sum(len(img.image) for img in sent_images)
        image_tokens = sum(estimate_image_tokens(img) for img in sent_images)
        by_source = {
            s: sorted(i for i, src in sources.items() if src == s)
            for s in ("pymupdf", "llamaparse", "gemini")
        }
        metadata = {
            "strategy": "balanced",
            "vlm_model": vlm_model,
            "llamaparse_enabled": use_llamaparse,
            "pages_by_source": by_source,
            "vlm_pages": by_source["gemini"],
            "vlm_page_count": len(by_source["gemini"]),
            "llamaparse_pages": len(lp_result.pages),
            "llamaparse_cached_pages": len(lp_result.cached),
            "llamaparse_jobs": lp_result.jobs,
            "llamaparse_failed_pages": lp_result.failed,
            "est_llamaparse_cost_usd": round(
                (len(lp_result.pages) - len(lp_result.cached)) * settings.LLAMAPARSE_COST_PER_PAGE,
                4,
            ),
            "images_total": prepared.total_occurrences,
            "images_sent": len(sent_images),
            "images_described": len(figures),
            "images_cached": figures_cached,
            "images_duplicate": prepared.duplicate_count,
            "images_decorative": decorative,
            "images_filtered": dict(prepared.filtered),
            "image_bytes": image_bytes,
            "est_image_tokens": image_tokens,
            "cost_guard_degraded_pages": degraded_pages,
            "cost_guard_skipped_images": prepared.skipped_ids,
        }
        logger.info(
            f"[BalancedTier] Completed {pdf_path.name}: {len(full_markdown)} chars; pages "
            f"pymupdf={len(by_source['pymupdf'])} llamaparse={len(by_source['llamaparse'])} "
            f"gemini={len(by_source['gemini'])}; images {len(figures)}/{len(sent_images)} "
            f"described ({image_bytes // 1024} KiB, ~{image_tokens} image tokens); "
            f"~${metadata['est_llamaparse_cost_usd']} LlamaParse"
        )

        return ParsedDocument(
            markdown=full_markdown,
            total_pages=total_pages,
            tier_used=ParseTier.BALANCED,
            metadata=metadata,
        )

    async def _llamaparse(
        self, pdf_path: Path, pages: list[int], cache_prefix: str | None
    ) -> LlamaParseResult:
        """LlamaParse with per-ingestion S3 caching so BullMQ retries don't pay twice."""
        if not cache_prefix or not pages:
            return await llamaparse_service.parse_pages(pdf_path, pages)

        tag = f"{llamaparse_service.tier}-{llamaparse_service.version}"

        def _key(i: int) -> str:
            return f"{cache_prefix.rstrip('/')}/llamaparse/{tag}/page_{i + 1}.md"

        async def _read(i: int) -> tuple[int, str | None]:
            try:
                data = await asyncio.to_thread(storage_service.download_bytes, _key(i))
            except Exception as e:
                logger.warning(f"[BalancedTier] LlamaParse cache read failed for page {i + 1}: {e}")
                return i, None
            return i, data.decode("utf-8") if data is not None else None

        cached = {
            i: t for i, t in await asyncio.gather(*(_read(i) for i in pages)) if t is not None
        }
        result = await llamaparse_service.parse_pages(
            pdf_path, [i for i in pages if i not in cached]
        )

        async def _write(i: int, text: str) -> None:
            try:
                await asyncio.to_thread(
                    storage_service.upload_bytes,
                    text.encode("utf-8"),
                    _key(i),
                    "text/markdown; charset=utf-8",
                )
            except Exception as e:
                logger.warning(
                    f"[BalancedTier] LlamaParse cache write failed for page {i + 1}: {e}"
                )

        await asyncio.gather(*(_write(i, t) for i, t in result.pages.items()))
        if cached:
            logger.info(f"[BalancedTier] LlamaParse cache hit for {len(cached)} pages")
        result.pages.update(cached)
        result.cached = sorted(cached)
        return result

    async def _describe_figures(
        self, images: list[FigureImage], cache_prefix: str | None, model: str
    ) -> tuple[dict[str, FigureDescription], int]:
        """Batched figure descriptions with per-ingestion S3 caching."""
        if not images:
            return {}, 0

        async def _call(batch: list[FigureImage]) -> dict[str, FigureDescription]:
            return await vlm_service.describe_figures(batch, model=model) if batch else {}

        if not cache_prefix:
            return await _call(images), 0

        def _key(img: FigureImage) -> str:
            ident = "|".join([img.content_hash, img.caption or "", media_resolution_for(img)])
            digest = hashlib.sha256(ident.encode()).hexdigest()[:32]
            return (
                f"{cache_prefix.rstrip('/')}/figures/{model}-{FIGURE_PROMPT_VERSION}/{digest}.json"
            )

        async def _read(img: FigureImage) -> tuple[str, FigureDescription | None]:
            try:
                data = await asyncio.to_thread(storage_service.download_bytes, _key(img))
                if data is None:
                    return img.id, None
                return img.id, FigureDescription.model_validate_json(data).model_copy(
                    update={"id": img.id}
                )
            except Exception as e:
                logger.warning(f"[BalancedTier] Figure cache read failed for {img.id}: {e}")
                return img.id, None

        cached = {cid: d for cid, d in await asyncio.gather(*(_read(img) for img in images)) if d}
        fresh = await _call([img for img in images if img.id not in cached])

        async def _write(img: FigureImage) -> None:
            try:
                await asyncio.to_thread(
                    storage_service.upload_bytes,
                    fresh[img.id].model_dump_json().encode("utf-8"),
                    _key(img),
                    "application/json",
                )
            except Exception as e:
                logger.warning(f"[BalancedTier] Figure cache write failed for {img.id}: {e}")

        await asyncio.gather(*(_write(img) for img in images if img.id in fresh))
        return {**cached, **fresh}, len(cached)

    async def _full_page_vlm(
        self, doc: pymupdf.Document, pages: list[int], scans_dir: Path, model: str
    ) -> dict[int, str]:
        """Fallback: render each page and transcribe it with the VLM."""

        async def _one(i: int) -> tuple[int, str]:
            pix = await asyncio.to_thread(doc[i].get_pixmap, matrix=pymupdf.Matrix(2.5, 2.5))
            scan = scans_dir / f"page_{i + 1}.png"
            await asyncio.to_thread(pix.save, str(scan))
            return i, await vlm_service.process_image(scan, model=model)

        results = await asyncio.gather(*(_one(i) for i in pages)) if pages else []
        return {i: t.strip() for i, t in results if t.strip()}
