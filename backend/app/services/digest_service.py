"""Build + render the annual-leave digest for duty-unit supervisors.

A small, extensible bilingual list layer: future digests (returning-to-duty,
pending-approvals) reuse render helpers + the supervisor router without
touching resolution.
"""

from __future__ import annotations

import calendar
import hashlib
import threading
from dataclasses import dataclass, field
from datetime import date

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.constants import ARABIC_MONTHS
from app.core.duty import unit_label
from app.db.models import DutySupervisor, Employee, Leave, OutboundMessage
from app.services import duty_supervisor_service, leave_service, notify_dispatch
from app.services import notify_format as nf


def month_bounds(d: date) -> tuple[date, date]:
    last = calendar.monthrange(d.year, d.month)[1]
    return date(d.year, d.month, 1), date(d.year, d.month, last)


def _month_name(d: date, lang: str) -> str:
    table = ARABIC_MONTHS if lang == "ar" else nf.EN_MONTHS
    return f"{table[d.month - 1]} {d.year}"


def render_leave_digest(
    unit: str,
    month: date,
    employees_leaves: list[tuple[Employee, Leave]],
    lang: str,
) -> str:
    """One bilingual message: heading (unit + month) then a line per person."""
    if lang == "ar":
        # "الإجازات السنوية" (plural) is intentional — it introduces a collective list,
        # matching the digest UI panel title "ملخص الإجازات السنوية".
        heading = f"الإجازات السنوية لوحدة «{unit}» لشهر {_month_name(month, 'ar')}:"
    else:
        heading = f'Annual leave for unit "{unit_label(unit, "en")}" — {_month_name(month, "en")}:'
    lines = [heading]
    for emp, lv in employees_leaves:
        name = nf.employee_name(emp, lang)
        if lang == "ar":
            span = f"من {nf.fmt_date(lv.start_date)} إلى {nf.fmt_date(lv.end_date)}"
        else:
            span = f"{nf.fmt_date(lv.start_date)} → {nf.fmt_date(lv.end_date)}"
        lines.append(f"• {name} — {span}")
    return "\n".join(lines)


def build_unit_digest(db: Session, duty_unit: str, month: date) -> list[tuple[Employee, Leave]]:
    ms, me = month_bounds(month)
    leaves = leave_service.list_annual_overlapping(
        db, month_start=ms, month_end=me, duty_unit=duty_unit
    )
    return [(lv.employee, lv) for lv in leaves]


@dataclass
class DigestSkip:
    duty_unit: str
    reason: str  # "no_supervisor" | "no_leaves"


@dataclass
class DigestRunResult:
    sent: int = 0
    messages: list[int] = field(default_factory=list)
    skips: list[DigestSkip] = field(default_factory=list)
    failed: int = 0
    queued: int = 0
    skipped: int = 0
    unknown: int = 0  # the part of ``failed`` that may have arrived


# Hold it from the check for an earlier digest until the messages are saved, so that
# two senders cannot both find none. One process sends, as everywhere in the app.
SEND_LOCK = threading.Lock()


def _full_ref(duty_unit: str, month: date) -> str:
    return f"leave_digest:{month:%Y-%m}:{duty_unit}"


def _digest_ref(duty_unit: str, month: date) -> str:
    """The unit and month in the 64 characters of ``event_ref``; a name too long for
    them ends in its hash, so that two such units stay apart."""
    ref = _full_ref(duty_unit, month)
    if len(ref) <= 64:
        return ref
    return f"{ref[:51]}:{hashlib.sha256(duty_unit.encode()).hexdigest()[:12]}"


def _mapped_units(db: Session) -> list[str]:
    return list(db.scalars(select(DutySupervisor.duty_unit).distinct()))


def may_have_been_sent(db: Session, duty_unit: str | None, month: date) -> bool:
    """Whether a digest for *month* went out, or may have, to the unit or, for
    ``None``, to any mapped unit."""
    units = _mapped_units(db) if duty_unit is None else [duty_unit]
    # Before 0153 a long reference was only cut, without the hash.
    refs = {
        ref for unit in units for ref in (_digest_ref(unit, month), _full_ref(unit, month)[:64])
    }
    return any(
        message.status in ("sent", "queued") or notify_dispatch.is_outcome_unknown(message)
        for message in db.scalars(
            select(OutboundMessage).where(
                OutboundMessage.event_type == "leave_digest",
                OutboundMessage.event_ref.in_(refs),
            )
        )
    )


def send_unit_digest(
    db: Session, duty_unit: str, *, month: date, sent_by: int | None
) -> DigestRunResult:
    """Resolve supervisors for *duty_unit*, build the digest, and send to each.

    Skips (with a logged reason) when there are no configured supervisors or
    when no annual-leave rows overlap the given *month*.
    """
    res = DigestRunResult()
    supervisors = duty_supervisor_service.resolve_supervisors(db, duty_unit)
    if not supervisors:
        res.skips.append(DigestSkip(duty_unit, "no_supervisor"))
        return res
    pairs = build_unit_digest(db, duty_unit, month)
    if not pairs:
        res.skips.append(DigestSkip(duty_unit, "no_leaves"))
        return res
    ref = _digest_ref(duty_unit, month)
    for sup in supervisors:
        lang = "ar" if (sup.msg_language or "ar") == "ar" else "en"
        body = render_leave_digest(duty_unit, month, pairs, lang)
        msg = notify_dispatch.send_direct(
            db,
            employee=sup,
            body=body,
            language=lang,
            event_type="leave_digest",
            event_ref=ref,
            sent_by=sent_by,
        )
        if msg.status == "sent":
            res.sent += 1
        elif msg.status == "failed":
            res.failed += 1
            res.unknown += notify_dispatch.is_outcome_unknown(msg)
        elif msg.status == "queued":
            res.queued += 1
        elif msg.status == "skipped":
            res.skipped += 1
        res.messages.append(msg.id)
    return res


def send_all_digests(db: Session, *, month: date, sent_by: int | None) -> DigestRunResult:
    """Send the monthly digest to every mapped duty unit and aggregate results."""
    agg = DigestRunResult()
    for unit in _mapped_units(db):
        r = send_unit_digest(db, unit, month=month, sent_by=sent_by)
        agg.sent += r.sent
        agg.failed += r.failed
        agg.queued += r.queued
        agg.skipped += r.skipped
        agg.unknown += r.unknown
        agg.messages.extend(r.messages)
        agg.skips.extend(r.skips)
    return agg
