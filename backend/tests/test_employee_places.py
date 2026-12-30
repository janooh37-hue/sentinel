"""Choosing employees only from given places of work."""

from __future__ import annotations

import json
from datetime import date
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from httpx import Response
from sqlalchemy import select

from app.api.deps import get_current_user
from app.api.v1 import documents
from app.db.models import (
    AuditLog,
    Book,
    BookCategory,
    BookVersion,
    Employee,
    InmateViolationManualRow,
    ItemPermit,
    ScanInbox,
    User,
    UserWorkforceScope,
    Vehicle,
    VehicleFine,
    VehicleSite,
)
from app.db.session import get_db
from app.main import create_app
from app.schemas.inmate_statistics import CompletionIn
from app.services import (
    employee_place_service,
    perm_service,
    scan_inbox_service,
    vehicle_service,
)

OFFICE = "الدوام الرسمي"
MESSENGERS = "فرع الأمن والحراسة - إرساليات"
COMPANY = "السرية الأولى"
MESSENGERS_PLACE = {"site": "al_wathba_2", "duty_unit": OFFICE, "duty_post": MESSENGERS}


def _client(db, user: User) -> TestClient:
    app = create_app()
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app)


@pytest.fixture()
def world(api_db):
    perm_service.seed_role_defaults(api_db)
    for g, site, unit, post in (
        ("G1", "al_wathba_2", OFFICE, f"{MESSENGERS} "),  # stored with a stray space
        ("G2", "al_wathba_2", OFFICE, "الأحوال"),
        ("G3", "al_wathba_2", COMPANY, "ليوان"),
        ("G4", "al_wathba_1", COMPANY, "ليوان"),
        ("G5", "al_wathba_2", None, None),
        ("G9", "al_wathba_2", OFFICE, "مدير مشروع"),
    ):
        api_db.add(
            Employee(
                id=g,
                name_en=f"Person {g}",
                status="Active",
                site=site,
                duty_unit=unit,
                duty_post=post,
            )
        )
    api_db.flush()
    user = User(
        email="u@example.test",
        password_hash="x",
        role="operator",
        status="active",
        employee_id="G9",
    )
    admin = User(email="a@example.test", password_hash="x", role="admin", status="active")
    api_db.add_all([user, admin])
    api_db.flush()
    perm_service.set_user_override(api_db, user.id, "vehicles.edit", "grant")
    api_db.commit()
    return api_db, user, admin


def _names(client: TestClient, path: str = "/api/v1/employees/lookup", **params) -> set[str]:
    response = client.get(path, params=params)
    assert response.status_code == 200, response.text
    assert response.json()["total"] == len(response.json()["items"])
    return {row["id"] for row in response.json()["items"]}


@pytest.mark.parametrize(
    ("places", "expected"),
    [
        (None, {"G1", "G2", "G3", "G4", "G5", "G9"}),
        ([], {"G9"}),
        ([MESSENGERS_PLACE], {"G1", "G9"}),
        # Both sites have a first company; only the chosen one is listed.
        ([{"site": "al_wathba_1", "duty_unit": COMPANY}], {"G4", "G9"}),
        ([{"site": "al_wathba_1"}, MESSENGERS_PLACE], {"G1", "G4", "G9"}),
        ([{"site": "al_wathba_2"}], {"G1", "G2", "G3", "G5", "G9"}),
    ],
)
def test_lists_hold_only_the_chosen_places(world, places, expected):
    db, user, admin = world
    response = _client(db, admin).put(
        f"/api/v1/auth/users/{user.id}/employee-places", json={"places": places}
    )
    assert response.status_code == 200, response.text
    client = _client(db, user)
    assert _names(client) == expected
    assert _names(client, "/api/v1/vehicles/employees") == expected
    # Neither the exact nor the near-match search reaches past the limit.
    assert _names(client, q="Person G3") <= expected
    assert _names(client, q="Persn") <= expected


