"""Adding many employees from one list, G and T numbers, and the two Wathba sites."""

import io
from datetime import date

import pytest
from fastapi.testclient import TestClient
from openpyxl import Workbook, load_workbook

from app.api.deps import get_current_user
from app.core.employee_list import FIELDS, MAX_ROWS, build_template
from app.core.employee_number import sort_key
from app.core.employee_site import names_wathba_1, read_site
from app.core.vault_manager import Vault
from app.db.models import Employee, EmployeeFormerId, Leave
from app.db.session import get_db
from app.db.workforce_models import DutyAssignmentEvent
from app.main import create_app
from app.services import attendance_identity_service as identity
from app.services import dashboard_service, employee_bulk_service, perm_service, timesheet_service
from tests.conftest import make_user

W1 = "مجموعة دعم المستشفيات وثبة 1"
W2 = "مجموعة دعم المستشفيات وثبة 2"
BULK = "/api/v1/employees/bulk"


@pytest.fixture()
def client(api_db):
    user = make_user(api_db, role="admin", email="bulk@x.ae")
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    app.dependency_overrides[get_current_user] = lambda: user
    with TestClient(app) as test_client:
        yield test_client


def _read(client, text):
    response = client.post(f"{BULK}/read", json={"text": text})
    assert response.status_code == 200, response.text
    return response.json()


def _problems(row):
    return [(issue["field"], issue["code"], issue["detail"]) for issue in row["issues"]]


def _workbook(*rows):
    book = Workbook()
    for row in rows:
        book.active.append(row)
    out = io.BytesIO()
    book.save(out)
    return out.getvalue()


def _upload(client, data):
    return client.post(f"{BULK}/upload", files={"file": ("list.xlsx", data)})


# --- T numbers ---------------------------------------------------------------


def test_t_and_g_with_the_same_digits_are_two_people(client, api_db, tmp_path):
    for number in ("G0123", " t0123 "):
        response = client.post("/api/v1/employees", json={"id": number, "name_en": "Same Digits"})
        assert response.status_code == 201, response.text
    assert {row.id for row in api_db.query(Employee)} == {"G0123", "T0123"}
    vault = Vault(tmp_path / "vault")
    assert vault.emp_root("t0123").name == "T0123"
    assert vault.emp_root("0123").name == "G0123"

    index = identity.EmployeeCodeIndex.build(api_db)
    assert identity.match_employee_code(index, "T-123").employee_id == "T0123"
    assert identity.match_employee_code(index, "G123").employee_id == "G0123"
    assert identity.match_employee_code(index, "123").state == "conflict"


def test_a_t_punch_never_lands_on_the_g_employee(api_db):
    api_db.add(Employee(id="G0123", name_en="Only G", status="Active"))
    api_db.flush()
    index = identity.EmployeeCodeIndex.build(api_db)
    assert identity.match_employee_code(index, "T0123").state == "none"


def test_a_code_without_a_letter_is_never_linked_to_a_t_employee(api_db):
    api_db.add(Employee(id="T0123", name_en="Only T", status="Active"))
    api_db.flush()
    match = identity.match_employee_code(identity.EmployeeCodeIndex.build(api_db), "0123")
    assert (match.state, match.employee_id, match.candidates) == ("conflict", None, ("T0123",))


def test_searching_the_letter_t_lists_t_numbers_like_g(client, api_db):
    api_db.add(Employee(id="T0123", name_en="Zed", status="Active"))
    api_db.add(Employee(id="G0123", name_en="Omar", status="Active"))
    api_db.commit()
    listed = client.get("/api/v1/employees", params={"q": "T"}).json()
    assert [row["id"] for row in listed["items"]] == ["T0123"]


@pytest.mark.parametrize("number", ["1234", "A1234", "G12", "T12345", "GT123", "T١٢٣٤"])  # noqa: RUF001
def test_other_numbers_are_refused_for_a_new_employee(client, number):
    response = client.post("/api/v1/employees", json={"id": number, "name_en": "X"})
    assert response.status_code == 422


def test_g_numbers_print_before_t_numbers_in_numeric_order():
    numbers = ["T7014", "OLD", "G7014", "T712", "G712"]
    assert sorted(numbers, key=sort_key) == ["G712", "G7014", "T712", "T7014", "OLD"]


# --- The two sites -----------------------------------------------------------


@pytest.mark.parametrize(
    ("text", "site"),
    [
        ("1", "al_wathba_1"),
        ("الوثبة ١", "al_wathba_1"),  # noqa: RUF001
        ("الوثبه رقم 1", "al_wathba_1"),
        ("الوثبة الأولى", "al_wathba_1"),
        ("AL WATHBA - 1", "al_wathba_1"),
        ("al_wathba_1", "al_wathba_1"),
        ("Wathba One", "al_wathba_1"),
        ("2", "al_wathba_2"),
        ("الوثبة الثانية", "al_wathba_2"),
        ("Al Wathba 2", "al_wathba_2"),
        ("Al Wathba 12", None),
        ("3", None),
        (W1, None),
    ],
)
def test_site_cells(text, site):
    assert read_site(text) == site


def test_only_a_department_that_says_wathba_1_implies_it():
    assert names_wathba_1(W1) and names_wathba_1("مدير مركز الأصلاح والتأهيل - الوثبة 1")
    assert not any(map(names_wathba_1, [W2, "الأمن الداخلي", "Al Wathba 12", ""]))


def test_site_is_separate_from_the_department(client):
    """Both sites hold the same departments: one never decides or changes the other."""
    for number, site in (("G2001", None), ("T2001", "al_wathba_1")):
        body = {"id": number, "name_en": "Same Department", "department": "الأمن الداخلي"}
        created = client.post("/api/v1/employees", json=body | ({"site": site} if site else {}))
        assert created.json()["site"] == (site or "al_wathba_2")
    url = "/api/v1/employees/G2001"
    assert client.patch(url, json={"site": "al_wathba_1"}).json()["site"] == "al_wathba_1"
    moved = client.patch(url, json={"department": W2, "site": None}).json()
    assert (moved["department"], moved["site"]) == (W2, "al_wathba_1")
    assert client.patch(url, json={"site": "al_wathba_3"}).status_code == 422


def test_dashboard_sites_add_up_and_match_the_filtered_lists(client, api_db):
    today = date(2026, 12, 23)
    people = [
        ("G1001", 2, "Active"),
        ("G1002", 2, "Loaned"),
        ("G1003", 2, "Active"),
        ("T1001", 1, "Active"),
        ("T1002", 1, "Active"),
        ("T1003", 1, "Loaned"),
        ("T1004", 1, "Resigned"),
    ]
    for number, site, status in people:
        api_db.add(
            Employee(
                id=number,
                name_en=number,
                department="الأمن الداخلي",
                site=f"al_wathba_{site}",
                status=status,
            )
        )
    api_db.flush()
    # Two overlapping leaves are still one person away.
    for number, kind in (("T1001", "Annual"), ("T1001", "Sick"), ("G1001", "Annual")):
        api_db.add(
            Leave(
                employee_id=number,
                leave_type=f"{kind} Leave",
                start_date=today,
                end_date=today,
                status="Approved",
            )
        )
    api_db.commit()
    totals = dashboard_service._compute_totals(api_db, today=today)
    second, first = totals.sites
    assert (second.site, second.our_staff, second.on_leave_today) == ("al_wathba_2", 2, 1)
    assert (first.our_staff, first.on_leave_today, first.present_today) == (2, 1, 1)
    # Loaned staff are at neither site, whichever one they came from.
    assert (totals.loaned, totals.employees_active) == (2, 6)
    for site in totals.sites:
        listed = client.get("/api/v1/employees", params={"working": True, "site": site.site})
        assert listed.json()["total"] == site.our_staff


# --- Reading a list ----------------------------------------------------------


