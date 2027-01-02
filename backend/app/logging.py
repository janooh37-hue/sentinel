"""Structured logging.

Dev mode → pretty console output, single line.
Prod mode → JSON to ``data/logs/gssg.log`` with rotation; pretty console echo too.
"""

from __future__ import annotations

import contextlib
import json
import logging
import logging.handlers
import sys
import traceback
from pathlib import Path
from typing import Any

from app.config import Settings
from app.core.git_info import app_commit

QUIET_LOGGERS = ("watchfiles", "httpx", "httpcore")

_BACKEND = str(Path(__file__).resolve().parents[1])


def _own_place(filename: str, line: int | None, function: str) -> str | None:
    """``app/services/x.py:12 in run`` for a file of this app, else ``None``."""
    if not filename.startswith(_BACKEND):
        return None
    relative = filename[len(_BACKEND) + 1 :].replace("\\", "/")
    return f"{relative}:{line} in {function}" if relative.startswith("app/") else None


def _failure_facts(record: logging.LogRecord) -> dict[str, Any]:
    """Where an error happened and its type, even when the caller leaves the traceback out.

    Many jobs log only a fixed sentence, because an exception's message can hold
    private data. A file, a line, a function and a class name are code, not data,
    so they are safe to keep. ``sys.exc_info`` is the exception being handled:
    handlers run on the thread that logs, inside its ``except`` block.
    """
    exc = (record.exc_info[1] if record.exc_info else None) or sys.exc_info()[1]
    frames = traceback.walk_tb(exc.__traceback__) if exc else ()
    places = [_own_place(f.f_code.co_filename, line, f.f_code.co_name) for f, line in frames]
    at = next(filter(None, reversed(places)), None) or _own_place(
        record.pathname, record.lineno, record.funcName
    )
    return {"at": at, "error_type": type(exc).__name__ if exc else None, "rev": app_commit()}


class _JsonFormatter(logging.Formatter):
    """Minimal JSON formatter — no external dep on python-json-logger."""

    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, Any] = {
            "ts": self.formatTime(record, "%Y-%m-%dT%H:%M:%S%z"),
            "level": record.levelname,
            "logger": record.name,
            "msg": record.getMessage(),
        }
        if record.exc_info:
            payload["exc"] = self.formatException(record.exc_info)
        for key, value in record.__dict__.items():
            if key in _STDLIB_RECORD_KEYS:
                continue
            payload[key] = value
        if record.levelno >= logging.ERROR:
            for key, value in _failure_facts(record).items():
                payload.setdefault(key, value)  # A browser crash brings its own place.
        return json.dumps(payload, default=str, ensure_ascii=False)


_STDLIB_RECORD_KEYS = frozenset(
    {
        "args",
        "asctime",
        "created",
        "exc_info",
        "exc_text",
        "filename",
        "funcName",
        "levelname",
        "levelno",
        "lineno",
        "message",
        "module",
        "msecs",
        "msg",
        "name",
        "pathname",
        "process",
        "processName",
        "relativeCreated",
        "stack_info",
        "thread",
        "threadName",
        "taskName",
    }
)


def configure_logging(settings: Settings) -> None:
    """Install handlers on the root logger. Idempotent."""
    root = logging.getLogger()
    root.setLevel(settings.log_level)

    # Wipe any prior handlers (uvicorn installs its own; we replace them).
    # ``close()`` first so RotatingFileHandlers release their file descriptors —
    # otherwise the test suite leaks handles between create_app() calls and
    # pytest's ResourceWarning hook fails the run.
    for h in list(root.handlers):
        root.removeHandler(h)
        with contextlib.suppress(Exception):
            h.close()

    console = logging.StreamHandler(stream=sys.stderr)
    if settings.dev_mode:
        console.setFormatter(
            logging.Formatter(
                "%(asctime)s %(levelname)-7s %(name)s | %(message)s", datefmt="%H:%M:%S"
            )
        )
    else:
        console.setFormatter(_JsonFormatter())
    root.addHandler(console)

    log_file = settings.logs_dir / "gssg.log"
    file_handler = logging.handlers.RotatingFileHandler(
        log_file, maxBytes=100 * 1024 * 1024, backupCount=5, encoding="utf-8"
    )
    file_handler.setFormatter(_JsonFormatter())
    root.addHandler(file_handler)

    app_commit()  # Cached now, so that logging an error never waits for git.

    # The headless server disables uvicorn.access because DAV request paths
    # contain bearer tokens; app-level diagnostics log redacted request shape.
    for noisy in QUIET_LOGGERS:
        logging.getLogger(noisy).setLevel(logging.WARNING)