def test_a_person_outside_the_places_cannot_be_used_by_number(world):
    db, user, _admin = world
    for capability in ("books.create", "books.approve"):
        perm_service.set_user_override(db, user.id, capability, "grant")
    user.employee_places = [MESSENGERS_PLACE]
    db.commit()
    client = _client(db, user)
    assert client.get("/api/v1/employees/lookup/G1").status_code == 200
    assert client.get("/api/v1/vehicles/employees/G1").status_code == 200

    def attempts(g: str) -> list[Response]:
        return [
            client.get(f"/api/v1/employees/lookup/{g}"),
            client.get(f"/api/v1/vehicles/employees/{g}"),
            client.post(
                "/api/v1/books/word-sessions",
                json={"subject": "x", "signer_employee_id": g, "sign": False},
            ),
            client.post(
                "/api/v1/documents/generate",
                json={"template_id": "HR Request Form", "employee_id": g, "fields": {}},
            ),
            client.post(
                "/api/v1/documents/generate",
                json={
                    "template_id": "Passport Release List",
                    "fields": {"items": [{"employee_id": "G1"}, {"employee_id": g}]},
                },
            ),
        ]

    refused = attempts("G2")
    missing = attempts("G404")
    assert [r.status_code for r in refused] == [404] * 5, [r.text for r in refused]
    # Someone outside the places looks exactly like someone who does not exist.
    assert [r.text.replace("G2", "G404") for r in refused] == [r.text for r in missing]


def _record_about(db, user: User, g: str, fields: dict[str, object] | None = None) -> Book:
    """A filed form about ``g``, open to a correction."""
    db.add(BookCategory(id="HR", prefix="HR"))
    book = Book(
        category_id="HR",
        ref_number="HR-1",
        subject="HR Request Form",
        employee_id=g,
        created_by_user_id=user.id,
    )
    db.add(book)
    db.flush()
    version = BookVersion(
        book_id=book.id,
        version_no=1,
        template_id="HR Request Form",
        fields=fields or {},
        status="none",
    )
    db.add(version)
    db.flush()
    book.current_version_id = version.id
    return book


def test_a_correction_keeps_the_employee_it_names(world, monkeypatch):
    db, user, _admin = world
    monkeypatch.setattr(documents, "_run_generation", lambda *args: None)
    for capability in ("books.edit", "books.create"):
        perm_service.set_user_override(db, user.id, capability, "grant")
    book = _record_about(db, user, "G2")
    user.employee_places = [MESSENGERS_PLACE]
    db.commit()
    client = _client(db, user)

    def revise(g: str) -> int:
        return client.post(
            "/api/v1/documents/generate",
            json={
                "template_id": "HR Request Form",
                "employee_id": g,
                "fields": {},
                "revise_of_book_id": book.id,
            },
        ).status_code

    # G2 is outside the places, but the record is already about that person.
    assert [revise(g) for g in ("G2", "G1", "G3")] == [202, 202, 404]


def test_places_are_saved_with_the_account_and_recorded(world):
    db, _user, admin = world
    client = _client(db, admin)
    created = client.post(
        "/api/v1/auth/users",
        json={
            "email": "new@example.test",
            "employee_id": "G1",
            "employee_places": [MESSENGERS_PLACE, MESSENGERS_PLACE],
        },
    )
    assert created.status_code == 201, created.text
    assert created.json()["user"]["employee_places"] == [MESSENGERS_PLACE]
    pending = User(email="p@example.test", password_hash="x", role="operator", status="pending")
    db.add(pending)
    db.commit()
    approved = client.post(
        f"/api/v1/auth/users/{pending.id}/approve",
        json={"employee_id": None, "employee_places": [{"site": "al_wathba_1"}]},
    )
    assert approved.status_code == 200, approved.text
    assert _names(_client(db, pending)) == {"G4"}
    logged = db.scalars(select(AuditLog).where(AuditLog.action == "set_employee_places")).all()
    assert [json.loads(row.payload)["places"] for row in logged] == [
        f"al_wathba_2 / {OFFICE} / {MESSENGERS}",
        "al_wathba_1",
    ]


