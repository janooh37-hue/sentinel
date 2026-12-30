"""CRUD for duty-unit supervisor designations + resolution to current holders.

A duty unit at a site is mapped to one or more ``recipient_duty_post`` designations; the
actual recipients are resolved at send time from active employees holding those
designations (with a valid mobile), so roster moves never break routing.
"""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.core.duty import unit_site
from app.core.employee_site import DEFAULT_SITE, EmployeeSite
from app.core.phone import normalize_phone
from app.db.models import DutySupervisor, Employee
from app.schemas.employee import WORKING_STATUSES


def list_mappings(db: Session) -> list[DutySupervisor]:
    return list(
        db.scalars(
            select(DutySupervisor).order_by(
                DutySupervisor.site, DutySupervisor.duty_unit, DutySupervisor.recipient_duty_post
            )
        )
    )


def add_mapping(
    db: Session, duty_unit: str, recipient_duty_post: str, site: EmployeeSite = DEFAULT_SITE
) -> DutySupervisor:
    """Create the (site, unit, designation) mapping, or return the existing row."""
    duty_unit = duty_unit.strip()
    recipient_duty_post = recipient_duty_post.strip()
    stored_site = unit_site(duty_unit, site) or DEFAULT_SITE
    existing = db.scalar(
        select(DutySupervisor).where(
            DutySupervisor.site == stored_site,
            DutySupervisor.duty_unit == duty_unit,
            DutySupervisor.recipient_duty_post == recipient_duty_post,
        )
    )
    if existing is not None:
        return existing
    row = DutySupervisor(
        site=stored_site, duty_unit=duty_unit, recipient_duty_post=recipient_duty_post
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return row


def remove_mapping(db: Session, mapping_id: int) -> bool:
    row = db.get(DutySupervisor, mapping_id)
    if row is None:
        return False
    db.delete(row)
    db.commit()
    return True


def resolve_supervisors(
    db: Session, duty_unit: str, site: EmployeeSite = DEFAULT_SITE
) -> list[Employee]:
    """Working (Active/Loaned) employees in ``duty_unit`` at ``site`` whose duty_post is a
    configured designation AND whose contact normalizes to a mobile. Empty if unmapped."""
    own_site = unit_site(duty_unit, site)
    posts = list(
        db.scalars(
            select(DutySupervisor.recipient_duty_post).where(
                DutySupervisor.site == (own_site or DEFAULT_SITE),
                DutySupervisor.duty_unit == duty_unit,
            )
        )
    )
    if not posts:
        return []
    cc = get_settings().sms_country_code
    candidates = list(
        db.scalars(
            select(Employee).where(
                Employee.duty_unit == duty_unit,
                Employee.duty_post.in_(posts),
                Employee.status.in_(WORKING_STATUSES),
                *([Employee.site == own_site] if own_site else []),
            )
        )
    )
    return [e for e in candidates if normalize_phone(e.contact, default_cc=cc)]
