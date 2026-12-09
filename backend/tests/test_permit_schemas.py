from datetime import date, datetime

import pytest
from pydantic import ValidationError

from app.schemas.permit import (
    PermitAccessAreas,
    PermitCreate,
    PermitPersonCreate,
    PermitPersonRead,
    PermitRenew,
    PermitUpdate,
    PermitValidityPeriod,
)


def test_new_visitor_requires_job() -> None:
    with pytest.raises(ValidationError):
        PermitPersonCreate(name="Ali", uae_id="784-1", nationality="UAE")


def test_visitor_job_is_normalized_and_legacy_read_role_stays_nullable() -> None:
    visitor = PermitPersonCreate(
        name="Ali", uae_id="784-1", nationality="UAE", role="  Electrician  "
    )
    assert visitor.role == "Electrician"
    with pytest.raises(ValidationError):
        PermitPersonCreate(name="Ali", uae_id="784-1", nationality="UAE", role="   ")

    legacy = PermitPersonRead(
        id=1,
        permit_id=1,
        name="Legacy",
        created_at=datetime(2026, 8, 6),
        role=None,
    )
    assert legacy.role is None


BASE_CREATE = {
    "company": "ACME",
    "access_areas": {"al_wathba_1": ["green"]},
    "start_date": date(2026, 7, 1),
}


def test_create_requires_validity_and_rejects_end_date():
    with pytest.raises(ValidationError):
        PermitCreate.model_validate({**BASE_CREATE, "end_date": "2026-09-01"})


def test_custom_validity_bounds_are_unit_specific():
    assert PermitValidityPeriod(value=2, unit="month").value == 2
    with pytest.raises(ValidationError):
        PermitValidityPeriod(value=11, unit="year")


def test_create_and_renew_reject_strict_validity_upper_bounds():
    with pytest.raises(ValidationError):
        PermitCreate.model_validate({**BASE_CREATE, "validity": {"value": 3651, "unit": "day"}})
    with pytest.raises(ValidationError):
        PermitRenew(validity={"value": 121, "unit": "month"})


def test_update_accepts_positive_legacy_validity():
    update = PermitUpdate(validity={"value": 3653, "unit": "day"})
    assert update.validity is not None
    assert update.validity.value == 3653


def test_access_areas_normalize_location_zone_order_and_duplicates():
    access = PermitAccessAreas(
        al_wathba_1=["red", "green", "red"],
        al_wathba_2=["red"],
        work_residence=False,
    )
    assert access.al_wathba_1 == ["green", "red"]
    assert access.al_wathba_2 == ["red"]


def test_access_areas_require_at_least_one_selection():
    with pytest.raises(ValidationError):
        PermitAccessAreas()


def test_permit_update_rejects_explicit_null_access():
    with pytest.raises(ValidationError):
        PermitUpdate(access_areas=None)


def test_permit_update_rejects_obsolete_flat_zones():
    with pytest.raises(ValidationError):
        PermitUpdate.model_validate({"zones": ["red"]})
