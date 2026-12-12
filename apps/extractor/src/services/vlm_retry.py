"""Which VLM errors are worth retrying, and how long to wait before doing so."""

import random
import re

# Longest backoff worth waiting for. Per-minute limits ask for <60s; anything longer
# indicates an exhausted daily quota, which no retry will fix in a useful timeframe.
MAX_RETRY_WAIT_SECONDS = 120.0

_RETRY_DELAY_RE = re.compile(r"retry(?:Delay|_delay)['\"]?\s*[:=]\s*['\"]?(\d+(?:\.\d+)?)s", re.I)


def retry_delay(error_text: str, attempt: int) -> float:
    """
    Backoff for a rate-limited call: honours the server's `retryDelay` hint when
    present, otherwise exponential (1.5s, 3s, 6s, ...), plus up to 25% jitter so
    concurrent callers don't retry in lockstep.
    """
    base = (2**attempt) * 1.5
    match = _RETRY_DELAY_RE.search(error_text)
    if match:
        base = max(base, float(match.group(1)))
    return base * (1 + random.uniform(0, 0.25))


# Rate limits and transient overload are worth retrying; anything else (bad key,
# unknown model, invalid request) will not succeed on retry.
_RETRYABLE_MARKERS = (
    "429",
    "resource_exhausted",
    "rate limit",
    "503",
    "unavailable",
    "overloaded",
)


def is_retryable(error_text: str) -> bool:
    text = error_text.lower()
    return any(marker in text for marker in _RETRYABLE_MARKERS)
