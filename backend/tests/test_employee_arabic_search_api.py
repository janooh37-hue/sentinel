"""Synthetic regressions for the order consumed by EmployeeSearchHero."""

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.db.models import Employee, User
from app.db.session import get_db
from app.main import create_app


@pytest.mark.parametrize("endpoint", ["/api/v1/employees", "/api/v1/employees/lookup"])
@pytest.mark.parametrize("scenario", ["exact_name_ranked_fifth", "omitted_middle_suppressed"])
def test_arabic_search_prioritizes_intended_employee(
    api_db: Session, endpoint: str, scenario: str
) -> None:
    # All names and IDs here are invented; api_db is a temporary SQLite database.
    if scenario == "exact_name_ranked_fifth":
        query = "سامي أحمد الحارثي"
        intended_id = "SYNTH005"
        names = [
            ("SYNTH001", "A Synthetic Employee", "خالد سامي أحمد الحارثي"),
            ("SYNTH002", "B Synthetic Employee", "يوسف سامي أحمد الحارثي"),
            ("SYNTH003", "C Synthetic Employee", "عادل سامي أحمد الحارثي"),
            ("SYNTH004", "D Synthetic Employee", "مازن سامي أحمد الحارثي"),
            (intended_id, "Z Synthetic Employee", query),
        ]
    else:
        # The query normalizes أ to ا and omits the stored middle name خالد.
        # The distractor contains the entire raw query later in its name,
        # ending inside الحارثية rather than matching the surname الحارثي.
        query = "سامي احمد يوسف الحارثي"
        intended_id = "SYNTH006"
        names = [
            (intended_id, "Z Synthetic Employee", "سامي أحمد خالد يوسف الحارثي"),
            ("SYNTH007", "A Synthetic Employee", "حسام سامي احمد يوسف الحارثية"),
        ]
    api_db.add_all(
        Employee(id=id_, name_en=name_en, name_ar=name_ar, status="Active")
        for id_, name_en, name_ar in names
    )
    user = User(
        email="arabic-search@example.test", password_hash="unused", role="admin", status="active"
    )
    api_db.add(user)
    api_db.commit()

    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    app.dependency_overrides[get_current_user] = lambda: user
    # Match existing API tests: no lifespan startup or background services.
    client = TestClient(app, raise_server_exceptions=True)
    response = client.get(endpoint, params={"q": query, "limit": 30})

    assert response.status_code == 200, response.text
    ids = [item["id"] for item in response.json()["items"]]
    assert intended_id in ids, f"Intended Arabic name suppressed: {ids=}"
    assert ids[0] == intended_id, f"Intended Arabic name must rank first: {ids=}"


