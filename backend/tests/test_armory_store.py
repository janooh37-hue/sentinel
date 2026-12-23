"""Armory store: named safes and items, handing out, receiving back, signed papers."""

from __future__ import annotations

import base64
import datetime as dt
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session, sessionmaker

from app.api.deps import get_current_user
from app.api.errors import AppError
from app.db.models import User
from app.schemas import armory as s
from app.services import armory_paper_service as papers
from tests.factories.armory import (
    EDIT_CAPS,
    NOW,
    Catalogue,
    account,
    client_for,
    employee,
    pin_clock,
    safe,
    seed_catalogue,
)

ROOT = "/api/v1/armory"
TODAY = NOW.date().isoformat()
YESTERDAY = (NOW.date() - dt.timedelta(days=1)).isoformat()
TOMORROW = (NOW.date() + dt.timedelta(days=1)).isoformat()
_PDF = b"%PDF-1.4\nsigned"


class Store:
    """One keeper, one holder and two safes behind the real HTTP app."""

    def __init__(self, db: Session) -> None:
        self.db = db
        self.catalogue: Catalogue = seed_catalogue(db)
        self.keeper = account(db, employee_id=employee(db, "G9001").id)
        self.holder = employee(db, "G9002").id
        self.first = safe(db, self.keeper, "Main store").id
        self.second = safe(db, self.keeper, "Gate store").id
        self.http = client_for(db, self.keeper)

    def item(self, key: str) -> int:
        return self.catalogue.item(key)

    def call(self, method: str, path: str, body: Any = None, status: int = 200) -> Any:
        response = self.http.request(method, ROOT + path, json=body)
        assert response.status_code == status, response.text
        return response.json() if status < 400 else response.json()["error"]

    def receive(self, *lines: tuple[str, dict[str, Any]], **header: Any) -> Any:
        body = {
            "safe_id": self.first,
            "received_on": TODAY,
            "source": "head_office",
            "lines": [{"item_id": self.item(key), "entry": entry} for key, entry in lines],
            **header,
        }
        return self.call("POST", "/receipts", body, 201)

    def hand(self, *lines: dict[str, Any], status: int = 201, **header: Any) -> Any:
        body = {
            "safe_id": self.first,
            "employee_id": self.holder,
            "handed_on": TODAY,
            "lines": list(lines),
            **header,
        }
        return self.call("POST", "/handings", body, status)

    def give_back(self, handing_id: int, *lines: dict[str, Any], status: int = 201, **body: Any):
        payload = {"returned_on": TODAY, "lines": list(lines), **body}
        return self.call("POST", f"/handings/{handing_id}/returns", payload, status)

    def stock(self, key: str, safe_id: int | None = None) -> tuple[int, int]:
        query = "" if safe_id is None else f"?safe_id={safe_id}"
        totals = self.call("GET", f"/items/{self.item(key)}{query}")["totals"]
        return totals["in_safe"], totals["handed_out"]

    def serials(self, key: str) -> dict[str, dict[str, Any]]:
        rows = self.call("GET", f"/items/{self.item(key)}")["serials"]
        return {row["serial_code"]: row for row in rows}


def _qty(qty: int) -> dict[str, Any]:
    return {"type": "quantity", "qty": qty}


def _codes(*codes: str) -> dict[str, Any]:
    return {"type": "serial", "serial_codes": list(codes)}


@pytest.fixture
def store(api_db: Session, monkeypatch: pytest.MonkeyPatch) -> Store:
    pin_clock(monkeypatch)
    return Store(api_db)


def _back(line: dict[str, Any], qty: int, **extra: Any) -> dict[str, Any]:
    return {
        "line_id": line["id"],
        "expected_remaining_qty": line["remaining_qty"],
        "qty": qty,
        **extra,
    }


# ── Names ────────────────────────────────────────────────────────────────────


