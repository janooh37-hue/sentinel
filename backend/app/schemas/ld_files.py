from datetime import UTC, datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, field_serializer

from app.db.ld_files import FileAction


class LedgerFileEventCreate(BaseModel):
    action: FileAction


class LedgerFileEventRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    user_id: int
    name: str
    name_ar: str | None
    file_id: int
    file_name: str
    action: FileAction
    at: datetime

    @field_serializer("at", when_used="json")
    def serialize_at(self, value: datetime) -> str:
        return value.replace(tzinfo=UTC).isoformat()


class ArchiveMember(BaseModel):
    id: str
    name: str
    size: int
    can_preview: bool


class ArchiveListing(BaseModel):
    kind: Literal["archive"]
    entries: list[ArchiveMember]
    truncated: bool
