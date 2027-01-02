"""The employee page's service, as Windows starts it."""

from __future__ import annotations

import re
from pathlib import Path

import serve_portal

ROOT = Path(__file__).resolve().parents[2]


def test_the_page_is_reachable_only_through_the_tunnel_at_its_own_port() -> None:
    config = serve_portal.build_config()
    assert (config.host, config.port) == ("127.0.0.1", serve_portal.PORT)
    assert config.forwarded_allow_ips == "127.0.0.1"
    # The staff app answers on another port; a shared one would show it on the public address.
    tunnel = (ROOT / "deploy/cloudflared/config.yml").read_text(encoding="utf-8")
    routes = dict(re.findall(r"hostname: (\S+)\n\s+service: (\S+)", tunnel))
    assert routes["helpdesk.gssg.app"] == f"http://127.0.0.1:{serve_portal.PORT}"
    assert routes["gssg.app"] != routes["helpdesk.gssg.app"]
    mng = (ROOT / "scripts/mng.ps1").read_text(encoding="utf-8")
    assert re.search(rf"\$PortalPort\s+= {serve_portal.PORT}\n", mng)
