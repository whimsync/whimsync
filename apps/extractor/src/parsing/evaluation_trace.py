"""
Evaluation-only instrumentation for the parsing strategies.

`TraceRecorder` observes one `ParsingEngine.parse` run without changing production
code. Inside its `with` block it wraps the functions the strategies already call:

- `analyze_page_complexity`: the classifier facts that drive routing;
- `inject_links_inline`: always the last per-page step, so its result is the page's
  final Markdown (after VLM replacement and link injection);
- `vlm_service.process_image` and the Gemini client's `generate_content`: one record
  per VLM request with its page, attempts, tokens and timing;
- `vlm_service._describe_batch` (router v2): one record per batched figure request,
  with the image ids and pages it covered;
- `llamaparse_service.parse_pages` (router v2): which pages LlamaParse returned.

Everything is restored on exit. Only `src.eval_cli` uses this module; the production
parser consumer never imports it.
"""

import contextvars
import hashlib
import re
import sys
import time
from pathlib import Path
from typing import Any

import pymupdf4llm

from ..services.llamaparse_service import llamaparse_service
from ..services.vlm_prompts import FIGURE_BATCH_PROMPT, FULL_PAGE_SCAN_PROMPT
from ..services.vlm_service import vlm_service

STRATEGIES_PACKAGE = "src.parsing.strategies"

# Full-page renders are saved as `page_<n>.png` (1-based) by the strategies.
_PAGE_SCAN_RE = re.compile(r"page_(\d+)\.png$")

_PROMPTS = {
    "full_page_scan": FULL_PAGE_SCAN_PROMPT,
    "figures": FIGURE_BATCH_PROMPT,
}

_current_call: contextvars.ContextVar[dict | None] = contextvars.ContextVar(
    "eval_vlm_call", default=None
)


def prompt_versions() -> dict[str, str]:
    """Short content hash of each VLM prompt, so prompt edits are traceable."""
    return {kind: hashlib.sha256(text.encode()).hexdigest()[:12] for kind, text in _PROMPTS.items()}


def render_scales() -> dict[str, float]:
    """Full-page render scale per strategy, read from the strategy source."""
    scales = {}
    for name, module in _strategy_modules().items():
        path = getattr(module, "__file__", None)
        if not path:
            continue
        m = re.search(r"Matrix\(\s*([\d.]+)", Path(path).read_text())
        if m:
            scales[name.rsplit(".", 1)[-1]] = float(m.group(1))
    return scales


def _strategy_modules() -> dict[str, Any]:
    return {
        name: module
        for name, module in list(sys.modules.items())
        if name.startswith(STRATEGIES_PACKAGE + ".") and module is not None
    }


def _finish_reason(response: Any) -> str | None:
    candidates = getattr(response, "candidates", None) or []
    reason = getattr(candidates[0], "finish_reason", None) if candidates else None
    return getattr(reason, "name", None) or (str(reason) if reason is not None else None)


def _usage(response: Any) -> tuple[int | None, int | None]:
    meta = getattr(response, "usage_metadata", None)
    if meta is None:
        return None, None
    return getattr(meta, "prompt_token_count", None), getattr(meta, "candidates_token_count", None)