@pytest.mark.parametrize("endpoint", ["/api/v1/employees", "/api/v1/employees/lookup"])
def test_arabic_search_compound_names_and_word_boundaries(api_db: Session, endpoint: str) -> None:
    # Invented full names and IDs only, in the existing temporary SQLite fixture.
    names = [
        ("SYNTH101", "B Synthetic Employee", "عبدالله سالم عبدالرحمن النوري"),
        ("SYNTH102", "A Synthetic Employee", "خالد عبدالله سالم النوري"),
        ("SYNTH103", "C Synthetic Employee", "عبدالرحيم مازن الكندي"),
        ("SYNTH104", "D Synthetic Employee", "زياد سعبدالرحمن فهد المدني"),
        ("SYNTH105", "Z Synthetic Context", "أَحْـمَد خالد علي جاسم"),
        ("SYNTH106", "A Synthetic Interior", "راشد أحمد جاسم"),
        ("SYNTH107", "E Synthetic Near Name", "محمد ناصر فهد المازني"),
        ("SYNTH108", "F Synthetic Extended Compound", "عبدالرحمنان بدر اليماني"),
        ("SYNTH109", "G Synthetic Spaced", "عبد الله، سالم الزهيري"),
        ("SYNTH110", "H Synthetic Alias", "عبدلله سالم الظاهري"),
        ("SYNTH111", "I Synthetic Hamza", "علاء زاهر القاسمي"),
        ("SYNTH112", "J Synthetic Hamza Seats", "مؤمن رائد سائل الكندي"),
        ("SYNTH113", "K Synthetic Folds", "مصطفى هبة ٱلوافي"),
        ("SYNTH114", "L Synthetic Compounds", "عبد العزيز عبد الرحيم عبد المجيد الجابري"),
        ("SYNTH115", "M Synthetic Punctuation", "عبد، الله نادر الحربي"),
    ]
    api_db.add_all(
        Employee(id=id_, name_en=name_en, name_ar=name_ar, status="Active")
        for id_, name_en, name_ar in names
    )
    user = User(
        email="compound-search@example.test", password_hash="unused", role="admin", status="active"
    )
    api_db.add(user)
    api_db.commit()

    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    app.dependency_overrides[get_current_user] = lambda: user
    client = TestClient(app, raise_server_exceptions=True)
    cases = [
        (
            "joined and actual-first preference",
            "عبدالله",
            ["SYNTH101", "SYNTH109", "SYNTH110", "SYNTH102"],
        ),
        (
            "spaced compound",
            "عبد الله",
            ["SYNTH109", "SYNTH101", "SYNTH110", "SYNTH102"],
        ),
        (
            "explicit alias",
            "عبدلله",
            ["SYNTH110", "SYNTH101", "SYNTH109", "SYNTH102"],
        ),
        (
            "whitespace-separated alias",
            "\t".join(("عبد", "لله")),
            ["SYNTH101", "SYNTH109", "SYNTH110", "SYNTH102"],
        ),
        ("close lexical and inside-token distractors", "عبدالرحمن", ["SYNTH101"]),
        ("spaced complete compound", "عبد الرحمن", ["SYNTH101"]),
        ("first plus third", "عبدالله عبدالرحمن", ["SYNTH101"]),
        (
            "second name alone",
            "سالم",
            ["SYNTH102", "SYNTH101", "SYNTH109", "SYNTH110"],
        ),
        ("last name alone", "النوري", ["SYNTH102", "SYNTH101"]),
        ("no hit", "غسان الزعابي", []),
        ("final autocomplete prefix", "عبدالله سالم عبدال", ["SYNTH101"]),
        # Both listed compounds can autocomplete; the off-list extension and
        # the inside-token substring cannot.
        ("prefix only at word boundary", "عبدالر", ["SYNTH103", "SYNTH101", "SYNTH114"]),
        ("inside-token suffix is not autocomplete", "رحمن", []),
        ("first plus second", "احمد خالد", ["SYNTH105"]),
        ("first plus third with normalization", "احمد علي", ["SYNTH105"]),
        ("first plus last outranks interior contiguous", "احمد جاسم", ["SYNTH105", "SYNTH106"]),
        ("surname is a whole component", "جاسم", ["SYNTH106", "SYNTH105"]),
        ("positive before fuzzy near-valid name", "محمد ناصر فهد المازني", ["SYNTH107"]),
        # Legacy OCR token_sort_ratio clears 70 for the following near-valid
        # full name, and scores 100 for the reversed positive name. Neither
        # may resurrect a row when ordered complete components reject it.
        ("different valid first name in exact long context", "محمود ناصر فهد المازني", []),
        ("reversed full name", "المازني فهد ناصر محمد", []),
        ("inside-token stem", "حمد", []),
        ("nonfinal component cannot be a prefix", "أحم جاسم", []),
        ("final ordinary prefix", "احمد جاس", ["SYNTH105", "SYNTH106"]),
        ("short prefix is not autocomplete", "احمد جا", []),
        ("repeated query must consume distinct positions", "فهد فهد", []),
        ("presentation forms select Arabic path", "ﺃﺣﻤﺪ ﺟﺎﺳﻢ", ["SYNTH105", "SYNTH106"]),
        ("decomposed alef hamza", "ا\u0654حمد جاسم", ["SYNTH105", "SYNTH106"]),
        ("diacritics and tatweel", "أَحْـمَد خالد علي جَاسِم", ["SYNTH105"]),
        (
            "dagger alef in compound",
            "عَبْدُ اللّٰه",
            ["SYNTH101", "SYNTH109", "SYNTH110", "SYNTH102"],
        ),
        ("existing alef ya and taa folds", "مصطفي هبه الوافي", ["SYNTH113"]),
        ("standalone hamza is not an autocomplete suffix", "علا", []),
        ("ordinary final prefix alongside hamza guard", "علاء زاهر القاس", ["SYNTH111"]),
        ("waw hamza remains meaningful", "مومن رائد سائل الكندي", []),
        ("ya hamza remains meaningful", "مؤمن رائد سايل الكندي", []),
        ("decomposed waw and ya hamza", "مو\u0654من رائد ساي\u0654ل الكندي", ["SYNTH112"]),
        ("zero width space separates words", "احمد\u200bخالد", ["SYNTH105"]),
        ("join and bidi formatting ignored", "\u202bاح\u200dمد\u202c خالد", ["SYNTH105"]),
        ("known compounds with skipped component", "عبدالعزيز عبدالمجيد", ["SYNTH114"]),
        ("other known spaced compounds", "عبد الرحيم عبد المجيد", ["SYNTH114"]),
        ("contextual final partial compound", "عبدالعزيز عبد الر", ["SYNTH114"]),
        ("unscoped spaced partial compound", "عبد الر", []),
        ("bare Abd only matches a standalone component", "عبد", ["SYNTH115"]),
        ("trailing punctuation permits whitespace compound", "عبدالله سالم الزهيري", ["SYNTH109"]),
        ("surrounding parentheses permit compound", "(عبد الله) سالم الزهيري", ["SYNTH109"]),
        ("internal punctuation never joins compound", "عبد، الله", ["SYNTH115"]),
        ("no general compound join", "عبدخالد", []),
        ("Arabic wildcard cannot rescue names", "احمد%", []),
        ("wildcard alone is not a name", "%", []),
    ]
    failures = []
    stored_names = {id_: name_ar for id_, _, name_ar in names}
    for label, query, expected in cases:
        response = client.get(endpoint, params={"q": query, "limit": 30})
        assert response.status_code == 200, response.text
        actual = [item["id"] for item in response.json()["items"]]
        if actual != expected:
            failures.append(f"{label}: q={query!r}; expected {expected!r}, got {actual!r}")
        if response.json()["total"] != len(expected):
            failures.append(
                f"{label}: expected total {len(expected)}, got {response.json()['total']}"
            )
        for item in response.json()["items"]:
            if item["name_ar"] != stored_names[item["id"]]:
                failures.append(f"{label}: source name changed for {item['id']}")
    page = client.get(endpoint, params={"q": "عبدالله", "limit": 1, "offset": 1})
    assert page.status_code == 200, page.text
    page_ids = [item["id"] for item in page.json()["items"]]
    if page_ids != ["SYNTH109"] or page.json()["total"] != 4:
        failures.append(f"rank before pagination: expected SYNTH109/total 4, got {page.json()}")
    assert not failures, "\n".join(failures)


