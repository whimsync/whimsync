import asyncio
from pathlib import Path

import pymupdf
import pymupdf4llm

from ...schemas.parsing import PageComplexity, ParsedDocument, ParseOptions, ParseTier
from ...services.vlm_service import vlm_service
from ...utils.logger import get_logger
from ..complexity import analyze_page_complexity
from ..link_injector import inject_links_inline
from .base import BaseParsingStrategy, format_page_signals, log_routing_summary, resolve_vlm_model

logger = get_logger("max_strategy")


class MaxParsingStrategy(BaseParsingStrategy):
    """
    Max Tier: Vision-dominant layout parsing. Dispatches all non-trivial pages to
    Gemini VLM. Purely digital text pages (no raster images, no garbling, no table
    grid, enough text) or completely empty pages bypass VLM.
    """

    async def parse(
        self,
        doc: pymupdf.Document,
        pdf_path: Path,
        work_dir: Path,
        options: ParseOptions | None = None,
    ) -> ParsedDocument:
        options = options or ParseOptions()
        vlm_model = resolve_vlm_model(ParseTier.MAX, options.vlm_model)
        total_pages = len(doc)
        logger.info(
            f"[MaxTier] Executing vision-first extraction for {pdf_path.name} ({total_pages} pages)"
        )

        can_use_vlm = vlm_service.is_available()
        if not can_use_vlm:
            logger.warning(
                "[MaxTier] VLM is unavailable (no API key). Falling back to digital extraction."
            )

        pages_to_vlm: list[int] = []
        complexities: list[PageComplexity] = []

        for i in range(total_pages):
            page = doc[i]
            c = analyze_page_complexity(page, page_number=i)
            complexities.append(c)

            signals = format_page_signals(c)
            # Bypass criteria:
            # 1. Completely blank page
            if c.is_empty:
                logger.info(f"[MaxTier] Page {i + 1} -> EMPTY (skip) ({signals})")
                continue

            # 2. Purely digital text: no raster images, no garbling, no table grid,
            #    no vector chart/diagram, no textless visual page, and a real text
            #    layer. Benign vector decorations (underlines, borders, highlight
            #    boxes) do NOT force a VLM call anymore.
            is_pure_digital = (
                c.raster_coverage == 0
                and not c.is_garbled
                and "vector-table" not in c.reasons
                and "vector-graphic" not in c.reasons
                and "no-text" not in c.reasons
                and "sparse-vector" not in c.reasons
                and "sparse-raster" not in c.reasons
                and c.text_length > 50
                and c.text_coverage > 0.10
            )

            if is_pure_digital:
                logger.info(f"[MaxTier] Page {i + 1} -> DIGITAL ({signals})")
            elif not can_use_vlm:
                logger.info(f"[MaxTier] Page {i + 1} -> DIGITAL (VLM unavailable) ({signals})")
            else:
                pages_to_vlm.append(i)
                logger.info(f"[MaxTier] Page {i + 1} -> VLM ({signals})")

        # Scoped digital extraction: only pages that bypass VLM (and are not
        # blank) are converted, so pages replaced by VLM output are never
        # processed digitally in parallel.
        def _extract_pages(page_numbers: list[int]) -> dict[int, str]:
            if not page_numbers:
                return {}
            chunks = pymupdf4llm.to_markdown(
                str(pdf_path),
                page_chunks=True,
                pages=page_numbers,
                write_images=False,
                margins=(0, 50, 0, 50),
            )
            out: dict[int, str] = {}
            if len(chunks) == len(page_numbers):
                for page_idx, chunk in zip(page_numbers, chunks):
                    out[page_idx] = chunk.get("text", "")
            else:
                for chunk in chunks:
                    meta = chunk.get("metadata", {}) or {}
                    page_no = meta.get("page")
                    if page_no is None:
                        continue
                    out[int(page_no) - 1] = chunk.get("text", "")
            return out

        vlm_page_set = set(pages_to_vlm)
        digital_page_numbers = [
            i for i in range(total_pages) if i not in vlm_page_set and not complexities[i].is_empty
        ]
        digital_text = await asyncio.to_thread(_extract_pages, digital_page_numbers)

        # Asynchronously process VLM pages in parallel
        scans_dir = work_dir / "max_scans"
        scans_dir.mkdir(parents=True, exist_ok=True)

        async def _process_vlm_page(page_idx: int) -> tuple[int, str]:
            page = doc[page_idx]
            pix = await asyncio.to_thread(page.get_pixmap, matrix=pymupdf.Matrix(2.5, 2.5))
            scan_img = scans_dir / f"page_{page_idx + 1}.png"
            await asyncio.to_thread(pix.save, str(scan_img))

            md_text = await vlm_service.process_image(scan_img, model=vlm_model)
            return page_idx, md_text

        vlm_tasks = [_process_vlm_page(idx) for idx in pages_to_vlm]
        vlm_results = dict(await asyncio.gather(*vlm_tasks)) if vlm_tasks else {}

        # Lazy fallback: pages whose VLM call failed are digitally extracted on
        # demand, scoped to just those pages.
        failed_vlm_pages = [i for i in pages_to_vlm if not vlm_results.get(i, "").strip()]
        failed_vlm_set = set(failed_vlm_pages)
        if failed_vlm_pages:
            logger.warning(
                f"[MaxTier] VLM failed for pages {[i + 1 for i in failed_vlm_pages]} - "
                "falling back to scoped digital extraction"
            )
            fallback_text = await asyncio.to_thread(_extract_pages, failed_vlm_pages)
            digital_text.update(fallback_text)

        # Assemble pages
        assembled_pages: list[str] = []
        final_routes: dict[int, str] = {}
        for i in range(total_pages):
            if complexities[i].is_empty:
                final_routes[i] = "empty (skipped)"
            if i in vlm_results and vlm_results[i].strip():
                final_routes[i] = "vlm"
                page_md = vlm_results[i].strip()
                final_page_md = inject_links_inline(doc[i], page_md)
                assembled_pages.append(final_page_md)
            else:
                if not complexities[i].is_empty:
                    final_routes[i] = "digital (vlm-fallback)" if i in failed_vlm_set else "digital"
                digital_page_text = digital_text.get(i, "")
                final_page_md = inject_links_inline(doc[i], digital_page_text)
                assembled_pages.append(final_page_md.strip())

        log_routing_summary(logger, "MaxTier", complexities, final_routes)
        full_markdown = "\n\n".join(part for part in assembled_pages if part)
        logger.info(
            f"[MaxTier] Completed {pdf_path.name}: {len(full_markdown)} chars "
            f"({len(pages_to_vlm)} VLM pages, {total_pages - len(pages_to_vlm)} digital pages)"
        )

        return ParsedDocument(
            markdown=full_markdown,
            total_pages=total_pages,
            tier_used=ParseTier.MAX,
            metadata={
                "strategy": "vision_dominant_max",
                "vlm_page_count": len(pages_to_vlm),
                "vlm_pages": pages_to_vlm,
            },
        )