def test_office_sheet_with_a_title_serials_and_arabic_headings(client, api_db):
    api_db.add(Employee(id="G3190", name_en="Omar Saleh", department=W1, status="Active"))
    api_db.commit()
    data = _workbook(
        ["كشف موظفي التاء"],
        [],
        ["م", "الاسم", "الاسم بالإنجليزية", "الرقم الوظيفي", "القسم", "رقم الهاتف", "تاريخ الإلتحاق", "ملاحظات"],
        [1, "سالم أحمد", "Salem Ahmed", "t-0012", W1, 501234567, date(2026, 12, 1), "x"],
        [2, "علي حسن", "Ali Hassan", "T ٠٠١٣", "New One", "0501234568", "5/1/2027", None],
        [3, "عمر صالح", "Omar Saleh", "T0014", None, None, None, None],
        [4, "عمر صالح", "Omar Saleh", "G3190", "Other", None, None, None],
    )  # fmt: skip
    body = _upload(client, data).json()
    assert body["headings_found"] is True
    assert body["unused_headings"] == ["م", "ملاحظات"]
    first, second, third, fourth = body["rows"]
    assert (first["id"], first["contact"], first["doj"]) == ("T0012", "0501234567", "2026-12-01")
    assert (first["name_ar"], first["state"], first["site"]) == (
        "سالم أحمد",
        "ready",
        "al_wathba_1",
    )
    assert (second["id"], second["doj"], second["site"]) == ("T0013", "2027-01-05", "al_wathba_2")
    assert [note["code"] for note in second["notes"]] == ["new_department"]
    assert (third["state"], third["site"]) == ("ready", "al_wathba_2")
    assert third["notes"] == [{"code": "same_name", "detail": "G3190"}]
    assert (fourth["state"], fourth["issues"]) == ("exists", [])


def test_pasted_rows_without_headings_start_at_the_number_column(client):
    body = _read(client, "1\tT0012\tسالم أحمد\tSalem Ahmed\n2\tT0013\tعلي حسن\tAli Hassan\n")
    assert body["headings_found"] is False
    assert [(row["id"], row["name_en"], row["state"]) for row in body["rows"]] == [
        ("T0012", "Salem Ahmed", "ready"),
        ("T0013", "Ali Hassan", "ready"),
    ]


@pytest.mark.parametrize("serial", ["الرقم", "ID"])
def test_a_serial_column_does_not_take_the_place_of_the_number(client, serial):
    [row] = _read(client, f"{serial}\tالاسم\tالرقم الوظيفي\tName\n1\tسالم\tT0012\tSalem\n")["rows"]
    assert (row["id"], row["name_ar"], row["name_en"], row["state"]) == (
        "T0012", "سالم", "Salem", "ready",
    )  # fmt: skip


@pytest.mark.parametrize("join", [" / ", " - ", " ", "\n"])
def test_two_language_headings_in_one_cell_keep_their_columns(client, join):
    headings = [("رقم الموظف", "Employee No"), ("الاسم", "Name"), ("القسم", "Department")]
    body = _upload(
        client,
        _workbook([ar + join + en for ar, en in headings], ["T0012", "Salem Ahmed", W1]),
    ).json()
    [row] = body["rows"]
    assert body["headings_found"] is True
    assert (row["name_en"], row["name_ar"], row["department"], row["site"]) == (
        "Salem Ahmed", "", W1, "al_wathba_1",
    )  # fmt: skip


def test_a_stray_quote_does_not_swallow_the_people_after_it(client):
    text = 'Employee no\tName\nT0012\t"Abu Salem\nT0013\tAli Hassan\nT0014\tOmar Saleh\n'
    assert [row["id"] for row in _read(client, text)["rows"]] == ["T0012", "T0013", "T0014"]


def test_site_and_home_come_from_their_own_columns(client, api_db):
    api_db.add_all(
        Employee(id=f"G{n}", name_en=f"In Place {n}", department=name, duty_post="البوابة")
        for n, name in enumerate(["الأمن الداخلي", "الأمن الداخلي", "الامن الداخلي"], start=3001)
    )
    api_db.commit()
    rows = _read(
        client,
        "Employee no\tName\tSite\tDepartment\tUnit\tPost\n"
        "T0012\tSalem\t1\tالامن الداخلي\tالسرية الاولى\tالبوّابة\n"
        "T0013\tAli\t\tالوثبة 1\t\t\n"
        f"T0014\tOmar\t2\t{W1}\tNew Company\t\n"
        "T0015\tSaeed\tDubai\t\t\t\n",
    )["rows"]
    keys = ("site", "department", "duty_unit", "duty_post", "state")
    assert [tuple(row[key] for key in keys) for row in rows] == [
        # The usual spelling wins, so the list adds no second name for a place.
        ("al_wathba_1", "الأمن الداخلي", "السرية الأولى", "البوابة", "ready"),
        # A department cell holding only the site is the site.
        ("al_wathba_1", "", "", "", "ready"),
        ("al_wathba_2", W1, "New Company", "", "ready"),
        ("Dubai", "", "", "", "fix"),
    ]
    assert rows[0]["notes"] == []
    assert [note["code"] for note in rows[2]["notes"]] == ["new_department", "new_unit"]
    assert _problems(rows[3]) == [("site", "invalid", None)]


@pytest.mark.parametrize("heading", ["موقع العمل", "Duty location", "Department", "Post"])
def test_a_site_under_another_place_heading_is_still_the_site(client, heading):
    for cell in ("الوثبة 1", "Al Wathba 1"):
        [row] = _read(client, f"الرقم الوظيفي\tName\t{heading}\nT0012\tSalem\t{cell}\n")["rows"]
        places = (row["department"], row["duty_unit"], row["duty_post"])
        assert (row["site"], places, row["state"]) == ("al_wathba_1", ("", "", ""), "ready")
    [row] = _read(client, "Employee no\tName\tUnit\nT0012\tSalem\tالسرية الأولى - الوثبة 1\n")[
        "rows"
    ]
    assert row["site"] == "al_wathba_1"


@pytest.mark.parametrize(
    ("unit", "post", "expected"),
    [
        ("الأولى", "", ("al_wathba_2", "الأولى", "")),
        ("2", "", ("al_wathba_2", "2", "")),
        ("السرية الأولى", "1", ("al_wathba_2", "السرية الأولى", "1")),
        ("السرية الأولى", "الثانية", ("al_wathba_2", "السرية الأولى", "الثانية")),
        ("الوثبة 1", "", ("al_wathba_1", "", "")),
    ],
)
def test_a_bare_number_in_a_unit_or_post_is_not_a_site(client, unit, post, expected):
    text = f"Employee no\tName\tUnit\tPost\nT0012\tSalem\t{unit}\t{post}\n"
    [row] = _read(client, text)["rows"]
    assert (row["site"], row["duty_unit"], row["duty_post"]) == expected
    assert row["state"] == "ready"


@pytest.mark.parametrize("cell", ["Loaned", "on loan", "ملحق", "الملحق", "Loaned - ملحق", "loaned"])
def test_loaned_in_the_site_column(client, cell):
    text = f"Employee no\tName\tSite\tDepartment\nT0012\tSalem\t{cell}\t{W1}\n"
    [row] = _read(client, text)["rows"]
    assert (row["site"], row["department"], row["state"]) == ("loaned", W1, "ready")


def test_loaned_people_are_added_as_loaned_and_stay_off_the_timesheet(client, api_db):
    rows = [
        _row(1, "T0012", site="loaned", department=W1),
        _row(2, "T0013", site="loaned"),
        _row(3, "T0014", site="al_wathba_1"),
    ]
    assert client.post("/api/v1/employees/bulk", json={"rows": rows}).status_code == 201
    added = {person.id: person for person in api_db.query(Employee)}
    assert [(added[i].status, added[i].site) for i in ("T0012", "T0013", "T0014")] == [
        ("Loaned", "al_wathba_1"),
        ("Loaned", "al_wathba_2"),
        ("Active", "al_wathba_1"),
    ]
    month = timesheet_service.build_month(api_db, 2026, 12)
    assert [row.employee_id for row in month.rows] == ["T0014"]


