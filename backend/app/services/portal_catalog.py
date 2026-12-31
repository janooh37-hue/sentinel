"""What an employee can ask for on their own page, and what each request needs.

The page draws its forms from this list and the server checks against it, so the
two cannot disagree. Field and paper keys are those of the office form that
finishes the request (``_fields.json`` and ``form_policy.ATTACHMENT_SLOTS``).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

FieldKind = Literal["text", "note", "number", "date", "choice", "iban"]


@dataclass(frozen=True)
class Field:
    key: str
    kind: FieldKind
    required: bool = True
    options: tuple[str, ...] = ()


@dataclass(frozen=True)
class Paper:
    key: str
    required: bool = True
    # The employee may say that this paper does not exist; the office sees that.
    may_lack: bool = False
    # Asked for only when this field has this value.
    only_if: tuple[str, str] | None = None


@dataclass(frozen=True)
class Service:
    key: str
    fields: tuple[Field, ...]
    papers: tuple[Paper, ...] = ()


_NOTE = Field("message", "note", required=False)

SERVICES: dict[str, Service] = {
    service.key: service
    for service in (
        Service(
            "leave",
            (
                Field(
                    "leave_type",
                    "choice",
                    options=("Annual Leave", "Sick Leave", "Emergency Leave", "Others"),
                ),
                Field("start_date", "date"),
                Field("end_date", "date"),
                _NOTE,
            ),
            (Paper("medical_certificate", required=False, only_if=("leave_type", "Sick Leave")),),
        ),
        Service(
            "back_to_work",
            (Field("resumption_date", "date"), Field("delay_reason", "note", required=False)),
        ),
        Service("leave_permit", (Field("leave_reason", "text"), Field("duration_hours", "number"))),
        Service(
            "letter",
            (
                Field(
                    "letter_type",
                    "choice",
                    options=(
                        "salary_certificate",
                        "employment_certificate",
                        "experience_certificate",
                        "salary_pay_slip",
                        "insurance_card",
                        "id_card",
                    ),
                ),
                Field("addressed_to", "text", required=False),
                _NOTE,
            ),
        ),
        Service(
            "salary_transfer",
            (
                Field("bank_name", "text"),
                Field("branch", "text", required=False),
                Field("iban", "iban"),
                _NOTE,
            ),
            (Paper("iban_letter"), Paper("old_bank_clearance", may_lack=True)),
        ),
        Service(
            "salary_advance",
            (Field("requested_amount", "number"), Field("advance_purpose", "note")),
        ),
        Service(
            "loan",
            (
                Field("loan_amount", "number"),
                Field("loan_duration", "number"),
                Field("loan_purpose", "note"),
            ),
        ),
        Service(
            "passport", (Field("reason", "text"), Field("return_date", "date", required=False))
        ),
        Service("other", (Field("message", "note"),), (Paper("attachment", required=False),)),
    )
}

__all__ = ["SERVICES", "Field", "FieldKind", "Paper", "Service"]
