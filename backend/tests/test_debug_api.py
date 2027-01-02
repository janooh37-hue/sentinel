"""Debug console: admin gate, issue grouping, browser-error capture, prompt, request ring."""

from __future__ import annotations

import gc
import json
import logging
import warnings

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.api.deps import get_current_user
from app.api.v1 import debug
from app.core import source_maps
from app.db import session as session_mod
from app.db.models import Base, User
from app.db.session import attach_sqlite_pragmas, get_db
from app.main import create_app
from app.services import perm_service


@pytest.fixture()
def api_db(monkeypatch, tmp_path) -> Session:
    eng = create_engine(
        f"sqlite:///{tmp_path / 'debug.db'}", connect_args={"check_same_thread": False}
    )
    attach_sqlite_pragmas(eng, wal=False)
    Base.metadata.create_all(eng)
    TestSession = sessionmaker(bind=eng, autoflush=False, expire_on_commit=False)
    monkeypatch.setattr(session_mod, "engine", eng)
    monkeypatch.setattr(session_mod, "SessionLocal", TestSession)
    db = TestSession()
    perm_service.seed_role_defaults(db)
    yield db
    db.close()
    eng.dispose()


@pytest.fixture()
def logfile(monkeypatch, tmp_path):
    path = tmp_path / "gssg.log"
    monkeypatch.setattr(
        debug, "_log_path", lambda source: path if source == "app" else tmp_path / "none.log"
    )
    return path


def _client(db: Session, role: str) -> TestClient:
    user = User(email=f"{role}@x.ae", password_hash="x", role=role, status="active")
    db.add(user)
    db.commit()
    app = create_app()
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app)


def _write(path, *records):
    path.write_text("\n".join(json.dumps(r) for r in records) + "\n", encoding="utf-8")


def test_non_admin_is_forbidden(api_db):
    assert _client(api_db, "manager").get("/api/v1/debug/issues").status_code == 403


def test_issues_group_by_shape_and_rank_errors_first(api_db, logfile):
    _write(
        logfile,
        {"ts": "t1", "level": "WARNING", "logger": "mail", "msg": "retry 1 for 'a@x.ae'"},
        {"ts": "t2", "level": "WARNING", "logger": "mail", "msg": "retry 7 for 'b@y.ae'"},
        {"ts": "t3", "level": "INFO", "logger": "mail", "msg": "sent"},
        {
            "ts": "t4",
            "level": "ERROR",
            "logger": "pdf",
            "msg": "boom",
            "exc": "Traceback\nValueError: x",
        },
    )
    groups = _client(api_db, "admin").get("/api/v1/debug/issues").json()
    assert [(g["logger"], g["count"]) for g in groups] == [("pdf", 1), ("mail", 2)]
    assert groups[1]["first_seen"] == "t1" and groups[1]["last_seen"] == "t2"


def test_client_error_lands_in_issues_and_prompt(api_db, logfile):
    admin = _client(api_db, "admin")
    seen: list[logging.LogRecord] = []
    handler = logging.Handler()
    handler.emit = seen.append  # type: ignore[method-assign]
    logging.getLogger("client").addHandler(handler)
    try:
        assert (
            admin.post("/api/v1/debug/client-error", json={"message": "x is undefined"}).status_code
            == 204
        )
    finally:
        logging.getLogger("client").removeHandler(handler)
    rec = seen[-1]
    _write(logfile, {"ts": "t", "level": "WARNING", "logger": rec.name, "msg": rec.getMessage()})
    issue = admin.get("/api/v1/debug/issues").json()[0]
    prompt = admin.post(
        "/api/v1/debug/prompt", json={"issue_id": issue["id"], "note": "only on mobile"}
    ).json()
    assert "x is undefined" in prompt["prompt"] and "only on mobile" in prompt["prompt"]


def _records(send) -> list[logging.LogRecord]:
    seen: list[logging.LogRecord] = []
    handler = logging.Handler()
    handler.emit = seen.append  # type: ignore[method-assign]
    logging.getLogger("client").addHandler(handler)
    try:
        send()
    finally:
        logging.getLogger("client").removeHandler(handler)
    return seen


@pytest.fixture()
def assets(monkeypatch, tmp_path):
    # Columns 1-4: a library, line 1. Columns 5-9: src/pages/A.tsx, line 7. From 10: nothing.
    (tmp_path / "a-12345678.js.map").write_text(
        json.dumps(
            {
                "version": 3,
                "names": [],
                "sources": ["../../node_modules/.pnpm/r@1/node_modules/r/r.js", "../../src/A.tsx"],
                "mappings": "AAAA,ICMA,K",
            }
        )
    )
    monkeypatch.setattr(source_maps, "ASSETS_DIR", tmp_path)
    return tmp_path


