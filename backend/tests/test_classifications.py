from app.db.repos.classified_refs_repo import allocate_classified_serial


def test_serial_is_shared_and_monotonic(db_session):
    a = allocate_classified_serial(db_session)
    db_session.commit()
    b = allocate_classified_serial(db_session)
    db_session.commit()
    assert b == a + 1
