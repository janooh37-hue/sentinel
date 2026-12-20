from datetime import datetime
from typing import Literal

from pydantic import BaseModel

from app.db.ld_files import FileAction
from app.schemas._base import ORMBase


class LedgerFileEventCreate(BaseModel):
    action: FileAction


class LedgerFileEventRead(ORMBase):
    user_id: int
    name: str
    name_ar: str | None
    file_id: int
    file_name: str
    action: FileAction
    at: datetime


class ArchiveMember(BaseModel):
    id: str
    name: str
    size: int
    can_preview: bool


class ArchiveListing(BaseModel):
    kind: Literal["archive"]
    entries: list[ArchiveMember]
    truncated: bool
