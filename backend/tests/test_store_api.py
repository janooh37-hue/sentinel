"""Assets store API: stock arithmetic, count rules, Batch identity, gates, files."""

from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from pathlib import Path
from threading import Barrier
from typing import Any
from urllib.parse import quote

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

from app.api.deps import get_current_user
from app.config import get_settings
from app.db.models import Base, StoreBatch, StoreCategory, StoreItem, User, UserPermission
from app.db.session import attach_sqlite_pragmas, get_db
from app.main import create_app
from app.schemas.store import StoreDeliveryCreate
from app.services import store_service

TODAY = date(2026, 12, 15)


def _pdf_pages(count: int) -> bytes:
    import pymupdf

    doc = pymupdf.open()
    for _ in range(count):
        doc.new_page(width=200, height=100)
    try:
        return bytes(doc.tobytes())
    finally:
        doc.close()


_PDF = _pdf_pages(1)


def _make_user(
    db: Session,
    *,
    role: str,
    email: str,
    grants: tuple[str, ...] = (),
    denies: tuple[str, ...] = (),
) -> User:
    user = User(email=email, password_hash="x", role=role, status="active")
    db.add(user)
    db.commit()
    db.refresh(user)
    db.add_all(UserPermission(user_id=user.id, capability=c, effect="grant") for c in grants)
    db.add_all(UserPermission(user_id=user.id, capability=c, effect="deny") for c in denies)
    db.commit()
    return user


def _client_for(db: Session, user: User) -> TestClient:
    app = create_app()
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app, raise_server_exceptions=True)


