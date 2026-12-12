from typing import Any

from pydantic import AliasChoices, Field
from pydantic_settings import BaseSettings, SettingsConfigDict


def _renamed(default: Any, name: str, old_name: str) -> Any:
    """A setting that is still read from its deprecated env name; the new name wins."""
    return Field(default=default, validation_alias=AliasChoices(name, old_name))


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=(".env", "../../.env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # Redis / Valkey
    REDIS_URL: str = "redis://localhost:6379"

    # Database
    DATABASE_URL: str = "postgres://whimsync:whimsync_dev_pass@localhost:5432/whimsync"

    # MinIO Storage
    MINIO_ENDPOINT: str = "localhost"
    MINIO_PORT: int = 9000
    MINIO_ACCESS_KEY: str = "whimsync"
    MINIO_SECRET_KEY: str = "whimsync_dev_pass"
    MINIO_BUCKET: str = "whimsync-cold"
    MINIO_USE_SSL: bool = False
    MINIO_REGION: str = "us-east-1"

    @property
    def minio_url(self) -> str:
        if self.MINIO_ENDPOINT.startswith("http://") or self.MINIO_ENDPOINT.startswith("https://"):
            return self.MINIO_ENDPOINT
        scheme = "https" if self.MINIO_USE_SSL else "http"
        return f"{scheme}://{self.MINIO_ENDPOINT}:{self.MINIO_PORT}"

    # VLM. GEMINI_API_KEY is the provider credential (shared with apps/worker);
    # VLM_* settings are provider-independent.
    GEMINI_API_KEY: str | None = None
    # Vision model used by the Max tier for full-page transcription.
    VLM_MAX_MODEL: str = _renamed("gemini-3.5-flash", "VLM_MAX_MODEL", "GEMINI_MODEL")
    # Cheaper vision model used by the Balanced tier for batched write_images
    # enrichment and full-page fallback when LlamaParse fails or is opted out.
    VLM_BALANCED_MODEL: str = "gemini-3.1-flash-lite"
    VLM_CONCURRENCY: int = 3
    # Max VLM requests started per minute across this process (0 = unlimited).
    # Free-tier Gemini keys are capped at ~15 RPM per model.
    VLM_RPM: float = 0
    VLM_DELAY_SECONDS: float = 0.5
    VLM_MAX_RETRIES: int = 3

    # Batched figure descriptions: images per Gemini request, bounded by an
    # image-token budget. Gemini 3 bills images by media resolution, not size:
    # low 280, medium 560, high 1120, ultra_high 2240 tokens per image.
    VLM_BATCH_MAX_IMAGES: int = _renamed(8, "VLM_BATCH_MAX_IMAGES", "VLM_BATCH_MAX_CROPS")
    VLM_BATCH_TOKEN_BUDGET: int = 9000
    # Media resolution per image detail level: photos read fine at medium; images
    # from pages with only vector graphics (diagrams, charts) carry small text.
    VLM_MEDIA_RESOLUTION_STANDARD: str = _renamed(
        "medium", "VLM_MEDIA_RESOLUTION_STANDARD", "VLM_MEDIA_RESOLUTION_RASTER"
    )
    VLM_MEDIA_RESOLUTION_HIGH: str = _renamed(
        "high", "VLM_MEDIA_RESOLUTION_HIGH", "VLM_MEDIA_RESOLUTION_VECTOR"
    )

    # LlamaParse (REST API v2). Unset key = lane disabled, routed pages fall back
    # to full-page VLM.
    LLAMA_CLOUD_API_KEY: str | None = None
    LLAMAPARSE_BASE_URL: str = "https://api.cloud.llamaindex.ai"
    LLAMAPARSE_TIER: str = "cost_effective"
    LLAMAPARSE_VERSION: str = "latest"
    LLAMAPARSE_CONCURRENCY: int = 4  # stay under the plan's concurrent-job cap
    LLAMAPARSE_CHUNK_PAGES: int = 20  # routed pages per job
    LLAMAPARSE_MAX_RETRIES: int = 3  # per HTTP call, on 429 / 5xx / network errors
    LLAMAPARSE_POLL_SECONDS: float = 2.0
    LLAMAPARSE_JOB_TIMEOUT_SECONDS: float = 600.0
    LLAMAPARSE_COST_PER_PAGE: float = 0.0045  # USD, for usage logs only
    # Comma-separated "<org_id>" or "<org_id>/<workspace_id>" entries whose
    # documents must never be sent to LlamaParse.
    LLAMAPARSE_DISABLED_SCOPES: str = ""

    # Balanced tier router & cost guards (0 = unlimited): pages past the cap
    # that would go to a paid text engine are extracted digitally instead, and
    # images past PARSE_MAX_IMAGES are not described. Both are flagged in metadata.
    PARSE_MAX_PAID_PAGES: int = 0
    PARSE_MAX_IMAGES: int = _renamed(0, "PARSE_MAX_IMAGES", "PARSE_MAX_CROPS")

    # Optional JSON overrides of the reason policy, merged over the defaults, e.g.
    # {"vector-table": {"text_engine": "llamaparse"}} or {"vector-table": "llamaparse"}.
    # Engine values: "none" | "pymupdf" | "llamaparse".
    PARSE_ROUTE_POLICY: str | None = None

    # Filtering, deduplication & compression for images written by pymupdf4llm
    # on PyMuPDF-routed pages before batched VLM description.
    IMAGE_MIN_SIDE_PX: int = 60  # drop icons/rules shorter than this on either side
    IMAGE_MIN_AREA_PX: int = 3600  # drop images smaller than this pixel area
    IMAGE_MAX_ASPECT: float = 10.0  # thinner than this (long:short) is a divider/rule
    IMAGE_FURNITURE_PAGE_RATIO: float = 0.30  # same image on >30% of pages is furniture
    IMAGE_FURNITURE_MIN_PAGES: int = 3  # ...once seen on at least this many pages
    IMAGE_MAX_EDGE_PX: int = 1536
    IMAGE_JPEG_QUALITY: int = 85
    IMAGE_MAX_BYTES: int = 1_000_000

    # Office Conversion
    LIBREOFFICE_PATH: str = "soffice"

    # Queue Names
    DOCUMENT_PARSING_QUEUE: str = "document-parsing"
    CHUNKING_QUEUE: str = "chunking"


settings = Settings()