@pytest.mark.parametrize(
    ("role", "places", "status"),
    [
        ("operator", [{"site": "al_wathba_2", "duty_post": MESSENGERS}], 422),
        ("operator", [{"site": "elsewhere"}], 422),
        ("operator", [{"site": "al_wathba_2", "duty_unit": " "}], 422),
        ("admin", [{"site": "al_wathba_1"}], 400),
    ],
)
def test_unusable_places_create_no_account(world, role, places, status):
    db, _user, admin = world
    response = _client(db, admin).post(
        "/api/v1/auth/users",
        json={
            "email": "bad@example.test",
            "employee_id": None,
            "role": role,
            "employee_places": places,
        },
    )
    assert response.status_code == status, response.text
    db.rollback()
    assert db.scalar(select(User).where(User.email == "bad@example.test")) is None


def test_each_place_counts_exactly_the_employees_it_lets_an_account_choose(world):
    db, user, admin = world
    for g, status, unit, post in (
        ("G10", "Resigned", None, None),
        ("G11", "Active", None, "ليوان"),
        ("G12", "Transferred", OFFICE, MESSENGERS),
    ):
        db.add(
            Employee(
                id=g,
                name_en=g,
                status=status,
                site="al_wathba_2",
                duty_unit=unit,
                duty_post=post,
            )
        )
    db.commit()
    rows = _client(db, admin).get("/api/v1/auth/employee-places").json()
    offered = {(r["site"], r["duty_unit"], r["duty_post"]): r["employee_ids"] for r in rows}
    # The stray space is gone, and a location without its unit counts under the site.
    assert offered["al_wathba_2", OFFICE, MESSENGERS] == ["G1", "G12"]
    assert offered["al_wathba_2", None, None] == ["G10", "G11", "G5"]
    assert offered["al_wathba_1", COMPANY, "ليوان"] == ["G4"]

    # What the administrator is told is what the person's lists then hold.
    for place in ({"site": "al_wathba_2"}, MESSENGERS_PLACE):
        user.employee_places = [place]
        db.commit()
        counted = {
            g
            for r in rows
            if all(r[key] == value for key, value in place.items())
            for g in r["employee_ids"]
        }
        assert _names(_client(db, user)) == counted | {"G9"}


def test_only_an_admin_sets_places(world):
    db, user, _admin = world
    assert _client(db, user).get("/api/v1/auth/employee-places").status_code == 403
    response = _client(db, user).put(
        f"/api/v1/auth/users/{user.id}/employee-places", json={"places": None}
    )
    assert response.status_code == 403


DAY = "2026-11-10"
CAPABILITIES = (
    "vehicles.edit",
    "permits.create",
    "permits.edit",
    "training.manage",
    "leaves.create",
    "uniform.edit",
    "documents.scan",
    "documents.duty_transfer",
    "employees.vault.manage",
    "books.edit",
    "books.service.Inmate Conduct Violations",
)