@pytest.mark.parametrize(
    ("query", "expected"),
    [
        ("احمد جاسم", [{"field": "name_ar", "kind": "text", "spans": [[3, 11], [17, 21]]}]),
        (
            "321",
            [
                {"field": "id", "kind": "text", "spans": [[2, 5]]},
                {"field": "former_id", "kind": "text", "spans": [[2, 5]], "former_id": "G-3219"},
            ],
        ),
        (
            "SYNTHDOC",
            [{"field": "passport", "kind": "document"}, {"field": "uae_id", "kind": "document"}],
        ),
        (
            "SYNTH%OC",
            [{"field": "passport", "kind": "wildcard"}, {"field": "uae_id", "kind": "wildcard"}],
        ),
    ],
)
def test_search_evidence_is_opt_in_truthful_and_private(
    api_db: Session, query: str, expected: list[dict[str, object]]
) -> None:
    from app.db.models import EmployeeFormerId

    api_db.add(
        Employee(
            id="G-3210",
            name_en="Synthetic Person",
            name_ar="😀 أَحْـمَد خالد جاسم",
            status="Active",
            passport_no="SYNTHDOC-PASSPORT",
            uae_id_no="SYNTHDOC-IDENTITY",
        )
    )
    api_db.flush()
    api_db.add(
        EmployeeFormerId(
            employee_id="G-3210", former_id="G-3219", new_id="G-3210", reason="Synthetic correction"
        )
    )
    user = User(
        email="evidence@example.test", password_hash="unused", role="admin", status="active"
    )
    api_db.add(user)
    api_db.commit()
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    app.dependency_overrides[get_current_user] = lambda: user
    client = TestClient(app)
    plain = client.get("/api/v1/employees", params={"q": query}).json()
    marked = client.get("/api/v1/employees", params={"q": query, "include_matches": True}).json()
    assert marked["items"] == plain["items"]
    assert marked["total"] == plain["total"] == 1
    assert plain.get("matches") is None
    evidence = marked["matches"]["G-3210"]
    assert evidence == expected
    assert "SYNTHDOC-PASSPORT" not in str(marked)
    assert "SYNTHDOC-IDENTITY" not in str(marked)
    lookup = client.get("/api/v1/employees/lookup", params={"q": query}).json()
    assert "matches" not in lookup


