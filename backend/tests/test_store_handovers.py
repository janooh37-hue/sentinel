"""Handovers: FEFO, derived usage, history, audit and capability boundaries."""

from datetime import date, datetime, timedelta
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.clock import organization_today, utcnow
from app.db.models import (
    AuditLog,
    StoreBatch,
    StoreCategory,
    StoreHandover,
    StoreHandoverLine,
    StoreItem,
)
from app.schemas.store import StoreHandoverCreate
from app.services import store_service
from tests.test_store_api import (
    TODAY,
    _client_for,
    _count,
    _deliver,
    _dispose,
    _error,
    _item,
    _items_by_code,
    _make_user,
)
from tests.test_store_api import _fixed_today as _fixed_today
from tests.test_store_api import category as category
from tests.test_store_api import editor as editor


def _handover(
    client: TestClient, on: date, *lines: tuple[int, int], taken_by: str = "Ali", **extra: Any
) -> Any:
    return client.post(
        "/api/v1/store/handovers",
        json={
            "handed_on": on.isoformat(),
            "taken_by": taken_by,
            "lines": [{"item_id": item_id, "quantity": q} for item_id, q in lines],
            **extra,
        },
    )


def test_store_handover_single_read_delete_and_audit(
    editor: TestClient, category: StoreCategory, api_db: Session
) -> None:
    item = _item(editor, category)["id"]
    _deliver(editor, TODAY, (item, None, 10))
    response = _handover(editor, TODAY, (item, 3), taken_by="  Ali  ", note="For pantry")
    assert response.status_code == 201, response.text
    row = response.json()
    assert row["taken_by"] == "  Ali  "
    assert row["note"] == "For pantry"
    assert row["recorded_by_name"] == "store-editor@test.ae"
    assert row["recorded_by_name_ar"] is None
    # Stored naive UTC must reach the client with its offset (JS reads bare as local).
    assert datetime.fromisoformat(row["created_at"]).utcoffset() == timedelta(0)
    assert [(line["item_id"], line["quantity"]) for line in row["lines"]] == [(item, 3)]
    assert _items_by_code(editor)["ST-0001"]["on_hand"] == 7
    path = f"/api/v1/store/handovers/{row['id']}"
    assert editor.get(path).json() == row
    assert editor.get("/api/v1/store/handovers").json() == [row]
    assert editor.delete(path).status_code == 204
    assert _items_by_code(editor)["ST-0001"]["on_hand"] == 10
    assert _error(editor.get(path))["code"] == "STORE_HANDOVER_NOT_FOUND"
    assert editor.delete(path).status_code == 404
    audits = api_db.scalars(
        select(AuditLog).where(AuditLog.entity_type == "store_handover").order_by(AuditLog.id)
    ).all()
    assert [a.action for a in audits] == ["handover.created", "handover.deleted"]


def test_store_handover_multi_merges_duplicates_and_splits_fefo(
    editor: TestClient, category: StoreCategory
) -> None:
    coffee = _item(editor, category)["id"]
    tea = _item(editor, category, "Tea")["id"]
    _deliver(
        editor,
        TODAY,
        (coffee, None, 7),
        (coffee, "2027-02-01", 4),
        (coffee, "2027-01-01", 2),
        (tea, None, 6),
    )
    response = _handover(editor, TODAY, (coffee, 5), (tea, 2), (coffee, 3))
    assert response.status_code == 201, response.text
    assert [
        (line["item_id"], line["expiry_date"], line["quantity"])
        for line in response.json()["lines"]
    ] == [
        (coffee, "2027-01-01", 2),
        (coffee, "2027-02-01", 4),
        (coffee, None, 2),
        (tea, None, 2),
    ]
    assert [r["on_hand"] for r in _items_by_code(editor).values()] == [5, 4]