def test_keeper_renames_safes_and_items_without_touching_stock(store: Store) -> None:
    store.receive(("rifle-mag", _qty(60)))
    renamed = store.call(
        "PUT", f"/safes/{store.first}", {"name": " مستودع السلاح ", "work_site": "Al-Wathbah-1"}
    )
    assert (renamed["name"], renamed["work_site"]) == ("مستودع السلاح", "Al-Wathbah-1")
    # Keeping its own name while moving the site is not a duplicate.
    store.call("PUT", f"/safes/{store.first}", {"name": "مستودع السلاح", "work_site": None})
    clash = store.call("PUT", f"/safes/{store.second}", {"name": "مستودع السلاح"}, 409)
    assert clash["code"] == "armory_duplicate_safe"

    item_id = store.item("rifle-mag")
    body = {"name": "باغة", "category": "accessories", "drawing": "magazine"}
    assert store.call("PUT", f"/items/{item_id}", body)["name"] == "باغة"
    assert store.stock("rifle-mag") == (60, 0)
    clash = store.call("PUT", f"/items/{store.item('sling')}", {**body, "name": " باغة "}, 409)
    assert (clash["code"], clash["details"]) == ("armory_duplicate_item", {"item_id": item_id})
    wrong = store.call("PUT", f"/items/{item_id}", {**body, "category": "firearms"}, 422)
    assert wrong["details"] == {"field": "category"}


def test_keeper_adds_a_third_safe_and_a_custom_item(store: Store) -> None:
    added = store.call("POST", "/safes", {"name": "Range box", "work_site": "Range"}, 201)
    item = store.call(
        "POST",
        "/items",
        {"name": "Torch", "kind": "quantity", "category": "accessories", "drawing": "case"},
        201,
    )
    assert [row["safe"]["id"] for row in item["stock"]].count(added["id"]) == 1
    assert item["totals"]["in_safe"] == 0
    names = [row["name"] for row in store.call("GET", "/items?q=torch")]
    assert names == ["Torch"]


# ── Stock per safe ───────────────────────────────────────────────────────────


def test_each_safe_keeps_its_own_stock(store: Store) -> None:
    store.receive(("rifle-mag", _qty(60)), ("rifle", _codes("SR-1", " sr-٢ ")))
    store.receive(("rifle-mag", _qty(5)), safe_id=store.second)
    assert store.stock("rifle-mag", store.first) == (60, 0)
    assert store.stock("rifle-mag", store.second) == (5, 0)
    assert store.stock("rifle-mag") == (65, 0)
    assert set(store.serials("rifle")) == {"SR-1", "SR-2"}
    # Stock in one safe cannot be handed out of the other.
    refused = store.hand(
        {"item_id": store.item("rifle-mag"), "qty": 6}, safe_id=store.second, status=409
    )
    assert refused["code"] == "armory_insufficient_stock"
    assert refused["details"]["available_qty"] == 5
    wrong_safe = store.hand(
        {
            "item_id": store.item("rifle"),
            "qty": 1,
            "serial_id": store.serials("rifle")["SR-1"]["id"],
        },
        safe_id=store.second,
        status=409,
    )
    assert wrong_safe["code"] == "armory_serial_unavailable"


def test_receipt_rejects_duplicates_and_future_dates_without_saving(store: Store) -> None:
    store.receive(("rifle", _codes("SR-1")))
    body = {
        "safe_id": store.first,
        "received_on": TODAY,
        "source": "supplier",
        "lines": [
            {"item_id": store.item("cuffs"), "entry": _qty(3)},
            {"item_id": store.item("rifle"), "entry": _codes("SR-1")},
        ],
    }
    assert store.call("POST", "/receipts", body, 409)["code"] == "armory_duplicate_serial"
    assert store.stock("cuffs") == (0, 0)
    late = store.call("POST", "/receipts", {**body, "received_on": TOMORROW}, 422)
    assert late["details"] == {"field": "received_on"}


