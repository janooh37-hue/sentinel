"""Synthetic service guards for employee name ranking and legacy ID searches."""

from datetime import date

import pytest
from sqlalchemy import delete, event, update

from app.db.models import Employee, EmployeeFormerId, Leave, Violation
from app.services import employee_service


@pytest.mark.parametrize("language", ["en", "ar"])
def test_name_tiers_and_shortest_ordered_span(db_session, language):
    query = "Sami Ali" if language == "en" else "سامي علي"
    first, last = query.split()
    # English names deliberately sort in reverse relevance order.
    names = [
        ("SYN01", f"{first} {last}"),
        ("SYN02", f"{first} {last} Khalid"),
        ("SYN03", f"Khalid {first} {last}"),
        ("SYN04", f"{first} Khalid {last}"),
        ("SYN05", f"{first} Khalid Yusuf {last}"),
        ("SYN06", f"{first} {last}son"),
        ("SYN07", f"X{first} {last}son"),
    ]
    for index, (employee_id, name) in enumerate(names):
        db_session.add(
            Employee(
                id=employee_id,
                name_en=name if language == "en" else f"{7 - index} Synthetic",
                name_ar=name if language == "ar" else None,
                status="Active",
            )
        )
    # Tokens from different stored languages must never be combined.
    db_session.add(Employee(id="SYN08", name_en=first, name_ar=last, status="Active"))
    db_session.commit()

    rows, total = employee_service.list_employees(db_session, q=query)

    expected = (
        ["SYN01", "SYN02", "SYN04", "SYN05", "SYN03", "SYN06"]
        if language == "ar"
        else [employee_id for employee_id, _ in names]
    )
    assert total == len(expected)
    assert [row.id for row in rows] == expected


def test_repeated_tokens_and_complete_hit_after_earlier_prefix(db_session):
    db_session.add_all(
        [
            Employee(id="SYN01", name_en="Ali Ali", status="Active"),
            Employee(id="SYN02", name_en="Ali Khalid Ali", status="Active"),
            Employee(id="SYN03", name_en="Ali Alisson Khalid Ali", status="Active"),
            Employee(id="SYN04", name_en="Ali Alisson", status="Active"),
            Employee(id="SYN05", name_en="Ali", status="Active"),
        ]
    )
    db_session.commit()

    rows, total = employee_service.list_employees(db_session, q="Ali Ali")

    assert total == 4
    assert [row.id for row in rows] == ["SYN01", "SYN02", "SYN03", "SYN04"]


def test_arabic_normalization_raw_tie_and_stable_id_tie(db_session):
    db_session.add_all(
        [
            Employee(id="SYN03", name_en="A Synthetic", name_ar="سامي أحمد", status="Active"),
            Employee(id="SYN02", name_en="Z Synthetic", name_ar="سامي احمد", status="Active"),
            Employee(id="SYN01", name_en="Z Synthetic", name_ar="سامي احمد", status="Active"),
            Employee(id="SYN04", name_en="B Synthetic", name_ar="خالد سامي احمد", status="Active"),
            Employee(id="SYN05", name_en="C Synthetic", name_ar="سَـامي إحمَد يوسف", status="Active"),
        ]
    )
    db_session.commit()
    rows, total = employee_service.list_employees(db_session, q="سامي   احمد")
    assert total == 5
    assert [row.id for row in rows] == ["SYN01", "SYN02", "SYN03", "SYN05", "SYN04"]

    db_session.add(
        Employee(id="SYN06", name_en="Folded Letters", name_ar="مُصْطَـفَى هِبَة", status="Active")
    )
    db_session.commit()
    rows, total = employee_service.list_employees(db_session, q="مصطفي هبه")
    assert total == 1
    assert [row.id for row in rows] == ["SYN06"]