#: Every other save that takes an employee from the limited lists.
WRITES = {
    "fine": ("/vehicles/1/fines", {"employee_id": "$", "date": DAY, "amount_fils": 100}),
    "accident": (
        "/vehicles/accidents",
        {
            "vehicle_id": 1,
            "employee_id": "$",
            "date": DAY,
            "time": "08:00",
            "location_en": "x",
            "description_en": "x",
        },
    ),
    "maintenance": (
        "/vehicles/1/maintenance-requests",
        {"type": "repair", "description": "x", "employee_id": "$"},
    ),
    "checkout": (
        "/vehicles/movements/checkout",
        {
            "vehicle_id": 1,
            "employee_id": "$",
            "checked_out_at": f"{DAY}T08:00:00Z",
            "checkout_odometer_km": 1,
            "checkout_fuel_level": "full",
        },
    ),
    "permit": ("/item-permits", {"employee_id": "$", "items": [{"name": "x", "quantity": 1}]}),
    "course": (
        "/training/courses",
        {
            "kind": "general",
            "name": "x",
            "start_date": DAY,
            "end_date": DAY,
            "employee_ids": ["G1", "$"],
        },
    ),
    "enrol": ("/training/courses/1/employees", {"employee_ids": ["G1", "$"]}),
    "leave": (
        "/leaves",
        {"employee_id": "$", "leave_type": "National Service", "start_date": DAY, "end_date": DAY},
    ),
    "issue": ("/uniform/issues", {"employee_id": "$", "lines": [{"item_id": 1, "qty": 1}]}),
    "scan": ("/scan-inbox/1/route", {"employee_id": "$"}),
    "vault": (
        "/ledger/entries/1/attachments/0/send-to-vault",
        {"employee_id": "$", "kind": "passport"},
    ),
    "transfer": (
        "/duty/transfer",
        {"moves": [{"employee_id": "G1", "to_unit": "x"}, {"employee_id": "$", "to_unit": "x"}]},
    ),
    "inmate row": (
        "/inmate-violations/statistics/2026/11/manual-rows",
        {"name": "x", "violation_date": DAY, "reason": "x", "reporter_id": "$"},
    ),
    "inmate completion": (
        "/inmate-violations/statistics/completions/1",
        {
            "report_time": "08:00",
            "reporter_id": "$",
            "violation_details": "x",
            "inmates": [{"name": "x"}],
        },
    ),
}


@pytest.fixture()
def limited(world):
    db, user, _admin = world
    for capability in CAPABILITIES:
        perm_service.set_user_override(db, user.id, capability, "grant")
    user.employee_places = [MESSENGERS_PLACE]
    db.commit()
    return db, user, _client(db, user)


@pytest.mark.parametrize("name", WRITES)
def test_every_save_refuses_a_person_outside_the_places(limited, name):
    db, user, client = limited
    path, body = WRITES[name]

    def save(g: str) -> tuple[int, str | None]:
        filled = json.loads(json.dumps(body).replace('"$"', json.dumps(g)))
        response = client.post(f"/api/v1{path}", json=filled)
        return response.status_code, response.json().get("error", {}).get("code")

    assert save("G2") == (404, "EMPLOYEE_NOT_FOUND")
    # Someone inside gets past the limit; most of these then miss their vehicle or course.
    db.rollback()
    assert save("G1")[1] not in ("EMPLOYEE_NOT_FOUND", "FORBIDDEN", "VALIDATION_ERROR")
    db.rollback()
    user.employee_places = None
    db.commit()
    assert save("G2")[1] not in ("EMPLOYEE_NOT_FOUND", "FORBIDDEN", "VALIDATION_ERROR")


def test_a_saved_record_keeps_its_employee_and_takes_no_other_outsider(limited):
    db, _user, client = limited
    vehicle = Vehicle(
        plate_number="1",
        traffic_code="1",
        type_ar="x",
        type_en="x",
        class_ar="x",
        class_en="x",
        site=VehicleSite(name_ar="x", name_en="x"),
        license_start=date(2026, 1, 1),
        license_expiry=date(2027, 1, 1),
    )
    db.add(vehicle)
    db.flush()
    fine = VehicleFine(
        vehicle_id=vehicle.id,
        employee_id="G2",
        date=date(2026, 11, 1),
        amount_fils=100,
        source="manual",
        payment_status="unpaid",
    )
    permit = ItemPermit(
        employee_id="G2",
        recipient="x",
        zones=["red"],
        site="x",
        items=[{"name": "x", "quantity": 1}],
    )
    row = InmateViolationManualRow(
        year=2026,
        month=11,
        name="x",
        violation_date=date(2026, 11, 1),
        reason="x",
        reporter_id="G2",
    )
    db.add_all([fine, permit, row])
    db.commit()

    def change_fine(g: str) -> int:
        db.refresh(fine)
        version = vehicle_service.fine_read(fine).version
        return client.patch(
            f"/api/v1/vehicles/{vehicle.id}/fines/{fine.id}",
            json={"employee_id": g},
            headers={"If-Match": version},
        ).status_code

    changes = (
        change_fine,
        lambda g: (
            client.patch(f"/api/v1/item-permits/{permit.id}", json={"employee_id": g}).status_code
        ),
        lambda g: (
            client.patch(
                f"/api/v1/inmate-violations/statistics/manual-rows/{row.id}",
                json={"reporter_id": g},
            ).status_code
        ),
    )
    for change in changes:
        # Kept, refused, moved to someone inside; then the way back is closed too.
        assert [change(g) for g in ("G2", "G3", "G1", "G2")] == [200, 404, 200, 404]