def test_expired_batches_are_counted_but_never_handed_out(store: Store) -> None:
    entry = {
        "type": "expiry",
        "batches": [
            {"batch_ref": "OLD", "expires_on": "2026-02", "qty": 4},
            {"batch_ref": "NEW", "expires_on": "2027-06-30", "qty": 9},
        ],
    }
    store.receive(("spray", entry))
    detail = store.call("GET", f"/items/{store.item('spray')}")
    old, new = detail["batches"]
    assert (old["batch"]["expires_on"], old["status"]) == ("2026-02-28", "expired")
    totals = detail["totals"]
    assert (totals["in_safe"], totals["available_qty"], totals["expired_qty"]) == (13, 9, 4)
    line = {"item_id": store.item("spray"), "qty": 1}
    refused = store.hand({**line, "batch_id": old["batch"]["id"]}, status=422)
    assert refused["code"] == "armory_expired_batch"
    store.hand({**line, "batch_id": new["batch"]["id"]})
    assert store.stock("spray") == (12, 1)


# ── Handing out and receiving back ───────────────────────────────────────────


def test_handing_and_return_move_stock_and_show_who_holds_a_weapon(store: Store) -> None:
    store.receive(
        ("rifle", _codes("SR-1", "SR-2")), ("rifle-rounds", _qty(60)), received_on=YESTERDAY
    )
    rifles = store.serials("rifle")
    # One person may take several firearms on one paper, without a licence on file.
    paper = store.hand(
        {"item_id": store.item("rifle"), "qty": 1, "serial_id": rifles["SR-1"]["id"]},
        {"item_id": store.item("rifle"), "qty": 1, "serial_id": rifles["SR-2"]["id"]},
        {"item_id": store.item("rifle-rounds"), "qty": 30},
        note="Range day",
        handed_on=YESTERDAY,
    )
    assert (paper["kind"], paper["state"], paper["paper_date"]) == ("handing", "out", YESTERDAY)
    assert paper["person"]["employee_id"] == store.holder
    assert paper["licence_status"] == "missing"
    assert paper["record_ref"] == f"HO-{paper['id']:04d}"
    assert store.stock("rifle") == (0, 2)
    assert store.stock("rifle-rounds") == (30, 30)
    held = store.serials("rifle")["SR-1"]
    assert (held["holder"]["employee_id"], held["handing_id"]) == (store.holder, paper["id"])
    guards = store.call("GET", "/guards")
    assert [(g["person"]["employee_id"], g["firearms_out"]) for g in guards["items"]] == [
        (store.holder, 2)
    ]

    first, _, rounds = paper["lines"]
    early = store.give_back(paper["id"], _back(first, 1), returned_on="2026-11-01", status=422)
    assert early["details"] == {"field": "returned_on"}
    back = store.give_back(paper["id"], _back(first, 1), _back(rounds, 10))
    assert (back["kind"], back["handing_id"]) == ("return", paper["id"])
    assert back["person"]["employee_id"] == store.holder
    assert store.stock("rifle") == (1, 1)
    assert store.stock("rifle-rounds") == (40, 20)

    # The same draft sent twice must not return the rounds twice.
    stale = store.give_back(paper["id"], _back(rounds, 10), status=409)
    assert stale["code"] == "armory_stale_return"
    left = store.call("GET", f"/papers/{paper['id']}")["lines"]
    assert [line["remaining_qty"] for line in left] == [0, 1, 20]

    # Fired rounds never come back: five return, the rest is closed.
    closing = store.give_back(paper["id"], _back(left[1], 1), _back(left[2], 5, close_rest=True))
    assert [line["not_returned_qty"] for line in closing["lines"]] == [0, 15]
    assert store.call("GET", f"/papers/{paper['id']}")["state"] == "closed"
    assert store.stock("rifle-rounds") == (45, 0)


@pytest.mark.parametrize(
    ("line", "field"),
    [
        ({"item": "rifle", "qty": 1}, "lines.0.serial_id"),
        ({"item": "cuffs", "qty": 1, "serial_id": 1}, "lines.0.serial_id"),
        ({"item": "spray", "qty": 1}, "lines.0.batch_id"),
    ],
)
def test_handing_line_must_match_how_the_item_is_tracked(
    store: Store, line: dict[str, Any], field: str
) -> None:
    entry = {key: value for key, value in line.items() if key != "item"}
    refused = store.hand({"item_id": store.item(line["item"]), **entry}, status=422)
    assert refused["details"] == {"field": field}


