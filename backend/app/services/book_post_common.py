"""Shared identities and immutable, one-per-envelope send references."""

from datetime import datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.clock import organization_today, utcnow
from app.db.models import BookPost, Employee, User
from app.schemas.book_post import PostPerson
from app.services import book_service


def now() -> datetime:
    return utcnow()


def stamp(post: BookPost) -> None:
    post.updated_at = now()
    post.ref = f"SND-{organization_today().year}-{post.id:05d}"


def people(db: Session, ids: set[int]) -> dict[int, PostPerson]:
    cache: dict[int, PostPerson] = db.info.setdefault("post_people", {})
    missing = ids.difference(cache)
    if missing:
        names = book_service.resolve_names_by_ids(db, missing)
        arabic = book_service.resolve_names_ar_by_ids(db, missing)
        positions = {
            uid: (position, position_ar)
            for uid, position, position_ar in db.execute(
                select(User.id, Employee.position, Employee.position_ar)
                .join(Employee, Employee.id == User.employee_id)
                .where(User.id.in_(missing))
            )
        }
        for uid in missing:
            position, position_ar = positions.get(uid, (None, None))
            cache[uid] = PostPerson(
                id=uid,
                name=names.get(uid, "—"),
                name_ar=arabic.get(uid),
                position=position,
                position_ar=position_ar,
            )
    return cache


def person(db: Session, user_id: int) -> PostPerson:
    return people(db, {user_id})[user_id]