@pytest.mark.parametrize(
    ("query", "expected"),
    [
        ("عبدالله سالم", ["SYN03", "SYN04", "SYN01", "SYN02"]),
        ("عبد الله سالم", ["SYN04", "SYN03", "SYN01", "SYN02"]),
        # An alias in the query penalizes every nonliteral match equally.
        ("عبدلله سالم", ["SYN02", "SYN01", "SYN03", "SYN04"]),
        ("عبد لله سالم", ["SYN01", "SYN02", "SYN03", "SYN04"]),
        ("عبد، لله سالم", ["SYN05", "SYN06"]),
        ("عبد خالد لله سالم", ["SYN06"]),
    ],
    ids=["canonical", "canonical-spaced", "joined-alias", "spaced-alias", "punctuation", "gap"],
)
def test_spaced_abd_alias_preserves_literal_and_alias_order(db_session, query, expected):
    db_session.add_all(
        Employee(id=employee_id, name_en="Synthetic", name_ar=name, status="Active")
        for employee_id, name in [
            ("SYN01", "عبد  لله سالم"),
            ("SYN02", "عبدلله سالم"),
            ("SYN03", "عبدالله سالم"),
            ("SYN04", "عبد الله سالم"),
            ("SYN05", "عبد، لله سالم"),
            ("SYN06", "عبد خالد لله سالم"),
        ]
    )
    db_session.commit()

    rows, total = employee_service.list_employees(db_session, q=query)

    assert total == len(expected)
    assert [row.id for row in rows] == expected


@pytest.mark.parametrize(
    ("folded_name", "raw_name"),
    [
        ("سامي خالد أحمد", "سامي خالد احمد"),
        ("سامي أحمدون", "سامي احمدون"),
    ],
    ids=["separated", "final_prefix"],
)
def test_separated_and_prefix_ties_ignore_raw_spelling(db_session, folded_name, raw_name):
    db_session.add_all(
        [
            Employee(id="SYN01", name_en="A Synthetic", name_ar=folded_name, status="Active"),
            Employee(id="SYN02", name_en="Z Synthetic", name_ar=raw_name, status="Active"),
        ]
    )
    db_session.commit()
    rows, total = employee_service.list_employees(db_session, q="سامي احمد")
    assert total == 2
    assert [row.id for row in rows] == ["SYN01", "SYN02"]


def test_folded_leading_phrase_beats_later_raw_complete_phrase(db_session):
    db_session.add_all(
        [
            Employee(id="SYN01", name_en="Z Synthetic", name_ar="سامي أحمد خالد", status="Active"),
            Employee(id="SYN02", name_en="A Synthetic", name_ar="خالد سامي احمد", status="Active"),
        ]
    )
    db_session.commit()
    rows, total = employee_service.list_employees(db_session, q="سامي احمد")
    assert total == 2
    assert [row.id for row in rows] == ["SYN01", "SYN02"]


@pytest.mark.parametrize(("name", "digits"), [("Ali", "123"), ("علي", "١٢٣")])
def test_digit_adjacent_stored_names_keep_whole_word_rank(db_session, name, digits):
    db_session.add_all(
        [
            Employee(id="SYN01", name_en=f"{digits}{name}", status="Active"),
            Employee(id="SYN02", name_en=name, status="Active"),
            Employee(id="SYN03", name_en=f"{name}{digits}", status="Active"),
            Employee(id="SYN04", name_en=f"{name} {digits}", status="Active"),
        ]
    )
    db_session.commit()
    rows, total = employee_service.list_employees(db_session, q=name)
    expected = ["SYN02", "SYN04", "SYN03"]
    if name == "Ali":
        expected.append("SYN01")  # English keeps its legacy raw substring fallback.
    assert total == len(expected)
    assert [row.id for row in rows] == expected


@pytest.mark.parametrize("change", ["delete", "status", "department", "rename"])
def test_hydration_race_preserves_survivors_and_projection_total(db_session, monkeypatch, change):
    db_session.add_all(
        [
            Employee(id=employee_id, name_en="Sami Ali", status="Active", department="Synthetic")
            for employee_id in ("SYN01", "SYN02", "SYN03")
        ]
    )
    db_session.commit()
    db_session.expunge_all()
    original_scalars = db_session.scalars

    def change_before_hydration(statement):
        # Deterministically mutate the selected second row after projection,
        # before page hydration, without timing or a live second connection.
        if change == "delete":
            db_session.execute(delete(Employee).where(Employee.id == "SYN02"))
        else:
            values = {
                "status": {"status": "Loaned"},
                "department": {"department": "Other"},
                "rename": {"name_en": "Renamed Synthetic"},
            }[change]
            db_session.execute(update(Employee).where(Employee.id == "SYN02").values(**values))
        db_session.commit()
        return original_scalars(statement)

    monkeypatch.setattr(db_session, "scalars", change_before_hydration)
    rows, total = employee_service.list_employees(
        db_session, q="Sami Ali", status="Active", department="Synthetic", limit=3
    )
    assert total == 3  # Count belongs to the projection, even if the page shrinks.
    assert [row.id for row in rows] == (
        ["SYN01", "SYN02", "SYN03"] if change == "rename" else ["SYN01", "SYN03"]
    )
    if change == "rename":
        assert rows[1].name_en == "Renamed Synthetic"