def test_a_status_column_never_adds_the_wrong_people_as_active(client, api_db):
    statuses = [
        "ملحق",
        "Loaned - ملحق",
        "نشط",
        None,
        "مستقيل",
        "Resigned 01/12/2026",
        "منقول",
        "غير نشط",
        "Probation",
    ]
    sites = [None, 1, 1, 2, 1, None, 2, None, None]
    people = [
        (f"T00{n}", f"Person {n}", site, status)
        for n, (site, status) in enumerate(zip(sites, statuses, strict=True), start=11)
    ]
    body = _upload(client, _workbook(("Employee no", "Name", "Site", "الحالة"), *people)).json()
    assert body["unused_headings"] == []
    rows = body["rows"]
    left = [("status", "left", None)]
    assert [(row["site"], row["state"], _problems(row)) for row in rows] == [
        ("loaned", "ready", []),
        ("loaned", "ready", []),
        ("al_wathba_1", "ready", []),
        ("al_wathba_2", "ready", []),
        ("al_wathba_1", "fix", left),
        ("al_wathba_2", "fix", left),
        ("al_wathba_2", "fix", left),
        ("al_wathba_2", "fix", left),
        ("al_wathba_2", "ready", []),
    ]
    assert rows[8]["notes"] == [{"code": "unknown_status", "detail": "Probation"}]

    # The server refuses them too, until the reviewer clears what the list says.
    refused = client.post(BULK, json={"rows": rows})
    assert refused.json()["error"]["code"] == "EMPLOYEE_LIST_NOT_READY"
    ready = [row for row in rows if row["state"] == "ready"] + [rows[4] | {"status": ""}]
    assert client.post(BULK, json={"rows": ready}).status_code == 201
    saved = {person.id: person.status for person in api_db.query(Employee)}
    assert saved == {
        "T0011": "Loaned", "T0012": "Loaned", "T0013": "Active", "T0014": "Active",
        "T0015": "Active", "T0019": "Active",
    }  # fmt: skip


# --- Values in the wrong column ----------------------------------------------

DEPT, UNIT, POST, JOB = "الأمن الداخلي", "السرية الأولى", "البوابة", "حارس أمن"
RIGHT = {
    "site": "الوثبة 1", "department": DEPT, "duty_unit": UNIT, "duty_post": POST,
    "position": JOB, "contact": "0501234567", "nationality": "مصر", "doj": "05/12/2026",
}  # fmt: skip


@pytest.fixture()
def roster(api_db):
    """One person placed correctly, so each name is known in its own box."""
    api_db.add(
        Employee(
            id="G3001", name_en="Placed", status="Active", department=DEPT, duty_unit=UNIT,
            duty_post=POST, position_ar=JOB,
        )
    )  # fmt: skip
    api_db.commit()


def _check(client, **values):
    body = {"rows": [_row(1, "T0012", **(RIGHT | values))]}
    response = client.post(f"{BULK}/check", json=body)
    assert response.status_code == 200, response.text
    return response.json()["rows"][0]


def _moves(row):
    return [(i["field"], i["code"], i["belongs"], i["move"]) for i in row["issues"]]


def _press(client, row, issue):
    """What the button beside a misplaced value does."""
    field, target = issue["field"], issue["belongs"]
    other = row[target] if issue["move"] == "swap" else ""
    changed = row | {field: other, target: row[field]}
    return client.post(f"{BULK}/check", json={"rows": [changed]}).json()["rows"][0]


@pytest.mark.parametrize(
    ("wrong", "found"),
    [
        ({"duty_unit": POST, "duty_post": UNIT},
         [("duty_unit", "duty_post", "swap"), ("duty_post", "duty_unit", "swap")]),
        ({"department": UNIT, "duty_unit": DEPT},
         [("duty_unit", "department", "swap"), ("department", "duty_unit", "swap")]),
        ({"duty_post": JOB, "position": POST},
         [("duty_post", "position", "swap"), ("position", "duty_post", "swap")]),
        ({"contact": "مصر", "nationality": "0501234567"},
         [("contact", "nationality", "swap"), ("nationality", "contact", "swap")]),
        ({"contact": "05/12/2026", "doj": "0501234567"},
         [("contact", "doj", "swap"), ("doj", "contact", "swap")]),
        ({"position": "0501234567", "contact": ""}, [("position", "contact", "move")]),
        ({"position": "0501234567"}, [("position", "contact", "clear")]),
        ({"duty_unit": "", "duty_post": UNIT}, [("duty_post", "duty_unit", "move")]),
        ({"department": "مصر", "nationality": ""}, [("department", "nationality", "move")]),
    ],
)  # fmt: skip
def test_a_value_in_the_wrong_box_is_stopped_and_one_press_corrects_it(
    client, roster, wrong, found
):
    row = _check(client, **wrong)
    assert row["state"] == "fix"
    assert _moves(row) == [(field, "misplaced", to, move) for field, to, move in found]
    assert client.post(BULK, json={"rows": [row]}).status_code == 422
    fixed = _press(client, row, row["issues"][0])
    assert (fixed["state"], fixed["notes"]) == ("ready", [])
    if len(found) == 2:
        right = _check(client)
        assert {key: fixed[key] for key in RIGHT} == {key: right[key] for key in RIGHT}


def test_no_correction_is_offered_when_both_boxes_would_not_be_right(client, roster):
    row = _check(client, position="0509999999")
    assert _moves(row) == [("position", "misplaced", "contact", None)]
    assert row["issues"][0]["can_keep"] is False


def test_correct_and_new_names_are_not_stopped(client, roster):
    assert (_check(client)["state"], _check(client)["notes"]) == ("ready", [])
    row = _check(client, duty_post="بوابة جديدة", position="Driver", name_en="Jordan")
    assert row["state"] == "ready"
    assert [note["code"] for note in row["notes"]] == ["new_post", "new_position"]
    # Loose phone cells that were accepted before still are.
    assert _check(client, contact="050 123 4567 / 0509999999")["state"] == "ready"


def test_a_name_kept_where_it_is_can_be_added_until_it_is_edited(client, api_db, roster):
    row = _check(client, duty_post=JOB)
    assert _moves(row) == [("duty_post", "misplaced", "position", "clear")]
    assert row["issues"][0]["can_keep"] is True
    kept = _check(client, duty_post=JOB, kept=[JOB])
    assert (kept["state"], kept["kept"]) == ("ready", [JOB])
    assert _check(client, duty_post=DEPT, kept=[JOB])["state"] == "fix"
    # A phone number is never right in another box.
    assert _check(client, position="0501234567", kept=["0501234567"])["state"] == "fix"
    assert client.post(BULK, json={"rows": [kept]}).status_code == 201
    assert api_db.get(Employee, "T0012").duty_post == JOB


@pytest.mark.parametrize(
    ("site", "department", "expected"),
    [
        # The same site twice says nothing new.
        ("1", "الوثبة 1", ("al_wathba_1", "", [])),
        # Two different sites: someone must choose.
        ("2", "الوثبة 1", ("al_wathba_2", "الوثبة 1", [("department", "misplaced", "site", None)])),
        # The two columns are swapped.
        (DEPT, "الوثبة 1", ("al_wathba_1", DEPT, [])),
        # A department in the site column is not lost, and the site is still asked for.
        (DEPT, "", (DEPT, "", [("site", "misplaced", "department", "move")])),
        # Loaned people may show the site they came from.
        ("ملحق", "الوثبة 1", ("loaned", "الوثبة 1", [])),
        ("", "ملحق", ("loaned", "", [])),
    ],
)
def test_site_and_department_in_each_others_column(client, roster, site, department, expected):
    row = _check(client, site=site, department=department)
    assert (row["site"], row["department"], _moves(row)) == expected


# --- ID, passport and birth date ---------------------------------------------

PAPERS = {
    "uae_id_no": "784-1990-1234567-1", "uae_id_expiry": "2030-02-01",
    "passport_no": "AB1234567", "passport_expiry": "2031-03-04", "dob": "1990-05-06",
}  # fmt: skip


