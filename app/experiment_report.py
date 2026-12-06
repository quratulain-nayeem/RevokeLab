import json
import re
from datetime import datetime, timedelta, timezone


DEMO_PROJECT_ID = 1
FINISHED_STATUSES = {"succeeded", "failed"}


def utc_timestamp(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def observation(event: dict | None) -> dict:
    if event is None:
        return {}
    try:
        detail = json.loads(event["detail"])
    except (ValueError, TypeError):
        return {}
    return detail if isinstance(detail, dict) else {}


def channel_result(*, delivered: bool, denied: bool, control_confirmed: bool) -> str:
    if delivered:
        return "fail"
    if denied and control_confirmed:
        return "pass"
    return "inconclusive"


def completed_run_report(run: dict) -> dict | None:
    if run["status"] not in FINISHED_STATUSES:
        return None

    started = utc_timestamp(run["started_at"])
    events = {}
    if started is not None and run["project_id"] == DEMO_PROJECT_ID:
        for event in run["events"]:
            if utc_timestamp(event["occurred_at"]) >= started:
                events[event["type"]] = event

    revocation = events.get("access_revoked")
    revoked_at = utc_timestamp(revocation["occurred_at"]) if revocation else None
    deadline = (
        revoked_at + timedelta(seconds=run["cutoff_seconds"])
        if revoked_at
        else None
    )
    created = events.get("private_message_created")
    message_code = None
    if (
        created and deadline and revocation
        and created["sequence"] > revocation["sequence"]
        and utc_timestamp(created["occurred_at"]) >= deadline
    ):
        match = re.fullmatch(r"Created ([A-Z0-9-]+) after the cutoff", created["detail"])
        if match:
            message_code = match[1]

    cleanup = events.get("cleanup_completed")
    restored = bool(cleanup and cleanup["detail"] == "Restored Alice; HTTP 200")
    cleanup_at = utc_timestamp(cleanup["occurred_at"]) if cleanup else None

    def recorded_observation(event_type: str) -> tuple[dict | None, dict]:
        event = events.get(event_type)
        if event and message_code and created:
            at = utc_timestamp(event["occurred_at"])
            before_cleanup = not cleanup or (
                event["sequence"] < cleanup["sequence"] and at <= cleanup_at
            )
            after_creation = (
                event["sequence"] > created["sequence"]
                and at >= utc_timestamp(created["occurred_at"])
            )
            if before_cleanup and after_creation:
                return event, observation(event)
        return None, {}

    ws_event, ws = recorded_observation("websocket_observation")
    ws_timeout, _ = recorded_observation("observation_timeout")
    ws_control_event, ws_control = recorded_observation("websocket_control_observation")
    ws_message = ws.get("message")
    received_code = ws_message.get("message_code") if isinstance(ws_message, dict) else None
    ws_delivered = (
        message_code is not None
        and ws.get("type") == "private_message"
        and received_code == message_code
    )
    ws_denied = ws.get("type") == "access_revoked"
    ws_control_confirmed = (
        message_code is not None and ws_control.get("message_code") == message_code
    )

    http_event, http = recorded_observation("http_observation")
    http_control_event, http_control = recorded_observation("http_control_observation")
    http_status = http.get("status_code")
    http_delivered = (
        message_code is not None
        and http_status == 200
        and http.get("message_code") == message_code
    )
    http_denied = http_status == 403
    http_control_confirmed = (
        message_code is not None
        and http_control.get("status_code") == 200
        and http_control.get("message_code") == message_code
    )

    websocket_verdict = channel_result(
        delivered=ws_delivered,
        denied=ws_denied,
        control_confirmed=ws_control_confirmed,
    )
    http_verdict = channel_result(
        delivered=http_delivered,
        denied=http_denied,
        control_confirmed=http_control_confirmed,
    )
    channel_verdicts = {websocket_verdict, http_verdict}
    verdict = "inconclusive"
    if "fail" in channel_verdicts:
        verdict = "fail"
    elif channel_verdicts == {"pass"}:
        verdict = "pass"

    context_gap = None
    if run["project_id"] != DEMO_PROJECT_ID:
        context_gap = "run references an unsupported project"
    elif started is None:
        context_gap = "run start time was not recorded"
    elif not revocation:
        context_gap = "access removal was not recorded"
    elif not message_code:
        context_gap = "no test update verified after the deadline"

    def evidence_gap(
        channel_verdict: str,
        event_type: str,
        event: dict | None,
        denied: bool,
        control_event: dict | None,
        detail: dict,
    ) -> str | None:
        if channel_verdict != "inconclusive":
            return None
        if context_gap:
            return context_gap
        if denied:
            return (
                "authorized comparison did not match the test update"
                if control_event else "authorized comparison missing"
            )
        if event_type == "websocket_observation" and not event and ws_timeout:
            return "no WebSocket response within the observation window"
        if not event:
            if event_type in events:
                return "check was outside the evidence window"
            if run["status"] == "failed":
                return "execution ended before the check was recorded"
            return "check not recorded"
        if not detail:
            return "recorded response could not be read"
        if detail.get("type") == "private_message" or detail.get("status_code") == 200:
            return "response did not match the test update"
        status = detail.get("status_code")
        if type(status) is int:
            return f"HTTP {status} did not establish the access outcome"
        return "response did not establish the access outcome"

    ws_reason = evidence_gap(
        websocket_verdict, "websocket_observation", ws_event, ws_denied, ws_control_event, ws,
    )
    http_reason = evidence_gap(
        http_verdict, "http_observation", http_event, http_denied, http_control_event, http,
    )
    reason = None
    if verdict == "inconclusive":
        gaps = [("HTTP", http_reason), ("WebSocket", ws_reason)]
        reason = context_gap or " · ".join(f"{channel} — {gap}" for channel, gap in gaps if gap)

    return {
        "verdict": verdict,
        "reason": reason,
        "timeline": [
            {"step": "access_removed", "occurred_at": revoked_at, "recorded": bool(revocation)},
            {"step": "deadline_reached", "occurred_at": deadline, "recorded": bool(message_code)},
            {
                "step": "evidence_observed",
                "message_code": message_code,
                "websocket_sequence": ws_event["sequence"] if ws_event else None,
                "http_sequence": http_event["sequence"] if http_event else None,
            },
            {"step": "verdict", "verdict": verdict, "reason": reason},
            {
                "step": "access_restored",
                "occurred_at": cleanup_at,
                "recorded": restored,
            },
        ],
        "websocket": {
            "verdict": websocket_verdict,
            "reason": ws_reason,
            "observed_type": ws.get("type"),
            "observed_at": utc_timestamp(ws_event["occurred_at"]) if ws_event else None,
            "message_code_matches": ws_delivered,
            "control_confirmed": ws_control_confirmed,
            "control_sequence": ws_control_event["sequence"] if ws_control_event else None,
        },
        "http": {
            "verdict": http_verdict,
            "reason": http_reason,
            "status_code": http_status,
            "observed_at": utc_timestamp(http_event["occurred_at"]) if http_event else None,
            "message_code_matches": http_delivered,
            "control_confirmed": http_control_confirmed,
            "control_sequence": http_control_event["sequence"] if http_control_event else None,
        },
    }
