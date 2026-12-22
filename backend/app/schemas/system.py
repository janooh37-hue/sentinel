"""System info schemas."""

from __future__ import annotations

from pydantic import BaseModel


class SystemInfo(BaseModel):
    version: str
    db_path: str
    log_path: str
    data_dir: str
    python_version: str
    platform: str
    uptime_seconds: int
