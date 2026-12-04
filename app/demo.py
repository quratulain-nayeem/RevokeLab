from functools import lru_cache
from pathlib import Path

from fastapi import APIRouter
from pydantic import TypeAdapter

from .experiment_report import completed_run_report
from .report_saved_runs import SavedRun


DEMO_DIRECTORY = Path(__file__).resolve().with_name("demo_frontend")
ARCHIVE = DEMO_DIRECTORY.parent.parent / "evidence" / "samia" / "experiment-results.json"
router = APIRouter(include_in_schema=False)


@router.get("/demo/evidence")
@lru_cache(maxsize=1)
def demo_evidence() -> list[dict]:
    runs = TypeAdapter(list[SavedRun]).validate_json(ARCHIVE.read_bytes())
    summaries = []
    for saved in runs:
        report = completed_run_report(saved.model_dump())
        summaries.append({
            "id": saved.id,
            "authorization_mode": saved.authorization_mode,
            "cutoff_seconds": saved.cutoff_seconds,
            "status": saved.status,
            "attempt_count": saved.attempt_count,
            "completed_at": saved.completed_at,
            "report": report,
        })
    return summaries
