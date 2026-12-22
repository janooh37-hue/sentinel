"""System info service — version, paths, uptime."""

from __future__ import annotations

import platform
import sys
import time

from app import __version__
from app.config import Settings
from app.schemas.system import SystemInfo

# Process start time — set once at module import.
_STARTED: float = time.time()


def get_system_info(settings: Settings) -> SystemInfo:
    """Assemble system info from runtime environment and config."""
    log_path = str(settings.logs_dir / "gssg.log")
    return SystemInfo(
        version=__version__,
        db_path=str(settings.db_path),
        log_path=log_path,
        data_dir=str(settings.data_dir),
        python_version=sys.version,
        platform=platform.platform(),
        uptime_seconds=int(time.time() - _STARTED),
    )