@pytest.mark.parametrize(
    "headings",
    [
        ("UAE ID", "Expire", "Passport", "Expire", "DOB"),
        ("Emirates ID No.", "Expiry Date", "Passport No", "Expiry Date", "D.O.B"),
        ("رقم الهوية", "تاريخ الانتهاء", "رقم الجواز", "تاريخ الانتهاء", "تاريخ الميلاد"),
        ("الهوية الإماراتية", "انتهاء الهوية", "جواز السفر", "انتهاء صلاحية الجواز", "الميلاد"),
        (
            "UAE ID / رقم الهوية",
            "Expiry / الانتهاء",
            "Passport",
            "Passport Exp. Date",
            "Birth Date",
        ),
    ],
)
def test_papers_are_read_and_saved_when_the_list_has_them(client, api_db, headings):
    body = _upload(
        client,
        _workbook(
            ("Employee no", "Name", *headings),
            (
                "T0012",
                "Salem",
                784199012345671,
                date(2030, 2, 1),
                "ab 1234567",
                "4/3/2031",
                "6/5/90",
            ),
            ("T0013", "Ali", None, "-", "N/A", "لا يوجد", None),
        ),
    ).json()
    assert body["unused_headings"] == []
    full, empty = body["rows"]
    assert ({key: full[key] for key in PAPERS}, full["state"]) == (PAPERS, "ready")
    assert ([empty[key] for key in PAPERS], empty["state"], empty["notes"]) == (
        [""] * 5,
        "ready",
        [],
    )
    assert client.post(BULK, json={"rows": body["rows"]}).status_code == 201
    saved = {person.id: person for person in api_db.query(Employee)}
    assert [str(getattr(saved["T0012"], key)) for key in PAPERS] == list(PAPERS.values())
    assert [getattr(saved["T0013"], key) for key in PAPERS] == [None] * 5


def test_an_expiry_with_no_document_before_it_is_not_guessed(client):
    body = _read(client, "Employee no\tName\tExpiry\nT0012\tSalem\t1/2/2030\n")
    assert body["unused_headings"] == ["Expiry"]


@pytest.mark.parametrize(
    ("wrong", "found"),
    [
        ({"uae_id_no": "784-1990-123456-1"}, [("uae_id_no", "invalid", None, None)]),
        ({"passport_no": "none given"}, [("passport_no", "invalid", None, None)]),
        ({"dob": "soon"}, [("dob", "invalid", None, None)]),
        ({"dob": "", "uae_id_expiry": "2001-01-01", "passport_expiry": ""},
         [("uae_id_expiry", "wrong_date", None, None)]),
        ({"dob": "2020-01-01", "doj": ""}, [("dob", "wrong_date", None, None)]),
        ({"uae_id_no": "AB1234567", "passport_no": "784199012345671"},
         [("uae_id_no", "misplaced", "passport_no", "swap"),
          ("passport_no", "misplaced", "uae_id_no", "swap")]),
        ({"uae_id_no": "2030-02-01", "uae_id_expiry": "784-1990-1234567-1"},
         [("uae_id_no", "misplaced", "uae_id_expiry", "swap"),
          ("uae_id_expiry", "misplaced", "uae_id_no", "swap")]),
        ({"dob": "2030-02-01", "uae_id_expiry": "1990-05-06"},
         [("dob", "misplaced", "uae_id_expiry", "swap"),
          ("uae_id_expiry", "misplaced", "dob", "swap")]),
        ({"dob": "2026-12-05", "doj": "1990-05-06"}, [("dob", "misplaced", "doj", "swap")]),
        # Swapping these would have someone joining at 14.
        ({"dob": "2019-01-01", "doj": "2005-01-01"}, [("dob", "wrong_date", None, None)]),
        ({"doj": "2031-01-01", "uae_id_expiry": "2026-12-05", "passport_expiry": ""},
         [("doj", "misplaced", "uae_id_expiry", "swap")]),
        # Either expiry could be the joining date: say so without guessing.
        ({"doj": "2031-01-01"}, [("doj", "wrong_date", None, None)]),
        ({"contact": "784199012345671", "uae_id_no": ""},
         [("contact", "misplaced", "uae_id_no", "move")]),
        ({"contact": "AB1234567", "passport_no": ""},
         [("contact", "misplaced", "passport_no", "move")]),
        ({"passport_no": "0501234567", "contact": ""},
         [("passport_no", "misplaced", "contact", "move")]),
        ({"nationality": "1990-05-06", "dob": ""}, [("nationality", "misplaced", "dob", "move")]),
    ],
)  # fmt: skip
def test_papers_in_the_wrong_box_are_stopped(client, roster, monkeypatch, wrong, found):
    # What a date can be depends on the year.
    monkeypatch.setattr(employee_bulk_service, "organization_today", lambda: date(2026, 12, 24))
    row = _check(client, **(PAPERS | wrong))
    assert (_moves(row), row["state"]) == (found, "fix")
    if found[0][3]:
        assert _press(client, row, row["issues"][0])["state"] == "ready"


def test_the_same_document_for_two_people_is_noted(client, api_db):
    api_db.add(Employee(id="G3001", name_en="Before", status="Active", uae_id_no="784199012345671"))
    api_db.commit()
    rows = [
        _row(1, "T0012", uae_id_no="784-1990-1234567-1"),
        _row(2, "T0013", passport_no="AB1234567"),
        _row(3, "T0014", passport_no="ab1234567"),
    ]
    checked = client.post(f"{BULK}/check", json={"rows": rows}).json()["rows"]
    assert [(row["state"], row["notes"]) for row in checked] == [
        ("ready", [{"code": "same_document", "detail": "G3001"}]),
        ("ready", []),
        ("ready", [{"code": "same_document", "detail": "T0013"}]),
    ]


def test_a_post_needs_its_unit(client):
    [row] = _read(client, "Employee no\tName\tPost\nT0012\tSalem\tMain gate\n")["rows"]
    assert _problems(row) == [("duty_unit", "missing", None)]


def test_every_problem_is_reported_on_its_own_field(client, api_db):
    api_db.add(Employee(id="G4000", name_en="Renumbered", status="Active"))
    api_db.flush()
    api_db.add(
        EmployeeFormerId(employee_id="G4000", former_id="T0009", new_id="G4000", reason="typo here")
    )
    api_db.commit()
    body = _read(
        client,
        "Employee number\tEnglish name\tArabic name\tPhone\tJoining date\tNationality\n"
        "0012\tSalem\t\t\t\t\n"
        "\tNo Number\t\t\t\t\n"
        "T0013\t\tعلي\t12\t31/31/2026\tHindi\n"
        "T0013\tAgain\t\t\t\t\n"
        "T0009\tHeld by another\t\t\t\t\n",
    )
    assert [_problems(row) for row in body["rows"]] == [
        [("id", "invalid", None)],
        [("id", "missing", None)],
        [("name_en", "missing", None), ("contact", "invalid", None), ("doj", "invalid", None)],
        [("id", "repeated", "4")],
        [("id", "taken", "G4000")],
    ]
    assert body["rows"][2]["notes"] == [{"code": "unknown_nationality", "detail": None}]
    assert body["rows"][4]["state"] == "fix"
    # The person who held it, listed under their old number, is already in Sentinel.
    [same] = _read(client, "Employee no\tName\nT0009\tRenumbered\n")["rows"]
    assert (same["state"], same["notes"]) == ("exists", [])


def test_a_used_number_with_another_name_is_pointed_out(client, api_db):
    api_db.add(Employee(id="G4001", name_en="Omar Saleh Ahmed", name_ar="عمر صالح"))
    api_db.commit()
    text = "Employee no\tName\nG4001\tOmar Ahmed\nG4001\tKhalid Nasser\nG4001\tعمر صالح\n"
    rows = _read(client, text)["rows"]
    assert [(row["state"], [note["code"] for note in row["notes"]]) for row in rows] == [
        ("exists", []),
        ("exists", ["other_name"]),
        ("exists", []),
    ]