@pytest.mark.parametrize(
    ("query", "name_en", "name_ar", "passport", "expected"),
    [
        (
            "Alex",
            "Alexander Synthetic",
            None,
            None,
            [{"field": "name_en", "kind": "text", "spans": [[0, 4]]}],
        ),
        (
            "Alex Sm",
            "Alex Middle Smith",
            None,
            None,
            [{"field": "name_en", "kind": "text", "spans": [[0, 4], [12, 14]]}],
        ),
        (
            "Alex Smith",
            "Alex Middle Smith",
            None,
            None,
            [{"field": "name_en", "kind": "text", "spans": [[0, 4], [12, 17]]}],
        ),
        (
            "A 123",
            "A Middle 123",
            None,
            "DOC-A 123-SYNTH",
            [{"field": "passport", "kind": "document"}],
        ),
        ("A-1", "A/1", None, "DOC-A-1-SYNTH", [{"field": "passport", "kind": "document"}]),
        (
            "1",
            "A1\ufe0f\u20e3 Other",
            None,
            None,
            [{"field": "name_en", "kind": "text", "spans": [[1, 4]]}],
        ),
        (
            "\u0301",
            "A\u0301 Synthetic",
            None,
            None,
            [{"field": "name_en", "kind": "text", "spans": [[0, 2]]}],
        ),
        (
            "مؤمن",
            "Synthetic",
            "مو\u200d\u0654من",
            None,
            [{"field": "name_ar", "kind": "text", "spans": [[0, 6]]}],
        ),
        (
            "صلى الله عليه وسلم",
            "Synthetic",
            "\ufdfa",
            None,
            [{"field": "name_ar", "kind": "text", "spans": [[0, 1]]}],
        ),
        (
            "عبدالله سالم",
            "Synthetic",
            "عبد الله خالد سالم",
            None,
            [{"field": "name_ar", "kind": "text", "spans": [[0, 8], [14, 18]]}],
        ),
        pytest.param(
            "عبدالله سالم",
            "Synthetic",
            "عبد  لله سالم",
            None,
            [{"field": "name_ar", "kind": "text", "spans": [[0, 8], [9, 13]]}],
            id="separated-alias-source-span",
        ),
        (
            "عبدالله",
            "Synthetic",
            "عبدلله خالد عبدالله",
            None,
            [{"field": "name_ar", "kind": "text", "spans": [[0, 6]]}],
        ),
        # At equal interior tiers, prefer the recognized spelling over its alias.
        (
            "سالم عبدالله",
            "Synthetic",
            "خالد سالم عبدلله سالم عبد الله",
            None,
            [{"field": "name_ar", "kind": "text", "spans": [[17, 21], [22, 30]]}],
        ),
        pytest.param(
            "سالم عبدالله",
            "Synthetic",
            "خالد سالم عبدلله سالم عبدالله",
            None,
            [{"field": "name_ar", "kind": "text", "spans": [[17, 21], [22, 29]]}],
            id="literal-interior-occurrence",
        ),
        pytest.param(
            "سالم عبد الله",
            "Synthetic",
            "خالد سالم عبدالله، سالم عبد الله",
            None,
            [{"field": "name_ar", "kind": "text", "spans": [[19, 23], [24, 32]]}],
            id="literal-interior-occurrence-different-width",
        ),
        (
            "غسان",
            "Synthetic",
            "ﻏﺴﺎﻥ خالد",
            None,
            [{"field": "name_ar", "kind": "text", "spans": [[0, 4]]}],
        ),
        (
            "مؤمن جاس",
            "Synthetic",
            "مؤمن خالد جاسم",
            None,
            [{"field": "name_ar", "kind": "text", "spans": [[0, 4], [10, 14]]}],
        ),
        (
            "SYNTH%OC",
            "Synthetic",
            None,
            "SYNTHDOC-SECRET",
            [{"field": "passport", "kind": "wildcard"}],
        ),
        # SQLite lower()/LIKE folds ASCII only, never arbitrary Unicode.
        ("ÄDOC", "Synthetic", None, "ÄDOC-SECRET", [{"field": "passport", "kind": "document"}]),
        (
            "Alicf Zythom",
            "Alicf Zythom",
            "Synthetic",
            None,
            [{"field": "name_en", "kind": "text", "spans": [[0, 5], [6, 12]]}],
        ),
    ],
)
def test_search_evidence_original_slices_and_raw_only_queries(
    api_db: Session,
    query: str,
    name_en: str,
    name_ar: str | None,
    passport: str | None,
    expected: list[dict[str, object]],
) -> None:
    api_db.add(
        Employee(
            id="SYNTH-EVIDENCE",
            name_en=name_en,
            name_ar=name_ar,
            status="Active",
            passport_no=passport,
        )
    )
    user = User(email="slices@example.test", password_hash="unused", role="admin", status="active")
    api_db.add(user)
    api_db.commit()
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    app.dependency_overrides[get_current_user] = lambda: user
    client = TestClient(app)
    response = client.get("/api/v1/employees", params={"q": query, "include_matches": True})
    assert response.status_code == 200, response.text
    assert response.json()["matches"] == {"SYNTH-EVIDENCE": expected}
    plain = client.get("/api/v1/employees", params={"q": query}).json()
    assert response.json()["items"] == plain["items"]
    assert response.json()["total"] == plain["total"] == 1