def test_keeper_cannot_hand_to_self_or_to_a_former_employee(store: Store) -> None:
    store.receive(("cuffs", _qty(2)))
    line = {"item_id": store.item("cuffs"), "qty": 1}
    assert store.hand(line, employee_id="G9001", status=422)["code"] == "armory_self_issue"
    employee(store.db, "G9009", status="Resigned")
    former = store.hand(line, employee_id="G9009", status=422)
    assert former["details"] == {"field": "employee_id"}
    assert store.stock("cuffs") == (2, 0)


@pytest.mark.parametrize("serialized", [False, True])
def test_two_keepers_cannot_hand_out_the_same_last_unit(store: Store, serialized: bool) -> None:
    store.receive(("cuffs", _qty(1)), ("radio", _codes("RD-1")))
    key = "radio" if serialized else "cuffs"
    serial_id = store.serials("radio")["RD-1"]["id"] if serialized else None
    payload = s.ArmoryHandingCreate(
        safe_id=store.first,
        employee_id=store.holder,
        handed_on=NOW.date(),
        lines=[s.ArmoryHandingLineInput(item_id=store.item(key), qty=1, serial_id=serial_id)],
    )
    factory = sessionmaker(bind=store.db.get_bind(), expire_on_commit=False, autoflush=False)
    ready = Barrier(2)
    keeper_id = store.keeper.id

    def record(_: int) -> str:
        with factory() as db:
            keeper = db.get(User, keeper_id)
            assert keeper is not None
            ready.wait(timeout=5)
            try:
                papers.create_handing(db, keeper, payload)
            except AppError as exc:
                return exc.code
            return "recorded"

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = set(executor.map(record, range(2)))
    refused = "armory_serial_unavailable" if serialized else "armory_insufficient_stock"
    assert results == {"recorded", refused}
    store.db.expire_all()
    assert store.stock(key) == (0, 1)


# ── Serial changes ───────────────────────────────────────────────────────────


def test_a_weapon_moves_between_safes_and_comes_back_from_lost(store: Store) -> None:
    store.receive(("rifle", _codes("SR-1")))

    def move(action: str, status: int = 200, **extra: Any) -> Any:
        serial = store.serials("rifle")["SR-1"]
        body = {
            "action": action,
            "expected_state": serial["state"],
            "expected_safe_id": serial["safe"]["id"],
            "expected_posting_id": serial["last_posting_id"],
            **extra,
        }
        return store.call("POST", f"/serials/{serial['id']}/movements", body, status)

    assert move("transfer", destination_safe_id=store.second)["safe"]["id"] == store.second
    assert store.stock("rifle", store.first) == (0, 0)
    assert store.stock("rifle", store.second) == (1, 0)
    assert move("mark_lost", reason="Not in the rack")["state"] == "lost"
    assert store.stock("rifle", store.second) == (0, 0)
    assert move("send_repair", 422)["details"] == {"field": "action"}
    assert move("return_repair")["state"] == "in_safe"
    assert store.stock("rifle", store.second) == (1, 0)


# ── Papers ───────────────────────────────────────────────────────────────────


def test_cancelling_a_wrong_paper_restores_stock_in_order(store: Store) -> None:
    receipt = store.receive(("rifle", _codes("SR-1")), ("cuffs", _qty(4)))
    serial_id = store.serials("rifle")["SR-1"]["id"]
    handing = store.hand(
        {"item_id": store.item("rifle"), "qty": 1, "serial_id": serial_id},
        {"item_id": store.item("cuffs"), "qty": 3},
    )
    rifle, cuffs = handing["lines"]
    first = store.give_back(handing["id"], _back(cuffs, 1))
    second = store.give_back(
        handing["id"], _back(rifle, 1), _back({**cuffs, "remaining_qty": 2}, 1)
    )

    def cancel(paper: dict[str, Any], status: int = 200) -> Any:
        return store.call("POST", f"/papers/{paper['id']}/cancel", {"reason": "Typo"}, status)

    # Later papers rely on earlier ones, so they must be cancelled first.
    for blocked in (receipt, handing, first):
        assert cancel(blocked, 409)["code"] == "armory_void_dependency"
    assert store.stock("cuffs") == (3, 1)
    assert cancel(second)["state"] == "cancelled"
    assert store.stock("cuffs") == (2, 2) and store.stock("rifle") == (0, 1)
    cancel(first)
    cancel(handing)
    assert store.stock("cuffs") == (4, 0) and store.stock("rifle") == (1, 0)
    assert cancel(handing, 409)["code"] == "armory_already_voided"
    assert cancel(receipt)["cancel_reason"] == "Typo"
    assert store.stock("cuffs") == (0, 0) and store.serials("rifle") == {}
    # The serial is free again for the corrected receipt.
    store.receive(("rifle", _codes("SR-1")))