class TraceRecorder:
    """Context manager recording page complexity, routing, final page Markdown and VLM calls."""

    def __init__(self) -> None:
        self.complexities: dict[int, dict] = {}
        self.page_markdown: dict[int, str] = {}
        self._inject_input: dict[int, str] = {}
        self._full_page_results: dict[int, str] = {}
        self.llamaparse_pages: set[int] = set()
        self.vlm_calls: list[dict] = []
        self.native_extraction_ms = 0.0
        self._restore: list[tuple[Any, str, Any]] = []

    # ---- patching -------------------------------------------------------------

    def _patch(self, owner: Any, attr: str, value: Any) -> None:
        self._restore.append((owner, attr, owner.__dict__.get(attr, _MISSING)))
        setattr(owner, attr, value)

    def __enter__(self) -> "TraceRecorder":
        for module in _strategy_modules().values():
            if hasattr(module, "analyze_page_complexity"):
                self._patch(
                    module,
                    "analyze_page_complexity",
                    self._wrap_complexity(module.analyze_page_complexity),
                )
            if hasattr(module, "inject_links_inline"):
                self._patch(
                    module, "inject_links_inline", self._wrap_inject(module.inject_links_inline)
                )
        self._patch(pymupdf4llm, "to_markdown", self._wrap_native(pymupdf4llm.to_markdown))
        self._patch(
            vlm_service, "process_image", self._wrap_process_image(vlm_service.process_image)
        )
        self._patch(vlm_service, "_get_client", self._wrap_get_client(vlm_service._get_client))
        self._patch(
            vlm_service,
            "_describe_batch",
            self._wrap_describe_batch(vlm_service._describe_batch),
        )
        self._patch(
            llamaparse_service,
            "parse_pages",
            self._wrap_llamaparse(llamaparse_service.parse_pages),
        )
        return self

    def __exit__(self, *exc: object) -> None:
        for owner, attr, original in reversed(self._restore):
            if original is _MISSING:
                try:
                    delattr(owner, attr)
                except AttributeError:
                    pass
            else:
                setattr(owner, attr, original)
        self._restore.clear()

    def _wrap_complexity(self, original):
        def wrapped(page, *args, **kwargs):
            result = original(page, *args, **kwargs)
            self.complexities[result.page_number] = result.model_dump()
            return result

        return wrapped

    def _wrap_inject(self, original):
        def wrapped(page, md_text: str, *args, **kwargs):
            index = page.number
            result = original(page, md_text, *args, **kwargs)
            self._inject_input[index] = md_text
            self.page_markdown[index] = result
            return result

        return wrapped

    def _wrap_native(self, original):
        def wrapped(*args, **kwargs):
            start = time.perf_counter()
            try:
                return original(*args, **kwargs)
            finally:
                self.native_extraction_ms += (time.perf_counter() - start) * 1000

        return wrapped

    def _wrap_process_image(self, original):
        async def wrapped(image_path, *args, **kwargs):
            name = Path(image_path).name
            match = _PAGE_SCAN_RE.search(name)
            call: dict[str, Any] = {
                "page_number": int(match.group(1)) if match else None,
                "kind": "full_page",
                "image": name,
                "model": kwargs.get("model") or vlm_service.model,
                "prompt_version": prompt_versions()["full_page_scan"],
                "attempts": 0,
                "retries": 0,
                "input_tokens": None,
                "output_tokens": None,
                "api_ms": 0.0,
                "duration_ms": None,
                "ok": False,
                "chars": 0,
                "finish_reason": None,
                "errors": [],
            }
            self.vlm_calls.append(call)
            token = _current_call.set(call)
            start = time.perf_counter()
            try:
                result = await original(image_path, *args, **kwargs)
            finally:
                _current_call.reset(token)
                call["duration_ms"] = round((time.perf_counter() - start) * 1000, 1)
                call["api_ms"] = round(call["api_ms"], 1)
                call["retries"] = max(0, call["attempts"] - 1)
            call["ok"] = bool(result and result.strip())
            call["chars"] = len(result or "")
            if call["page_number"] is not None:
                self._full_page_results[call["page_number"] - 1] = (result or "").strip()
            return result

        return wrapped

    def _wrap_describe_batch(self, original):
        async def wrapped(batch, *args, **kwargs):
            call: dict[str, Any] = {
                "page_number": None,
                "pages": sorted({c.page_number + 1 for c in batch}),
                "image_ids": [c.id for c in batch],
                "kind": "figures",
                "image": None,
                "model": kwargs.get("model") or vlm_service.model,
                "prompt_version": prompt_versions()["figures"],
                "attempts": 0,
                "retries": 0,
                "input_tokens": None,
                "output_tokens": None,
                "api_ms": 0.0,
                "duration_ms": None,
                "ok": False,
                "chars": 0,
                "figures": 0,
                "finish_reason": None,
                "errors": [],
            }
            self.vlm_calls.append(call)
            token = _current_call.set(call)
            start = time.perf_counter()
            try:
                result = await original(batch, *args, **kwargs)
            finally:
                _current_call.reset(token)
                call["duration_ms"] = round((time.perf_counter() - start) * 1000, 1)
                call["api_ms"] = round(call["api_ms"], 1)
                call["retries"] = max(0, call["attempts"] - 1)
            call["ok"] = bool(result)
            call["figures"] = len(result)
            call["chars"] = sum(len(d.description) for d in result.values())
            return result

        return wrapped

    def _wrap_llamaparse(self, original):
        async def wrapped(pdf_path, pages, *args, **kwargs):
            result = await original(pdf_path, pages, *args, **kwargs)
            self.llamaparse_pages.update(result.pages)
            return result

        return wrapped

    def _wrap_get_client(self, original):
        def wrapped(*args, **kwargs):
            client = original(*args, **kwargs)
            models = client.models
            if not getattr(models, "_eval_traced", False):
                generate = models.generate_content

                def traced_generate(*g_args, **g_kwargs):
                    call = _current_call.get()
                    start = time.perf_counter()
                    try:
                        response = generate(*g_args, **g_kwargs)
                    except Exception as e:
                        if call is not None:
                            call["attempts"] += 1
                            call["api_ms"] += (time.perf_counter() - start) * 1000
                            call["errors"].append(str(e)[:300])
                        raise
                    if call is not None:
                        call["attempts"] += 1
                        call["api_ms"] += (time.perf_counter() - start) * 1000
                        tokens_in, tokens_out = _usage(response)
                        if tokens_in is not None:
                            call["input_tokens"] = (call["input_tokens"] or 0) + tokens_in
                        if tokens_out is not None:
                            call["output_tokens"] = (call["output_tokens"] or 0) + tokens_out
                        call["finish_reason"] = _finish_reason(response)
                    return response

                models.generate_content = traced_generate
                models._eval_traced = True
            return client

        return wrapped

    # ---- results --------------------------------------------------------------

    def route(self, index: int) -> str:
        if index not in self.page_markdown:
            return "empty"
        if self.complexities.get(index, {}).get("is_empty"):
            return "empty"
        # Router v2 appends figure blocks after the page text, so match the start.
        page_input = self._inject_input.get(index, "").strip()
        vlm_md = self._full_page_results.get(index)
        if vlm_md and page_input.startswith(vlm_md):
            return "vlm"
        if index in self.llamaparse_pages:
            return "llamaparse"
        return "native"

    def pages(self, total_pages: int) -> list[dict]:
        pages = []
        for index in range(total_pages):
            route = self.route(index)
            calls = [c for c in self.vlm_calls if c["page_number"] == index + 1]
            complexity = self.complexities.get(index)
            pages.append(
                {
                    "page_number": index + 1,
                    "complexity": (
                        {
                            "needs_ocr": complexity["needs_ocr"],
                            "reasons": complexity["reasons"],
                            "is_empty": complexity["is_empty"],
                            "text_coverage": complexity["text_coverage"],
                            "image_coverage": complexity["image_coverage"],
                            "raster_coverage": complexity["raster_coverage"],
                            "vg_coverage": complexity["vg_coverage"],
                            "text_length": complexity["text_length"],
                        }
                        if complexity
                        else None
                    ),
                    "route": route,
                    "parser": {
                        "vlm": "gemini",
                        "native": "pymupdf4llm",
                        "llamaparse": "llamaparse",
                    }.get(route),
                    "vlm_failed": any(c["kind"] == "full_page" and not c["ok"] for c in calls),
                    # Router v2: figure images of this page sent in batched requests.
                    "figures_sent": sum(
                        image_id.startswith(f"p{index + 1}_")
                        for c in self.vlm_calls
                        if c["kind"] == "figures"
                        for image_id in c["image_ids"]
                    ),
                    # VLM time for this page; native pages are extracted in one
                    # document-wide pass (see `native_extraction_ms`).
                    "duration_ms": round(sum(c["api_ms"] for c in calls), 1) if calls else None,
                    "markdown_chars": len(self.page_markdown.get(index, "")),
                }
            )
        return pages

    def trace(self, total_pages: int) -> dict:
        return {
            "pages": self.pages(total_pages),
            "vlm_calls": self.vlm_calls,
            "native_extraction_ms": round(self.native_extraction_ms, 1),
        }


_MISSING = object()
