"""Armory store: named safes and items, handing out, receiving back, signed papers."""

from __future__ import annotations

import base64
import datetime as dt
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from types import SimpleNamespace
from typing import Any
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session, sessionmaker

from app.api.deps import get_current_user
from app.api.errors import AppError
from app.db.models import (
    ArmoryAssignment,
    ArmoryAssignmentLine,
    ArmoryDiscrepancy,
    ArmoryPosting,
    ArmoryPostingLine,
    ArmorySerial,
    ArmoryStock,
    User,
)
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

    def rename_safe(self, safe_id: int, body: dict[str, Any], status: int = 200) -> Any:
        rows = {row["id"]: row for row in self.call("GET", "/safes")}
        seen = {key: rows[safe_id][key] for key in ("name", "work_site")}
        return self.call("PUT", f"/safes/{safe_id}", {"seen": seen, **body}, status)

    def edit_item(self, item_id: int, body: dict[str, Any], status: int = 200) -> Any:
        row = self.call("GET", f"/items/{item_id}")
        seen = {key: row[key] for key in ("name", "category", "drawing")}
        return self.call("PUT", f"/items/{item_id}", {"seen": seen, **body}, status)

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
            "request_id": str(uuid4()),
            **header,
        }
        return self.call("POST", "/receipts", body, 201)

    def hand(self, *lines: dict[str, Any], status: int = 201, **header: Any) -> Any:
        body = {
            "safe_id": self.first,
            "employee_id": self.holder,
            "handed_on": TODAY,
            "lines": list(lines),
            "request_id": str(uuid4()),
            **header,
        }
        return self.call("POST", "/handings", body, status)

    def give_back(self, handing_id: int, *lines: dict[str, Any], status: int = 201, **body: Any):
        payload = {
            "returned_on": TODAY,
            "lines": list(lines),
            "request_id": str(uuid4()),
            **body,
        }
        return self.call("POST", f"/handings/{handing_id}/returns", payload, status)

    def move(self, code: str, action: str, status: int = 200, **extra: Any) -> Any:
        serial = self.serials("rifle")[code]
        body = {
            "action": action,
            "expected_state": serial["state"],
            "expected_safe_id": serial["safe"]["id"],
            "expected_posting_id": serial["last_posting_id"],
            **extra,
        }
        return self.call("POST", f"/serials/{serial['id']}/movements", body, status)

    def cancel(self, paper: dict[str, Any], status: int = 200) -> Any:
        return self.call("POST", f"/papers/{paper['id']}/cancel", {"reason": "Typo"}, status)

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
    renamed = store.rename_safe(
        store.first, {"name": " مستودع السلاح ", "work_site": "Al-Wathbah-1"}
    )
    assert (renamed["name"], renamed["work_site"]) == ("مستودع السلاح", "Al-Wathbah-1")
    # Keeping its own name while moving the site is not a duplicate.
    store.rename_safe(store.first, {"name": "مستودع السلاح", "work_site": None})
    clash = store.rename_safe(store.second, {"name": "مستودع السلاح"}, 409)
    assert clash["code"] == "armory_duplicate_safe"

    item_id = store.item("rifle-mag")
    body = {"name": "باغة", "category": "accessories", "drawing": "magazine"}
    assert store.edit_item(item_id, body)["name"] == "باغة"
    assert store.stock("rifle-mag") == (60, 0)
    clash = store.edit_item(store.item("sling"), {**body, "name": " باغة "}, 409)
    assert (clash["code"], clash["details"]) == ("armory_duplicate_item", {"item_id": item_id})
    wrong = store.edit_item(item_id, {**body, "category": "firearms"}, 422)
    assert wrong["details"] == {"field": "category"}


def test_a_change_the_keeper_did_not_see_is_never_overwritten(store: Store) -> None:
    opened = {"name": "Main store", "work_site": None}
    store.rename_safe(store.first, {"name": "Night safe", "work_site": None})
    late = {**opened, "work_site": "Range", "seen": opened}
    path = f"/safes/{store.first}"
    assert store.call("PUT", path, late, 409)["code"] == "armory_record_changed"
    assert store.call("GET", "/safes")[0]["name"] == "Night safe"
    # The same form sent again after a lost answer is not a conflict.
    mine = {"name": "Day safe", "work_site": None, "seen": {"name": "Night safe"}}
    for _ in range(2):
        assert store.call("PUT", path, mine)["name"] == "Day safe"

    item_id = store.item("cuffs")
    row = store.call("GET", f"/items/{item_id}")
    seen = {key: row[key] for key in ("name", "category", "drawing")}
    store.edit_item(item_id, {**seen, "name": "Steel cuffs"})
    late = {**seen, "drawing": "key", "seen": seen}
    refused = store.call("PUT", f"/items/{item_id}", late, 409)
    assert refused["code"] == "armory_record_changed"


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
        "request_id": str(uuid4()),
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


