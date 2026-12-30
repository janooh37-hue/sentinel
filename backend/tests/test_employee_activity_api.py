from __future__ import annotations

from datetime import UTC, date, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, delete, event
from sqlalchemy.orm import Session, sessionmaker

from app.api.deps import get_current_user
from app.db import session as session_mod
from app.db.models import (
    Base,
    Book,
    BookCategory,
    BookVersion,
    Document,
    Employee,
    RolePermission,
    User,
    UserPermission,
    UserWorkforceScope,
)
from app.db.session import attach_sqlite_pragmas, get_db
from app.db.workforce_models import DutyAssignmentEvent, DutyCover, DutyCoverEvent
from app.main import create_app
from app.services import duty_cover_activity_service, perm_service


@pytest.fixture()
def api_db(monkeypatch: pytest.MonkeyPatch, tmp_path: pytest.TempPathFactory) -> Session:
    db_file = tmp_path / "test_employee_activity.db"  # type: ignore[operator]
    eng = create_engine(
        f"sqlite:///{db_file}", future=True, connect_args={"check_same_thread": False}
    )
    attach_sqlite_pragmas(eng, wal=False)
    Base.metadata.create_all(eng)
    TestSession = sessionmaker(bind=eng, autoflush=False, expire_on_commit=False, future=True)
    monkeypatch.setattr(session_mod, "engine", eng)
    monkeypatch.setattr(session_mod, "SessionLocal", TestSession)
    db = TestSession()
    perm_service.seed_role_defaults(db)
    db.add_all(
        [
            Employee(id="G100", name_en="ALPHA EMPLOYEE", name_ar="موظف ألف", status="Active"),
            BookCategory(id="HR", name_en="HR", prefix="HR"),
            Book(id=71, category_id="HR", ref_number="HR-0071", employee_id="G100"),
            Document(
                id=11,
                employee_id="G100",
                template_id="Employment Certificate",
                ref_number="HR-0071",
                docx_path="output/fake.docx",
                submission_id="00000000-0000-0000-0000-000000000011",
            ),
        ]
    )
    db.commit()
    db.add(
        BookVersion(
            book_id=71,
            version_no=1,
            document_id=11,
            template_id="Employment Certificate",
            status="approved",
        )
    )
    db.commit()
    try:
        yield db
    finally:
        db.close()
        eng.dispose()


def _client(db: Session, user: User) -> TestClient:
    app = create_app()
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app, raise_server_exceptions=True)


@pytest.fixture()
def manager_client(api_db: Session) -> TestClient:
    user = User(email="mgr@x.ae", password_hash="x", role="manager", status="active")
    api_db.add(user)
    api_db.commit()
    api_db.refresh(user)
    return _client(api_db, user)


@pytest.fixture()
def operator_client(api_db: Session) -> TestClient:
    user = User(email="operator@x.ae", password_hash="x", role="operator", status="active")
    api_db.add(user)
    api_db.commit()
    api_db.refresh(user)
    api_db.add(UserPermission(user_id=user.id, capability="employees.view", effect="deny"))
    api_db.commit()
    return _client(api_db, user)