def test_union_keeps_raw_identity_and_document_hits_and_identity_only(db_session):
    db_session.add_all(
        [
            Employee(id="SYN01", name_en="Sami Khalid Ali", status="Active"),
            Employee(id="SYN02", name_en="Passport Match", passport_no="Sami Ali", status="Active"),
            Employee(id="SYN03", name_en="Identity Match", uae_id_no="Sami Ali", status="Active"),
            Employee(id="SYN04", name_en="Former Match", status="Active"),
            Employee(id="Sami Ali", name_en="Current Match", status="Active"),
            Employee(id="SYN05", name_en="Xsami Aliyah", status="Active"),
        ]
    )
    db_session.flush()
    db_session.add(
        EmployeeFormerId(
            employee_id="SYN04", former_id="Sami Ali", new_id="SYN04", reason="Synthetic correction"
        )
    )
    db_session.commit()
    rows, total = employee_service.list_employees(db_session, q="Sami Ali")
    assert total == 6
    assert [row.id for row in rows] == ["SYN01", "Sami Ali", "SYN04", "SYN03", "SYN02", "SYN05"]
    rows, total = employee_service.list_employees(db_session, q="Sami Ali", identity_only=True)
    assert total == 4
    assert [row.id for row in rows] == ["SYN01", "Sami Ali", "SYN04", "SYN05"]


@pytest.mark.parametrize("query", ["G", "G1", "G 1", "123", "A123", "A 123", "١٢٣", "أ ١٢٣"])
def test_id_like_queries_keep_legacy_raw_order_filters_and_paging(db_session, query):
    db_session.add_all(
        [
            Employee(id="SYN01", name_en=f"A {query} Suffix", status="Active", department="Test"),
            Employee(id="SYN02", name_en=query, status="Active", department="Test"),
            Employee(id="SYN03", name_en=f"B {query} Suffix", status="Loaned", department="Test"),
            Employee(id="SYN04", name_en=f"C {query} Suffix", status="Active", department="Other"),
            Employee(id="SYN05", name_en="Z Former Match", status="Active", department="Test"),
        ]
    )
    db_session.flush()
    db_session.add(
        EmployeeFormerId(
            employee_id="SYN05",
            former_id=f"OLD {query}",
            new_id="SYN05",
            reason="Synthetic correction",
        )
    )
    db_session.commit()
    expected = sorted(
        [("SYN01", f"A {query} Suffix"), ("SYN02", query), ("SYN05", "Z Former Match")],
        key=lambda item: item[1],
    )
    rows, total = employee_service.list_employees(
        db_session, q=query, status="Active", department="Test", limit=1, offset=1
    )
    assert total == 3
    assert [row.id for row in rows] == [expected[1][0]]


def test_ranked_union_filters_pending_date_paging_and_page_only_hydration(db_session, monkeypatch):
    for employee_id, name, end_date, department in [
        ("SYN01", "Sami Ali", date(2026, 6, 1), "Test"),
        ("SYN02", "Sami Khalid Ali", date(2026, 1, 1), "Test"),
        ("SYN03", "Xsami Aliyah", date(2026, 1, 1), "Test"),
        ("SYN04", "Sami Ali", date(2026, 1, 1), "Other"),
    ]:
        db_session.add(
            Employee(
                id=employee_id,
                name_en=name,
                status="Active",
                pending_status="Resigned",
                end_date=end_date,
                department=department,
                duty_unit="Synthetic Unit",
            )
        )
    db_session.commit()
    db_session.expunge_all()
    loaded = []

    def track_load(session, instance):
        if isinstance(instance, Employee):
            loaded.append(instance.id)

    def no_fallback(*args):
        pytest.fail("Nonzero union total must not invoke OCR fallback")

    monkeypatch.setattr(employee_service, "_name_scores", no_fallback)
    event.listen(db_session, "loaded_as_persistent", track_load)
    try:
        rows, total = employee_service.list_employees(
            db_session,
            q="Sami Ali",
            pending=True,
            department="Test",
            duty_unit="Synthetic Unit",
            working=True,
            limit=1,
            offset=1,
        )
        assert total == 3
        assert [row.id for row in rows] == ["SYN03"]
        assert loaded == ["SYN03"]
        rows, total = employee_service.list_employees(
            db_session, q="Sami Ali", department="Test", limit=1, offset=30
        )
        assert total == 3
        assert rows == []
        assert loaded == ["SYN03"]
    finally:
        event.remove(db_session, "loaded_as_persistent", track_load)


