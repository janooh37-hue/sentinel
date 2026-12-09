from app.core.permissions import default_caps_for_role
from app.core.roles import ADMIN_ROLE, MANAGER_ROLE, OPERATOR_ROLE


def test_notify_default_role_assignment():
    assert "employees.notify" in default_caps_for_role(MANAGER_ROLE)
    assert "employees.notify" in default_caps_for_role(ADMIN_ROLE)
    assert "employees.notify" not in default_caps_for_role(OPERATOR_ROLE)