def test_strict_arabic_evidence_ignores_raw_identifiers(api_db: Session) -> None:
    from app.db.models import EmployeeFormerId

    api_db.add(
        Employee(
            id="SYNTH-مؤمن",
            name_en="Synthetic",
            name_ar="مؤمن خالد",
            status="Active",
            passport_no="DOC-مؤمن",
            uae_id_no="IDENTITY-مؤمن",
        )
    )
    api_db.flush()
    api_db.add(
        EmployeeFormerId(
            employee_id="SYNTH-مؤمن",
            former_id="OLD-مؤمن",
            new_id="SYNTH-مؤمن",
            reason="Synthetic correction",
        )
    )
    user = User(
        email="strict-evidence@example.test", password_hash="unused", role="admin", status="active"
    )
    api_db.add(user)
    api_db.commit()
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    app.dependency_overrides[get_current_user] = lambda: user
    response = TestClient(app).get(
        "/api/v1/employees", params={"q": "مؤمن", "include_matches": True}
    )
    assert response.status_code == 200, response.text
    assert response.json()["matches"] == {
        "SYNTH-مؤمن": [{"field": "name_ar", "kind": "text", "spans": [[0, 4]]}]
    }


def test_missing_sql_evidence_does_not_invent_similar_names(api_db: Session) -> None:
    from app.services import employee_service

    # Simulate a row deleted after page hydration: it is absent in the SQL map.
    vanished = Employee(id="SYNTH-VANISHED", name_en="Alexander Synthetic", status="Active")
    context = employee_service.EmployeeSearchContext()
    assert employee_service.search_matches(
        api_db, [vanished], "Alex", {vanished.id: []}, search_context=context
    ) == {vanished.id: []}
    # An unexplained but surviving row also must not imply fallback mode.
    api_db.add(vanished)
    api_db.commit()
    assert employee_service.search_matches(
        api_db, [vanished], "Alexandre Synthetik", {vanished.id: []}, search_context=context
    ) == {vanished.id: []}