def test_a_handing_recorded_a_day_late_is_judged_on_its_own_date(store: Store) -> None:
    batch = {"batch_ref": "B1", "expires_on": YESTERDAY, "qty": 5}
    store.receive(
        ("spray", {"type": "expiry", "batches": [batch]}),
        ("rifle", _codes("SR-1")),
        received_on=YESTERDAY,
    )
    licence = {"course_round": 1, "licence_number": "LIC-1", "licence_expires_on": YESTERDAY}
    path = f"{ROOT}/guards/{store.holder}"
    assert store.http.put(path, json=licence, headers={"If-Match": '"0"'}).status_code == 200
    batch_id = store.call("GET", f"/items/{store.item('spray')}")["batches"][0]["batch"]["id"]
    spray = {"item_id": store.item("spray"), "qty": 1, "batch_id": batch_id}
    assert store.hand(spray, status=422)["code"] == "armory_expired_batch"
    rifle = {
        "item_id": store.item("rifle"),
        "qty": 1,
        "serial_id": store.serials("rifle")["SR-1"]["id"],
    }
    paper = store.hand(spray, rifle, handed_on=YESTERDAY)
    assert paper["licence_status"] == "expiring"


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


def test_a_paper_keeps_the_company_it_was_issued_for(store: Store) -> None:
    from app.schemas.settings import FormPapersUpdate
    from app.services import settings_service

    receipt = store.receive(("cuffs", _qty(5)))
    first = store.hand({"item_id": store.item("cuffs"), "qty": 2})
    contractor = store.hand(
        {"item_id": store.item("cuffs"), "qty": 1}, employee_id=employee(store.db, "T9003").id
    )
    assert receipt["stationery"] == contractor["stationery"] == "protect"
    assert first["stationery"] == "gssg"

    settings_service.update_form_papers(
        store.db, FormPapersUpdate(protect_only=True), actor=store.keeper.email
    )
    # A reprint matches the signed copy; only what is issued from now on follows Settings.
    assert store.call("GET", f"/papers/{first['id']}")["stationery"] == "gssg"
    back = store.give_back(first["id"], _back(first["lines"][0], 1))
    assert back["stationery"] == "protect"

    # A paper from before the company was kept was printed for PROTECT.
    posting = store.db.get(ArmoryPosting, first["id"])
    assert posting is not None
    posting.stationery = None
    store.db.commit()
    assert store.call("GET", f"/papers/{first['id']}")["stationery"] == "protect"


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

    def payload() -> s.ArmoryHandingCreate:
        return s.ArmoryHandingCreate(
            request_id=uuid4(),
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
                papers.create_handing(db, keeper, payload())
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
        return store.move("SR-1", action, status, **extra)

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

    cancel = store.cancel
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

    seen = None
    for body in (_PDF, _PDF + b" again"):
        files = {"file": ("../استلام.pdf", body, "application/pdf")}
        saved = store.http.put(url, files=files, params=seen and {"seen": seen})
        assert saved.status_code == 200, saved.text
        assert (saved.json()["file"]["name"], saved.json()["file"]["size"]) == (
            "استلام.pdf",
            len(body),
        )
        assert len(list(folder.iterdir())) == 1
        assert store.http.get(url).content == body
        seen = saved.json()["file"]["uploaded_at"]
        # A keeper whose screen still shows no scan must not replace it unseen.
        unseen = store.http.put(url, files={"file": ("b.pdf", _PDF + b" b", "application/pdf")})
        assert unseen.json()["error"]["code"] == "armory_scan_changed"
        assert store.http.get(url).content == body
    encoded = store.http.get(url, params={"encoding": "base64"})
    assert base64.b64decode(encoded.text) == _PDF + b" again"
    named = {"file": (f"{'x' * 300}.pdf", _PDF, "application/pdf")}
    long = store.http.put(url, files=named, params={"seen": seen})
    assert (long.status_code, len(long.json()["file"]["name"])) == (200, 255)
    store.cancel(paper)
    named = {"file": ("b.pdf", _PDF + b" late", "application/pdf")}
    late = store.http.put(url, files=named, params={"seen": seen})
    assert late.json()["error"]["code"] == "armory_already_voided"
    assert store.http.get(url).content == _PDF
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


def test_arabic_spellings_and_digits_find_items_and_references(store: Store) -> None:
    body = {"name": "أصفاد حديدية", "category": "restraints", "drawing": "cuffs"}
    store.edit_item(store.item("cuffs"), body)
    receipt = store.receive(("cuffs", _qty(1)), reference="كتاب/١٢٥")
    for query in ("اصفاد", "حديديه", "أَصفاد"):
        assert [row["id"] for row in store.call("GET", f"/items?q={query}")] == [
            store.item("cuffs")
        ]
        assert store.call("GET", f"/papers?q={query}")["total"] == 1
    for query in ("١٢٥", "125"):
        found = store.call("GET", f"/papers?q={query}")["items"]
        assert [row["id"] for row in found] == [receipt["id"]]


def test_a_weapon_its_holder_lost_is_closed_on_the_return(store: Store) -> None:
    store.receive(("rifle", _codes("SR-1", "SR-2")))
    lines = [
        {"item_id": store.item("rifle"), "qty": 1, "serial_id": row["id"]}
        for row in store.serials("rifle").values()
    ]
    handing = store.hand(*lines)
    first, second = handing["lines"]
    both = store.give_back(handing["id"], _back(first, 1, close_rest=True), status=422)
    assert both["details"] == {"field": "lines.0.qty"}
    back = store.give_back(handing["id"], _back(first, 1), _back(second, 0, close_rest=True))
    assert [(line["qty"], line["not_returned_qty"]) for line in back["lines"]] == [(1, 0), (0, 1)]
    assert store.call("GET", f"/papers/{handing['id']}")["state"] == "closed"
    lost = store.serials("rifle")["SR-2"]
    assert (lost["state"], lost["holder"]) == ("lost", None)
    totals = store.call("GET", f"/items/{store.item('rifle')}")["totals"]
    assert (totals["in_safe"], totals["handed_out"], totals["lost"]) == (1, 0, 1)
    # Written off meanwhile: cancelling the wrong return needs no false movement first.
    store.move("SR-2", "write_off")
    store.cancel(back)
    held = store.serials("rifle")["SR-2"]
    assert (held["state"], held["holder"]["employee_id"]) == ("in_custody", store.holder)


def test_a_wrong_expiry_date_is_corrected_after_its_receipt_is_cancelled(store: Store) -> None:
    def batch(expires_on: str) -> tuple[str, dict[str, Any]]:
        row = {"batch_ref": "B1", "expires_on": expires_on, "qty": 5}
        return "spray", {"type": "expiry", "batches": [row]}

    wrong = store.receive(batch("2027-01"))
    body = {
        "safe_id": store.first,
        "received_on": TODAY,
        "source": "supplier",
        "lines": [{"item_id": store.item("spray"), "entry": batch("2028-01")[1]}],
        "request_id": str(uuid4()),
    }
    assert store.call("POST", "/receipts", body, 409)["code"] == "armory_batch_expiry_conflict"
    store.cancel(wrong)
    right = store.call("POST", "/receipts", body, 201)
    assert right["lines"][0]["batch"]["expires_on"] == "2028-01-31"
    assert store.stock("spray") == (5, 0)


def test_sending_a_form_again_returns_the_paper_it_saved(store: Store) -> None:
    receipt = {"request_id": str(uuid4())}
    first = store.receive(("rifle-rounds", _qty(60)), **receipt)
    assert store.receive(("rifle-rounds", _qty(60)), **receipt)["id"] == first["id"]
    assert store.stock("rifle-rounds") == (60, 0)

    line = {"item_id": store.item("rifle-rounds"), "qty": 30}
    handing = {"request_id": str(uuid4())}
    paper = store.hand(line, **handing)
    assert store.hand(line, **handing)["id"] == paper["id"]
    assert store.stock("rifle-rounds") == (30, 30)

    back = {"request_id": str(uuid4())}
    returned = store.give_back(paper["id"], _back(paper["lines"][0], 5), **back)
    again = store.give_back(paper["id"], _back(paper["lines"][0], 5), **back)
    assert again["id"] == returned["id"]
    assert store.stock("rifle-rounds") == (35, 25)

    # Never answer a changed form, or a cancelled paper, as if it was saved.
    changed = store.hand({**line, "qty": 10}, status=409, **handing)
    assert changed["code"] == "armory_request_changed"
    store.cancel(returned)
    gone = store.give_back(paper["id"], _back(paper["lines"][0], 5), status=409, **back)
    assert gone["code"] == "armory_request_changed"


def test_a_wrong_receipt_is_cancelled_once_its_serial_is_put_back(store: Store) -> None:
    receipt = store.receive(("rifle", _codes("SR-1")))
    store.move("SR-1", "transfer", destination_safe_id=store.second)
    assert store.cancel(receipt, 409)["code"] == "armory_serial_moved"
    store.move("SR-1", "transfer", destination_safe_id=store.first)
    store.move("SR-1", "send_repair")
    assert store.cancel(receipt, 409)["code"] == "armory_serial_moved"
    store.move("SR-1", "return_repair")

    # A later paper still goes first, also after the unit went to repair and back.
    serial = {"item_id": store.item("rifle"), "qty": 1}
    handing = store.hand({**serial, "serial_id": store.serials("rifle")["SR-1"]["id"]})
    back = store.give_back(handing["id"], _back(handing["lines"][0], 1))
    store.move("SR-1", "send_repair")
    store.move("SR-1", "return_repair")
    blocked = store.cancel(receipt, 409)
    assert (blocked["code"], blocked["details"]["blocking_posting_id"]) == (
        "armory_void_dependency",
        back["id"],
    )
    store.cancel(back)
    assert store.serials("rifle")["SR-1"]["holder"]["employee_id"] == store.holder
    store.cancel(handing)
    assert store.stock("rifle") == (1, 0)
    store.cancel(receipt)
    assert store.serials("rifle") == {}


# ── Records made before 0149 ─────────────────────────────────────────────────


def _old_posting(store: Store, kind: str, **values: Any) -> ArmoryPosting:
    posting = ArmoryPosting(
        kind=kind,
        safe_id=store.first,
        occurred_on=NOW.date(),
        occurred_at=dt.datetime(2026, 11, 1),
        created_at=dt.datetime(2026, 11, 1),
        created_by_id=store.keeper.id,
        **values,
    )
    store.db.add(posting)
    store.db.commit()
    return posting


def test_opening_stock_without_serials_is_numbered_before_it_is_handed_out(store: Store) -> None:
    rifle = store.item("rifle")
    store.db.add(ArmoryStock(safe_id=store.first, item_id=rifle, on_hand=5))
    store.db.commit()

    def totals() -> tuple[int, int, int]:
        row = store.call("GET", f"/items/{rifle}")["totals"]
        return row["in_safe"], row["available_qty"], row["unnumbered_qty"]

    assert totals() == (5, 0, 5)
    path = f"/items/{rifle}/serials"
    body = {"safe_id": store.first, "serial_codes": ["SR-1", "SR-2"]}
    store.call("POST", path, body, 201)
    # The same five rifles, two of them numbered now.
    assert totals() == (5, 2, 3)
    assert store.call("POST", path, body, 409)["code"] == "armory_duplicate_serial"
    many = {**body, "serial_codes": ["A", "B", "C", "D"]}
    assert store.call("POST", path, many, 409)["code"] == "armory_insufficient_stock"
    counted = f"/items/{store.item('cuffs')}/serials"
    assert store.call("POST", counted, body, 422)["details"] == {"field": "item_id"}

    record = store.call("GET", "/papers?kind=serials")["items"][0]
    assert [line["serial_code"] for line in record["lines"]] == ["SR-1", "SR-2"]
    assert store.call("GET", "/papers?state=unsigned")["total"] == 0
    line = {"item_id": rifle, "qty": 1, "serial_id": store.serials("rifle")["SR-1"]["id"]}
    handing = store.hand(line)
    assert store.cancel(record, 409)["code"] == "armory_void_dependency"
    store.cancel(handing)
    store.cancel(record)
    assert totals() == (5, 0, 5)


def test_cancelling_an_old_opening_count_clears_its_attested_quantity(store: Store) -> None:
    rounds = store.item("rifle-rounds")
    stock = ArmoryStock(safe_id=store.first, item_id=rounds, on_hand=5, opening_qty=5)
    store.db.add(stock)
    store.db.commit()
    opening = _old_posting(store, "opening")
    store.db.add(
        ArmoryPostingLine(posting_id=opening.id, position=1, item_id=rounds, qty=5, stock_delta=5)
    )
    store.db.commit()

    store.call("POST", f"/papers/{opening.id}/cancel", {"reason": "Counted wrong"})
    store.db.refresh(stock)
    assert (stock.on_hand, stock.opening_qty) == (0, None)


def test_a_paper_settled_by_an_old_decision_cannot_be_cancelled(store: Store) -> None:
    rounds = store.item("rifle-rounds")
    receipt = store.receive(("rifle-rounds", _qty(60)))
    handing = store.hand({"item_id": rounds, "qty": 30})
    back = store.give_back(handing["id"], _back(handing["lines"][0], 20, close_rest=True))
    decision = _old_posting(store, "decision")
    finding = ArmoryDiscrepancy(
        source_posting_id=back["id"],
        item_id=rounds,
        kind="rounds_shortfall",
        expected_qty=30,
        observed_qty=20,
        active_decision_posting_id=decision.id,
    )
    store.db.add(finding)
    store.db.commit()
    refused = store.cancel(back, 409)
    assert (refused["code"], refused["details"]["blocking_posting_id"]) == (
        "armory_settled",
        decision.id,
    )
    assert store.stock("rifle-rounds") == (50, 0)

    # A later count corrected the stock this receipt brought in.
    count = _old_posting(store, "monthly_count", period_key="2026-11")
    finding.kind, finding.source_posting_id = "monthly_quantity", count.id
    store.db.add(
        ArmoryPostingLine(posting_id=decision.id, position=1, item_id=rounds, qty=1, stock_delta=-1)
    )
    store.db.commit()
    assert store.cancel(receipt, 409)["code"] == "armory_settled"


def test_old_handings_keep_their_printed_reference_and_name_who_answers(store: Store) -> None:
    store.receive(("rifle", _codes("SR-1")))
    serial = store.db.get(ArmorySerial, store.serials("rifle")["SR-1"]["id"])
    assert serial is not None
    old = _old_posting(store, "custody")
    serial.state, serial.last_posting_id = "in_custody", old.id
    store.db.add(
        ArmoryAssignment(
            posting_id=old.id,
            holder_kind="site",
            holder_safe_id=store.second,
            supervisor_employee_id=store.holder,
        )
    )
    store.db.flush()
    store.db.add(
        ArmoryAssignmentLine(
            assignment_id=old.id,
            position=1,
            item_id=serial.item_id,
            serial_id=serial.id,
            qty=1,
            remaining_qty=1,
        )
    )
    store.db.commit()

    paper = store.call("GET", f"/papers/{old.id}")
    assert paper["record_ref"] == f"CU-{old.id:04d}"
    assert paper["person"]["employee_id"] == store.holder
    assert paper["held_at"]["id"] == store.second
    assert store.serials("rifle")["SR-1"]["holder"]["employee_id"] == store.holder
    for query in (paper["record_ref"], store.holder, "gate store"):
        found = store.call("GET", f"/papers?q={query}")["items"]
        assert [row["id"] for row in found] == [old.id]
    guard = store.call("GET", "/guards")["items"][0]
    assert (guard["person"]["employee_id"], guard["firearms_out"]) == (store.holder, 1)
    back = store.give_back(old.id, _back(paper["lines"][0], 1))
    assert back["record_ref"] == f"RT-{back['id']:04d}"

    # Before 0149 a damaged weapon came back straight into repair.
    line = store.db.query(ArmoryPostingLine).filter_by(posting_id=back["id"]).one()
    serial = store.db.get(ArmorySerial, serial.id)
    assert serial is not None
    line.after_state = serial.state = "in_repair"
    store.db.commit()
    store.move("SR-1", "return_repair")
    store.cancel(back)
    assert store.serials("rifle")["SR-1"]["handing_id"] == old.id


@pytest.mark.parametrize("action", ["mark_lost", "write_off"])
def test_a_weapon_an_old_count_missed_can_be_settled(store: Store, action: str) -> None:
    store.receive(("rifle", _codes("SR-1")))
    serial = store.db.get(ArmorySerial, store.serials("rifle")["SR-1"]["id"])
    assert serial is not None
    serial.state = "missing"
    store.db.commit()
    settled = {"mark_lost": "lost", "write_off": "written_off"}[action]
    assert store.move("SR-1", action)["state"] == settled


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
    assert (paper["licence_status"], paper["course_round"]) == ("expired", 2)
    counts = store.call("GET", "/guards?licence_status=valid")
    assert counts["items"] == [] and counts["filter_counts"]["expired"] == 1


# ── Permissions ──────────────────────────────────────────────────────────────

_FIELDS = {"name": "Test", "category": "restraints", "drawing": "cuffs"}
_ITEM = {**_FIELDS, "kind": "quantity"}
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
    ("PUT", "/safes/1", {"name": "Test", "seen": {"name": "Test"}}),
    ("POST", "/items", _ITEM),
    ("PUT", "/items/1", {**_FIELDS, "seen": _FIELDS}),
    ("POST", "/items/1/serials", {"safe_id": 1, "serial_codes": ["SR-1"]}),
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
            "request_id": str(uuid4()),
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
            "request_id": str(uuid4()),
        },
    ),
    (
        "POST",
        "/handings/1/returns",
        {
            "returned_on": TODAY,
            "lines": [{"line_id": 1, "expected_remaining_qty": 1, "qty": 1}],
            "request_id": str(uuid4()),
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