def test_activity_route_forwards_filters_and_page(manager_client: TestClient):
    response = manager_client.get(
        "/api/v1/employees/activity",
        params={"employee_id": "G100", "kind": "document", "limit": 1, "offset": 0},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["limit"] == 1
    assert body["offset"] == 0
    assert body["items"][0]["employee_id"] == "G100"
    assert body["items"][0]["kind"] == "document"


def test_create_employee_records_the_authenticated_creator(
    api_db: Session, manager_client: TestClient
) -> None:
    creator = api_db.query(User).filter_by(email="mgr@x.ae").one()
    response = manager_client.post(
        "/api/v1/employees",
        json={
            "id": "G200",
            "name_en": "New Employee",
            "created_by_user_id": creator.id + 100,
            "imported": True,
        },
    )
    assert response.status_code == 201, response.text
    employee = api_db.get(Employee, "G200")
    assert employee is not None
    assert employee.created_by_user_id == creator.id
    assert employee.imported is False


def test_activity_lists_app_created_and_legacy_additions_but_not_imports(
    api_db: Session, manager_client: TestClient
) -> None:
    creator = api_db.query(User).filter_by(email="mgr@x.ae").one()
    creator.display_name = "HR Manager"
    original = api_db.get(Employee, "G100")
    document = api_db.get(Document, 11)
    assert original is not None and document is not None
    original.created_at = datetime(2026, 6, 24, 9)
    document.created_at = datetime(2026, 7, 1, 9)
    api_db.commit()
    created = manager_client.post(
        "/api/v1/employees",
        json={
            "id": "G200",
            "name_en": "New Employee",
            "name_ar": "موظف جديد",
            "status": "Loaned",
            "doj": "2026-12-01",
        },
    )
    assert created.status_code == 201, created.text

    def activity(**params: str | int):
        response = manager_client.get("/api/v1/employees/activity", params=params)
        assert response.status_code == 200, response.text
        return response.json()

    filtered = activity(kind="employee_added", employee_id="G200")
    assert filtered["total"] == 1
    (added,) = filtered["items"]
    assert {
        key: added[key]
        for key in (
            "kind",
            "employee_id",
            "title",
            "employee_name_en",
            "employee_name_ar",
            "reference",
            "status",
            "joining_date",
            "actor_name",
            "occurred_at",
        )
    } == {
        "kind": "employee_added",
        "employee_id": "G200",
        "title": "New Employee",
        "employee_name_en": "New Employee",
        "employee_name_ar": "موظف جديد",
        "reference": "G200",
        "status": "Loaned",
        "joining_date": "2026-12-01",
        "actor_name": "HR Manager",
        "occurred_at": created.json()["created_at"],
    }
    assert added["target_id"] == added["source_id"]

    api_db.add(Employee(id="G300", name_en="Imported Employee", imported=True))
    api_db.commit()
    assert activity(kind="employee_added", employee_id="G300")["total"] == 0
    page = activity(kind="employee_added", limit=1, offset=1)
    assert page["total"] == 2
    (legacy,) = page["items"]
    assert (legacy["kind"], legacy["employee_id"]) == ("employee_added", "G100")
    assert legacy["actor_name"] is None
    assert legacy["joining_date"] is None

    merged = activity()
    assert merged["total"] == 3
    assert [(row["kind"], row["employee_id"]) for row in merged["items"]] == [
        ("employee_added", "G200"),
        ("document", "G100"),
        ("employee_added", "G100"),
    ]


def test_activity_route_validates_kind_and_limit(manager_client: TestClient):
    assert manager_client.get("/api/v1/employees/activity?kind=profile").status_code == 422
    assert manager_client.get("/api/v1/employees/activity?limit=101").status_code == 422


def test_activity_route_requires_employees_view(operator_client: TestClient):
    assert operator_client.get("/api/v1/employees/activity").status_code == 403


def test_activity_route_returns_recorded_duty_location_events(
    api_db: Session, manager_client: TestClient
):
    manager = api_db.query(User).filter_by(email="mgr@x.ae").one()
    api_db.add_all(
        [
            DutyAssignmentEvent(
                employee_id="G100",
                event_type="initial_placement",
                from_department=None,
                from_unit=None,
                from_post=None,
                to_department="Security",
                to_unit="Main Gate",
                to_post="Gate 1",
                effective_at=datetime(2026, 8, 1, 8, tzinfo=UTC).replace(tzinfo=None),
                actor_user_id=manager.id,
                reason="Initial placement",
            ),
            DutyAssignmentEvent(
                employee_id="G100",
                event_type="transfer",
                from_department="Security",
                from_unit="Main Gate",
                from_post="Gate 1",
                to_department="Security",
                to_unit="Administration",
                to_post="Reception",
                effective_at=datetime(2026, 8, 20, 8, tzinfo=UTC).replace(tzinfo=None),
                actor_user_id=manager.id,
                reason="Duty transfer",
            ),
            DutyAssignmentEvent(
                employee_id="G100",
                event_type="baseline",
                from_department=None,
                from_unit=None,
                from_post=None,
                to_department="Security",
                to_unit="Legacy",
                to_post=None,
                effective_at=datetime(2026, 7, 1, 8, tzinfo=UTC).replace(tzinfo=None),
                actor_user_id=manager.id,
                reason="Seed baseline",
            ),
        ]
    )
    api_db.commit()

    response = manager_client.get(
        "/api/v1/employees/activity",
        params={"employee_id": "G100", "kind": "duty_location"},
    )

    assert response.status_code == 200
    body = response.json()
    assert body["total"] == 2
    assert [item["event_type"] for item in body["items"]] == ["transfer", "initial_placement"]
    assert body["items"][0]["from_unit"] == "Main Gate"
    assert body["items"][0]["to_unit"] == "Administration"
    assert body["items"][0]["reason"] == "Duty transfer"
    assert all(item["event_type"] != "baseline" for item in body["items"])
    assert manager_client.get("/api/v1/employees/activity?kind=unknown").status_code == 422


def test_temporary_duty_finish_is_visible_at_the_dubai_date_boundary(
    api_db: Session, manager_client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    manager = api_db.query(User).filter_by(email="mgr@x.ae").one()
    manager.employee_id = "G100"
    api_db.add(
        UserPermission(user_id=manager.id, capability="workforce.people.view", effect="grant")
    )
    start = datetime(2026, 8, 10, 11)
    end = datetime(2026, 8, 10, 20)
    cover = DutyCover(
        employee_id="G100",
        mode="partial",
        whole_days=False,
        starts_at=start,
        ends_at=end,
        requested_end_at=end,
        home_unit="North",
        home_post="Home gate",
        to_unit="Central",
        to_post="Temporary gate",
    )
    api_db.add(cover)
    api_db.flush()
    api_db.add(
        DutyCoverEvent(
            cover_id=cover.id,
            kind="created",
            occurred_at=start - timedelta(hours=1),
            effective_at=start,
            new_ends_at=end,
            actor_user_id=manager.id,
        )
    )
    api_db.commit()

    feed_url = "/api/v1/employees/activity?employee_id=G100&kind=duty_cover"
    monkeypatch.setattr(
        duty_cover_activity_service, "utcnow", lambda: end - timedelta(microseconds=1)
    )
    before = manager_client.get(feed_url)
    assert before.status_code == 200
    assert [item["duty_cover"]["event_kind"] for item in before.json()["items"]] == ["created"]

    monkeypatch.setattr(duty_cover_activity_service, "utcnow", lambda: end)
    after = manager_client.get(f"{feed_url}&limit=1")
    assert after.status_code == 200
    assert after.json()["total"] == 2
    finished = after.json()["items"][0]
    assert finished["occurred_at"] == "2026-08-10T20:00:00Z"
    assert finished["actor_name"] is None
    assert finished["duty_cover"]["event_kind"] == "finished"
    assert finished["duty_cover"]["home_post"] == "Home gate"
    assert finished["duty_cover"]["to_post"] == "Temporary gate"

    detail = manager_client.get("/api/v1/employees/G100/detail")
    assert detail.status_code == 200
    recent = [item for item in detail.json()["recent_activity"] if item["kind"] == "duty_cover"]
    assert recent[0]["ref_id"] == finished["source_id"]
    assert recent[1]["actor_name"] == manager.email

    stmt_url = "/api/v1/employees/G100/statement/activity"
    previous_day = manager_client.get(
        stmt_url, params={"from_date": "2026-08-10", "to_date": "2026-08-10"}
    )
    assert previous_day.status_code == 200
    recorded = [item for item in previous_day.json()["items"] if item["kind"] == "duty_cover"]
    assert [item["duty_cover"]["event_kind"] for item in recorded] == ["created"]
    assert recorded[0]["actor_employee_id"] == "G100"
    finish_day = manager_client.get(
        stmt_url, params={"from_date": "2026-08-11", "to_date": "2026-08-11"}
    )
    assert finish_day.status_code == 200
    (printed,) = finish_day.json()["items"]
    assert printed["kind"] == "duty_cover"
    assert printed["source_id"] == finished["source_id"]
    assert printed["occurred_at"] == "2026-08-11T00:00:00+04:00"
    assert not printed["date_only"]


@pytest.mark.parametrize(
    ("capability", "scope", "own", "posts"),
    [
        pytest.param(None, "organization", False, (), id="employees-view-only"),
        pytest.param("workforce.people.view", "wrong", False, (), id="wrong-post"),
        pytest.param("workforce.people.view", "receiving", False, ("Cover gate",), id="receiver"),
        pytest.param(
            "workforce.duty_cover.manage", "home", False, ("Cover gate",), id="home-manager"
        ),
        pytest.param(
            "workforce.duty_cover.manage", "receiving", False, (), id="receiver-manage-only"
        ),
        pytest.param(
            "workforce.people.view", None, True, ("Restricted gate", "Cover gate"), id="self"
        ),
        pytest.param("workforce.duty_cover.manage", None, True, (), id="self-manage-only"),
    ],
)
def test_cover_history_scope_applies_before_totals_and_to_detail_and_print(
    api_db: Session,
    monkeypatch: pytest.MonkeyPatch,
    capability: str | None,
    scope: str | None,
    own: bool,
    posts: tuple[str, ...],
) -> None:
    reader = User(
        email="history-reader@x.ae",
        password_hash="x",
        role="operator",
        status="active",
        employee_id="G100" if own else None,
    )
    actor = User(
        email="assignment-recorder@x.ae", password_hash="x", role="operator", status="active"
    )
    api_db.add_all([reader, actor])
    api_db.flush()
    for cap in ("employees.view", "workforce.people.view", "workforce.duty_cover.manage"):
        api_db.add(
            UserPermission(
                user_id=reader.id,
                capability=cap,
                effect="grant" if cap in ("employees.view", capability) else "deny",
            )
        )
    if scope is not None:
        department, unit, post = {
            "organization": (None, None, None),
            "home": ("Security", "North", "Home gate"),
            "receiving": ("Operations", "Central", "Cover gate"),
            "wrong": ("Operations", "Central", "Wrong gate"),
        }[scope]
        api_db.add(
            UserWorkforceScope(
                user_id=reader.id,
                scope_kind="organization" if scope == "organization" else "duty_post",
                department=department,
                duty_unit=unit,
                duty_post=post,
                created_by_user_id=actor.id,
            )
        )

    first_start = datetime(2026, 8, 10, 9)
    for day, (home, destination) in enumerate(
        [("Home gate", "Cover gate"), ("Different home gate", "Restricted gate")]
    ):
        start = first_start + timedelta(days=day)
        finish = start + timedelta(hours=4)
        cover = DutyCover(
            employee_id="G100",
            mode="partial",
            whole_days=False,
            starts_at=start,
            ends_at=finish,
            requested_end_at=finish,
            home_department="Security",
            home_unit="North",
            home_post=home,
            to_department="Operations",
            to_unit="Central",
            to_post=destination,
        )
        api_db.add(cover)
        api_db.flush()
        api_db.add(
            DutyCoverEvent(
                cover_id=cover.id,
                kind="created",
                occurred_at=start - timedelta(minutes=30),
                effective_at=start,
                new_ends_at=finish,
                actor_user_id=actor.id,
            )
        )
    api_db.add(
        DutyAssignmentEvent(
            employee_id="G100",
            event_type="transfer",
            to_department="New department",
            to_unit="Permanent posting",
            effective_at=first_start + timedelta(days=2),
            actor_user_id=actor.id,
        )
    )
    api_db.commit()
    monkeypatch.setattr(
        duty_cover_activity_service, "utcnow", lambda: first_start + timedelta(days=3)
    )

    client = _client(api_db, reader)
    feed = client.get("/api/v1/employees/activity", params={"kind": "duty_cover", "limit": 1})
    assert feed.status_code == 200
    assert feed.json()["total"] == len(posts) * 2
    if posts:
        (first,) = feed.json()["items"]
        assert first["duty_cover"]["to_post"] == posts[0]
        assert first["duty_cover"]["event_kind"] == "finished"
        assert first["actor_name"] is None
    else:
        assert feed.json()["items"] == []

    detail = client.get("/api/v1/employees/G100/detail")
    statement = client.get("/api/v1/employees/G100/statement/activity")
    assert detail.status_code == statement.status_code == 200
    for rows in (detail.json()["recent_activity"], statement.json()["items"]):
        assert any(row["kind"] == "duty_location" for row in rows)
        visible = [row for row in rows if row["kind"] == "duty_cover"]
        assert [
            (row["duty_cover"]["to_post"], row["duty_cover"]["event_kind"], row["actor_name"])
            for row in visible
        ] == [
            (post, event, recorder)
            for post in posts
            for event, recorder in [("finished", None), ("created", actor.email)]
        ]


def test_service_employee_lookup_does_not_grant_profile_access(
    api_db: Session, operator_client: TestClient
):
    employee = api_db.get(Employee, "G100")
    assert employee is not None
    employee.contact = "private phone"
    employee.uae_id_no = "private emirates id"
    employee.passport_no = "PASSPORT100"
    employee.nationality = "Egyptian"
    employee.notes = "private notes"
    employee.iban = "private bank account"
    api_db.commit()

    response = operator_client.get("/api/v1/employees/lookup", params={"q": "G100", "limit": 1})
    assert response.status_code == 200
    body = response.json()
    assert body["total"] == 1
    assert body["limit"] == 1
    assert set(body["items"][0]) == {
        "id",
        "name_en",
        "name_ar",
        "department",
        "position",
        "position_ar",
        "duty_unit",
        "duty_post",
        "works_with",
        "site",
        "status",
        "unit_left",
    }
    assert body["items"][0]["id"] == "G100"

    selected = operator_client.get("/api/v1/employees/lookup/G100")
    assert selected.status_code == 200
    assert set(selected.json()) == set(body["items"][0]) | {
        "nationality",
        "passport_no",
        "uae_id_no",
        "uae_id_expiry",
        "has_photo",
    }
    assert selected.json()["passport_no"] == "PASSPORT100"
    assert selected.json()["uae_id_no"] == "private emirates id"
    assert selected.json()["nationality"] == "Egyptian"
    assert operator_client.get("/api/v1/employees").status_code == 403
    assert operator_client.get("/api/v1/employees/G100").status_code == 403
    assert operator_client.get("/api/v1/employees/G100/detail").status_code == 403


_PP = "books.service.Passport Release List"
_UAE = "books.service.UAE ID Release List"
_WORK = "books.service.Work ID Release List"


@pytest.mark.parametrize(
    ("denied", "hidden"),
    [
        ((), set()),
        ((_PP,), {"passport_no"}),
        ((_UAE,), {"uae_id_no", "uae_id_expiry"}),
        ((_WORK,), set()),
        ((_PP, _UAE), {"passport_no", "uae_id_no", "uae_id_expiry"}),
        ((_PP, _UAE, _WORK), {"passport_no", "uae_id_no", "uae_id_expiry", "nationality"}),
        (("documents.generate",), {"passport_no", "uae_id_no", "uae_id_expiry", "nationality"}),
    ],
)
def test_lookup_returns_each_document_field_only_with_its_release_service(
    api_db: Session, denied: tuple[str, ...], hidden: set[str]
):
    employee = api_db.get(Employee, "G100")
    assert employee is not None
    employee.passport_no = "PASSPORT100"
    employee.nationality = "Egyptian"
    employee.uae_id_no = "784-1990-1234567-1"
    employee.uae_id_expiry = date(2028, 3, 14)
    user = User(email="release-scope@x.ae", password_hash="x", role="operator", status="active")
    api_db.add(user)
    api_db.flush()
    for capability in denied:
        api_db.add(UserPermission(user_id=user.id, capability=capability, effect="deny"))
    # Keeps the lookup route open when documents.generate is the denied cap.
    api_db.add(UserPermission(user_id=user.id, capability="uniform.edit", effect="grant"))
    api_db.commit()
    selected = _client(api_db, user).get("/api/v1/employees/lookup/G100")
    assert selected.status_code == 200
    body = selected.json()
    assert body["id"] == "G100"
    expected = {
        "passport_no": "PASSPORT100",
        "nationality": "Egyptian",
        "uae_id_no": "784-1990-1234567-1",
        "uae_id_expiry": "2028-03-14",
    }
    assert {key: body[key] for key in expected} == {
        key: None if key in hidden else value for key, value in expected.items()
    }


def test_employee_lookup_forbids_user_without_picker_capabilities(api_db: Session):
    user = User(email="no-picker@x.ae", password_hash="x", role="operator", status="active")
    api_db.add(user)
    api_db.flush()
    api_db.add_all(
        [
            UserPermission(user_id=user.id, capability=cap, effect="deny")
            for cap in ("employees.view", "documents.generate", "uniform.edit", "users.manage")
        ]
    )
    api_db.commit()
    client = _client(api_db, user)
    assert client.get("/api/v1/employees/lookup").status_code == 403
    assert client.get("/api/v1/employees/lookup/G100").status_code == 403


def test_employee_view_alone_allows_lookup(api_db: Session):
    user = User(email="view-picker@x.ae", password_hash="x", role="operator", status="active")
    api_db.add(user)
    api_db.flush()
    api_db.add(UserPermission(user_id=user.id, capability="documents.generate", effect="deny"))
    api_db.commit()
    client = _client(api_db, user)
    assert client.get("/api/v1/employees/lookup").status_code == 200
    assert client.get("/api/v1/employees/lookup/G100").status_code == 200


@pytest.mark.parametrize("capability", ["uniform.edit", "training.manage"])
def test_picker_capability_allows_lookup_without_employee_profile_access(
    api_db: Session, capability: str
):
    user = User(email="uniform-picker@x.ae", password_hash="x", role="operator", status="active")
    api_db.add(user)
    api_db.flush()
    api_db.add_all(
        [
            UserPermission(user_id=user.id, capability=cap, effect="deny")
            for cap in ("employees.view", "documents.generate")
        ]
        + [UserPermission(user_id=user.id, capability=capability, effect="grant")]
    )
    api_db.commit()
    client = _client(api_db, user)
    response = client.get("/api/v1/employees/lookup", params={"q": "G100"})
    assert response.status_code == 200
    assert response.json()["items"][0]["id"] == "G100"
    assert "passport_no" not in response.json()["items"][0]
    assert client.get("/api/v1/employees/lookup/G100").status_code == 200
    assert client.get("/api/v1/employees/G100").status_code == 403


@pytest.mark.parametrize("can_manage_users", [False, True], ids=["no-picker-cap", "users-manage"])
def test_user_management_capability_allows_employee_scope_lookup(
    api_db: Session, can_manage_users: bool
) -> None:
    api_db.execute(delete(RolePermission).where(RolePermission.role == "operator"))
    # Keep a role row in the deny case so the resolver does not restore the fallback preset.
    api_db.add(
        RolePermission(
            role="operator", capability="users.manage" if can_manage_users else "app.access"
        )
    )
    user = User(email="scope-picker@x.ae", password_hash="x", role="operator", status="active")
    api_db.add(user)
    api_db.commit()
    client = _client(api_db, user)
    expected_status = 200 if can_manage_users else 403
    response = client.get("/api/v1/employees/lookup", params={"q": "G100"})
    assert response.status_code == expected_status, response.text
    assert client.get("/api/v1/employees/lookup/G100").status_code == expected_status
    if can_manage_users:
        assert response.json()["items"][0]["id"] == "G100"
        assert client.get("/api/v1/employees/G100").status_code == 403


def _seed_linked_documents(
    db: Session, count: int, *, first_id: int, personal_every_third: bool = False
) -> list[int]:
    """Seed ``count`` committed documents, each owned by its own live Record.

    With ``personal_every_third``, every third Record is someone else's personal
    Record, which no other non-admin caller may open.
    """
    created = datetime(2026, 8, 1, 8)
    books: list[Book] = []
    documents: list[Document] = []
    hidden: list[int] = []
    for offset in range(count):
        record_id = first_id + offset
        personal = personal_every_third and offset % 3 == 0
        if personal:
            hidden.append(record_id)
        books.append(
            Book(
                id=record_id,
                category_id="HR",
                ref_number=f"HR-{record_id}",
                employee_id="G100",
                confidentiality="personal" if personal else "general",
                created_by_user_id=None,
            )
        )
        documents.append(
            Document(
                id=record_id,
                employee_id="G100",
                template_id="Employment Certificate",
                ref_number=f"HR-{record_id}",
                docx_path="output/fake.docx",
                submission_id=f"00000000-0000-0000-0000-{record_id:012d}",
                created_at=created,
            )
        )
    db.add_all([*books, *documents])
    db.flush()
    db.add_all(
        BookVersion(
            book_id=record_id,
            version_no=1,
            document_id=record_id,
            template_id="Employment Certificate",
            status="approved",
        )
        for record_id in range(first_id, first_id + count)
    )
    db.commit()
    return hidden


def _counted_activity(db: Session, client: TestClient, params: dict[str, object]):
    statements = 0

    def _count(*_args: object) -> None:
        nonlocal statements
        statements += 1

    engine = db.get_bind()
    event.listen(engine, "before_cursor_execute", _count)
    try:
        response = client.get("/api/v1/employees/activity", params=params)
    finally:
        event.remove(engine, "before_cursor_execute", _count)
    assert response.status_code == 200
    return statements, response.json()


@pytest.mark.parametrize("kind", [None, "document"])
def test_activity_page_cost_does_not_grow_with_document_total(
    api_db: Session, manager_client: TestClient, kind: str | None
):
    params: dict[str, object] = {"limit": 25, "offset": 0}
    if kind is not None:
        params["kind"] = kind
    _seed_linked_documents(api_db, 200, first_id=1000)
    smaller, body = _counted_activity(api_db, manager_client, params)
    assert body["total"] == (202 if kind is None else 201)
    assert len(body["items"]) == 25

    _seed_linked_documents(api_db, 200, first_id=2000)
    larger, body = _counted_activity(api_db, manager_client, params)
    assert body["total"] == (402 if kind is None else 401)
    assert len(body["items"]) == 25

    assert larger - smaller <= 2, (smaller, larger)


def test_activity_total_matches_the_pages_when_records_are_hidden(
    api_db: Session, manager_client: TestClient
):
    hidden = set(_seed_linked_documents(api_db, 30, first_id=1000, personal_every_third=True))

    seen: list[int] = []
    total = None
    offset = 0
    while True:
        response = manager_client.get(
            "/api/v1/employees/activity",
            params={"kind": "document", "limit": 7, "offset": offset},
        )
        assert response.status_code == 200
        body = response.json()
        total = body["total"]
        if not body["items"]:
            break
        seen.extend(item["source_id"] for item in body["items"])
        offset += 7

    assert hidden.isdisjoint(seen)
    assert len(seen) == len(set(seen)) == total == 31 - len(hidden)


def test_activity_omits_documents_of_soft_deleted_records_for_admins(api_db: Session):
    admin = User(email="admin@x.ae", password_hash="x", role="admin", status="active")
    api_db.add(admin)
    record = api_db.get(Book, 71)
    assert record is not None
    record.deleted_at = datetime(2026, 8, 2, 8)
    api_db.commit()

    response = _client(api_db, admin).get("/api/v1/employees/activity", params={"kind": "document"})

    assert response.status_code == 200
    assert response.json()["items"] == []
    assert response.json()["total"] == 0