def test_current_and_former_g_numbers_keep_legacy_search(db_session):
    db_session.add_all(
        [
            Employee(id="G910001", name_en="Z Synthetic", status="Active"),
            Employee(id="G910002", name_en="A Synthetic", status="Active"),
            Employee(id="SYN01", name_en="B Synthetic", status="Active"),
        ]
    )
    db_session.flush()
    db_session.add(
        EmployeeFormerId(
            employee_id="SYN01", former_id="G910009", new_id="SYN01", reason="Synthetic correction"
        )
    )
    db_session.commit()
    for query, expected in [
        ("G910001", ["G910001"]),
        ("G910009", ["SYN01"]),
        ("g91000", ["G910002", "SYN01", "G910001"]),
    ]:
        rows, total = employee_service.list_employees(db_session, q=query)
        assert total == len(expected)
        assert [row.id for row in rows] == expected
    rows, total = employee_service.list_employees(db_session, q="G91000", limit=1, offset=1)
    assert total == 3
    assert [row.id for row in rows] == ["SYN01"]


@pytest.mark.parametrize(
    ("filters", "expected"),
    [
        ({"present": True}, ["SYN02"]),
        ({"on_leave": True}, ["SYN01"]),
        ({"open_violations": True}, ["SYN01"]),
        ({"present": True, "on_leave": True}, []),
    ],
)
def test_normalized_matches_retain_presence_and_violation_filters(db_session, filters, expected):
    today = employee_service.organization_today()
    db_session.add_all(
        [
            Employee(id="SYN01", name_en="A Synthetic", name_ar="سامي أحمد", status="Active"),
            Employee(id="SYN02", name_en="B Synthetic", name_ar="سامي أحمد", status="Active"),
            Employee(id="SYN03", name_en="C Synthetic", name_ar="سامي أحمد", status="Loaned"),
        ]
    )
    db_session.flush()
    db_session.add_all(
        [
            Leave(
                employee_id="SYN01",
                leave_type="Annual Leave",
                start_date=today,
                end_date=today,
                status="Approved",
            ),
            Violation(employee_id="SYN01", violation_type="Synthetic", date=today, status="Open"),
            Violation(employee_id="SYN02", violation_type="Synthetic", date=today, status="Closed"),
        ]
    )
    db_session.commit()
    rows, total = employee_service.list_employees(db_session, q="سامي احمد", **filters)
    assert total == len(expected)
    assert [row.id for row in rows] == expected


def test_english_casefold_punctuation_and_best_language(db_session):
    db_session.add_all(
        [
            Employee(id="SYN01", name_en="SAMI-ALI", name_ar=None, status="Active"),
            Employee(id="SYN02", name_en="Z Other", name_ar="sami ali", status="Active"),
            Employee(id="SYN03", name_en="A sami ali", status="Active"),
            Employee(id="SYN04", name_en="Ali Sami", status="Active"),
        ]
    )
    db_session.commit()
    rows, total = employee_service.list_employees(db_session, q="sami ali")
    assert total == 3
    assert [row.id for row in rows] == ["SYN01", "SYN02", "SYN03"]


def test_typo_fallback_also_hydrates_only_page(db_session):
    db_session.add_all(
        [
            Employee(id="SYN01", name_en="Ahmed Al Somesun", status="Active"),
            Employee(id="SYN02", name_en="Ahmed Al Somesan", status="Active"),
            Employee(id="SYN03", name_en="Unrelated Person", status="Active"),
        ]
    )
    db_session.commit()
    db_session.expunge_all()
    loaded = []

    def track_load(session, instance):
        if isinstance(instance, Employee):
            loaded.append(instance.id)

    event.listen(db_session, "loaded_as_persistent", track_load)
    try:
        rows, total = employee_service.list_employees(db_session, q="Ahmed Al Somesen", limit=1)
        assert total == 2
        assert len(rows) == 1
        assert loaded == [rows[0].id]
    finally:
        event.remove(db_session, "loaded_as_persistent", track_load)