@pytest.mark.parametrize(
    "name_en,name_ar,field",
    [
        ("Alexander Synthetic", None, "name_en"),
        ("Unrelated Employee", "Alexander Synthetic", "name_ar"),
    ],
)
def test_fuzzy_evidence_uses_execution_mode_and_actual_language(
    api_db: Session, name_en: str, name_ar: str | None, field: str
) -> None:
    from app.services import employee_service

    api_db.add(Employee(id="SYNTH-FUZZY", name_en=name_en, name_ar=name_ar, status="Active"))
    api_db.commit()
    context = employee_service.EmployeeSearchContext()
    rows, total = employee_service.list_employees(
        api_db, q="Alexandre Synthetik", search_context=context
    )
    assert total == 1
    assert context.fuzzy is True
    assert employee_service.search_matches(
        api_db, rows, "Alexandre Synthetik", {row.id: [] for row in rows}, search_context=context
    ) == {"SYNTH-FUZZY": [{"field": field, "kind": "similar"}]}


@pytest.mark.parametrize("filters", [{}, {"department": "Synthetic A"}, {"status": "Active"}])
def test_match_evidence_preserves_filtered_page_and_order(
    api_db: Session, filters: dict[str, str]
) -> None:
    api_db.add_all(
        [
            Employee(
                id="SYNTH-FIRST", name_en="Alex Example", status="Active", department="Synthetic A"
            ),
            Employee(
                id="SYNTH-SECOND",
                name_en="Alexander Example",
                status="Active",
                department="Synthetic A",
            ),
            Employee(
                id="SYNTH-OTHER",
                name_en="Alexander Other",
                status="Resigned",
                department="Synthetic B",
            ),
        ]
    )
    user = User(
        email="page-evidence@example.test", password_hash="unused", role="admin", status="active"
    )
    api_db.add(user)
    api_db.commit()
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    app.dependency_overrides[get_current_user] = lambda: user
    client = TestClient(app)
    params: dict[str, str | int | bool] = {"q": "Alex", "limit": 1, "offset": 1, **filters}
    plain = client.get("/api/v1/employees", params=params).json()
    marked = client.get("/api/v1/employees", params={**params, "include_matches": True}).json()
    assert marked["items"] == plain["items"]
    assert marked["total"] == plain["total"]
    assert marked["limit"] == plain["limit"] == 1
    assert marked["offset"] == plain["offset"] == 1
    assert [item["id"] for item in marked["items"]] == ["SYNTH-SECOND"]
    assert marked["matches"] == {
        "SYNTH-SECOND": [{"field": "name_en", "kind": "text", "spans": [[0, 4]]}]
    }


def test_document_raw_evidence_obeys_sqlite_non_ascii_case(api_db: Session) -> None:
    from app.services import employee_service

    api_db.add(
        Employee(id="SYNTH-CASE", name_en="Synthetic", status="Active", passport_no="ÄDOC-SECRET")
    )
    api_db.commit()
    context = employee_service.EmployeeSearchContext()
    rows, total = employee_service.list_employees(api_db, q="äDOC", search_context=context)
    assert rows == []
    assert total == 0
    assert employee_service.search_matches(api_db, rows, "äDOC", {}, search_context=context) == {}
