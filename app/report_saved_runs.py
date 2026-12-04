"""Render completed experiment exports without connecting to a running service."""

import argparse
import json
from datetime import datetime
from pathlib import Path
from typing import Annotated, Literal

from pydantic import BaseModel, Field, TypeAdapter, ValidationError, field_validator, model_validator

from .experiment_report import completed_run_report, utc_timestamp


class SavedEvent(BaseModel):
    sequence: Annotated[int, Field(gt=0)]
    type: str
    detail: str
    occurred_at: datetime

    normalize_timestamp = field_validator("occurred_at")(utc_timestamp)


class SavedRun(BaseModel):
    id: Annotated[int, Field(gt=0)]
    project_id: Annotated[int, Field(gt=0)]
    authorization_mode: Literal["connection-only", "continuous"]
    cutoff_seconds: Annotated[int, Field(ge=1, le=60)]
    status: Literal["succeeded", "failed"]
    result: Literal["pass", "fail", "inconclusive"] | None = None
    attempt_count: Annotated[int, Field(ge=0)]
    started_at: datetime | None
    completed_at: datetime
    events: list[SavedEvent]

    normalize_timestamps = field_validator("started_at", "completed_at")(utc_timestamp)

    @model_validator(mode="after")
    def check_event_order(self):
        sequences = [event.sequence for event in self.events]
        if sequences != sorted(set(sequences)):
            raise ValueError("Event sequence numbers must be unique and ordered")
        if self.started_at is not None and self.started_at > self.completed_at:
            raise ValueError("The run must start before or at completion")
        if any(event.occurred_at > self.completed_at for event in self.events):
            raise ValueError("An event cannot occur after its run completed")
        return self


def json_default(value):
    if isinstance(value, datetime):
        return value.isoformat()
    raise TypeError(f"Cannot serialize {type(value).__name__}")


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("export", type=Path, help="JSON export of one or more completed runs")
    args = parser.parse_args(argv)

    try:
        data = args.export.read_bytes()
        saved_runs = TypeAdapter(SavedRun | list[SavedRun]).validate_json(data)
    except (OSError, ValidationError) as exc:
        if isinstance(exc, ValidationError):
            parser.error(exc.json(include_input=False, include_url=False))
        parser.error(str(exc))

    if isinstance(saved_runs, SavedRun):
        saved_runs = [saved_runs]
    if not saved_runs:
        parser.error("The export contains no completed runs")

    output = []
    for saved_run in saved_runs:
        run = saved_run.model_dump()
        report = completed_run_report(run)
        run.pop("events")
        run["report"] = report
        output.append(run)
    print(json.dumps(output, indent=2, default=json_default))


if __name__ == "__main__":
    main()
