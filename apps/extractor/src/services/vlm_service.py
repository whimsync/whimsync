from __future__ import annotations

import asyncio
import os
from collections.abc import Callable
from pathlib import Path
from typing import Any

from pydantic import TypeAdapter, ValidationError

from ..config import settings
from ..schemas.parsing import FigureDescription, FigureImage
from ..utils.logger import get_logger
from ..utils.rate_limiter import RequestRateLimiter
from . import gemini_transport
from .vlm_batching import batch_images
from .vlm_prompts import FIGURE_BATCH_PROMPT, FULL_PAGE_SCAN_PROMPT
from .vlm_retry import MAX_RETRY_WAIT_SECONDS, is_retryable, retry_delay

logger = get_logger("vlm_service")

_FIGURE_LIST = TypeAdapter(list[FigureDescription])


class VLMService:
    """
    Page transcription and figure descriptions, with concurrency control, rate
    limiting and retries. Callers choose the model per call; `model` is only the
    default for calls that don't.
    """

    def __init__(
        self,
        api_key: str | None = None,
        model: str | None = None,
        concurrency: int | None = None,
        delay_seconds: float | None = None,
        max_retries: int | None = None,
        rpm: float | None = None,
    ):
        self.api_key = api_key or settings.GEMINI_API_KEY or os.environ.get("GEMINI_API_KEY")
        self.model = model or settings.VLM_MAX_MODEL
        self.delay_seconds = (
            delay_seconds if delay_seconds is not None else settings.VLM_DELAY_SECONDS
        )
        self.max_retries = max_retries if max_retries is not None else settings.VLM_MAX_RETRIES
        self._semaphore = asyncio.Semaphore(concurrency or settings.VLM_CONCURRENCY)
        # Calls that ultimately failed and yielded empty Markdown (observable by callers/benchmarks).
        self.failed_calls = 0
        self.rate_limiter = RequestRateLimiter(rpm if rpm is not None else settings.VLM_RPM)
        self._client = None

    def _get_client(self):
        if self._client is None:
            if not self.api_key:
                raise ValueError("GEMINI_API_KEY is not configured. VLM processing is unavailable.")
            self._client = gemini_transport.create_client(self.api_key)
        return self._client

    def is_available(self) -> bool:
        return bool(self.api_key)

    async def process_image(self, image_path: Path, model: str | None = None) -> str:
        """Transcribe one rendered page to Markdown. Returns "" when the call fails."""
        if not self.is_available():
            logger.warning(
                "VLM is requested but GEMINI_API_KEY is not set. Skipping VLM extraction."
            )
            return ""

        target_model = model or self.model
        return await self._generate(
            image_path.name,
            lambda client: gemini_transport.transcribe_page(
                client, model=target_model, prompt=FULL_PAGE_SCAN_PROMPT, image_path=image_path
            ),
            model=target_model,
        )

    async def _generate(self, label: str, request: Callable[[Any], str], *, model: str) -> str:
        """
        Run `request(client)` in a worker thread under the concurrency semaphore
        and rate limiter, retrying rate limits and transient overload with
        backoff. Returns "" when the call ultimately fails.
        """
        async with self._semaphore:
            for attempt in range(self.max_retries + 1):
                try:
                    waited = await self.rate_limiter.acquire()
                    if waited > 0.05:
                        logger.info(f"VLM rate limiter delayed {label} by {waited:.1f}s")
                    logger.info(
                        f"Submitting {label} to Gemini VLM ({model}) [attempt {attempt + 1}]..."
                    )
                    result = await asyncio.to_thread(lambda: request(self._get_client()))
                    logger.info(f"Gemini VLM finished {label} ({len(result)} chars)")

                    # Smooth pacing delay between calls to avoid burst rate limits
                    if self.delay_seconds > 0:
                        await asyncio.sleep(self.delay_seconds)

                    return result

                except Exception as e:
                    retryable = is_retryable(str(e))
                    backoff = retry_delay(str(e), attempt) if retryable else 0.0
                    if retryable and backoff > MAX_RETRY_WAIT_SECONDS:
                        # A multi-minute retryDelay means the quota window (usually the
                        # daily one) is exhausted; waiting it out would stall the caller.
                        self.failed_calls += 1
                        logger.error(
                            f"Gemini quota exhausted for {label}: server asked to wait "
                            f"{backoff:.0f}s (> {MAX_RETRY_WAIT_SECONDS:.0f}s cap); giving up."
                        )
                        return ""
                    if retryable and attempt < self.max_retries:
                        logger.warning(
                            f"Gemini VLM transient error on {label}. "
                            f"Backing off for {backoff:.1f}s before retry {attempt + 2}/{self.max_retries + 1}..."
                        )
                        await asyncio.sleep(backoff)
                    else:
                        self.failed_calls += 1
                        logger.error(
                            f"Failed to process {label} with VLM (attempt {attempt + 1}): {e}"
                        )
                        return ""
        return ""

    async def describe_figures(
        self, images: list[FigureImage], model: str | None = None
    ) -> dict[str, FigureDescription]:
        """
        Describe figure images in batches (several images per request, grouped by
        document, bounded by an image-token budget) with JSON structured output
        keyed by image id. Ids missing from a batch response are retried once as
        single-image requests; images that still fail are left out of the result.
        """
        if not images or not self.is_available():
            return {}

        target_model = model or self.model
        batches = batch_images(
            images, settings.VLM_BATCH_MAX_IMAGES, settings.VLM_BATCH_TOKEN_BUDGET
        )
        results: dict[str, FigureDescription] = {}
        for batch_result in await asyncio.gather(
            *(self._describe_batch(b, model=target_model) for b in batches)
        ):
            results.update(batch_result)

        # Images already sent alone are not worth retrying singly.
        sent_alone = {b[0].id for b in batches if len(b) == 1}
        missing = [img for img in images if img.id not in results]
        if missing and any(len(b) > 1 for b in batches):
            logger.warning(f"VLM batch missed {len(missing)} figures; retrying them one by one")
            retried = await asyncio.gather(
                *(
                    self._describe_batch([img], model=target_model)
                    for img in missing
                    if img.id not in sent_alone
                )
            )
            for r in retried:
                results.update(r)
        return results

    async def _describe_batch(
        self, batch: list[FigureImage], model: str
    ) -> dict[str, FigureDescription]:
        label = f"figures {','.join(img.id for img in batch)}"
        raw = await self._generate(
            label,
            lambda client: gemini_transport.describe_images(
                client, model=model, prompt=FIGURE_BATCH_PROMPT, images=batch
            ),
            model=model,
        )
        return self._parse_figures(raw, batch, label)

    @staticmethod
    def _parse_figures(
        raw: str, batch: list[FigureImage], label: str
    ) -> dict[str, FigureDescription]:
        if not raw:
            return {}
        try:
            parsed = _FIGURE_LIST.validate_json(raw)
        except ValidationError as e:
            logger.warning(f"VLM returned invalid figure JSON for {label}: {e}")
            return {}
        wanted = {img.id for img in batch}
        return {d.id: d for d in parsed if d.id in wanted}


vlm_service = VLMService()