@pytest.mark.parametrize(
    ("written", "read"),
    [
        # One date shows that the whole column is month first.
        (["3/4/2020", "3/25/2020"], ["2020-03-04", "2020-03-25"]),
        (["3/4/2020", "25/3/2020"], ["2020-04-03", "2020-03-25"]),
        # Both orders in one column: nothing is assumed, and the odd one is stopped.
        (["3/4/2020", "3/25/2020", "25/3/2020"], ["2020-04-03", "3/25/2020", "2020-03-25"]),
    ],
)
def test_a_month_first_date_column_is_turned_round(client, written, read):
    people = "".join(f"T00{n}\tPerson\t{day}\n" for n, day in enumerate(written, start=11))
    rows = _read(client, f"Employee no\tName\tJoining date\n{people}")["rows"]
    assert [row["doj"] for row in rows] == read
    assert [row["state"] for row in rows] == ["fix" if "/" in day else "ready" for day in read]


@pytest.mark.parametrize(
    "status",
    ["Retired", "متقاعد", "Dismissed", "Deceased", "متوفى", "Absconded", "End of service",
     "Contract ended", "ترك العمل", "فصل", "مستقيلة", "نهاية الخدمة", "In-Active", "inactive", "No longer active",
     "ليس على رأس عمله", "Not working", "انتهاء الخدمة", "Quit", "تم نقله", "وفاة",
     "Deactivated", "Fired", "Final exit", "Contract finished", "Laid off", "Released", "Offboarded",
     "الاستقالة", "المتقاعد", "المنقول", "المفصول", "الهروب", "مغادرة نهائية", "انتهى العقد", "إلغاء"],
)  # fmt: skip
def test_every_way_of_saying_someone_left_is_stopped(client, status):
    [row] = _read(client, f"Employee no\tName\tStatus\nT0012\tSalem\t{status}\n")["rows"]
    assert _problems(row) == [("status", "left", None)]


@pytest.mark.parametrize(
    ("between", "read"),
    [("Issue Date", "2030-02-01"), ("Visa", ""), ("Contract Expiry", ""), ("Phone", "")],
)
def test_an_expiry_after_another_column_is_not_taken_for_the_id(client, between, read):
    text = (
        f"Employee no\tName\tEmirates ID\t{between}\tExpiry\n"
        "T0012\tSalem\t784-1990-1234567-1\t\t1/2/2030\n"
    )
    body = _read(client, text)
    assert body["rows"][0]["uae_id_expiry"] == read
    assert ("Expiry" in body["unused_headings"]) is (read == "")


def test_a_mistyped_number_and_a_place_code_are_not_passports(client, roster):
    body = {"rows": [_row(1, "G12345"), _row(2, "T0012", duty_unit=UNIT, duty_post="B12345")]}
    number, post = client.post(f"{BULK}/check", json=body).json()["rows"]
    assert _problems(number) == [("id", "invalid", None)]
    assert _moves(post) == [("duty_post", "misplaced", "passport_no", "move")]
    assert post["issues"][0]["can_keep"] is True
    assert _check(client, duty_post="B12345", kept=["B12345"])["state"] == "ready"


def test_template_reads_back_and_keeps_its_columns(client):
    book = load_workbook(io.BytesIO(client.get(f"{BULK}/template").content))
    values = [
        "T0012",
        "سالم أحمد",
        "Salem Ahmed",
        "الوثبة 1",
        "الأمن الداخلي",
        "السرية الأولى",
        "البوابة",
        "حارس أمن",
        "0501234567",
        "مصر",
        "2026-12-01",
        "784-1990-1234567-1",
        "2030-02-01",
        "AB1234567",
        "2031-03-04",
        "1990-05-06",
    ]
    for column, value in enumerate(values, start=1):
        book.active.cell(row=2, column=column, value=value)
    out = io.BytesIO()
    book.save(out)
    body = _upload(client, out.getvalue()).json()
    assert body["headings_found"] is True and body["unused_headings"] == []
    [row] = body["rows"]
    values[3] = "al_wathba_1"
    assert [row[field] for field in FIELDS] == values


def test_unusable_lists_say_why(client):
    too_long = "Employee number\tName\n" + "".join(
        f"T{n:04}\tPerson\n" for n in range(MAX_ROWS + 1)
    )
    response = client.post(f"{BULK}/read", json={"text": too_long})
    assert response.json()["error"]["code"] == "EMPLOYEE_LIST_TOO_LONG"
    for data, code in [
        (b"not a workbook", "EMPLOYEE_LIST_UNREADABLE"),
        (build_template(), "EMPLOYEE_LIST_EMPTY"),
        (b"0" * (5 * 1024 * 1024 + 1), "EMPLOYEE_LIST_FILE_TOO_LARGE"),
    ]:
        response = _upload(client, data)
        assert (response.status_code, response.json()["error"]["code"]) == (422, code)


# --- Adding ------------------------------------------------------------------


def _row(row, number, **values):
    return {"row": row, "id": number, "name_en": f"Person {row}", **values}


def test_add_creates_active_people_and_skips_those_added_meanwhile(client, api_db):
    rows = [
        _row(
            1,
            "T0012",
            name_ar="سالم",
            site="al_wathba_1",
            department="الأمن الداخلي",
            duty_unit="السرية الأولى",
            position="حارس أمن",
            doj="2026-12-01",
        ),
        _row(2, "T0013", position="Guard"),
    ]
    assert {
        r["state"] for r in client.post(f"{BULK}/check", json={"rows": rows}).json()["rows"]
    } == {"ready"}
    # Someone else takes a number after the review.
    client.post("/api/v1/employees", json={"id": "T0013", "name_en": "Taken Meanwhile"})

    response = client.post(BULK, json={"rows": rows})
    assert response.status_code == 201, response.text
    assert response.json()["added"] == ["T0012"]
    # The number went to someone else, so the page must not call this person added.
    [skipped] = response.json()["skipped"]
    assert (skipped["id"], [note["code"] for note in skipped["notes"]]) == ("T0013", ["other_name"])
    api_db.expire_all()
    added = api_db.get(Employee, "T0012")
    assert (added.status, added.department, added.position, added.position_ar, added.doj) == (
        "Active", "الأمن الداخلي", None, "حارس أمن", date(2026, 12, 1),
    )  # fmt: skip
    assert (added.site, added.duty_unit) == ("al_wathba_1", "السرية الأولى")
    [placed] = api_db.query(DutyAssignmentEvent).filter_by(employee_id="T0012")
    assert (placed.event_type, placed.from_unit, placed.to_unit) == (
        "initial_placement", None, "السرية الأولى",
    )  # fmt: skip
    assert (added.imported, added.created_by_user_id is not None) == (False, True)
    assert api_db.get(Employee, "T0013").name_en == "Taken Meanwhile"
    # Sending the same list again changes nothing.
    assert client.post(BULK, json={"rows": rows}).json()["added"] == []


def test_one_bad_row_adds_nobody(client, api_db):
    rows = [_row(1, "T0012"), _row(2, "T0012")]
    response = client.post(BULK, json={"rows": rows})
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "EMPLOYEE_LIST_NOT_READY"
    assert api_db.query(Employee).count() == 0


def test_every_list_route_needs_the_create_capability(api_db):
    user = make_user(api_db, role="manager", email="denied@x.ae")
    api_db.commit()
    perm_service.set_user_override(api_db, user.id, "employees.create", "deny")
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    app.dependency_overrides[get_current_user] = lambda: user
    client = TestClient(app)
    rows = {"rows": [_row(1, "T0012")]}
    for response in (
        client.get(f"{BULK}/template"),
        client.post(f"{BULK}/read", json={"text": "T0012\tX"}),
        _upload(client, build_template()),
        client.post(f"{BULK}/check", json=rows),
        client.post(BULK, json=rows),
    ):
        assert response.status_code == 403, response.text
    assert api_db.query(Employee).count() == 0