def _move(db, g: str, **place: str | None) -> None:
    for key, value in place.items():
        setattr(db.get(Employee, g), key, value)
    db.commit()


def test_uniform_is_taken_back_from_someone_who_moved_away(limited):
    db, _user, client = limited

    def post(path: str, **body: object) -> Response:
        return client.post(f"/api/v1/uniform{path}", json=body)

    item = post(
        "/items", name_en="Polo", name_ar="Polo", group_key="guard", drawing="polo", sizes=["M"]
    ).json()
    line = {"item_id": item["id"], "size_id": item["sizes"][0]["id"], "qty": 1}
    received = post("/receipts", received_on=DAY, lines=[{"size_id": line["size_id"], "qty": 5}])
    assert received.status_code == 201, received.text
    issued = post("/issues", employee_id="G1", lines=[line])
    assert issued.status_code == 201, issued.text
    _move(db, "G1", duty_unit=None, duty_post=None)

    assert post("/issues", employee_id="G1", lines=[line]).status_code == 404
    back = [{**line, "condition": "reusable"}]
    assert post("/returns", employee_id="G1", lines=back).status_code == 201
    # Someone who holds nothing has nothing to take back.
    assert post("/returns", employee_id="G2", lines=back).status_code == 422


def test_a_new_absence_is_refused_outside_the_places_but_a_recorded_one_stays_editable(limited):
    db, user, client = limited
    perm_service.set_user_override(db, user.id, "leaves.edit", "grant")
    db.add(
        UserWorkforceScope(user_id=user.id, scope_kind="organization", created_by_user_id=user.id)
    )
    for g in ("G1", "G2"):
        db.get(Employee, g).doj = date(2020, 1, 1)
    db.commit()

    def record(g: str, start: str, end: str) -> int:
        body = {"start_date": start, "end_date": end, "note": None}
        return client.post(f"/api/v1/employees/{g}/absences", json=body).status_code

    assert record("G2", DAY, DAY) == 404
    assert record("G1", DAY, DAY) == 201
    _move(db, "G1", duty_post="elsewhere")

    # A separate absence is a new choice; the open one still runs on.
    assert record("G1", "2026-11-13", "2026-11-13") == 404
    assert record("G1", "2026-11-11", "2026-11-11") == 201
    span = {
        "start_date": DAY,
        "end_date": "2026-11-11",
        "new_start_date": DAY,
        "new_end_date": DAY,
        "note": "x",
    }
    episodes = "/api/v1/employees/G1/absences/episodes"
    assert client.put(episodes, json=span).status_code == 200
    removed = client.delete(
        "/api/v1/employees/G1/absences", params={"start_date": DAY, "end_date": DAY}
    )
    assert removed.status_code == 204


def test_whoever_edits_employees_transfers_anyone(limited):
    db, user, client = limited
    db.get(Employee, "G5").duty_unit = None  # A first posting needs no letter.
    db.commit()

    def transfer() -> int:
        moves = [{"employee_id": "G5", "to_unit": COMPANY}]
        return client.post("/api/v1/duty/transfer", json={"moves": moves}).status_code

    assert transfer() == 404
    perm_service.set_user_override(db, user.id, "employees.edit", "grant")
    assert transfer() == 200


