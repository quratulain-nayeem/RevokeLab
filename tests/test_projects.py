import os
from contextlib import contextmanager

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

os.environ.setdefault(
    "REVOKELAB_SESSION_SECRET",
    "test-only-key-never-used-in-production",
)

from app.auth import hash_password
from app.database import Base, get_db
from app.main import app
from app.models import ExperimentRun, Membership, Project, User, utc_now
from app.reporting import create_app as create_reporting_app


@pytest.fixture
def client(monkeypatch):
    test_engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )

    @event.listens_for(test_engine, "connect")
    def enable_foreign_keys(connection, _):
        connection.execute("PRAGMA foreign_keys = ON")

    TestingSession = sessionmaker(bind=test_engine)
    monkeypatch.setattr(
        "app.realtime.SessionLocal",
        TestingSession,
    )
    Base.metadata.create_all(test_engine)

    with TestingSession() as database:
        admin = User(
            id=1,
            username="admin",
            password_hash=hash_password("admin-test-password"),
            role="admin",
        )
        alice = User(
            id=2,
            username="alice",
            password_hash=hash_password("alice-test-password"),
            role="member",
        )
        bob = User(
            id=3,
            username="bob",
            password_hash=hash_password("bob-test-password"),
            role="member",
        )
        database.add_all([admin, alice, bob])
        database.flush()

        project = Project(
            id=1,
            name="Project Red",
            created_by=admin.id,
        )
        database.add(project)
        database.flush()

        database.add(
            Membership(
                id=1,
                user_id=alice.id,
                project_id=project.id,
                status="active",
            )
        )
        database.commit()

    def override_database():
        with TestingSession() as database:
            yield database

    app.dependency_overrides[get_db] = override_database

    with TestClient(app) as test_client:
        yield test_client

    app.dependency_overrides.clear()
    Base.metadata.drop_all(test_engine)


def login(client: TestClient, username: str, password: str) -> None:
    response = client.post(
        "/auth/login",
        data={"username": username, "password": password},
    )
    assert response.status_code == 200

def test_connection_only_socket_leaks_message_after_revocation(
    client: TestClient,
):
    login(client, "alice", "alice-test-password")

    with client.websocket_connect(
        "/ws/connection-only/projects/1"
    ) as websocket:
        connected = websocket.receive_json()
        assert connected["type"] == "connected"

        login(client, "admin", "admin-test-password")
        client.post("/projects/1/members/2/revoke")

        response = client.post(
            "/projects/1/messages",
            json={
                "message_code": "DEMO-LEAK",
                "content": "Created after Alice was removed",
            },
        )
        assert response.status_code == 201

        leaked_message = websocket.receive_json()
        assert leaked_message["type"] == "private_message"
        assert leaked_message["message"]["message_code"] == "DEMO-LEAK"

    client.post("/projects/1/members/2/grant")


def test_continuous_socket_blocks_message_after_revocation(
    client: TestClient,
):
    login(client, "alice", "alice-test-password")

    with client.websocket_connect(
        "/ws/continuous/projects/1"
    ) as websocket:
        connected = websocket.receive_json()
        assert connected["type"] == "connected"

        login(client, "admin", "admin-test-password")
        client.post("/projects/1/members/2/revoke")

        response = client.post(
            "/projects/1/messages",
            json={
                "message_code": "DEMO-BLOCKED",
                "content": "Alice must not receive this",
            },
        )
        assert response.status_code == 201

        revocation_notice = websocket.receive_json()
        assert revocation_notice["type"] == "access_revoked"
        assert "removed" in revocation_notice["detail"]

    client.post("/projects/1/members/2/grant")
def test_bob_cannot_read_project(client: TestClient):
    login(client, "bob", "bob-test-password")

    response = client.get("/projects/1")

    assert response.status_code == 403


def test_message_creation_is_safe_to_retry(client: TestClient):
    login(client, "alice", "alice-test-password")
    payload = {
        "message_code": "DEMO-001",
        "content": "Private test message",
    }

    first = client.post("/projects/1/messages", json=payload)
    second = client.post("/projects/1/messages", json=payload)

    assert first.status_code == 201
    assert first.json()["created"] is True
    assert second.status_code == 200
    assert second.json()["created"] is False
    assert second.json()["id"] == first.json()["id"]


def test_revocation_blocks_and_grant_restores_access(client: TestClient):
    login(client, "admin", "admin-test-password")

    first_revoke = client.post("/projects/1/members/2/revoke")
    second_revoke = client.post("/projects/1/members/2/revoke")

    assert first_revoke.json()["changed"] is True
    assert second_revoke.json()["changed"] is False

    login(client, "alice", "alice-test-password")
    assert client.get("/projects/1").status_code == 403

    login(client, "admin", "admin-test-password")
    first_grant = client.post("/projects/1/members/2/grant")
    second_grant = client.post("/projects/1/members/2/grant")

    assert first_grant.json()["changed"] is True
    assert second_grant.json()["changed"] is False

    login(client, "alice", "alice-test-password")
    assert client.get("/projects/1").status_code == 200
    