@pytest.mark.parametrize(
    ("status", "notes"),
    [("Active", []), ("نشط - Active", []), ("على رأس عمله", []), ("Active until review", ["unknown_status"])],
)  # fmt: skip
def test_active_is_taken_as_read_only_when_nothing_else_is_said(client, status, notes):
    [row] = _read(client, f"Employee no\tName\tStatus\nT0012\tSalem\t{status}\n")["rows"]
    assert (row["state"], [note["code"] for note in row["notes"]]) == ("ready", notes)


@pytest.mark.parametrize("name", ["-", "N/A", "لا يوجد", "#N/A", "#REF!", "123"])
def test_a_placeholder_is_not_a_name(client, name):
    row = _read(client, f"Employee no\tEnglish name\tArabic name\nT0012\t{name}\t{name}\n")
    assert ("name_en", "missing", None) in _problems(row["rows"][0])


def test_two_people_with_one_number_are_both_stopped(client):
    text = (
        "Employee no\tName\nT0012\tAhmed Ali\nT0013\tSaeed\nT0012\tOmar Saeed\n"
        "T0014\tHamad Ali\nT0014\tHamad\n"
    )
    rows = _read(client, text)["rows"]
    assert [_problems(row) for row in rows] == [
        [("id", "repeated", "4")],
        [],
        [("id", "repeated", "2")],
        [],
        # The same person twice: once is enough.
        [("id", "repeated", "5")],
    ]


def _sheets(**sheets):
    book = Workbook()
    book.remove(book.active)
    for name, rows in sheets.items():
        sheet = book.create_sheet(name)
        for row in rows:
            sheet.append(row)
    return book


def _saved(book):
    out = io.BytesIO()
    book.save(out)
    return out.getvalue()


def test_sheets_that_were_not_read_are_named(client):
    heads = ("Employee no", "Name")
    book = _sheets(
        Notes=[("Prepared by", "HR")],
        Empty=[heads],
        First=[heads, ("T0012", "Salem")],
        Second=[heads, ("T0013", "Ali")],
        Plain=[("T0014", "Omar")],
    )
    body = _upload(client, _saved(book)).json()
    assert [row["id"] for row in body["rows"]] == ["T0012"]
    assert (body["sheet"], body["other_sheets"]) == ("First", ["Second", "Plain"])


def test_formatting_below_a_list_and_a_long_other_sheet_do_not_refuse_it(client):
    book = _sheets(
        Log=[(f"line {n}",) for n in range(5_100)],
        Staff=[("Employee no", "Name"), ("T0012", "Salem")],
    )
    book["Staff"].cell(row=20_000, column=1).number_format = "@"
    body = _upload(client, _saved(book)).json()
    assert ([row["id"] for row in body["rows"]], body["other_sheets"]) == (["T0012"], [])
    # Blank rows between people are skipped, and the real row number is kept.
    book["Staff"].cell(row=6_000, column=1, value="T0013")
    book["Staff"].cell(row=6_000, column=2, value="Ali")
    rows = _upload(client, _saved(book)).json()["rows"]
    assert [(row["row"], row["id"]) for row in rows] == [(2, "T0012"), (6_000, "T0013")]


def test_a_sheet_longer_than_is_read_is_refused_as_too_long(client):
    rows = [("Employee no", "Name", "Note"), *((None, None, "x") for _ in range(5_100))]
    response = _upload(client, _saved(_sheets(Staff=[*rows, ("T0012", "Salem", None)])))
    assert response.json()["error"]["code"] == "EMPLOYEE_LIST_TOO_LONG"


def _merged(rows, *ranges):
    book = _sheets(Staff=rows)
    for cells in ranges:
        book["Staff"].merge_cells(cells)
    return _saved(book)


def test_merged_cells_count_for_everyone_beside_them(client):
    rows = [
        ("Employee no", "Name", None, "Site"),
        ("T0012", "سالم أحمد", "Salem Ahmed", "الوثبة 1"),
        ("T0013", "علي", "Ali", None),
        ("T0014", "عمر", "Omar", None),
    ]
    body = _upload(client, _merged(rows, "B1:C1", "D2:D3")).json()
    assert [(r["name_ar"], r["name_en"], r["site"]) for r in body["rows"]] == [
        ("سالم أحمد", "Salem Ahmed", "al_wathba_1"),
        ("علي", "Ali", "al_wathba_1"),
        ("عمر", "Omar", "al_wathba_2"),
    ]


def test_a_heading_over_two_rows_is_read_as_one(client):
    rows = [
        ("Employee no", "Name", "UAE ID", None, "Passport", None),
        (None, None, "Number", "Expiry", "Number", "Expiry"),
        ("T0012", "Salem", "784-1990-1234567-1", "1/2/2030", "AB1234567", "4/3/2031"),
    ]
    body = _upload(client, _merged(rows, "A1:A2", "B1:B2", "C1:D1", "E1:F1")).json()
    [row] = body["rows"]
    assert (row["uae_id_expiry"], row["passport_no"], row["passport_expiry"]) == (
        "2030-02-01", "AB1234567", "2031-03-04",
    )  # fmt: skip
    assert (row["row"], body["unused_headings"]) == (3, [])


def test_people_above_the_headings_and_a_second_list_below_are_read(client):
    text = (
        "T0011\tAbove\tD1\tU1\n"
        "Employee no\tName\tDepartment\tUnit\n"
        "T0012\tFirst\tD1\tU1\n"
        "Employee no\tName\tUnit\tDepartment\n"
        "T0013\tSecond\tU1\tD1\n"
    )
    rows = _read(client, text)["rows"]
    assert [(r["row"], r["id"], r["department"], r["duty_unit"]) for r in rows] == [
        (1, "T0011", "D1", "U1"), (3, "T0012", "D1", "U1"), (5, "T0013", "D1", "U1"),
    ]  # fmt: skip


def test_columns_and_site_titles_that_are_not_read_are_shown(client):
    body = _read(client, "Employee no\tName\t\tPhone\nT0012\tSalem\tnight\t0501234567\n")
    assert body["unused_headings"] == ["C"]
    rows = _read(client, "م\tEmployee no\tName\nالوثبة 1\t\t\n1\tT0012\tSalem\n")["rows"]
    assert [(row["name_ar"], row["state"]) for row in rows] == [("الوثبة 1", "fix"), ("", "ready")]
    # An expiry ahead of its document cannot be told from the next one's.
    body = _read(
        client,
        "Employee no\tName\tExpiry\tUAE ID\tExpiry\tPassport\nT0012\tSalem\t1/2/2030\t\t4/3/2031\t\n",
    )
    assert body["unused_headings"] == ["Expiry"]
    assert (body["rows"][0]["uae_id_expiry"], body["rows"][0]["passport_expiry"]) == ("", "")


WOMEN = "العنصر النسائي"


def _units(rows):
    return [(row["id"], row["duty_unit"], row["state"]) for row in rows]


@pytest.mark.parametrize("before", ["", "\t", "\t\t"])
def test_a_unit_title_places_the_people_under_it(client, before):
    text = (
        "Employee no\tName\tPhone\tUnit\n"
        "T0011\tFirst\t\tU1\n"
        f"{before}العنصر النسائى\n"  # another spelling of the last letter
        "T0012\tSecond\t\t\n"
        "\t\t\t\n"
        "T0013\tThird\t\tالسرية الأولى\n"
        "السرية الثانية\n"
        "T0014\tFourth\t\t\n"
    )
    assert _units(_read(client, text)["rows"]) == [
        ("T0011", "U1", "ready"),
        ("T0012", WOMEN, "ready"),
        ("T0013", "السرية الأولى", "ready"),
        ("T0014", "السرية الثانية", "ready"),
    ]