def test_the_employees_page_suggests_every_place_without_naming_anyone(limited):
    db, user, client = limited
    _move(db, "G4", department="Security", position="Guard", position_ar="حارس")
    perm_service.set_user_override(db, user.id, "employees.view", "deny")
    assert client.get("/api/v1/employees/suggestions").status_code == 403

    perm_service.set_user_override(db, user.id, "employees.view", "grant")
    response = client.get("/api/v1/employees/suggestions")
    assert response.status_code == 200, response.text
    rows = response.json()
    assert {
        "department": "Security",
        "duty_unit": COMPANY,
        "duty_post": "ليوان",
        "position": "Guard",
        "position_ar": "حارس",
    } in rows
    assert {(r["duty_unit"], r["duty_post"]) for r in rows} >= {
        (OFFICE, "الأحوال"),
        (COMPANY, "ليوان"),
    }
    assert "Person" not in response.text


@pytest.fixture()
def scans(limited, monkeypatch):
    """Two scans OCR matched to G2, who is outside the places, and one to G1."""
    db, user, client = limited
    monkeypatch.setattr(scan_inbox_service, "_apply_file", lambda *args, **kwargs: None)

    def scan(state: str, route: str | None, g: str) -> ScanInbox:
        row = ScanInbox(
            source="email_attachment",
            owner_user_id=user.id,
            file_path="scan_inbox/x.pdf",
            filename="x.pdf",
            state=state,
            confidence_tier="confirm",
            proposed_route=route,
            proposed_employee_id=g,
            candidates=[
                {"employee_id": c, "name_en": f"Person {c}", "name_ar": None, "score": 0.8}
                for c in ("G1", "G2")
            ],
        )
        db.add(row)
        return row

    rows = (
        scan("awaiting_confirmation", "employee_doc", "G2"),
        scan("awaiting_confirmation", "employee_doc", "G1"),
        scan("auto_filed", "employee_doc", "G2"),
    )
    db.commit()
    return db, client, [row.id for row in rows]


def test_a_scan_is_not_confirmed_onto_someone_outside_the_places(scans):
    db, client, (outside, inside, _filed) = scans
    refused = client.post(f"/api/v1/scan-inbox/{outside}/confirm")
    assert refused.status_code == 404
    assert refused.json()["error"]["code"] == "EMPLOYEE_NOT_FOUND"
    assert db.get(ScanInbox, outside).state == "awaiting_confirmation"
    assert client.post(f"/api/v1/scan-inbox/{inside}/confirm").status_code == 200


def test_a_scan_offers_only_people_the_user_may_choose(scans):
    _db, client, (outside, inside, filed) = scans
    items = {item["id"]: item for item in client.get("/api/v1/scan-inbox").json()["items"]}
    assert [c["employee_id"] for c in items[outside]["candidates"]] == ["G1"]
    assert items[outside]["proposed_employee_id"] is None
    assert items[outside]["proposed_employee_name_en"] is None
    assert items[outside]["proposed_route"] is None
    assert items[inside]["proposed_employee_name_en"] == "Person G1"
    # Already filed: it still says where.
    assert items[filed]["proposed_employee_name_en"] == "Person G2"


def test_a_message_preview_names_nobody_outside_the_places(limited):
    db, user, client = limited
    book = _record_about(db, user, "G2", {"_signing": {"notify_employee": True}})
    db.commit()

    def preview(g: str, **extra: int) -> Response:
        body = {
            "template_id": "HR Request Form",
            "employee_id": g,
            "fields": {"doc_selections": ["Salary Certificate"]},
            **extra,
        }
        return client.post("/api/v1/notify/preview", json=body)

    assert "Person G1" in preview("G1").text
    refused = preview("G2")
    assert refused.status_code == 404
    assert refused.text.replace("G2", "G404") == preview("G404").text
    # The record being corrected is already about G2, not about G3.
    assert "Person G2" in preview("G2", revise_of_book_id=book.id).text
    assert preview("G3", revise_of_book_id=book.id).status_code == 404