def test_store_handover_skips_expired_but_uses_expiry_today(
    editor: TestClient, category: StoreCategory
) -> None:
    item = _item(editor, category)["id"]
    _deliver(
        editor,
        TODAY,
        (item, (TODAY - timedelta(days=1)).isoformat(), 9),
        (item, TODAY.isoformat(), 2),
        (item, None, 3),
    )
    response = _handover(editor, TODAY, (item, 4))
    assert response.status_code == 201
    assert [(line["expiry_date"], line["quantity"]) for line in response.json()["lines"]] == [
        (TODAY.isoformat(), 2),
        (None, 2),
    ]
    assert _items_by_code(editor)["ST-0001"]["on_hand"] == 10
    short = _handover(editor, TODAY, (item, 2))
    assert short.status_code == 422
    assert _error(short)["code"] == "STORE_HANDOVER_SHORT"
    assert _error(short)["details"] == {"item_id": item, "available": 1}


def test_store_handover_backdated_never_drives_later_stock_negative(
    editor: TestClient, category: StoreCategory
) -> None:
    item = _item(editor, category)["id"]
    _deliver(editor, date(2026, 11, 1), (item, None, 10))
    _dispose(editor, date(2026, 11, 20), item, None, 8)
    response = _handover(editor, date(2026, 11, 10), (item, 3))
    assert response.status_code == 422
    assert _error(response)["details"] == {"item_id": item, "available": 2}
    assert editor.get("/api/v1/store/handovers").json() == []


def test_store_backdated_removal_checks_each_later_day_until_next_count(
    editor: TestClient, category: StoreCategory, api_db: Session
) -> None:
    item = _item(editor, category)["id"]
    _deliver(editor, date(2026, 11, 1), (item, None, 10))
    assert _dispose(editor, date(2026, 11, 14), item, None, 6).status_code == 201  # dip to 4
    _deliver(editor, date(2026, 11, 15), (item, None, 8))
    assert _dispose(editor, date(2026, 11, 15), item, None, 8).status_code == 201  # nets to zero
    _deliver(editor, date(2026, 11, 16), (item, None, 5))  # back up to 9
    assert _count(editor, date(2026, 11, 20), (item, None, 1)).status_code == 201
    assert _dispose(editor, date(2026, 11, 20), item, None, 1).status_code == 201  # after reset

    short = _handover(editor, date(2026, 11, 10), (item, 5))
    assert _error(short)["details"] == {"item_id": item, "available": 4}
    too_many = _dispose(editor, date(2026, 11, 10), item, None, 5)
    assert _error(too_many)["code"] == "STORE_DISPOSAL_EXCEEDS_STOCK"
    assert _error(too_many)["details"]["on_hand"] == 4
    assert _handover(editor, date(2026, 11, 10), (item, 4)).status_code == 201

    # A later shortfall stays negative for a Disposal and reads as none for a Handover.
    batch_id = api_db.scalars(select(StoreBatch.id).where(StoreBatch.item_id == item)).one()
    api_db.add(
        StoreHandover(
            handed_on=date(2026, 11, 17),
            taken_by="Legacy",
            lines=[StoreHandoverLine(batch_id=batch_id, quantity=7)],
        )
    )
    api_db.commit()
    assert _error(_dispose(editor, date(2026, 11, 10), item, None, 1))["details"]["on_hand"] == -2
    assert _error(_handover(editor, date(2026, 11, 10), (item, 1)))["details"]["available"] == 0


def test_store_handover_multi_short_is_atomic(editor: TestClient, category: StoreCategory) -> None:
    first = _item(editor, category)["id"]
    second = _item(editor, category, "Tea")["id"]
    _deliver(editor, TODAY, (first, None, 10))
    assert _handover(editor, TODAY, (first, 2), (second, 1)).status_code == 422
    assert _items_by_code(editor)["ST-0001"]["on_hand"] == 10
    assert editor.get("/api/v1/store/handovers").json() == []


def test_store_handover_future_and_blank_name_refused(
    editor: TestClient, category: StoreCategory
) -> None:
    item = _item(editor, category)["id"]
    _deliver(editor, TODAY, (item, None, 10))
    response = _handover(editor, TODAY + timedelta(days=1), (item, 1))
    assert response.status_code == 422
    assert _error(response)["code"] == "STORE_DATE_IN_FUTURE"
    blank = _handover(editor, TODAY, (item, 1), taken_by=" \t ")
    assert blank.status_code == 422
    assert _error(blank)["code"] == "STORE_HANDOVER_TAKER_REQUIRED"


def test_store_handover_default_date() -> None:
    payload = StoreHandoverCreate.model_validate(
        {"taken_by": "Ali", "lines": [{"item_id": 1, "quantity": 1}]}
    )
    assert payload.handed_on == organization_today()


