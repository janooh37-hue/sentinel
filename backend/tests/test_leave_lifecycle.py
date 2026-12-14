"""Returnability rules: only Annual Leave and National Service require a Duty
Resumption (return) form. All other request-group kinds — Compassionate, Duty,
Emergency, Hajj, and legacy 'Others' — are NOT returnable: once Approved they are
terminal (no AwaitingReturn, no return action, no needs-action nudge)."""

import pytest

from app.core import leave_lifecycle as ll

_RETURNABLE = ["Annual Leave", "National Service"]
_NOT_RETURNABLE_REQUEST = [
    "Compassionate Leave",
    "Duty Leave",
    "Emergency Leave",
    "Hajj Leave",
    "Maternity Leave",  # legacy -> Others
    "Unpaid Leave",  # legacy -> Others
]
_NON_REQUEST = ["Sick Leave", "Administrative Leave", "Leave Permit"]


class TestIsReturnable:
    def test_annual_and_national_service_are_returnable(self):
        for lt in _RETURNABLE:
            assert ll.is_returnable(lt) is True, lt

    def test_annual_short_form_is_returnable(self):
        # v3 rows sometimes stored the bare word "Annual".
        assert ll.is_returnable("Annual") is True

    def test_bilingual_annual_is_returnable(self):
        assert ll.is_returnable("Annual Leave - إجازة سنوية") is True

    def test_other_request_kinds_are_not_returnable(self):
        for lt in _NOT_RETURNABLE_REQUEST:
            assert ll.is_returnable(lt) is False, lt

    def test_sick_and_record_kinds_are_not_returnable(self):
        for lt in _NON_REQUEST:
            assert ll.is_returnable(lt) is False, lt


class TestCanFileReturn:
    def test_annual_approved_can_file(self):
        assert ll.can_file_return("Annual Leave", "Approved", has_certificate=False) is True

    def test_annual_pending_cannot_file(self):
        assert ll.can_file_return("Annual Leave", "Pending", has_certificate=False) is False

    def test_national_service_pending_with_cert_can_file(self):
        assert ll.can_file_return("National Service", "Pending", has_certificate=True) is True

    def test_national_service_without_cert_cannot_file(self):
        assert ll.can_file_return("National Service", "Pending", has_certificate=False) is False

    def test_non_returnable_request_cannot_file_even_when_approved(self):
        for lt in _NOT_RETURNABLE_REQUEST:
            assert ll.can_file_return(lt, "Approved", has_certificate=False) is False, lt


class TestNeedsAction:
    OVERDUE = "2026-06-01"
    TODAY = "2026-07-01"

    def test_pending_request_still_needs_approval(self):
        # Approval workflow is unchanged for non-returnable kinds.
        for lt in _NOT_RETURNABLE_REQUEST:
            assert ll.needs_action(lt, "Pending", self.OVERDUE, self.TODAY) is True, lt

    def test_annual_approved_overdue_needs_return(self):
        assert ll.needs_action("Annual Leave", "Approved", self.OVERDUE, self.TODAY) is True

    def test_non_returnable_request_approved_overdue_is_terminal(self):
        for lt in _NOT_RETURNABLE_REQUEST:
            assert ll.needs_action(lt, "Approved", self.OVERDUE, self.TODAY) is False, lt


class TestEndingSoon:
    def test_non_returnable_request_never_ends_soon(self):
        # ending_soon is gated on returnability, so these get no heads-up nudge.
        assert ll.ending_soon("Emergency Leave", "Approved", "2026-07-02", "2026-07-01") is False

    def test_annual_ends_soon(self):
        assert ll.ending_soon("Annual Leave", "Approved", "2026-07-02", "2026-07-01") is True


def test_can_amend_approved_request_kinds_only():
    assert ll.can_amend("Annual Leave", "Approved") is True
    # bilingual label + legacy 'Generated' alias both amendable
    assert ll.can_amend("Annual Leave - إجازة سنوية", "Generated") is True
    assert ll.can_amend("Emergency Leave", "Approved") is True
    assert ll.can_amend("Compassionate Leave", "Approved") is True
    assert ll.can_amend("Annual Leave", "Pending") is False
    assert ll.can_amend("Annual Leave", "Cancelled") is False
    assert ll.can_amend("Sick Leave", "Approved") is False
    assert ll.can_amend("National Service", "Approved") is False


@pytest.mark.parametrize(
    ("leave_type", "status", "expected"),
    [
        ("Annual Leave", "Pending", True),
        ("Annual Leave - إجازة سنوية", "Pending", True),
        ("Emergency Leave", "Pending", True),
        ("National Service", "Pending", True),
        ("Annual Leave", "Approved", False),
        ("Annual Leave", "Generated", False),
        ("Emergency Leave", "Rejected", False),
        ("National Service", "Completed", False),
        # Sick and record kinds follow their record's signature, never the Leaves page.
        ("Sick Leave", "Pending", False),
        ("Sick Leave", "Approved", False),
        ("Leave Permit", "Pending", False),
        ("Administrative Leave", "Pending", False),
    ],
)
def test_can_edit_dates_pending_request_and_national_service_only(leave_type, status, expected):
    assert ll.can_edit_dates(leave_type, status) is expected


@pytest.mark.parametrize(
    ("leave_type", "status", "deleted", "expected"),
    [
        ("Sick Leave", "Approved", False, "sick"),
        ("Sick Leave", "Pending", False, None),
        ("Annual Leave", "Approved", False, "annual"),
        ("Annual", "Approved - موافق", False, "annual"),
        ("Annual Leave", "Completed", False, "annual"),
        ("Annual Leave", "Completed", True, None),
        ("Sick Leave", "Completed", False, None),
        ("Others", "Completed", False, None),
        ("National Service", "Pending", False, "national_service"),
        ("National Service", "Completed", False, "national_service"),
        ("Leave Permit", "Approved", False, None),
        ("Passport Release", "Approved", False, None),
        ("Duty Resumption مباشرة عمل", "Approved", False, None),
        ("Sick Leave", "Approved", True, None),
        ("Sick Leave - الإجازة المرضية", "Approved", False, "sick"),
        ("Unknown", "Approved", False, None),
        ("Duty Leave", "Approved", False, "duty"),
        ("Duty Leave - إجازة مهمة رسمية", "Approved", False, "duty"),
        ("Duty Leave", "Pending", False, None),
        ("Duty Leave", "Cancelled", False, None),
        ("Compassionate Leave", "Approved", False, "other"),
        ("Emergency Leave", "Approved", False, "other"),
        ("Hajj Leave", "Approved", False, "other"),
        ("Others", "Approved", False, "other"),
        ("Administrative Leave", "Approved", False, "other"),
        ("Administrative Leave", "Pending", False, None),
        ("Compassionate Leave", "Rejected", False, None),
        ("Hajj Leave", "Approved", True, None),
    ],
)
def test_excusing_kind_follows_kind_specific_status_and_deletion_rules(
    leave_type: str,
    status: str,
    deleted: bool,
    expected: str | None,
):
    assert ll.excusing_kind(leave_type, status, deleted=deleted) == expected


@pytest.mark.parametrize(
    ("leave_type", "expected"),
    [
        ("Duty Leave - إجازة مهمة رسمية", "Duty Leave"),
        ("Duty Resumption مباشرة عمل", "Duty Resumption"),
        ("Annual Leave", "Annual Leave"),
        ("", None),
    ],
)
def test_leave_label_is_the_english_half(leave_type: str, expected: str | None):
    assert ll.leave_label(leave_type) == expected
