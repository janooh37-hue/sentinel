from app.db.models import Employee


def test_employee_msg_language_defaults_to_ar(db_session):
    emp = Employee(id="G9001", name_en="Test", contact="0501234567")
    db_session.add(emp)
    db_session.commit()
    db_session.refresh(emp)
    assert emp.msg_language == "ar"