def test_a_record_open_for_correction_names_the_people_on_it(limited):
    db, user, client = limited
    book = _record_about(db, user, "G2", {"signer_id": "G3", "_signing": {}})
    db.commit()
    assert client.get("/api/v1/employees/lookup/G2").status_code == 404

    response = client.get(f"/api/v1/books/{book.id}/versions/{book.current_version_id}/fields")
    assert response.status_code == 200, response.text
    assert response.json()["fields"] == {"signer_id": "G3"}
    assert sorted(response.json()["employees"], key=lambda person: person["id"]) == [
        {"id": "G2", "name_en": "Person G2", "name_ar": None},
        {"id": "G3", "name_en": "Person G3", "name_ar": None},
    ]


def test_a_record_carries_the_position_of_whoever_prepared_it(limited):
    db, user, client = limited
    colleague = User(
        email="c@example.test",
        password_hash="x",
        role="operator",
        status="active",
        employee_id="G3",
    )
    db.add(colleague)
    db.flush()
    book = _record_about(db, user, "G1")
    book.submitted_by_user_id = colleague.id
    _move(db, "G3", name_ar="الاسم", position="Clerk", position_ar="كاتب")

    read = client.get(f"/api/v1/books/{book.id}").json()
    assert (read["submitted_by_name_ar"], read["submitted_by_title"]) == ("الاسم", "Clerk")
    assert read["submitted_by_title_ar"] == "كاتب"


FORMS = json.loads(
    (Path(__file__).parents[1] / "templates" / "_fields.json").read_text(encoding="utf-8")
)


def _filled(template: str) -> tuple[dict[str, object], set[str]]:
    """A form with a different person in every place it takes one, and those people."""
    fields: dict[str, object] = {}
    people: set[str] = set()

    def person() -> str:
        people.add(f"G{100 + len(people)}")
        return f"G{99 + len(people)}"

    for field in FORMS[template]["fields"]:
        if field["type"] == "employee_picker":
            fields[field["key"]] = person()
        elif field["type"] == "employees_table":
            fields[field["key"]] = [{"employee_id": person(), "name": "x"} for _ in range(2)]
    completion = {
        name: person() if name.endswith("reporter_id") else "x"
        for name in CompletionIn.model_fields
    }
    fields["completion"] = completion
    return fields, people


@pytest.mark.parametrize("template", FORMS)
def test_everyone_a_record_is_trusted_to_name_was_checked_when_it_was_saved(template):
    fields, people = _filled(template)
    # However deep a caller hides them.
    hidden = {"x": [{"y": fields}], "z": {"signer_employee_id": "G500", "reporter_id": 7}}
    for payload, named in ((fields, people), (hidden, people | {"G500", "7"})):
        book = Book(employee_id="G1")
        book.versions.append(BookVersion(version_no=1, template_id=template, fields=payload))
        assert employee_place_service.named_by(book) == named | {"G1"}
        assert employee_place_service.chosen_employees("G1", payload) == named | {"G1"}


@pytest.mark.parametrize(
    "fields",
    [
        {"completion": {"reporter_id": "G2"}},
        {"completion": {"inmates": [{"employee_id": "G2"}]}},
        {"employee_id": "G2"},
        {"signer_employee_id": "G2"},
        {"anything": [[{"deeper": {"signer_id": " G2 "}}]]},
    ],
)
def test_no_form_field_names_someone_outside_the_places(limited, monkeypatch, fields):
    db, user, client = limited
    monkeypatch.setattr(documents, "_run_generation", lambda *args: None)
    perm_service.set_user_override(db, user.id, "books.create", "grant")
    # The record being corrected is about G3, so only G3 may stay on it.
    book = _record_about(db, user, "G3")
    db.commit()

    def generate(**extra: object) -> int:
        body = {"template_id": "HR Request Form", "employee_id": "G1", "fields": fields, **extra}
        return client.post("/api/v1/documents/generate", json=body).status_code

    assert generate() == 404
    assert generate(revise_of_book_id=book.id) == 404
    assert generate(fields={}, revise_of_book_id=book.id, employee_id="G3") == 202