def _seed_mixed_fallback(db_session):
    # Inserted out of ID order: equal fuzzy keys keep scan order, not ID order.
    departs = date(2027, 1, 5)
    db_session.add_all(
        [
            Employee(
                id="SYN9",
                name_en="Ahmed Al Somesun",
                name_ar="أحمد الصومسن",
                status="Active",
                pending_status="Resigned",
                end_date=departs,
            ),
            Employee(
                id="SYN1",
                name_en="Ahmed Al Somesun",
                status="Active",
                pending_status="Resigned",
                end_date=departs,
            ),
            Employee(
                id="SYN3",
                name_en="Ahmed Al Somesin",
                status="Active",
                pending_status="Resigned",
                end_date=date(2027, 2, 1),
            ),
            Employee(id="SYN5", name_en="Unrelated Person", passport_no="PX123456"),
        ]
    )
    db_session.flush()
    db_session.add(
        EmployeeFormerId(employee_id="SYN5", former_id="OLD7X", new_id="SYN5", reason="Synthetic")
    )
    db_session.commit()
    db_session.expunge_all()


@pytest.mark.parametrize(
    ("query", "options", "expected", "total", "fuzzy"),
    [
        ("Ahmed1 Somesen", {"limit": 2}, ["SYN3", "SYN9"], 3, True),
        ("Ahmed1 Somesen", {"limit": 1, "offset": 2}, ["SYN1"], 3, True),
        ("Ahmed1 Somesen", {"offset": 3}, [], 3, True),
        ("Ahmed1 Somesen", {"pending": True}, ["SYN9", "SYN1", "SYN3"], 3, True),
        ("Ahmed1 Somesen", {"identity_only": True}, ["SYN3", "SYN9", "SYN1"], 3, True),
        ("احمد1 الصومسن", {}, ["SYN9"], 1, True),
        ("G99999X", {}, [], 0, True),
        ("PX123456", {"identity_only": True}, [], 0, True),
        ("PX123456", {}, ["SYN5"], 1, False),
        ("OLD7X", {}, ["SYN5"], 1, False),
        ("SYN", {"offset": 10}, [], 4, False),
        ("99999", {}, [], 0, False),
    ],
)
def test_mixed_letter_digit_fallback_hydrates_only_its_page(
    db_session, query, options, expected, total, fuzzy
):
    _seed_mixed_fallback(db_session)
    loaded = []

    def track_load(session, instance):
        if isinstance(instance, Employee):
            loaded.append(instance.id)

    event.listen(db_session, "loaded_as_persistent", track_load)
    try:
        context = employee_service.EmployeeSearchContext()
        rows, count = employee_service.list_employees(
            db_session, q=query, search_context=context, **options
        )
    finally:
        event.remove(db_session, "loaded_as_persistent", track_load)
    assert [row.id for row in rows] == expected
    assert count == total
    assert context.fuzzy is fuzzy
    assert sorted(loaded) == sorted(expected)  # Misses and past-end pages build no profiles.
    if fuzzy:
        matches = employee_service.search_matches(
            db_session, rows, query, {row.id: [] for row in rows}, search_context=context
        )
        field = "name_ar" if query.startswith("احمد") else "name_en"
        assert matches == {row.id: [{"field": field, "kind": "similar"}] for row in rows}


@pytest.mark.parametrize("change", ["delete", "status"])
def test_mixed_fallback_hydration_race_keeps_survivors_and_total(db_session, monkeypatch, change):
    _seed_mixed_fallback(db_session)
    original_scalars = db_session.scalars

    def change_before_hydration(statement):
        if change == "delete":
            db_session.execute(delete(Employee).where(Employee.id == "SYN9"))
        else:
            db_session.execute(
                update(Employee).where(Employee.id == "SYN9").values(status="Loaned")
            )
        db_session.commit()
        return original_scalars(statement)

    monkeypatch.setattr(db_session, "scalars", change_before_hydration)
    context = employee_service.EmployeeSearchContext()
    rows, total = employee_service.list_employees(
        db_session, q="Ahmed1 Somesen", status="Active", search_context=context
    )
    assert total == 3  # Count belongs to the projection, even if the page shrinks.
    assert [row.id for row in rows] == ["SYN3", "SYN1"]
    assert context.fuzzy is True


@pytest.mark.parametrize("query", ["...", "---", "،", "ـَ"])
def test_punctuation_or_marks_cannot_normalize_to_match_all(db_session, query):
    db_session.add(
        Employee(id="SYN01", name_en="Synthetic Person", name_ar="سامي أحمد", status="Active")
    )
    db_session.commit()
    rows, total = employee_service.list_employees(db_session, q=query)
    assert total == 0
    assert rows == []
