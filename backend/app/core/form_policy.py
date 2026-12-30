"""Per-form signing-path + attachment-slot policy (spec 2026-06-11 §3).

Code, not _fields.json: the JSON is regenerable and carries no metadata channel.
Keys are template_ids from core.constants.TEMPLATE_FILES.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from app.core import leave_lifecycle

SigningPath = Literal["auto", "in_app", "scan", "chain"]

SIGNING_PATHS: dict[str, SigningPath] = {
    "Material Request Form": "in_app",
    "Material Request Form (Arabic)": "in_app",
    "General Book": "chain",
    # Permit letters take the same manager-approval chain as any General Book.
    "Security Permit": "chain",
    # Manager signatures are applied only through the manual approval chain.
    "Leave Permit Form": "chain",
    "Administrative Leave Form": "chain",
    "Leave Application Form": "chain",
    "Duty Resumption Form": "chain",
    "Inmate Conduct Violations": "chain",
    "Manpower Requisition Form": "chain",
    "Employee Performance Appraisal Form": "chain",
    "Leave Encashment Form": "chain",
    "Loan Request Form": "chain",
    "Promotion and Salary Increment Request Form": "chain",
    "Salary Advance Request Form": "chain",
    "Breach of Discipline Form": "chain",
    "Allowance Request Form": "chain",
    "Employee Overtime Form": "chain",
    "Passport Release Form": "chain",
    "Employee Clearance Form": "chain",
    "HR Request Form": "chain",
    "Resignation Letter": "chain",
    "Violation Form": "scan",
    "Acknowledgment Form": "scan",
    "Warning Form": "scan",
    "Passport Release List": "scan",
    "Work ID Release List": "scan",
    "UAE ID Release List": "scan",
}

# These chain forms require a branch approval before the project manager.
BRANCH_MANAGER_STAGE_FORMS = frozenset({"Administrative Leave Form"})

# These papers are signed by a branch manager, so their pickers list no one else.
BRANCH_SIGNED_FORMS = frozenset({"Inmate Conduct Violations"})

# Generated leave forms whose Leave row can stay Pending (and its employee
# message held) until the manager signs through the approval chain. Whether a
# given record is gated depends on its leave type: ``is_sign_gated_leave``.
SIGN_GATED_LEAVE_FORMS = frozenset(
    {"Leave Permit Form", "Administrative Leave Form", "Leave Application Form"}
)


def is_sign_gated_leave(template_id: str | None, leave_type: str | None) -> bool:
    """Whether a generated leave of ``leave_type`` follows its record's signing chain.

    Annual Leave needs manager and HQ approvals the app does not link, so an
    Annual Leave Application keeps its Leaves-page lifecycle.
    """
    if template_id not in SIGN_GATED_LEAVE_FORMS:
        return False
    return template_id != "Leave Application Form" or not leave_lifecycle.is_annual(
        leave_type or "Annual Leave"
    )


_DEFAULT_PATH: SigningPath = "auto"


def signing_path_of(template_id: str | None) -> SigningPath | None:
    """Path for a registered template; None for unknown/legacy (no policy applies)."""
    if not template_id:
        return None
    from app.core.constants import TEMPLATE_FILES  # local import: avoid cycles

    if template_id not in TEMPLATE_FILES:
        return None
    return SIGNING_PATHS.get(template_id, _DEFAULT_PATH)


@dataclass(frozen=True)
class AttachmentSlot:
    key: str
    label_en: str
    label_ar: str
    required: bool
    hint_en: str = ""
    hint_ar: str = ""


ATTACHMENT_SLOTS: dict[str, list[AttachmentSlot]] = {
    "Salary Transfer Request": [
        AttachmentSlot(
            key="iban_letter",
            label_en="IBAN letter (new bank)",
            label_ar="رسالة الآيبان (البنك الجديد)",
            required=True,
        ),
        AttachmentSlot(
            key="old_bank_clearance",
            label_en="Clearance letter (old bank)",
            label_ar="رسالة مخالصة (البنك السابق)",
            required=False,
            hint_en="Some banks don't issue a clearance — attach it only when the old bank provides one.",
            hint_ar="بعض البنوك لا تصدر مخالصة — أرفقها فقط عند توفرها.",
        ),
    ],
    "Leave Application Form": [
        AttachmentSlot(
            key="medical_certificate",
            label_en="Medical certificate / sick-leave report",
            label_ar="التقرير الطبي / تقرير الإجازة المرضية",
            required=False,
            hint_en="Attach the scanned sick-leave report; it is appended to the form PDF.",
            hint_ar="أرفق تقرير الإجازة المرضية الممسوح؛ يُلحق بنموذج النموذج.",
        ),
    ],
}


def attachment_slots_of(template_id: str | None) -> list[AttachmentSlot]:
    if not template_id:
        return []
    return list(ATTACHMENT_SLOTS.get(template_id, []))
