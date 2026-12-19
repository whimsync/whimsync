"""The Pydantic job models and queue settings must match packages/core/src/queue."""

import re
from pathlib import Path

import pytest

from src.config import Settings
from src.schemas.queue_jobs import (
    PIPELINE_JOB_OPTIONS,
    ChunkingJobData,
    DocumentParsingJobData,
    IngestionJobScope,
)

CORE_QUEUE = Path(__file__).parents[3] / "packages/core/src/queue"
JOBS_TS = (CORE_QUEUE / "jobs.ts").read_text()
CONSTANTS_TS = (CORE_QUEUE / "constants.ts").read_text()


def _ts_interface(name: str) -> dict[str, bool]:
    """Field name -> required, including the fields of the extended interface."""
    match = re.search(rf"interface {name}(?: extends (\w+))? \{{(.*?)\n\}}", JOBS_TS, re.DOTALL)
    assert match, f"{name} not found in jobs.ts"
    parent, body = match.groups()
    fields = _ts_interface(parent) if parent else {}
    for field, optional in re.findall(r"^  (\w+)(\??):", body, re.MULTILINE):
        fields[field] = not optional
    return fields


def _aliases(model) -> dict[str, bool]:
    return {f.alias: f.is_required() for f in model.model_fields.values()}


@pytest.mark.parametrize("model", [IngestionJobScope, DocumentParsingJobData])
def test_consumed_jobs_have_the_same_fields_and_optionality(model):
    assert _aliases(model) == _ts_interface(model.__name__)


def test_produced_chunking_jobs_satisfy_the_typescript_contract():
    contract = _ts_interface("ChunkingJobData")
    produced = _aliases(ChunkingJobData)

    # Set by the API only; the extractor never sends them
    api_only = {"preChunked", "cachedIngestionId", "upgradeToMemory"}
    assert set(produced) == set(contract) - api_only

    job = ChunkingJobData(org_id="o", workspace_id="w", source_id="s", ingestion_id="i")
    sent = job.model_dump(by_alias=True, exclude_none=True)
    assert {field for field, required in contract.items() if required} <= set(sent)


def test_job_options_match():
    block = re.search(r"PIPELINE_JOB_OPTIONS = (\{.*?\n\});", CONSTANTS_TS, re.DOTALL)
    assert block, "PIPELINE_JOB_OPTIONS not found in constants.ts"
    compact = re.sub(r"[\s\"']|,(?=\s*\})", "", block.group(1))
    expected = re.sub(r"[\s\"']", "", str(PIPELINE_JOB_OPTIONS))
    assert compact == expected


def test_queue_names_match():
    names = dict(re.findall(r'export const (\w+_QUEUE) = "([^"]+)"', CONSTANTS_TS))
    for setting in ("DOCUMENT_PARSING_QUEUE", "CHUNKING_QUEUE"):
        assert Settings.model_fields[setting].default == names[setting]