def test_experiment_creation_is_safe_to_retry(client: TestClient):
    login(client, "alice", "alice-test-password")

    headers = {"Idempotency-Key": "automated-test-001"}
    payload = {
        "project_id": 1,
        "authorization_mode": "continuous",
        "cutoff_seconds": 2,
    }

    first = client.post("/experiments", headers=headers, json=payload)
    second = client.post("/experiments", headers=headers, json=payload)

    assert first.status_code == 202
    assert second.status_code == 202
    assert second.json()["id"] == first.json()["id"]

    changed = client.post(
        "/experiments",
        headers=headers,
        json={**payload, "cutoff_seconds": 3},
    )
    assert changed.status_code == 409


def test_experiment_creation_requires_authentication(client: TestClient):
    response = client.post(
        "/experiments",
        headers={"Idempotency-Key": "unauthorized-test-001"},
        json={
            "project_id": 1,
            "authorization_mode": "continuous",
            "cutoff_seconds": 2,
        },
    )

    assert response.status_code == 401


def test_completed_report_is_available_to_the_run_owner(client: TestClient, monkeypatch):
    open_database = contextmanager(app.dependency_overrides[get_db])
    with open_database() as database:
        run = ExperimentRun(
            owner_id=2,
            project_id=1,
            idempotency_key="archived-demo-report",
            authorization_mode="continuous",
            status="succeeded",
            result="pass",
            started_at=utc_now(),
            completed_at=utc_now(),
        )
        database.add(run)
        database.commit()
        run_id = run.id

    report_route = f"/reports/experiments/{run_id}"
    assert client.get(report_route).status_code == 401
    assert client.get("/reports/health").status_code == 200

    login(client, "alice", "alice-test-password")
    response = client.get(f"/experiments/{run_id}")
    assert response.status_code == 200
    result = response.json()
    assert result["status"] == "succeeded"
    assert result["result"] == "pass"
    assert result["report"]["verdict"] == "inconclusive"
    assert client.get(report_route).json() == result
    assert client.post("/reports/experiments").status_code == 404

    login(client, "bob", "bob-test-password")
    assert client.get(f"/experiments/{run_id}").status_code == 404
    assert client.get(report_route).status_code == 404

    monkeypatch.setenv("DATABASE_URL", "sqlite://")
    monkeypatch.setenv("REVOKELAB_REPORT_SESSION_SECRET", "test-report-session-key")
    monkeypatch.setenv("REVOKELAB_SECURE_COOKIES", "false")
    monkeypatch.setenv("REVOKELAB_INSTANCE_ID", "reports-test-2")
    reporting_app = create_reporting_app()
    reporting_app.dependency_overrides[get_db] = app.dependency_overrides[get_db]

    with TestClient(reporting_app) as reporting:
        route = f"/experiments/{run_id}"
        assert reporting.get("/health").json()["instance"] == "reports-test-2"
        assert reporting.get(route).status_code == 401
        login(reporting, "alice", "alice-test-password")
        assert reporting.get(route).json() == result
        assert reporting.post("/experiments").status_code == 404
        assert reporting.get("/projects/1").status_code == 404
        login(reporting, "bob", "bob-test-password")
        assert reporting.get(route).status_code == 404


def test_reporting_health_rejects_database_without_report_schema(monkeypatch):
    monkeypatch.setenv("DATABASE_URL", "sqlite://")
    monkeypatch.setenv("REVOKELAB_REPORT_SESSION_SECRET", "test-report-session-key")
    reporting_app = create_reporting_app()
    empty_engine = create_engine("sqlite://")
    open_session = sessionmaker(bind=empty_engine)

    def empty_database():
        with open_session() as database:
            yield database

    reporting_app.dependency_overrides[get_db] = empty_database
    with TestClient(reporting_app) as reporting:
        assert reporting.get("/health").status_code == 503
    empty_engine.dispose()


def test_public_demo_exposes_archived_summaries_without_raw_events(client: TestClient):
    page = client.get("/demo/")
    assert page.status_code == 200
    assert "Remove Alice’s access" in page.text
    assert client.get("/demo/demo.js").status_code == 200

    runs = client.get("/demo/evidence").json()
    assert len(runs) == 6
    assert {run["cutoff_seconds"] for run in runs} == {1, 5, 10}
    assert all("events" not in run for run in runs)
    assert all(run["report"]["http"]["verdict"] == "inconclusive" for run in runs)
