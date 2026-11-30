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