def test_signed_paper_is_uploaded_replaced_and_downloaded(
    store: Store, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(papers, "get_settings", lambda: SimpleNamespace(data_dir=tmp_path))
    store.receive(("cuffs", _qty(2)))
    paper = store.hand({"item_id": store.item("cuffs"), "qty": 1})
    url = f"{ROOT}/papers/{paper['id']}/file"
    assert paper["file"] is None
    assert store.http.get(url).status_code == 404
    unsigned = store.call("GET", "/papers?kind=handing&state=unsigned")
    assert [row["id"] for row in unsigned["items"]] == [paper["id"]]

    renamed = store.http.put(url, files={"file": ("a.png", _PDF, "image/png")})
    assert renamed.json()["error"]["code"] == "ARMORY_PAPER_FILE_BAD_FORMAT"
    folder = tmp_path / "armory_files" / str(paper["id"])
    assert not folder.exists()

    for body in (_PDF, _PDF + b" again"):
        saved = store.http.put(url, files={"file": ("../استلام.pdf", body, "application/pdf")})
        assert saved.status_code == 200, saved.text
        assert (saved.json()["file"]["name"], saved.json()["file"]["size"]) == (
            "استلام.pdf",
            len(body),
        )
        assert len(list(folder.iterdir())) == 1
        assert store.http.get(url).content == body
    encoded = store.http.get(url, params={"encoding": "base64"})
    assert base64.b64decode(encoded.text) == _PDF + b" again"
    assert store.call("GET", "/papers?kind=handing&state=unsigned")["total"] == 0


def test_papers_are_found_by_holder_serial_item_and_reference(store: Store) -> None:
    receipt = store.receive(("radio", _codes("RD-77")), ("cuffs", _qty(2)), reference="HQ/55")
    other = store.receive(("cuffs", _qty(1)), safe_id=store.second)
    serial_id = store.serials("radio")["RD-77"]["id"]
    handing = store.hand({"item_id": store.item("radio"), "qty": 1, "serial_id": serial_id})
    back = store.give_back(handing["id"], _back(handing["lines"][0], 1))

    def found(query: str) -> list[int]:
        return [row["id"] for row in store.call("GET", f"/papers?{query}")["items"]]

    assert found("") == [back["id"], handing["id"], other["id"], receipt["id"]]
    assert found("q=g9002") == [back["id"], handing["id"]]
    assert found("q=rd-77") == [back["id"], handing["id"], receipt["id"]]
    assert found("q=hq/55") == [receipt["id"]]
    assert found(f"q={handing['record_ref']}") == [handing["id"]]
    assert found("q=قيد") == [other["id"], receipt["id"]]
    assert found(f"safe_id={store.second}") == [other["id"]]
    assert found("state=out") == []
    page = store.call("GET", "/papers?page=2&page_size=3")
    assert (page["total"], [row["id"] for row in page["items"]]) == (4, [receipt["id"]])


# ── Licences ─────────────────────────────────────────────────────────────────


def test_licence_records_are_versioned_and_never_block_a_handing(store: Store) -> None:
    path = f"{ROOT}/guards/{store.holder}"
    body = {"course_round": 2, "licence_number": "LIC-1", "licence_expires_on": YESTERDAY}
    assert store.http.put(path, json=body).status_code == 412
    saved = store.http.put(path, json=body, headers={"If-Match": '"0"'})
    assert (saved.status_code, saved.headers["ETag"]) == (200, '"1"')
    assert store.http.put(path, json=body, headers={"If-Match": '"0"'}).status_code == 412
    unpaired = store.http.put(
        path, json={**body, "licence_expires_on": None}, headers={"If-Match": '"1"'}
    )
    assert unpaired.json()["error"]["details"] == {"field": "licence_expires_on"}
    person = store.call("GET", "/people?purpose=holder&q=g9002")[0]
    assert (person["licence_status"], person["course_round"]) == ("expired", 2)

    store.receive(("pistol", _codes("PS-1")))
    serial_id = store.serials("pistol")["PS-1"]["id"]
    paper = store.hand({"item_id": store.item("pistol"), "qty": 1, "serial_id": serial_id})
    assert paper["licence_status"] == "expired"
    counts = store.call("GET", "/guards?licence_status=valid")
    assert counts["items"] == [] and counts["filter_counts"]["expired"] == 1


# ── Permissions ──────────────────────────────────────────────────────────────

_ITEM = {"name": "Test", "kind": "quantity", "category": "restraints", "drawing": "cuffs"}
OPERATIONS = [
    ("GET", "/safes", None),
    ("GET", "/items", None),
    ("GET", "/items/1", None),
    ("GET", "/papers", None),
    ("GET", "/papers/1", None),
    ("GET", "/papers/1/file", None),
    ("GET", "/guards", None),
    ("GET", "/guards/G9002", None),
    ("GET", "/people?purpose=holder", "edit"),
    ("POST", "/safes", {"name": "Test"}),
    ("PUT", "/safes/1", {"name": "Test"}),
    ("POST", "/items", _ITEM),
    ("PUT", "/items/1", {"name": "Test", "category": "restraints", "drawing": "cuffs"}),
    (
        "POST",
        "/serials/1/movements",
        {
            "action": "send_repair",
            "expected_state": "in_safe",
            "expected_safe_id": 1,
            "expected_posting_id": 1,
        },
    ),
    (
        "POST",
        "/receipts",
        {
            "safe_id": 1,
            "received_on": TODAY,
            "source": "other",
            "lines": [{"item_id": 1, "entry": _qty(1)}],
        },
    ),
    (
        "POST",
        "/handings",
        {
            "safe_id": 1,
            "employee_id": "G9002",
            "handed_on": TODAY,
            "lines": [{"item_id": 1, "qty": 1}],
        },
    ),
    (
        "POST",
        "/handings/1/returns",
        {
            "returned_on": TODAY,
            "lines": [{"line_id": 1, "expected_remaining_qty": 1, "qty": 1}],
        },
    ),
    ("POST", "/papers/1/cancel", {"reason": "Test"}),
    ("PUT", "/papers/1/file", None),
    (
        "PUT",
        "/guards/G9002",
        {"course_round": 1, "licence_number": None, "licence_expires_on": None},
    ),
]


@pytest.mark.parametrize(
    ("method", "path", "body"), [pytest.param(*op, id=f"{op[0]} {op[1]}") for op in OPERATIONS]
)
def test_view_reads_and_edit_writes(
    api_db: Session, monkeypatch: pytest.MonkeyPatch, method: str, path: str, body: Any
) -> None:
    pin_clock(monkeypatch)
    employee(api_db, "G9002")
    client: TestClient = client_for(api_db, account(api_db, grants=()))
    needs_edit = method != "GET" or body == "edit"
    json = body if isinstance(body, dict) else None
    for grants, passes in (
        ((), False),
        (("armory.edit",), False),
        (("armory.view",), not needs_edit),
        (EDIT_CAPS, True),
    ):
        user = account(api_db, grants=grants)
        client.app.dependency_overrides[get_current_user] = lambda user=user: user  # type: ignore[attr-defined]
        response = client.request(method, ROOT + path, json=json)
        assert (response.status_code != 403) is passes, (grants, response.text)