def test_stack_is_translated_to_source_places(assets):
    chrome = (
        "TypeError: x\n    at a (https://h.ae/assets/a-12345678.js:1:4)\n"
        "    at b (https://h.ae/assets/a-12345678.js:1:5)\n"
        "    at c (https://h.ae/assets/a-12345678.js:1:12)\n"
        "    at d (https://h.ae/assets/gone-12345678.js:1:5)"
    )
    stack, at = source_maps.translate(chrome)
    assert at == "src/A.tsx:7"
    assert stack.splitlines()[1:3] == ["    at a (node_modules/r/r.js:1)", "    at b (src/A.tsx:7)"]
    assert "a-12345678.js:1:12" in stack and "gone-12345678.js:1:5" in stack
    safari = "b@https://h.ae/assets/a-12345678.js:1:9"
    assert source_maps.translate(safari) == ("b@src/A.tsx:7", "src/A.tsx:7")


@pytest.mark.parametrize("content", ["", "[]", '{"sources": [], "mappings": "AAAA"}', "{"])
def test_unusable_map_leaves_the_stack_alone(assets, content):
    (assets / "bad-12345678.js.map").write_text(content)
    stack = "at a (/assets/bad-12345678.js:1:1)"
    assert source_maps.translate(stack) == (stack, None)


def test_browser_error_and_page_crash_are_logged_with_their_place(api_db, assets, monkeypatch):
    from app.api.v1 import system

    monkeypatch.setattr(system.crash_service, "record_crash", lambda *_: assets / "r1.zip")
    user = _client(api_db, "employee")
    body = {"message": "x", "stack": "at b (https://h.ae/assets/a-12345678.js:1:5)"}
    error, crash = _records(
        lambda: (
            user.post("/api/v1/debug/client-error", json=body),
            user.post("/api/v1/system/crash-report", json=body),
        )
    )
    assert (error.levelname, error.at, error.stack) == (
        "WARNING",
        "src/A.tsx:7",
        "at b (src/A.tsx:7)",
    )
    assert (crash.levelname, crash.at, crash.report_id) == ("ERROR", "src/A.tsx:7", "r1")
    assert crash.getMessage() == "browser crash: x"


def test_issues_split_by_place_but_not_by_line(api_db, logfile):
    entry = {"level": "ERROR", "logger": "client", "msg": "browser error: no 'name'"}
    _write(
        logfile,
        {**entry, "at": "src/A.tsx:7"},
        {**entry, "at": "src/A.tsx:9"},
        {**entry, "at": "src/B.tsx:7"},
        {**entry, "at": None},
    )
    groups = _client(api_db, "admin").get("/api/v1/debug/issues").json()
    assert sorted(g["count"] for g in groups) == [1, 1, 2]


def test_overview_reports_checks(api_db, logfile):
    body = _client(api_db, "admin").get("/api/v1/debug/overview").json()
    assert {c["id"] for c in body["checks"]} >= {
        "db",
        "migrations",
        "scheduler",
        "word",
        "disk",
        "errors",
    }


def test_diagnose_runs_in_background_and_reports_failure(api_db, logfile, monkeypatch):
    import sys
    import time

    # A CLI that exits non-zero: the job must end "failed" with the reason, not hang.
    monkeypatch.setattr(debug, "_engines", lambda: {"codex": sys.executable})
    admin = _client(api_db, "admin")
    job = admin.post("/api/v1/debug/diagnose", json={}).json()
    assert job["status"] == "running"
    for _ in range(100):
        job = admin.get(f"/api/v1/debug/diagnose/{job['id']}").json()
        if job["status"] != "running":
            break
        time.sleep(0.1)
    assert job["status"] == "failed" and "exited with code" in job["error"]


def test_diagnose_without_engine_is_409(api_db, monkeypatch):
    monkeypatch.setattr(debug, "_engines", dict)
    assert _client(api_db, "admin").post("/api/v1/debug/diagnose", json={}).status_code == 409


def test_unhandled_error_is_recorded_and_closes_every_stream(api_db):
    """A raising endpoint lands in the request ring as a 500 and leaves no unclosed
    anyio stream for a later test's garbage collection to report."""
    app = create_app()

    def fail() -> User:
        raise RuntimeError("synthetic endpoint failure")

    app.dependency_overrides[get_current_user] = fail
    client = TestClient(app)
    gc.collect()
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always", ResourceWarning)
        with pytest.raises(RuntimeError, match="synthetic endpoint failure"):
            client.get("/api/v1/employees")
        gc.collect()
    assert [str(w.message) for w in caught if "MemoryObject" in str(w.message)] == []
    last = debug._requests[-1]
    assert (last["method"], last["path"], last["status"]) == ("GET", "/api/v1/employees", 500)
