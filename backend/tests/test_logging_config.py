"""HTTP client logs carry WAHA URLs with mobile numbers and must stay out of gssg.log."""

from __future__ import annotations

import contextlib
import json
import logging
import sys
from pathlib import Path

from app.config import get_settings
from app.core.git_info import app_commit
from app.logging import _JsonFormatter, configure_logging
from app.services import scheduler_service


def test_httpx_and_httpcore_urls_stay_out_of_the_log_file(tmp_path: Path) -> None:
    root = logging.getLogger()
    original_handlers = root.handlers[:]
    original_root_level = root.level
    noisy = ("watchfiles", "httpx", "httpcore")
    original_levels = {name: logging.getLogger(name).level for name in noisy}
    (tmp_path / "logs").mkdir()
    settings = get_settings().model_copy(
        update={"data_dir": tmp_path, "dev_mode": False, "log_level": "INFO"}
    )
    try:
        root.handlers = []
        for name in ("httpx", "httpcore"):
            logging.getLogger(name).setLevel(logging.NOTSET)
        configure_logging(settings)
        phone = "971500000000"
        logging.getLogger("httpx").info(
            "HTTP Request: POST http://127.0.0.1:2785/sendText?phone=%s", phone
        )
        logging.getLogger("httpcore").info(
            "connection to http://127.0.0.1:2785/sendText?phone=%s", phone
        )
        for handler in root.handlers:
            handler.flush()
        log_text = (tmp_path / "logs" / "gssg.log").read_text(encoding="utf-8")
        assert phone not in log_text
        for name in ("httpx", "httpcore"):
            assert logging.getLogger(name).getEffectiveLevel() >= logging.WARNING
    finally:
        for handler in list(root.handlers):
            root.removeHandler(handler)
            with contextlib.suppress(Exception):
                handler.close()
        root.handlers = original_handlers
        root.setLevel(original_root_level)
        for name, level in original_levels.items():
            logging.getLogger(name).setLevel(level)


def _logged(monkeypatch, level: int, **kwargs: object) -> dict[str, object]:
    lines: list[str] = []
    handler = logging.Handler()
    handler.emit = lambda record: lines.append(_JsonFormatter().format(record))  # type: ignore[method-assign]
    logger = logging.getLogger("app.test_places")
    monkeypatch.setattr(logger, "handlers", [handler])
    monkeypatch.setattr(logger, "propagate", False)
    logger.log(level, "job failed", **kwargs)  # type: ignore[arg-type]
    return json.loads(lines[0])


def _fail_inside_the_app() -> None:
    scheduler_service._load_workforce_configuration(object())  # type: ignore[arg-type]


def test_error_without_a_traceback_keeps_its_place_but_not_its_message(monkeypatch) -> None:
    class Secret(Exception):
        pass

    def leak(_session: object) -> None:
        raise Secret("employee 1234 private")

    monkeypatch.setattr(scheduler_service.settings_service, "get_workforce_configuration", leak)
    try:
        _fail_inside_the_app()
    except Secret:
        entry = _logged(monkeypatch, logging.ERROR)
    assert str(entry["at"]).startswith("app/services/scheduler_service.py:")
    assert str(entry["at"]).endswith(" in _load_workforce_configuration")
    assert entry["error_type"] == "Secret"
    assert entry["rev"] == app_commit()
    assert "private" not in json.dumps(entry)


def test_place_is_absent_below_error_and_outside_the_app(monkeypatch) -> None:
    assert "at" not in _logged(monkeypatch, logging.WARNING)
    entry = _logged(monkeypatch, logging.ERROR)  # This file is not app code.
    assert (entry["at"], entry["error_type"]) == (None, None)


def test_error_that_brings_its_own_place_keeps_it(monkeypatch) -> None:
    try:
        raise ValueError
    except ValueError:
        assert sys.exc_info()[0]
        entry = _logged(monkeypatch, logging.ERROR, extra={"at": "src/App.tsx:3"})
    assert entry["at"] == "src/App.tsx:3"


def test_portal_service_silences_httpx_info_lines() -> None:
    import serve_portal

    logs = serve_portal.build_config().log_config
    assert logs["root"]["level"] == "WARNING"
    for name in ("httpx", "httpcore"):
        assert logs["loggers"][name]["level"] == "WARNING"
