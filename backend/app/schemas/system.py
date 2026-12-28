"""System info and readiness schemas."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel


class ReadinessChecks(BaseModel):
    database: Literal["ok", "error"]
    startup_seed: Literal["ok", "failed"]


class ReadinessResponse(BaseModel):
    status: Literal["ready", "degraded"]
    checks: ReadinessChecks


class SystemInfo(BaseModel):
    version: str
    db_path: str
    log_path: str
    data_dir: str
    python_version: str
    platform: str
    uptime_seconds: int
