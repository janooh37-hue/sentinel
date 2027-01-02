"""HTTP client logs carry WAHA URLs with mobile numbers and must stay out of gssg.log."""

from __future__ import annotations

import contextlib
import logging
from pathlib import Path

from app.config import get_settings
from app.logging import configure_logging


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


def test_portal_service_silences_httpx_info_lines() -> None:
    import serve_portal

    logs = serve_portal.build_config().log_config
    assert logs["root"]["level"] == "WARNING"
    for name in ("httpx", "httpcore"):
        assert logs["loggers"][name]["level"] == "WARNING"
