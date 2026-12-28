"""Choosing employees only from given places of work."""

from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient
from httpx import Response
from sqlalchemy import select

from app.api.deps import get_current_user
from app.api.v1 import documents
from app.db.models import AuditLog, Book, BookCategory, BookVersion, Employee, User
from app.db.session import get_db
from app.main import create_app
from app.services import perm_service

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


def test_a_correction_keeps_the_employee_it_names(world, monkeypatch):
    db, user, _admin = world
    monkeypatch.setattr(documents, "_run_generation", lambda *args: None)
    for capability in ("books.edit", "books.create"):
        perm_service.set_user_override(db, user.id, capability, "grant")
    db.add(BookCategory(id="HR", prefix="HR"))
    book = Book(
        category_id="HR",
        ref_number="HR-1",
        subject="HR Request Form",
        employee_id="G2",
        created_by_user_id=user.id,
    )
    db.add(book)
    db.flush()
    version = BookVersion(
        book_id=book.id, version_no=1, template_id="HR Request Form", fields={}, status="none"
    )
    db.add(version)
    db.flush()
    book.current_version_id = version.id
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


def test_places_offered_are_the_ones_in_use(world):
    db, _user, admin = world
    for g, unit, post in (("G10", OFFICE, MESSENGERS), ("G11", None, "ليوان")):
        db.add(
            Employee(
                id=g,
                name_en=g,
                status="Resigned" if g == "G10" else "Active",
                site="al_wathba_2",
                duty_unit=unit,
                duty_post=post,
            )
        )
    db.commit()
    rows = _client(db, admin).get("/api/v1/auth/employee-places").json()
    offered = {(r["site"], r["duty_unit"], r["duty_post"]): r["employee_ids"] for r in rows}
    # The stray space is gone, departed staff are left out, and a location without
    # its unit counts under the site.
    assert offered["al_wathba_2", OFFICE, MESSENGERS] == ["G1"]
    assert offered["al_wathba_2", None, None] == ["G11", "G5"]
    assert offered["al_wathba_1", COMPANY, "ليوان"] == ["G4"]


def test_only_an_admin_sets_places(world):
    db, user, _admin = world
    assert _client(db, user).get("/api/v1/auth/employee-places").status_code == 403
    response = _client(db, user).put(
        f"/api/v1/auth/users/{user.id}/employee-places", json={"places": None}
    )
    assert response.status_code == 403
