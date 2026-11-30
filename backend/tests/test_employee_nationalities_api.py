"""GET /employees/nationalities: the country list the time-sheet Nat picker offers."""

from __future__ import annotations

from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.db.session import get_db
from app.main import create_app
from tests.conftest import make_user

_URL = "/api/v1/employees/nationalities"


def test_any_signed_in_user_gets_the_selectable_catalog(api_db: Session) -> None:
    # An operator without employees.view: the list is reference data, not a profile.
    user = make_user(api_db, role="operator", email="op@x.ae")
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    app.dependency_overrides[get_current_user] = lambda: user

    response = TestClient(app).get(_URL)

    assert response.status_code == 200
    by_code = {item["code"]: item for item in response.json()}
    sa = by_code["SA"]
    assert (sa["label_ar"], sa["label_en"]) == ("السعودية", "Saudi Arabia")
    assert "KSA" in sa["aliases"]  # searchable by the name the office writes
    assert by_code["AE"]["label_ar"] == "الإمارات"
    assert "XX" not in by_code  # the unspecified sentinel is not a choice


def test_the_list_requires_a_session(api_db: Session) -> None:
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db

    assert TestClient(app).get(_URL).status_code == 401
