"""An official Record awaiting delivery through a correspondence review."""

from sqlalchemy import JSON, ForeignKey, String
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class RecordRoute(Base):
    __tablename__ = "ledger_record_routes"

    post_id: Mapped[int] = mapped_column(
        ForeignKey("book_posts.id", ondelete="CASCADE"), primary_key=True
    )
    # Preserve intent after deletion without preventing normal Record retention.
    book_id: Mapped[int]
    version_id: Mapped[int]
    purpose: Mapped[str] = mapped_column(String(16))
    recipient_ids: Mapped[list[int]] = mapped_column(JSON)