def test_a_unit_title_works_above_the_headings_and_without_a_unit_column(client):
    text = f"{WOMEN}\nكشف الموظفين\nEmployee no\tName\nT0012\tSecond\nEmployee no\tName\nT0013\tThird\n"
    # The second list has no title, so its people are not guessed into the unit.
    assert _units(_read(client, text)["rows"]) == [
        ("T0012", WOMEN, "ready"),
        ("T0013", "", "ready"),
    ]


def test_the_english_name_of_female_staff_is_the_same_unit(client):
    text = "Employee no\tName\tUnit\tPosition\nFemale Staff\nT0012\tSecond\nT0013\tThird\tfemale staff\tرئيس قسم النزيلات\n"
    rows = _read(client, text)["rows"]
    assert _units(rows) == [("T0012", WOMEN, "ready"), ("T0013", WOMEN, "ready")]
    assert rows[1]["position"] == "رئيس قسم النزيلات"


def test_a_unit_title_ends_at_the_next_unknown_title(client):
    text = f"Employee no\tName\n{WOMEN}\nT0012\tSecond\nفريق آخر\nT0013\tThird\n"
    rows = _units(_read(client, text)["rows"])
    assert (rows[0], rows[-1]) == (("T0012", WOMEN, "ready"), ("T0013", "", "ready"))
    assert rows[1][2] == "fix"


@pytest.mark.parametrize(
    ("text", "units"),
    [
        # The title and its people stand above the first headings.
        (f"{WOMEN}\nT0012\tSecond\nEmployee no\tName\nT0013\tThird\n", [WOMEN, ""]),
        # A headcount beside the title.
        (f"Employee no\tName\n{WOMEN}\nT0012\tSecond\nالسرية الثانية\t2\nT0013\tThird\n",
         [WOMEN, "السرية الثانية"]),
        # A label beside it: the line is shown to fix, and the unit above has ended.
        (f"Employee no\tName\n{WOMEN}\nT0012\tSecond\nالوحدة\tالسرية الثانية\nT0013\tThird\n",
         [WOMEN, "", ""]),
        # A dash in the unit column says nothing.
        (f"Employee no\tName\tUnit\n{WOMEN}\nT0012\tSecond\t-\nT0013\tThird\tN/A\n", [WOMEN, WOMEN]),
    ],
)  # fmt: skip
def test_a_unit_title_never_reaches_the_next_group(client, text, units):
    assert [row["duty_unit"] for row in _read(client, text)["rows"]] == units


def test_a_merged_unit_title_in_an_excel_file(client):
    book = Workbook()
    sheet = book.active
    for row in (["Employee no", "Name", "Unit"], [WOMEN], ["T0012", "Second"], ["T0013", "Third"]):
        sheet.append(row)
    sheet.merge_cells("A2:C2")
    out = io.BytesIO()
    book.save(out)
    rows = _upload(client, out.getvalue()).json()["rows"]
    assert _units(rows) == [("T0012", WOMEN, "ready"), ("T0013", WOMEN, "ready")]


def test_a_person_with_only_a_unit_is_not_a_title(client):
    rows = _read(client, f"Employee no\tName\tUnit\n\t\t{WOMEN}\nT0013\tThird\t\n")["rows"]
    assert _units(rows) == [("", WOMEN, "fix"), ("T0013", "", "ready")]


def test_a_used_number_names_its_holder(client, api_db):
    api_db.add(Employee(id="T0012", name_en="Salem", name_ar="سالم", status="Active"))
    api_db.commit()
    response = client.post(
        "/api/v1/employees", json={"id": "t0012", "name_en": "Noura", "duty_unit": WOMEN}
    )
    assert response.status_code == 409
    error = response.json()["error"]
    assert error["code"] == "EMPLOYEE_EXISTS"
    assert {key: error["details"][key] for key in ("owner_id", "owner_name_en", "owner_name_ar")} == {
        "owner_id": "T0012", "owner_name_en": "Salem", "owner_name_ar": "سالم",
    }  # fmt: skip


def test_the_same_person_under_two_numbers_is_noted(client):
    text = "Employee no\tName\nG0012\tKhalid Omar\nT0012\tKhalid Omar\n"
    first, second = _read(client, text)["rows"]
    assert first["notes"] == []
    assert second["notes"] == [{"code": "same_name", "detail": "G0012"}]


@pytest.mark.parametrize(
    "phone", ["9.71502E+11", "5.01235E+08", "05O1234567", "0501234", "05012345678"]
)
def test_a_damaged_phone_is_stopped(client, phone):
    [row] = _read(client, f"Employee no\tName\tPhone\nT0012\tSalem\t{phone}\n")["rows"]
    assert _problems(row) == [("contact", "invalid", None)]


@pytest.mark.parametrize(
    "phone",
    [
        "501234567.0",
        "050.123.4567",
        "0501234567 ext 12",
        "0501234567 0559876543",
        "050 1234567 - 055 9876543",
        "+971 50 123 4567",
        "00971501234567",
        "02 1234567",
    ],
)
def test_usual_phone_spellings_are_accepted(client, phone):
    [row] = _read(client, f"Employee no\tName\tPhone\nT0012\tSalem\t{phone}\n")["rows"]
    assert row["state"] == "ready"


def test_joining_before_growing_up_is_stopped(client):
    text = "Employee no\tName\tDOB\tJoining date\n"
    swapped, young = _read(
        client, f"{text}T0012\tSalem\t1/9/2005\t3/4/1985\nT0013\tAli\t1/9/1995\t3/4/2005\n"
    )["rows"]
    assert _moves(swapped) == [("dob", "misplaced", "doj", "swap")]
    assert _moves(young) == [("dob", "wrong_date", None, None)]


def test_an_annex_post_does_not_make_someone_loaned(client):
    [row] = _read(client, "Employee no\tName\tUnit\tPost\nT0012\tSalem\tC\tالملحق\n")["rows"]
    assert (row["site"], row["duty_post"], row["state"]) == ("al_wathba_2", "الملحق", "ready")


def test_the_fuller_of_two_name_columns_is_kept(client):
    [row] = _read(client, "Employee no\tName\tFull Name\nT0012\tAhmed\tAhmed Khalid\n")["rows"]
    assert row["name_en"] == "Ahmed Khalid"


def test_a_long_paste_with_a_stray_quote_is_still_read(client):
    people = "".join(f"T{n:04}\t{'Person ' * 50}\n" for n in range(1, 480))
    rows = _read(client, f'Employee no\tName\nT0000\t"Abu Salem\n{people}'.replace("\n", "\r"))[
        "rows"
    ]
    assert len(rows) == 480


def test_an_expiry_of_something_else_does_not_hide_the_passport_expiry(client):
    text = (
        "Employee No\tName\tVisa No\tExpiry\tPassport No\tExpiry\n"
        "T0012\tSalem\t1\t1/1/2028\tAB1234567\t4/3/2031\n"
    )
    body = _read(client, text)
    assert body["rows"][0]["passport_expiry"] == "2031-03-04"
    assert body["unused_headings"] == ["Visa No", "Expiry"]


def test_a_hidden_sheet_is_not_read(client):
    heads = ("Employee no", "Name")
    book = _sheets(Old=[heads, ("T0011", "Last Year")], Now=[heads, ("T0012", "Salem")])
    book["Old"].sheet_state = "hidden"
    book.active = 1
    body = _upload(client, _saved(book)).json()
    assert ([row["id"] for row in body["rows"]], body["other_sheets"]) == (["T0012"], [])


@pytest.mark.parametrize(
    ("ours", "listed"),
    [
        ("عبد الله سالم", "عبدالله سالم"),
        ("أبو بكر علي", "ابوبكر علي"),
        ("عبدالله سالم", "عبد الله سالم"),
    ],
)
def test_a_name_written_apart_or_together_is_one_person(client, api_db, ours, listed):
    api_db.add(Employee(id="G4001", name_en="Someone", name_ar=ours))
    api_db.commit()
    text = f"Employee no\tالاسم بالعربية\nG4001\t{listed}\nT0012\t{listed}\n"
    known, new = _read(client, text)["rows"]
    assert (known["state"], known["notes"]) == ("exists", [])
    assert {"code": "same_name", "detail": "G4001"} in new["notes"]


