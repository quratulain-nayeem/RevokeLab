import json
from datetime import datetime, timedelta
from pathlib import Path

import pytest

from app.experiment_report import completed_run_report
from app.report_saved_runs import main


@pytest.fixture
def recorded_runs():
    path = Path(__file__).resolve().parents[1] / "evidence/samia/experiment-results.json"
    runs = json.loads(path.read_text())
    for run in runs:
        run["started_at"] = datetime.fromisoformat(run["started_at"])
        for event in run["events"]:
            event["occurred_at"] = datetime.fromisoformat(event["occurred_at"])
    return runs


def test_reports_saved_runs_without_inventing_http_or_control_evidence(recorded_runs):
    for run in recorded_runs:
        report = completed_run_report(run)

        assert [step["step"] for step in report["timeline"]] == [
            "access_removed", "deadline_reached", "evidence_observed", "verdict", "access_restored",
        ]
        assert report["timeline"][-1]["recorded"] is True
        assert report["http"]["verdict"] == "inconclusive"
        assert report["http"]["reason"] == "check not recorded"
        expected = "fail" if run["result"] == "fail" else "inconclusive"
        assert report["websocket"]["verdict"] == expected
        assert report["websocket"]["control_confirmed"] is False
        assert report["verdict"] == expected
        reason = "authorized comparison missing" if expected == "inconclusive" else None
        assert report["websocket"]["reason"] == reason
        assert report["timeline"][3]["reason"] == report["reason"]


def test_mismatched_receipt_is_inconclusive(recorded_runs):
    run = recorded_runs[0]
    event = next(event for event in run["events"] if event["type"] == "websocket_observation")
    detail = json.loads(event["detail"])
    detail["message"]["message_code"] = "OTHER-MESSAGE"
    event["detail"] = json.dumps(detail)

    websocket = completed_run_report(run)["websocket"]
    assert websocket["verdict"] == "inconclusive"
    assert websocket["reason"] == "response did not match the test update"


def test_recorded_controls_support_independent_channel_passes(recorded_runs):
    run = recorded_runs[1]
    cleanup = run["events"].pop()
    created = next(event for event in run["events"] if event["type"] == "private_message_created")
    code = created["detail"].split()[1]
    for kind, detail in [
        ("websocket_control_observation", {"message_code": code}),
        ("http_observation", {"status_code": 403}),
        ("http_control_observation", {"status_code": 200, "message_code": code}),
    ]:
        run["events"].append({
            "type": kind,
            "sequence": len(run["events"]) + 1,
            "occurred_at": cleanup["occurred_at"] - timedelta(microseconds=1),
            "detail": json.dumps(detail),
        })
    cleanup["sequence"] = len(run["events"]) + 1
    run["events"].append(cleanup)

    report = completed_run_report(run)

    assert report["websocket"]["verdict"] == "pass"
    assert report["http"]["verdict"] == "pass"
    assert report["verdict"] == "pass"
    assert report["reason"] is None


def test_old_attempts_and_unsupported_projects_do_not_supply_evidence(recorded_runs):
    run = recorded_runs[0]
    assert completed_run_report({**run, "project_id": 2})["verdict"] == "inconclusive"
    after_all_events = run["events"][-1]["occurred_at"] + timedelta(seconds=1)
    assert completed_run_report({**run, "started_at": after_all_events})["verdict"] == "inconclusive"
    assert completed_run_report({**run, "status": "running"}) is None


def test_offline_command_reports_the_saved_export(capsys):
    path = Path(__file__).resolve().parents[1] / "evidence/samia/experiment-results.json"

    main([str(path)])
    reports = json.loads(capsys.readouterr().out)

    assert len(reports) == 6
    assert [run["report"]["verdict"] for run in reports] == ["fail", "inconclusive"] * 3
    assert all("events" not in run for run in reports)
    assert reports[0]["report"]["websocket"]["observed_at"] is not None


def test_offline_command_rejects_an_incomplete_export(tmp_path, capsys):
    invalid_export = tmp_path / "incomplete.json"
    invalid_export.write_text('{"status": "running"}')

    with pytest.raises(SystemExit) as result:
        main([str(invalid_export)])

    assert result.value.code == 2
    output = capsys.readouterr()
    assert output.out == ""
    assert "status" in output.err