@pytest.fixture(autouse=True)
def _fixed_today(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr(store_service, "organization_today", lambda: TODAY)
    settings = get_settings()
    monkeypatch.setattr(settings, "data_dir", tmp_path / "store-data")
    settings.ensure_dirs()


@pytest.fixture()
def category(api_db: Session) -> StoreCategory:
    row = StoreCategory(name_en="Pantry", name_ar="ضيافة")
    api_db.add(row)
    api_db.commit()
    return row


@pytest.fixture()
def editor(api_db: Session) -> TestClient:
    user = _make_user(
        api_db, role="operator", email="store-editor@test.ae", grants=("store.view", "store.edit")
    )
    return _client_for(api_db, user)


def _error(response: Any) -> dict[str, Any]:
    return response.json()["error"]


def _item(client: TestClient, category: StoreCategory, name: str = "Coffee", **extra: Any) -> dict:
    response = client.post(
        "/api/v1/store/items", json={"name_en": name, "category_id": category.id, **extra}
    )
    assert response.status_code == 201, response.text
    return response.json()


def _deliver(client: TestClient, on: date, *lines: tuple[int, str | None, int]) -> Any:
    return client.post(
        "/api/v1/store/deliveries",
        json={
            "received_on": on.isoformat(),
            "lines": [{"item_id": i, "expiry": e, "quantity": q} for i, e, q in lines],
        },
    )


def _count(client: TestClient, on: date, *lines: tuple[int, str | None, int]) -> Any:
    return client.post(
        "/api/v1/store/counts",
        json={
            "counted_on": on.isoformat(),
            "lines": [{"item_id": i, "expiry": e, "quantity": q} for i, e, q in lines],
        },
    )


def _dispose(client: TestClient, on: date, item_id: int, expiry: str | None, quantity: int) -> Any:
    return client.post(
        "/api/v1/store/disposals",
        json={
            "disposed_on": on.isoformat(),
            "item_id": item_id,
            "expiry": expiry,
            "quantity": quantity,
            "reason": "damaged",
        },
    )


def _items_by_code(client: TestClient, **params: Any) -> dict[str, dict]:
    response = client.get("/api/v1/store/items", params=params)
    assert response.status_code == 200, response.text
    return {row["code"]: row for row in response.json()}


def test_usage_follows_count_windows_with_same_day_events_after_the_count(
    editor: TestClient, category: StoreCategory
) -> None:
    item = _item(editor, category)["id"]
    transient_item = _item(editor, category, "Tea")["id"]
    assert _count(editor, date(2026, 10, 1), (item, None, 10)).status_code == 201
    # Same day as the October count: happens after it, so it belongs to Oct→Nov.
    assert _deliver(editor, date(2026, 10, 1), (item, None, 5)).status_code == 201
    assert _dispose(editor, date(2026, 10, 20), item, None, 2).status_code == 201
    assert _count(editor, date(2026, 11, 1), (item, None, 6)).status_code == 201
    delivered = _deliver(editor, date(2026, 11, 1), (item, None, 4), (transient_item, None, 2))
    assert delivered.status_code == 201, delivered.text
    assert _dispose(editor, date(2026, 11, 2), transient_item, None, 2).status_code == 201
    # More on the shelf than the arithmetic allows: negative usage, not clamped.
    assert _count(editor, date(2026, 12, 1), (item, None, 12)).status_code == 201
    assert _dispose(editor, date(2026, 12, 1), item, None, 1).status_code == 201

    dashboard = editor.get("/api/v1/store/dashboard").json()
    assert dashboard["usage"]["months"] == ["2026-11", "2026-12"]
    # Nov: 10 + 5 - 2 (disposal is not usage) - 6 = 7; Dec: 6 + 4 - 12 = -2.
    assert {row["item_id"]: row["values"] for row in dashboard["usage"]["rows"]} == {
        item: [7, -2],
        transient_item: [None, 0],
    }
    # Current on-hand: December count 12, minus the same-day disposal.
    assert _items_by_code(editor)["ST-0001"]["on_hand"] == 11
    batches = editor.get("/api/v1/store/batches", params={"item_id": item}).json()
    assert [(b["expiry_date"], b["on_hand"], b["days_to_expiry"]) for b in batches] == [
        (None, 11, None)
    ]
    assert dashboard["last_count_on"] == "2026-12-01"
    assert dashboard["last_delivery_on"] == "2026-11-01"
    assert dashboard["suggestions"] == []


def test_on_hand_without_any_count_is_deliveries_less_disposals(
    editor: TestClient, category: StoreCategory
) -> None:
    item = _item(editor, category)["id"]
    _deliver(editor, date(2026, 11, 3), (item, "2027-06-30", 8))
    _deliver(editor, date(2026, 12, 2), (item, "2027-06-30", 3))
    _dispose(editor, date(2026, 12, 3), item, "2027-06-30", 4)
    assert _items_by_code(editor)["ST-0001"]["on_hand"] == 7
    assert editor.get("/api/v1/store/dashboard").json()["usage"] == {"months": [], "rows": []}


def test_count_must_include_every_batch_expected_on_the_shelf_without_leaking_quantities(
    editor: TestClient, category: StoreCategory
) -> None:
    coffee = _item(editor, category, "Coffee")["id"]
    tea = _item(editor, category, "Tea")["id"]
    _deliver(editor, date(2026, 11, 2), (coffee, None, 4), (tea, "2027-01", 6))
    # Delivered on the count's own day: happens after the count, so not expected.
    _deliver(editor, date(2026, 12, 1), (coffee, "2028-01-01", 2))

    expected = editor.get("/api/v1/store/counts/expected", params={"counted_on": "2026-12-01"})
    assert expected.status_code == 200
    rows = expected.json()
    assert [(r["item_code"], r["expiry_date"], r["expiry_month_only"]) for r in rows] == [
        ("ST-0001", None, False),
        ("ST-0002", "2027-01-31", True),
    ]
    assert all("quantity" not in row and "on_hand" not in row for row in rows)

    missing = _count(editor, date(2026, 12, 1), (coffee, None, 3), (coffee, "2030-01", 1))
    assert missing.status_code == 422
    error = _error(missing)
    assert error["code"] == "STORE_COUNT_MISSING_BATCHES"
    tea_batch = rows[1]["batch_id"]
    assert error["details"]["batches"] == [
        {"batch_id": tea_batch, "item_code": "ST-0002", "expiry_date": "2027-01-31"}
    ]
    # A rejected count leaves no Batch it would have created behind.
    coffee_batches = editor.get("/api/v1/store/batches", params={"item_id": coffee}).json()
    assert [b["expiry_date"] for b in coffee_batches] == ["2028-01-01", None]

    # Zero is a valid count; a Batch never delivered may be added.
    created = _count(
        editor,
        date(2026, 12, 1),
        (coffee, None, 0),
        (tea, "2027-01-31", 5),
        (tea, "2029-03", 1),
    )
    assert created.status_code == 201, created.text
    again = _count(editor, date(2026, 12, 9), (coffee, None, 0), (tea, "2027-01", 5))
    assert again.status_code == 409
    assert _error(again)["code"] == "STORE_COUNT_MONTH_EXISTS"

    # PUT replaces the lines; the Batch only this count used disappears with its line.
    replaced = editor.put(
        f"/api/v1/store/counts/{created.json()['id']}",
        json={
            "counted_on": "2026-12-01",
            "lines": [
                {"item_id": coffee, "expiry": None, "quantity": 1},
                {"item_id": tea, "expiry": "2027-01", "quantity": 5},
            ],
        },
    )
    assert replaced.status_code == 200, replaced.text
    tea_batches = editor.get("/api/v1/store/batches", params={"item_id": tea}).json()
    assert [b["expiry_date"] for b in tea_batches] == ["2027-01-31"]
    incomplete = editor.put(
        f"/api/v1/store/counts/{created.json()['id']}",
        json={"counted_on": "2026-12-01", "lines": [{"item_id": coffee, "quantity": 1}]},
    )
    assert _error(incomplete)["code"] == "STORE_COUNT_MISSING_BATCHES"


def test_batch_is_item_and_expiry_date_month_only_and_undated(
    editor: TestClient, category: StoreCategory, api_db: Session
) -> None:
    item = _item(editor, category)["id"]
    assert (
        _deliver(editor, date(2026, 11, 1), (item, "2027-04", 2), (item, None, 1)).status_code
        == 201
    )
    # The exact last day of a month-only Batch is the same Batch; undated stays single.
    assert (
        _deliver(editor, date(2026, 11, 2), (item, "2027-04-30", 3), (item, None, 4)).status_code
        == 201
    )
    batches = editor.get("/api/v1/store/batches", params={"item_id": item}).json()
    assert [(b["expiry_date"], b["expiry_month_only"], b["on_hand"]) for b in batches] == [
        ("2027-04-30", True, 5),
        (None, False, 5),
    ]
    assert len(api_db.scalars(select(StoreBatch)).all()) == 2

    duplicate = _deliver(editor, date(2026, 11, 3), (item, "2027-04", 1), (item, "2027-04-30", 1))
    assert duplicate.status_code == 422
    assert _error(duplicate)["code"] == "STORE_DUPLICATE_LINE"
    bad = _deliver(editor, date(2026, 11, 3), (item, "2027-13", 1))
    assert bad.status_code == 422


def test_contains_is_locked_once_the_item_has_stock_records(
    editor: TestClient, category: StoreCategory
) -> None:
    created = _item(
        editor, category, contains_qty=12, contains_unit_en="Pack", contains_unit_ar="علبة"
    )
    patched = editor.patch(
        f"/api/v1/store/items/{created['id']}",
        json={"contains_qty": 24},
        headers={"If-Match": created["version"]},
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["contains_qty"] == 24

    stale = editor.patch(
        f"/api/v1/store/items/{created['id']}",
        json={"minimum_level": 3},
        headers={"If-Match": created["version"]},
    )
    assert stale.status_code == 409
    assert _error(stale)["code"] == "STORE_ITEM_VERSION_CONFLICT"

    _deliver(editor, date(2026, 11, 1), (created["id"], None, 30))
    version = patched.json()["version"]
    locked = editor.patch(
        f"/api/v1/store/items/{created['id']}",
        json={"contains_qty": None, "contains_unit_en": None, "contains_unit_ar": None},
        headers={"If-Match": version},
    )
    assert locked.status_code == 409
    assert _error(locked)["code"] == "STORE_ITEM_CONTAINS_LOCKED"
    renamed = editor.patch(
        f"/api/v1/store/items/{created['id']}",
        json={"name_en": "Coffee jar", "minimum_level": 24},
        headers={"If-Match": version},
    )
    assert renamed.status_code == 200
    assert renamed.json()["contains_qty"] == 24

    half = editor.post(
        "/api/v1/store/items",
        json={"name_en": "Cups", "category_id": category.id, "contains_qty": 50},
    )
    assert _error(half)["code"] == "STORE_ITEM_CONTAINS_INCOMPLETE"


def test_codes_are_sequential_and_never_reused_and_archive_needs_empty_shelf(
    editor: TestClient, category: StoreCategory
) -> None:
    first = _item(editor, category, "Coffee")
    second = _item(editor, category, "Tea")
    assert (first["code"], second["code"]) == ("ST-0001", "ST-0002")

    _deliver(editor, date(2026, 11, 1), (first["id"], None, 2))
    refused = editor.post(f"/api/v1/store/items/{first['id']}/archive")
    assert refused.status_code == 409
    assert _error(refused)["code"] == "STORE_ITEM_HAS_STOCK"

    archived = editor.post(f"/api/v1/store/items/{second['id']}/archive")
    assert archived.status_code == 200
    assert archived.json()["archived_at"] is not None
    assert _item(editor, category, "Sugar")["code"] == "ST-0003"
    assert set(_items_by_code(editor)) == {"ST-0001", "ST-0003"}
    assert set(_items_by_code(editor, include_archived=True)) == {"ST-0001", "ST-0002", "ST-0003"}
    picker = editor.get("/api/v1/store/items/picker").json()
    assert [row["code"] for row in picker] == ["ST-0001", "ST-0003"]

    blocked = _deliver(editor, date(2026, 11, 2), (second["id"], None, 1))
    assert blocked.status_code == 409
    assert _error(blocked)["code"] == "STORE_ITEM_ARCHIVED"
    restored = editor.post(f"/api/v1/store/items/{second['id']}/restore")
    assert restored.json()["archived_at"] is None


def test_archived_items_are_not_expected_in_a_count(
    editor: TestClient, category: StoreCategory
) -> None:
    item = _item(editor, category)["id"]
    _deliver(editor, date(2026, 11, 1), (item, None, 2))
    _dispose(editor, date(2026, 12, 10), item, None, 2)
    expected_url = "/api/v1/store/counts/expected"
    assert len(editor.get(expected_url, params={"counted_on": "2026-12-01"}).json()) == 1
    assert editor.post(f"/api/v1/store/items/{item}/archive").status_code == 200
    expected = editor.get("/api/v1/store/counts/expected", params={"counted_on": "2026-12-01"})
    assert expected.json() == []


def test_future_dates_are_refused(editor: TestClient, category: StoreCategory) -> None:
    item = _item(editor, category)["id"]
    tomorrow = TODAY + timedelta(days=1)
    _deliver(editor, TODAY, (item, None, 5))
    for response in (
        _deliver(editor, tomorrow, (item, None, 1)),
        _count(editor, tomorrow, (item, None, 1)),
        _dispose(editor, tomorrow, item, None, 1),
    ):
        assert response.status_code == 422
        assert _error(response)["code"] == "STORE_DATE_IN_FUTURE"


def test_disposal_is_bounded_by_on_hand_and_deleting_records_drops_unused_batches(
    editor: TestClient, category: StoreCategory, api_db: Session
) -> None:
    item = _item(editor, category)["id"]
    delivery = _deliver(editor, date(2026, 11, 1), (item, "2027-02-14", 3)).json()
    too_many = _dispose(editor, date(2026, 11, 5), item, "2027-02-14", 4)
    assert too_many.status_code == 422
    assert _error(too_many)["code"] == "STORE_DISPOSAL_EXCEEDS_STOCK"
    assert _error(too_many)["details"]["on_hand"] == 3
    unknown = _dispose(editor, date(2026, 11, 5), item, "2027-03-01", 1)
    assert _error(unknown)["code"] == "STORE_BATCH_NOT_FOUND"

    disposal = _dispose(editor, date(2026, 11, 5), item, "2027-02-14", 3)
    assert disposal.status_code == 201
    assert _items_by_code(editor)["ST-0001"]["on_hand"] == 0

    refused = editor.delete(f"/api/v1/store/deliveries/{delivery['id']}")
    assert refused.status_code == 422
    assert _error(refused)["code"] == "STORE_INSUFFICIENT_STOCK"
    # A rejected deletion preserves both the delivery and its Batch.
    assert len(api_db.scalars(select(StoreBatch)).all()) == 1
    assert editor.delete(f"/api/v1/store/disposals/{disposal.json()['id']}").status_code == 204
    assert editor.delete(f"/api/v1/store/deliveries/{delivery['id']}").status_code == 204
    api_db.expire_all()
    assert api_db.scalars(select(StoreBatch)).all() == []


def test_capability_gates(api_db: Session, category: StoreCategory) -> None:
    viewer = _client_for(
        api_db, _make_user(api_db, role="operator", email="v@test.ae", grants=("store.view",))
    )
    assert viewer.get("/api/v1/store/items").status_code == 200
    assert viewer.get("/api/v1/store/dashboard").status_code == 200
    write = viewer.post(
        "/api/v1/store/items", json={"name_en": "Coffee", "category_id": category.id}
    )
    assert write.status_code == 403
    assert _error(write)["details"] == {"capability": "store.edit"}

    # Operators hold documents.generate (the MRF) but not store.view.
    generator = _client_for(api_db, _make_user(api_db, role="operator", email="g@test.ae"))
    assert generator.get("/api/v1/store/items").status_code == 403
    assert generator.get("/api/v1/store/items/picker").status_code == 200

    neither = _client_for(
        api_db,
        _make_user(api_db, role="operator", email="n@test.ae", denies=("documents.generate",)),
    )
    refused = neither.get("/api/v1/store/items/picker")
    assert refused.status_code == 403
    assert _error(refused)["code"] == "FORBIDDEN"


def test_delivery_note_upload_validation_download_and_removal(
    editor: TestClient, category: StoreCategory
) -> None:
    item = _item(editor, category)["id"]
    delivery = _deliver(editor, date(2026, 11, 1), (item, None, 1)).json()
    url = f"/api/v1/store/deliveries/{delivery['id']}/note-file"

    renamed = editor.put(url, files={"file": ("note.png", _PDF, "image/png")})
    assert renamed.status_code == 422
    assert _error(renamed)["code"] == "STORE_NOTE_FILE_BAD_FORMAT"
    huge = _PDF + b"0" * store_service.NOTE_FILE_MAX_BYTES
    too_large = editor.put(url, files={"file": ("note.pdf", huge, "application/pdf")})
    assert _error(too_large)["code"] == "STORE_NOTE_FILE_TOO_LARGE"

    uploaded = editor.put(url, files={"file": ("../HQ note.pdf", _PDF, "application/pdf")})
    assert uploaded.status_code == 200, uploaded.text
    note = uploaded.json()["note_file"]
    assert (note["name"], note["size"], note["url"]) == ("HQ note.pdf", len(_PDF), url)
    stored = list((get_settings().data_dir / "store_files" / str(delivery["id"])).iterdir())
    assert len(stored) == 1

    raw = editor.get(url)
    assert raw.content == _PDF
    assert raw.headers["x-content-type-options"] == "nosniff"
    encoded = editor.get(url, params={"encoding": "base64"})
    assert base64.b64decode(encoded.text) == _PDF

    removed = editor.delete(url)
    assert removed.json()["note_file"] is None
    assert not stored[0].exists()
    assert editor.get(url).status_code == 404


def test_dashboard_expired_expiring_low_stock_and_suggestions(
    editor: TestClient, category: StoreCategory
) -> None:
    item = _item(
        editor,
        category,
        contains_qty=12,
        contains_unit_en="Pack",
        contains_unit_ar="علبة",
        minimum_level=20,
    )["id"]
    _count(editor, date(2026, 10, 1), (item, "2026-12-10", 24), (item, "2027-01", 36))
    _deliver(editor, date(2026, 10, 1), (item, "2027-01", 12))
    _count(editor, date(2026, 11, 1), (item, "2026-12-10", 12), (item, "2027-01", 24))
    _count(editor, date(2026, 12, 1), (item, "2026-12-10", 6), (item, "2027-01", 6))

    dashboard = editor.get("/api/v1/store/dashboard").json()
    assert dashboard["today"] == "2026-12-15"
    assert dashboard["expiring_soon_days"] == 60
    assert [(r["expiry_date"], r["on_hand"], r["days_left"]) for r in dashboard["expired"]] == [
        ("2026-12-10", 6, -5)
    ]
    assert [
        (r["expiry_date"], r["expiry_month_only"], r["on_hand"], r["days_left"])
        for r in dashboard["expiring_soon"]
    ] == [("2027-01-31", True, 6, 47)]
    assert [(r["item_code"], r["on_hand"], r["minimum_level"]) for r in dashboard["low_stock"]] == [
        ("ST-0001", 12, 20)
    ]
    # Oct→Nov: 60 + 12 - 36 = 36; Nov→Dec: 36 - 12 = 24; mean 30 - 12 on hand = 18.
    assert dashboard["usage"]["rows"][0]["values"] == [36, 24]
    assert [
        (s["average_usage"], s["on_hand"], s["suggested"], s["suggested_units"])
        for s in dashboard["suggestions"]
    ] == [(30.0, 12, 18, 2)]


def test_backdated_disposal_is_checked_against_stock_on_its_own_day(
    editor: TestClient, category: StoreCategory
) -> None:
    item = _item(editor, category)["id"]
    assert _count(editor, date(2026, 10, 1), (item, None, 10)).status_code == 201
    assert _count(editor, date(2026, 11, 1), (item, None, 0)).status_code == 201
    # Today's on-hand is 0, but on Oct 15 the shelf held 10.
    accepted = _dispose(editor, date(2026, 10, 15), item, None, 2)
    assert accepted.status_code == 201, accepted.text
    dashboard = editor.get("/api/v1/store/dashboard").json()
    assert dashboard["usage"]["rows"][0]["values"] == [8]

    other = _item(editor, category, "Tea")["id"]
    _deliver(editor, date(2026, 11, 10), (other, None, 5))
    before_delivery = _dispose(editor, date(2026, 11, 5), other, None, 1)
    assert before_delivery.status_code == 422
    assert _error(before_delivery)["code"] == "STORE_DISPOSAL_EXCEEDS_STOCK"
    assert _error(before_delivery)["details"]["on_hand"] == 0

    # Fine on its own day, but a later disposal would then exceed what was left.
    assert _dispose(editor, date(2026, 11, 12), other, None, 3).status_code == 201
    later_negative = _dispose(editor, date(2026, 11, 11), other, None, 3)
    assert later_negative.status_code == 422
    assert _error(later_negative)["details"]["on_hand"] == 2


def test_delivery_note_with_arabic_filename_downloads_raw_and_base64(
    editor: TestClient, category: StoreCategory
) -> None:
    item = _item(editor, category)["id"]
    delivery = _deliver(editor, date(2026, 11, 1), (item, None, 1)).json()
    url = f"/api/v1/store/deliveries/{delivery['id']}/note-file"
    uploaded = editor.put(url, files={"file": ("استلام.pdf", _PDF, "application/pdf")})
    assert uploaded.status_code == 200, uploaded.text
    assert uploaded.json()["note_file"]["name"] == "استلام.pdf"

    raw = editor.get(url)
    assert raw.status_code == 200
    assert raw.content == _PDF
    assert raw.headers["content-disposition"] == (
        f"attachment; filename=\".pdf\"; filename*=UTF-8''{quote('استلام.pdf')}"
    )
    encoded = editor.get(url, params={"encoding": "base64"})
    assert encoded.status_code == 200
    assert base64.b64decode(encoded.text) == _PDF


def test_concurrent_first_use_of_a_batch_creates_it_once(tmp_path: Path) -> None:
    engine = create_engine(
        f"sqlite:///{tmp_path / 'store-race.db'}", connect_args={"check_same_thread": False}
    )
    attach_sqlite_pragmas(engine)
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    with factory() as setup:
        category = StoreCategory(name_en="Pantry", name_ar="ضيافة")
        setup.add(category)
        setup.flush()
        item = StoreItem(
            code="ST-0001",
            name_en="Coffee",
            category_id=category.id,
            counting_unit_en="Carton",
            counting_unit_ar="كرتون",
        )
        setup.add(item)
        setup.commit()
        item_id = item.id
    payload = StoreDeliveryCreate.model_validate(
        {
            "received_on": "2026-11-01",
            "lines": [{"item_id": item_id, "expiry": "2027-05", "quantity": 2}],
        }
    )
    barrier = Barrier(2)

    def deliver() -> int:
        with factory() as db:
            barrier.wait()
            return store_service.create_delivery(db, payload, actor="race@test.ae").id

    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = [future.result() for future in [pool.submit(deliver) for _ in range(2)]]
        assert len(set(results)) == 2
        with factory() as check:
            batches = check.scalars(select(StoreBatch)).all()
            assert [(b.item_id, b.expiry_date) for b in batches] == [(item_id, date(2027, 5, 31))]
    finally:
        engine.dispose()


def test_item_art_validation_and_read_surfaces(editor: TestClient, category: StoreCategory) -> None:
    item = _item(editor, category, art_kind="jar", art_color="#AaBbCc")
    assert (item["art_kind"], item["art_color"]) == ("jar", "#aabbcc")
    picker = editor.get("/api/v1/store/items/picker").json()
    assert picker[0]["art_kind"] == "jar"
    for extra, code in [
        ({"art_kind": "photo"}, "STORE_ITEM_ART_KIND"),
        ({"art_color": "#fff"}, "STORE_ITEM_ART_COLOR"),
    ]:
        response = editor.post(
            "/api/v1/store/items", json={"name_en": "Invalid", "category_id": category.id, **extra}
        )
        assert _error(response)["code"] == code
    updated = editor.patch(
        f"/api/v1/store/items/{item['id']}",
        headers={"If-Match": item["version"]},
        json={"art_kind": "carton", "art_color": None},
    )
    assert updated.status_code == 200
    assert updated.json()["art_kind"] == "carton"
    assert updated.json()["art_color"] is None


@pytest.mark.parametrize(
    ("quantity", "noted", "reason", "code"),
    [
        (8, 10, None, "STORE_DELIVERY_DIFFERENCE_REASON"),
        (0, None, None, "STORE_DELIVERY_ZERO_QUANTITY"),
        (0, 0, None, "STORE_DELIVERY_ZERO_QUANTITY"),
        (0, 10, "  ", "STORE_DELIVERY_DIFFERENCE_REASON"),
    ],
)
def test_delivery_note_quantity_rules(
    editor: TestClient,
    category: StoreCategory,
    quantity: int,
    noted: int | None,
    reason: str | None,
    code: str,
) -> None:
    item = _item(editor, category)["id"]
    response = editor.post(
        "/api/v1/store/deliveries",
        json={
            "received_on": TODAY.isoformat(),
            "lines": [
                {
                    "item_id": item,
                    "quantity": quantity,
                    "noted_quantity": noted,
                    "difference_reason": reason,
                }
            ],
        },
    )
    assert _error(response)["code"] == code


def test_delivery_zero_is_ledger_noop_and_exposes_note_fields(
    editor: TestClient,
    category: StoreCategory,
) -> None:
    item = _item(editor, category)["id"]
    assert _count(editor, date(2026, 10, 1), (item, None, 10)).status_code == 201
    response = editor.post(
        "/api/v1/store/deliveries",
        json={
            "received_on": "2026-10-10",
            "lines": [
                {
                    "item_id": item,
                    "quantity": 0,
                    "noted_quantity": 10,
                    "difference_reason": "Nothing arrived",
                }
            ],
        },
    )
    assert response.status_code == 201, response.text
    line = response.json()["lines"][0]
    assert (line["quantity"], line["noted_quantity"], line["difference_reason"]) == (
        0,
        10,
        "Nothing arrived",
    )
    assert _items_by_code(editor)["ST-0001"]["on_hand"] == 10
    assert _count(editor, date(2026, 11, 1), (item, None, 8)).status_code == 201
    dashboard = editor.get("/api/v1/store/dashboard").json()
    assert dashboard["usage"]["rows"][0]["values"] == [2]
    feed = editor.get("/api/v1/store/movements").json()
    assert feed[0]["lines"][0]["noted_quantity"] == 10
    assert editor.get("/api/v1/store/deliveries").json()[0]["lines"][0] == line
    manual = _deliver(editor, TODAY, (item, None, 2)).json()["lines"][0]
    assert manual["noted_quantity"] is None and manual["difference_reason"] is None
    assert "source_text" not in manual
    too_long = editor.post(
        "/api/v1/store/deliveries",
        json={
            "received_on": TODAY.isoformat(),
            "lines": [
                {
                    "item_id": item,
                    "quantity": 1,
                    "noted_quantity": 2,
                    "difference_reason": "x" * 201,
                }
            ],
        },
    )
    assert too_long.status_code == 422


def _ocr_page(*rows: str) -> Any:
    from app.core.extraction.ocr import OcrPage, OcrWord

    return OcrPage(
        width=1000,
        height=800,
        words=tuple(
            OcrWord(
                text=word,
                confidence=90.0,
                left=10 + column * 100,
                top=20 + row * 30,
                width=80,
                height=20,
                block=1,
                paragraph=1,
                line=row + 1,
            )
            for row, text in enumerate(rows)
            for column, word in enumerate(text.split())
        ),
    )


def test_delivery_scan_matches_items_and_alias_upsert_rematches(
    editor: TestClient,
    category: StoreCategory,
    api_db: Session,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.extraction import ocr
    from app.db.models import AuditLog, StoreDelivery, StoreItemAlias

    first = _item(editor, category, "Coffee-mate 15\u00d7400g")["id"]
    second = _item(editor, category, "Gloves")["id"]

    class Gate:
        entries = 0

        def __enter__(self) -> None:
            self.entries += 1

        def __exit__(self, *args: Any) -> None:
            pass

    gate = Gate()
    monkeypatch.setattr(ocr, "OCR_GATE", gate)
    pages = [
        _ocr_page(
            "Item Description Qty Price Amount",
            "Coffee-mate 15\u00d7400g 8 125.00 1000.00",
            "Mystery supplies 2 50.00",
            "Grand Total 1100.00",
        )
    ]

    def boxes(raw: bytes, *, lang: str, timeout: float) -> list[Any]:
        assert lang == "ara+eng"
        return pages

    monkeypatch.setattr(ocr, "word_boxes_from_bytes", boxes)
    before_audit = len(api_db.scalars(select(AuditLog)).all())

    def scan() -> dict:
        response = editor.post(
            "/api/v1/store/deliveries/scan", files={"file": ("note.pdf", _PDF, "application/pdf")}
        )
        assert response.status_code == 200, response.text
        return response.json()

    result = scan()
    assert gate.entries == 1
    assert result["ocr_available"] is True
    assert result["pages"] == [{"width": 1000, "height": 800}]
    assert len(result["lines"]) == 2
    line = result["lines"][0]
    assert (line["item_id"], line["match_score"], line["cartons"]) == (first, 100, None)
    assert "quantity" not in line
    assert line["loose_quantity"] is None and line["carton_contains_qty"] is None
    assert line["confidence"] == 90 and line["page"] == 0
    assert line["bbox"] == {"x": 10, "y": 50, "w": 480, "h": 20}
    assert result["lines"][1]["item_id"] is None
    assert api_db.scalars(select(StoreDelivery)).all() == []
    assert len(api_db.scalars(select(AuditLog)).all()) == before_audit
    for item_id in (first, second, second):
        response = editor.post(
            "/api/v1/store/deliveries",
            json={
                "received_on": TODAY.isoformat(),
                "lines": [
                    {
                        "item_id": item_id,
                        "quantity": 2,
                        "noted_quantity": 2,
                        "source_text": "Mystery supplies 2 50.00",
                    }
                ],
            },
        )
        assert response.status_code == 201, response.text
    aliases = api_db.scalars(select(StoreItemAlias)).all()
    assert len(aliases) == 1 and aliases[0].item_id == second
    assert scan()["lines"][1]["item_id"] == second
    assert scan()["lines"][1]["match_score"] == 100


def test_delivery_scan_drops_headings_and_preserves_misspelled_match(
    editor: TestClient, category: StoreCategory, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.core.extraction import ocr

    coffee_mate = _item(editor, category, "Coffee-mate 400g")["id"]
    item_rows = [
        "Nescafe Classic 190¢g 6 38.50 231.00",
        "Cofee-mate 400g 4 21.00 84.00",
        "Lipton Yellow Label Tea 2 55.75 111.50",
        "Nitrile gloves (box 100) 10 12.00 120.00",
    ]
    pages = [
        _ocr_page(
            "AL NOOR TRADING LLC",
            "AL NOOR TRADING LLC 31",
            "Item Qty Unit price Total",
            *item_rows,
            "TOTAL 546.50",
        )
    ]
    monkeypatch.setattr(ocr, "word_boxes_from_bytes", lambda raw, *, lang, timeout: pages)

    response = editor.post(
        "/api/v1/store/deliveries/scan", files={"file": ("note.pdf", _PDF, "application/pdf")}
    )

    assert response.status_code == 200, response.text
    lines = response.json()["lines"]
    assert [line["raw_text"] for line in lines] == item_rows
    assert all(line["cartons"] is None and "quantity" not in line for line in lines)
    assert lines[1]["item_id"] == coffee_mate
    assert all(lines[index]["item_id"] is None for index in (0, 2, 3))


@pytest.mark.parametrize("missing_binary", [False, True])
def test_delivery_scan_ocr_unavailable(
    editor: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    missing_binary: bool,
) -> None:
    import pytesseract

    from app.core.extraction import ocr

    def unavailable(raw: bytes, *, lang: str, timeout: float) -> Any:
        if missing_binary:
            raise pytesseract.TesseractNotFoundError()
        raise ocr.OcrUnavailableError("Unavailable")

    monkeypatch.setattr(ocr, "word_boxes_from_bytes", unavailable)
    response = editor.post(
        "/api/v1/store/deliveries/scan", files={"file": ("note.pdf", _PDF, "application/pdf")}
    )
    assert response.json() == {"pages": [], "lines": [], "ocr_available": False}


def test_delivery_scan_reuses_file_rules_and_requires_edit(
    editor: TestClient,
    api_db: Session,
) -> None:
    bad = editor.post(
        "/api/v1/store/deliveries/scan", files={"file": ("note.txt", b"text", "text/plain")}
    )
    assert _error(bad)["code"].startswith("STORE_NOTE_FILE")
    user = _make_user(api_db, role="operator", email="scan-view@test.ae", grants=("store.view",))
    viewer = _client_for(api_db, user)
    response = viewer.post(
        "/api/v1/store/deliveries/scan", files={"file": ("note.pdf", _PDF, "application/pdf")}
    )
    assert response.status_code == 403


def test_delivery_scan_refuses_long_pdfs_before_ocr(
    editor: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.core.extraction import ocr

    calls: list[bytes] = []

    def boxes(raw: bytes, *, lang: str, timeout: float) -> list[Any]:
        calls.append(raw)
        return []

    monkeypatch.setattr(ocr, "word_boxes_from_bytes", boxes)
    response = editor.post(
        "/api/v1/store/deliveries/scan",
        files={"file": ("note.pdf", _pdf_pages(6), "application/pdf")},
    )
    assert response.status_code == 422
    assert _error(response)["code"] == "STORE_SCAN_TOO_MANY_PAGES"
    assert _error(response)["details"] == {"max_pages": 5}
    assert calls == []
    ok = editor.post(
        "/api/v1/store/deliveries/scan",
        files={"file": ("note.pdf", _pdf_pages(5), "application/pdf")},
    )
    assert ok.status_code == 200, ok.text
    assert len(calls) == 1


def test_delivery_scan_bounds_tesseract_time_per_page(
    editor: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.core.extraction import ocr

    timeouts: list[float] = []

    def slow(raw: bytes, *, lang: str, timeout: float) -> list[Any]:
        timeouts.append(timeout)
        raise ocr.OcrTimeoutError("Tesseract process timeout")

    monkeypatch.setattr(ocr, "word_boxes_from_bytes", slow)
    response = editor.post(
        "/api/v1/store/deliveries/scan", files={"file": ("note.pdf", _PDF, "application/pdf")}
    )
    assert response.status_code == 422
    assert _error(response)["code"] == "STORE_SCAN_TIMEOUT"
    assert len(timeouts) == 1 and 0 < timeouts[0] <= 60


def test_zero_received_line_does_not_create_a_zero_usage_window(
    editor: TestClient, category: StoreCategory
) -> None:
    anchor = _item(editor, category, "Tea")["id"]
    item = _item(editor, category, "Sugar")["id"]
    assert _count(editor, date(2026, 10, 1), (anchor, None, 5)).status_code == 201
    # On the note, nothing arrived: not a stock movement for Sugar.
    zero = editor.post(
        "/api/v1/store/deliveries",
        json={
            "received_on": "2026-10-10",
            "lines": [
                {
                    "item_id": item,
                    "quantity": 0,
                    "noted_quantity": 10,
                    "difference_reason": "Nothing arrived",
                }
            ],
        },
    )
    assert zero.status_code == 201, zero.text
    assert _count(editor, date(2026, 11, 1), (anchor, None, 5)).status_code == 201
    assert _deliver(editor, date(2026, 11, 5), (item, None, 10)).status_code == 201
    assert _count(editor, date(2026, 12, 1), (anchor, None, 5), (item, None, 0)).status_code == 201

    dashboard = editor.get("/api/v1/store/dashboard").json()
    rows = {row["item_id"]: row["values"] for row in dashboard["usage"]["rows"]}
    assert rows[item] == [None, 10]
    suggestion = next(row for row in dashboard["suggestions"] if row["item_id"] == item)
    assert suggestion["average_usage"] == 10 and suggestion["suggested"] == 10
    # The zero line still shows in delivery details and the In & out feed.
    feed = editor.get("/api/v1/store/movements", params={"kind": "in"}).json()
    assert any(line["quantity"] == 0 for row in feed for line in row["lines"])


_LABELS = {
    "brand_label": "LIPTON\nYellow Label",
    "generic_label_en": "Tea",
    "generic_label_ar": "شاي",
    "short_name_en": "Lipton Yellow Label",
    "short_name_ar": "ليبتون الأصفر",
    "pack_description_en": "24 boxes \u00d7 400 g",
    "pack_description_ar": "24 علبة \u00d7 400 غ",
}


def test_item_presentation_round_trip_references_and_blind_expected(
    editor: TestClient,
    category: StoreCategory,
) -> None:
    item = _item(
        editor,
        category,
        "Official tea 400 g",
        **{key: f"  {value}  " for key, value in _LABELS.items()},
    )
    assert {key: item[key] for key in _LABELS} == _LABELS
    delivered = _deliver(editor, date(2026, 11, 2), (item["id"], "2028-01", 5))
    assert delivered.status_code == 201
    references = [
        editor.get("/api/v1/store/items/picker").json()[0],
        editor.get("/api/v1/store/batches", params={"item_id": item["id"]}).json()[0],
        delivered.json()["lines"][0],
    ]
    expected = editor.get(
        "/api/v1/store/counts/expected",
        params={"counted_on": "2026-12-01"},
    ).json()[0]
    references.append(expected)
    for reference in references:
        assert {key: reference[key] for key in _LABELS} == _LABELS
    assert not {"quantity", "on_hand", "noted_quantity", "expected_quantity"} & expected.keys()
    assert delivered.json()["lines"][0]["carton_contains_qty"] is None
    cleared = editor.patch(
        f"/api/v1/store/items/{item['id']}",
        headers={"If-Match": item["version"]},
        json={key: (None if index % 2 else "   ") for index, key in enumerate(_LABELS)},
    )
    assert cleared.status_code == 200, cleared.text
    assert all(cleared.json()[key] is None for key in _LABELS)
    assert cleared.json()["name_en"] == "Official tea 400 g"
    assert editor.get("/api/v1/store/items/picker").json()[0]["brand_label"] is None
    assert editor.get("/api/v1/store/items").json()[0]["on_hand"] == 5


@pytest.mark.parametrize(
    ("field", "limit"),
    [
        ("brand_label", 40),
        ("generic_label_en", 32),
        ("generic_label_ar", 32),
        ("short_name_en", 128),
        ("short_name_ar", 128),
        ("pack_description_en", 160),
        ("pack_description_ar", 160),
    ],
)
def test_item_presentation_length_limits_create_and_update(
    editor: TestClient,
    category: StoreCategory,
    field: str,
    limit: int,
) -> None:
    rejected = editor.post(
        "/api/v1/store/items",
        json={
            "name_en": "Tea",
            "category_id": category.id,
            field: "x" * (limit + 1),
        },
    )
    assert rejected.status_code == 422
    item = _item(editor, category, **{field: "x" * limit})
    rejected = editor.patch(
        f"/api/v1/store/items/{item['id']}",
        headers={"If-Match": item["version"]},
        json={field: "x" * (limit + 1)},
    )
    assert rejected.status_code == 422


def test_optional_delivery_contents_do_not_convert_unknown_whole_units(
    editor: TestClient,
    category: StoreCategory,
) -> None:
    item = _item(editor, category)
    response = editor.post(
        "/api/v1/store/deliveries",
        json={
            "received_on": TODAY.isoformat(),
            "lines": [{"item_id": item["id"], "quantity": 3, "carton_contains_qty": 24}],
        },
    )
    assert response.status_code == 201, response.text
    line = response.json()["lines"][0]
    assert (line["quantity"], line["carton_contains_qty"], line["contains_qty"]) == (3, 24, None)
    reread = editor.get(f"/api/v1/store/deliveries/{response.json()['id']}").json()
    assert reread["lines"][0]["carton_contains_qty"] == 24
    stock = editor.get("/api/v1/store/items").json()[0]
    assert stock["on_hand"] == 3 and stock["contains_qty"] is None
    for invalid in (0, -1):
        rejected = editor.post(
            "/api/v1/store/deliveries",
            json={
                "received_on": TODAY.isoformat(),
                "lines": [{"item_id": item["id"], "quantity": 3, "carton_contains_qty": invalid}],
            },
        )
        assert rejected.status_code == 422


def test_delivery_contents_mismatch_rejected_without_item_or_stock_mutation(
    editor: TestClient,
    category: StoreCategory,
) -> None:
    item = _item(
        editor, category, contains_qty=12, contains_unit_en="Jar", contains_unit_ar="مرطبان"
    )
    for contents, status in ((24, 422), (12, 201), (None, 201)):
        response = editor.post(
            "/api/v1/store/deliveries",
            json={
                "received_on": TODAY.isoformat(),
                "lines": [{"item_id": item["id"], "quantity": 12, "carton_contains_qty": contents}],
            },
        )
        assert response.status_code == status, response.text
        if status == 422:
            assert _error(response)["code"] == "STORE_DELIVERY_CONTAINS_MISMATCH"
        else:
            assert response.json()["lines"][0]["carton_contains_qty"] == contents
    stock = editor.get("/api/v1/store/items").json()[0]
    assert (stock["contains_qty"], stock["on_hand"]) == (12, 24)


def test_scan_proposes_source_units_and_arabic_expiry_without_writes(
    editor: TestClient,
    category: StoreCategory,
    api_db: Session,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.extraction import ocr
    from app.db.models import StoreDelivery

    item = _item(editor, category, "Liwa water", name_ar="مياه ليوا")["id"]
    raw = "مياه ليوا \u0663 كرتون \u0662 مفرد محتويات \u0662\u0664 الصلاحية \u0662\u0660\u0662\u0667/\u0660\u0665"
    monkeypatch.setattr(ocr, "word_boxes_from_bytes", lambda *args, **kwargs: [_ocr_page(raw)])
    response = editor.post(
        "/api/v1/store/deliveries/scan",
        files={"file": ("note.pdf", _PDF, "application/pdf")},
    )
    assert response.status_code == 200, response.text
    line = response.json()["lines"][0]
    assert (
        line["item_id"],
        line["cartons"],
        line["loose_quantity"],
        line["carton_contains_qty"],
        line["expiry"],
    ) == (item, 3, 2, 24, "2027-05")
    assert line["raw_text"] == raw and line["bbox"]["w"] > 0
    assert "quantity" not in line
    assert api_db.scalars(select(StoreDelivery)).all() == []


def test_blank_delivery_contents_are_optional_and_non_delivery_lines_have_none(
    editor: TestClient,
    category: StoreCategory,
) -> None:
    item = _item(editor, category)["id"]
    response = editor.post(
        "/api/v1/store/deliveries",
        json={
            "received_on": "2026-11-01",
            "lines": [{"item_id": item, "quantity": 3, "carton_contains_qty": "  "}],
        },
    )
    assert response.status_code == 201, response.text
    assert response.json()["lines"][0]["carton_contains_qty"] is None
    counted = _count(editor, date(2026, 12, 1), (item, None, 3))
    assert counted.status_code == 201, counted.text
    assert counted.json()["lines"][0]["carton_contains_qty"] is None


def test_brand_label_two_lines_round_trip_and_extra_lines_rejected(
    editor: TestClient,
    category: StoreCategory,
) -> None:
    item = _item(editor, category, brand_label="LIPTON\r\nYellow Label")
    assert item["brand_label"] == "LIPTON\nYellow Label"
    for brand in ("One\nTwo\nThree", "One\n\nThree", "One\u2028Two\u2028Three"):
        created = editor.post(
            "/api/v1/store/items",
            json={
                "name_en": "Rejected brand",
                "category_id": category.id,
                "brand_label": brand,
            },
        )
        assert created.status_code == 422
        updated = editor.patch(
            f"/api/v1/store/items/{item['id']}",
            headers={"If-Match": item["version"]},
            json={"brand_label": brand},
        )
        assert updated.status_code == 422
    reread = editor.get("/api/v1/store/items/picker").json()[0]
    assert reread["brand_label"] == "LIPTON\nYellow Label"


@pytest.mark.parametrize(
    ("field", "invalid"),
    [
        ("brand_label", 123),
        ("generic_label_en", ["Tea"]),
        ("pack_description_ar", {"text": "علبة"}),
    ],
)
def test_item_presentation_rejects_non_text_without_server_error(
    editor: TestClient,
    category: StoreCategory,
    field: str,
    invalid: object,
) -> None:
    rejected = editor.post(
        "/api/v1/store/items",
        json={
            "name_en": "Tea",
            "category_id": category.id,
            field: invalid,
        },
    )
    assert rejected.status_code == 422
    item = _item(editor, category, brand_label="LIPTON")
    rejected = editor.patch(
        f"/api/v1/store/items/{item['id']}",
        headers={"If-Match": item["version"]},
        json={field: invalid},
    )
    assert rejected.status_code == 422
    assert editor.get("/api/v1/store/items/picker").json()[0]["brand_label"] == "LIPTON"