def test_store_handover_refuses_archived_item(
    editor: TestClient, category: StoreCategory, api_db: Session
) -> None:
    item = _item(editor, category)["id"]
    _deliver(editor, TODAY, (item, None, 10))
    row = api_db.get(StoreItem, item)
    assert row is not None
    row.archived_at = utcnow()
    api_db.commit()
    response = _handover(editor, TODAY, (item, 1))
    assert response.status_code == 409
    assert _error(response)["code"] == "STORE_ITEM_ARCHIVED"


def test_store_handover_same_day_count_and_usage_unchanged(
    editor: TestClient, category: StoreCategory
) -> None:
    item = _item(editor, category)["id"]
    _count(editor, date(2026, 10, 1), (item, None, 20))
    _count(editor, date(2026, 11, 1), (item, None, 10))
    before = editor.get("/api/v1/store/dashboard").json()["usage"]
    response = _handover(editor, date(2026, 10, 15), (item, 4))
    assert response.status_code == 201
    assert editor.get("/api/v1/store/dashboard").json()["usage"] == before
    same_day = _handover(editor, date(2026, 11, 1), (item, 3))
    assert same_day.status_code == 201
    assert _items_by_code(editor)["ST-0001"]["on_hand"] == 7
    assert editor.get("/api/v1/store/dashboard").json()["usage"] == before
    _count(editor, date(2026, 12, 1), (item, None, 5))
    assert editor.get("/api/v1/store/dashboard").json()["usage"]["rows"][0]["values"] == [10, 5]


