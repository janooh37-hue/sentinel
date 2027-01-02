"""Entry point of the employee page's own service (NSSM, scripts/install-portal-service.ps1).

Loopback only: cloudflared is the one way in, and it sends only the page's own
address here. The port is fixed because deploy/cloudflared/config.yml and
scripts/mng.ps1 name it too.

    .\\venv\\Scripts\\python.exe backend\\serve_portal.py
"""

from __future__ import annotations

import copy
import sys
from pathlib import Path

# Make ``import app...`` resolve when running this file directly.
ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import uvicorn  # noqa: E402
from uvicorn.config import LOGGING_CONFIG  # noqa: E402

HOST = "127.0.0.1"
PORT = 8767


def build_config() -> uvicorn.Config:
    from app.logging import QUIET_LOGGERS

    # Only stderr, which the service writes to portal-stderr.log: gssg.log belongs to the
    # staff app, and two programs must not rotate one file.
    logs = copy.deepcopy(LOGGING_CONFIG)
    logs["formatters"]["default"]["fmt"] = "%(asctime)s %(levelname)s %(name)s: %(message)s"
    logs["formatters"]["default"]["use_colors"] = False
    logs["root"] = {"handlers": ["default"], "level": "WARNING"}
    logs["loggers"].update({name: {"level": "WARNING"} for name in QUIET_LOGGERS})
    return uvicorn.Config(
        "app.portal_main:create_portal_app",
        factory=True,
        host=HOST,
        port=PORT,
        log_config=logs,
        log_level="info",
        access_log=False,
        lifespan="on",
        # The sign-in limits count the visitor's address, not cloudflared's. See serve.py.
        proxy_headers=True,
        forwarded_allow_ips="127.0.0.1",
    )


if __name__ == "__main__":
    uvicorn.Server(build_config()).run()