def test_a_known_number_without_a_comparable_name_is_worth_a_look(client, api_db):
    api_db.add(Employee(id="G4001", name_en="Omar Saleh"))
    api_db.commit()
    [row] = _read(client, "Employee no\tالاسم بالعربية\nG4001\tسالم راشد\n")["rows"]
    assert [note["code"] for note in row["notes"]] == ["names_not_compared"]


def test_a_vague_site_is_not_saved_as_a_unit(client):
    [row] = _read(client, "Employee no\tName\tSite\tUnit\nT0012\tSalem\tAl Wathba\tWathba 1\n")[
        "rows"
    ]
    assert (row["site"], row["duty_unit"], row["state"]) == ("Al Wathba", "Wathba 1", "fix")


def test_a_name_without_al_is_still_the_same_person(client, api_db):
    api_db.add(Employee(id="G4001", name_en="Salem Al Mansoori"))
    api_db.commit()
    text = "Employee no\tName\nG4001\tSalem Mansoori\nG4001\tSalem Al-Mansoori\nT0012\tAhmed Al Balushi\nT0012\tAhmed Balushi\n"
    rows = _read(client, text)["rows"]
    assert [(row["state"], row["notes"]) for row in rows[:2]] == [("exists", []), ("exists", [])]
    assert [row["state"] for row in rows[2:]] == ["ready", "fix"]


def test_an_expiry_before_its_document_is_left_out_whatever_stands_before_it(client):
    text = (
        "Employee No\tName\tRemarks\tExpiry\tEmirates ID\tExpiry\tPassport No\n"
        "T0012\tSalem\tok\t01/02/2030\t784-1990-1234567-1\t03/04/2031\tAB1234567\n"
    )
    body = _read(client, text)
    [row] = body["rows"]
    assert (row["uae_id_expiry"], row["passport_expiry"]) == ("", "")
    assert body["unused_headings"] == ["Remarks", "Expiry"]


def test_a_vague_site_is_not_offered_as_the_unit(client):
    text = "Employee no\tName\tSite\tUnit\nT0012\tSalem\tAl Wathba\tWathba 1\n"
    [row] = _read(client, text)["rows"]
    assert ("duty_unit", "misplaced", "site", None) in _moves(row)


def test_dates_from_links_and_exports_are_read(client):
    book = _sheets(Staff=[("Employee no", "Name", "Joining date", "DOB"), ("T0012", "Salem", 0, 0)])
    for cell in book["Staff"][2][2:]:
        cell.number_format = "dd/mm/yyyy"
    [row] = _upload(client, _saved(book)).json()["rows"]
    assert (row["doj"], row["dob"], row["state"]) == ("", "", "ready")
    text = "Employee no\tName\tJoining date\nT0012\tA\t2019-05-17 00:00:00\nT0013\tB\t17/05/2019 00:00\n"
    assert [row["doj"] for row in _read(client, text)["rows"]] == ["2019-05-17"] * 2


def test_invisible_direction_marks_change_nothing(client):
    text = "Employee no\tName\tJoining date\n\u200eT0012\u200f\tSalem\t17/\u200f05/\u200f2019\n"
    [row] = _read(client, text)["rows"]
    assert (row["id"], row["doj"], row["state"]) == ("T0012", "2019-05-17", "ready")
    [typed] = client.post(f"{BULK}/check", json={"rows": [_row(1, "\u200eT0012")]}).json()["rows"]
    assert (typed["id"], typed["state"]) == ("T0012", "ready")


@pytest.mark.parametrize(
    ("number", "name"),
    [("Emp #", "Employee Name (English)"), ("ID No", "Full Name - English"),
     ("Staff ID", "الاسم الكامل باللغة الإنجليزية")],
)  # fmt: skip
def test_usual_office_headings_are_recognised(client, number, name):
    body = _read(client, f"{number}\t{name}\tDepartment\nT0012\tSalem\tOps\n")
    [row] = body["rows"]
    assert (body["headings_found"], row["name_en"], row["department"]) == (True, "Salem", "Ops")


def test_the_site_of_someone_loaned_by_status_is_kept_and_said(client, api_db):
    text = "Employee no\tName\tSite\tDepartment\tStatus\nT0012\tSalem\t1\tOps\tLoaned\nT0013\tAli\t\tOps\tLoaned\n"
    written, blank = _read(client, text)["rows"]
    note = {"code": "loaned_from", "detail": "al_wathba_1"}
    assert (written["site"], written["state"]) == ("loaned", "ready")
    assert note in written["notes"]
    assert "loaned_from" not in [n["code"] for n in blank["notes"]]
    # A later check still knows it, and choosing a site ends it.
    [again] = client.post(f"{BULK}/check", json={"rows": [written]}).json()["rows"]
    assert note in again["notes"]
    chosen = written | {"site": "al_wathba_2"}
    [chosen] = client.post(f"{BULK}/check", json={"rows": [chosen]}).json()["rows"]
    assert (chosen["site"], chosen["home_site"]) == ("al_wathba_2", "")
    assert client.post(BULK, json={"rows": [again, blank]}).status_code == 201
    saved = {person.id: (person.status, person.site) for person in api_db.query(Employee)}
    assert saved == {"T0012": ("Loaned", "al_wathba_1"), "T0013": ("Loaned", "al_wathba_2")}


def test_the_same_site_in_two_place_columns_is_read_once(client):
    text = "Employee no\tName\tDepartment\tUnit\nT0012\tSalem\tالوثبة 1\tالوثبة 1\n"
    [row] = _read(client, text)["rows"]
    assert (row["site"], row["department"], row["duty_unit"]) == ("al_wathba_1", "", "")
    assert row["state"] == "ready"


def test_one_row_number_for_two_people_is_refused(client, api_db):
    rows = [_row(1, "T0012"), _row(1, "T0012")]
    assert client.post(BULK, json={"rows": rows}).status_code == 422
    assert api_db.get(Employee, "T0012") is None


def test_a_home_site_kept_by_the_reviewer_is_saved(client, api_db):
    rows = [_row(1, "T0012", site="loaned", home_site="al_wathba_1")]
    assert client.post(BULK, json={"rows": rows}).status_code < 300
    saved = api_db.get(Employee, "T0012")
    assert (saved.status, saved.site) == ("Loaned", "al_wathba_1")


@pytest.mark.parametrize(
    ("site", "found"), [(DEPT, ("site", "misplaced")), ("Dubai", ("site", "invalid"))]
)
def test_text_in_the_site_box_of_someone_loaned_is_not_dropped(client, roster, site, found):
    row = _check(client, site=site, department="", status="Loaned")
    assert (row["state"], row["site"]) == ("fix", site)
    assert found in [(issue["field"], issue["code"]) for issue in row["issues"]]
    # The status still counts once the site is chosen, and that site is where they come from.
    row = _check(client, site="al_wathba_1", department=DEPT, status=row["status"])
    assert (row["state"], row["site"], row["home_site"]) == ("ready", "loaned", "al_wathba_1")
    assert row["department"] == DEPT


@pytest.mark.parametrize("field", ["duty_unit", "duty_post"])
def test_a_site_in_the_unit_or_post_of_someone_loaned_is_stopped(client, roster, field):
    row = _check(client, site="loaned", **{field: "الوثبة 1"})
    assert (row["state"], [(i["field"], i["belongs"]) for i in row["issues"]]) == (
        "fix",
        [(field, "site")],
    )


@pytest.mark.parametrize(
    "status", ["Probation", "On leave", "تحت التجربة", "في إجازة", "Outdoor", "Permanent"]
)
def test_other_statuses_are_only_noted(client, status):
    [row] = _read(client, f"Employee no\tName\tStatus\nT0012\tSalem\t{status}\n")["rows"]
    assert (row["state"], [note["code"] for note in row["notes"]]) == ("ready", ["unknown_status"])
