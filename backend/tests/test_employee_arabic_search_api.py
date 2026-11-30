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