def test_current_inventory_uses_latest_count_applicable_on_read_day(
    editor: TestClient,
    category: StoreCategory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    coffee = _item(editor, category, "Coffee")["id"]
    tea = _item(editor, category, "Tea")["id"]
    first = date(2026, 10, 1)
    second = date(2026, 11, 1)
    opening = _deliver(editor, first - timedelta(days=1), (coffee, None, 20), (tea, None, 7))
    assert opening.status_code == 201, opening.text
    assert _count(editor, first, (coffee, None, 10), (tea, None, 5)).status_code == 201
    assert _deliver(editor, first, (coffee, None, 4)).status_code == 201
    assert _handover(editor, first, (coffee, 3), (tea, 1)).status_code == 201
    assert _dispose(editor, first, coffee, None, 2).status_code == 201
    assert _count(editor, second, (coffee, None, 18), (tea, None, 6)).status_code == 201
    assert _deliver(editor, second, (coffee, None, 10)).status_code == 201

    monkeypatch.setattr(store_service, "organization_today", lambda: first)
    items = _items_by_code(editor)
    assert {row["id"]: row["on_hand"] for row in items.values()} == {coffee: 9, tea: 4}
    response = editor.get("/api/v1/store/batches", params={"item_id": coffee})
    assert response.status_code == 200, response.text
    assert [(row["item_id"], row["on_hand"]) for row in response.json()] == [(coffee, 9)]


def test_store_handover_takers_distinct_recent_and_list_order(
    editor: TestClient, category: StoreCategory
) -> None:
    item = _item(editor, category)["id"]
    _deliver(editor, date(2026, 11, 1), (item, None, 10))
    ids = []
    for on, taker in [(date(2026, 11, 1), "Ali"), (TODAY, "Sara"), (TODAY, "Ali")]:
        response = _handover(editor, on, (item, 1), taken_by=taker)
        assert response.status_code == 201
        ids.append(response.json()["id"])
    assert editor.get("/api/v1/store/handovers/takers").json() == ["Ali", "Sara"]
    assert [r["id"] for r in editor.get("/api/v1/store/handovers").json()] == ids[::-1]


@pytest.mark.parametrize("cap", [None, "store.view", "store.edit"])
def test_store_handover_permissions(
    editor: TestClient, category: StoreCategory, api_db: Session, cap: str | None
) -> None:
    item = _item(editor, category)["id"]
    _deliver(editor, TODAY, (item, None, 10))
    row = _handover(editor, TODAY, (item, 1)).json()
    user = _make_user(api_db, role="operator", email="other@test.ae", grants=(cap,) if cap else ())
    client = _client_for(api_db, user)
    for path in ["handovers", "handovers/takers", f"handovers/{row['id']}"]:
        assert client.get(f"/api/v1/store/{path}").status_code == (
            200 if cap == "store.view" else 403
        )
    assert _handover(client, TODAY, (item, 1)).status_code == (201 if cap == "store.edit" else 403)
    assert client.delete(f"/api/v1/store/handovers/{row['id']}").status_code == (
        204 if cap == "store.edit" else 403
    )


@pytest.mark.parametrize("removal", ["handover", "disposal"])
def test_delivery_delete_checks_historical_balance_and_preserves_all_lines(
    editor: TestClient, category: StoreCategory, api_db: Session, removal: str
) -> None:
    coffee = _item(editor, category)["id"]
    tea = _item(editor, category, "Tea")["id"]
    delivery = _deliver(editor, date(2026, 10, 1), (coffee, None, 10), (tea, None, 10)).json()
    if removal == "handover":
        assert _handover(editor, date(2026, 10, 5), (tea, 8)).status_code == 201
    else:
        assert _dispose(editor, date(2026, 10, 5), tea, None, 8).status_code == 201
    # Replenishment and a later count must not conceal the earlier shortfall.
    assert _deliver(editor, date(2026, 10, 10), (tea, None, 10)).status_code == 201
    assert _count(editor, date(2026, 11, 1), (coffee, None, 10), (tea, None, 10)).status_code == 201
    audits_before = len(api_db.scalars(select(AuditLog)).all())
    response = editor.delete(f"/api/v1/store/deliveries/{delivery['id']}")
    assert response.status_code == 422, response.text
    assert _error(response)["code"] == "STORE_INSUFFICIENT_STOCK"
    assert _error(response)["details"]["on"] == "2026-10-05"
    assert editor.get(f"/api/v1/store/deliveries/{delivery['id']}").json() == delivery
    assert len(api_db.scalars(select(AuditLog)).all()) == audits_before
    assert [row["on_hand"] for row in _items_by_code(editor).values()] == [10, 10]


def test_delivery_before_count_can_be_deleted_when_count_supplies_consumption(
    editor: TestClient, category: StoreCategory
) -> None:
    item = _item(editor, category)["id"]
    delivery = _deliver(editor, date(2026, 10, 1), (item, None, 10)).json()
    assert _count(editor, date(2026, 11, 1), (item, None, 5)).status_code == 201
    assert _handover(editor, date(2026, 11, 1), (item, 5)).status_code == 201
    assert editor.delete(f"/api/v1/store/deliveries/{delivery['id']}").status_code == 204
    assert _items_by_code(editor)["ST-0001"]["on_hand"] == 0


@pytest.mark.parametrize("removal", ["handover", "disposal"])
@pytest.mark.parametrize("edit", ["reduce", "omit", "move_later", "move_earlier"])
def test_count_edit_cannot_remove_stock_used_by_movements(
    editor: TestClient, category: StoreCategory, removal: str, edit: str
) -> None:
    coffee = _item(editor, category)["id"]
    tea = _item(editor, category, "Tea")["id"]
    original = _count(editor, date(2026, 10, 10), (coffee, None, 10), (tea, None, 10)).json()
    if edit == "move_earlier":
        # The intervening count would supersede the moved count.
        assert (
            _count(editor, date(2026, 9, 20), (coffee, None, 1), (tea, None, 1)).status_code == 201
        )
    if removal == "handover":
        assert _handover(editor, date(2026, 10, 10), (tea, 8)).status_code == 201
    else:
        assert _dispose(editor, date(2026, 10, 10), tea, None, 8).status_code == 201
    assert _deliver(editor, date(2026, 10, 20), (tea, None, 10)).status_code == 201
    assert _count(editor, date(2026, 11, 1), (coffee, None, 10), (tea, None, 10)).status_code == 201
    lines = [{"item_id": coffee, "quantity": 10}]
    if edit != "omit":
        lines.append({"item_id": tea, "quantity": 7 if edit == "reduce" else 10})
    on = {"move_later": "2026-10-11", "move_earlier": "2026-08-01"}.get(edit, "2026-10-10")
    response = editor.put(
        f"/api/v1/store/counts/{original['id']}",
        json={"counted_on": on, "lines": lines},
    )
    assert response.status_code == 422, response.text
    assert _error(response)["code"] == "STORE_INSUFFICIENT_STOCK"
    assert editor.get(f"/api/v1/store/counts/{original['id']}").json() == original


@pytest.mark.parametrize("removal", ["handover", "disposal"])
@pytest.mark.parametrize(
    ("case", "on_hand"),
    [("same_day_zero", -8), ("earlier_short", -1), ("omits_archived", -8), ("edit_omits", -8)],
)
def test_count_save_cannot_leave_later_movements_short(
    editor: TestClient,
    category: StoreCategory,
    api_db: Session,
    removal: str,
    case: str,
    on_hand: int,
) -> None:
    coffee = _item(editor, category)["id"]
    tea = _item(editor, category, "Tea")["id"]
    original = _count(editor, date(2026, 9, 20), (coffee, None, 10)).json()
    assert (
        _deliver(editor, date(2026, 10, 1), (coffee, None, 10), (tea, None, 10)).status_code == 201
    )
    if removal == "handover":
        assert _handover(editor, date(2026, 10, 5), (tea, 8)).status_code == 201
    else:
        assert _dispose(editor, date(2026, 10, 5), tea, None, 8).status_code == 201
    if case in {"omits_archived", "edit_omits"}:
        # An archived item is not an expected Batch, so a count may leave it out.
        row = api_db.get(StoreItem, tea)
        assert row is not None
        row.archived_at = utcnow()
        api_db.commit()
    counts_before = editor.get("/api/v1/store/counts").json()
    audits_before = len(api_db.scalars(select(AuditLog)).all())
    if case == "edit_omits":
        response = editor.put(
            f"/api/v1/store/counts/{original['id']}",
            json={"counted_on": "2026-10-03", "lines": [{"item_id": coffee, "quantity": 20}]},
        )
    elif case == "omits_archived":
        response = _count(editor, date(2026, 10, 3), (coffee, None, 20))
    elif case == "earlier_short":
        response = _count(editor, date(2026, 10, 3), (coffee, None, 20), (tea, None, 7))
    else:
        response = _count(editor, date(2026, 10, 5), (coffee, None, 20), (tea, None, 0))
    assert response.status_code == 422, response.text
    assert _error(response)["code"] == "STORE_INSUFFICIENT_STOCK"
    assert _error(response)["details"]["on"] == "2026-10-05"
    assert _error(response)["details"]["on_hand"] == on_hand
    assert editor.get("/api/v1/store/counts").json() == counts_before
    assert len(api_db.scalars(select(AuditLog)).all()) == audits_before


def test_count_create_covering_movements_until_next_count_is_accepted(
    editor: TestClient, category: StoreCategory
) -> None:
    item = _item(editor, category)["id"]
    assert _deliver(editor, date(2026, 10, 1), (item, None, 10)).status_code == 201
    assert _handover(editor, date(2026, 10, 5), (item, 8)).status_code == 201
    assert _count(editor, date(2026, 11, 1), (item, None, 10)).status_code == 201
    assert _dispose(editor, date(2026, 11, 2), item, None, 10).status_code == 201
    # Exactly covers October's handover; November's count supplies its own disposal.
    assert _count(editor, date(2026, 10, 5), (item, None, 8)).status_code == 201
    assert _items_by_code(editor)["ST-0001"]["on_hand"] == 0


def test_count_reduction_to_exact_consumption_allows_zero_and_next_count_resets(
    editor: TestClient, category: StoreCategory
) -> None:
    item = _item(editor, category)["id"]
    original = _count(editor, date(2026, 10, 1), (item, None, 10)).json()
    assert _handover(editor, date(2026, 10, 1), (item, 8)).status_code == 201
    assert _count(editor, date(2026, 11, 1), (item, None, 20)).status_code == 201
    assert _dispose(editor, date(2026, 11, 1), item, None, 15).status_code == 201
    response = editor.put(
        f"/api/v1/store/counts/{original['id']}",
        json={"counted_on": "2026-10-01", "lines": [{"item_id": item, "quantity": 8}]},
    )
    assert response.status_code == 200, response.text
    assert _items_by_code(editor)["ST-0001"]["on_hand"] == 5
