from concurrent.futures import ThreadPoolExecutor
from threading import Event
from types import SimpleNamespace

import httpx
import pytest

from app.services import openwa_client as wa


def teardown_function():
    wa._transport = None
    wa.reset_status_cache()


def _cfg(monkeypatch, enabled=True):
    monkeypatch.setattr(
        wa,
        "get_settings",
        lambda: SimpleNamespace(
            openwa_enabled=enabled,
            openwa_api_base="http://x",
            openwa_api_key="k",
            openwa_session="s",
        ),
    )


def _clock(monkeypatch):
    now = [100.0]
    monkeypatch.setattr(wa, "time", SimpleNamespace(monotonic=lambda: now[0]))
    return now


def test_state_disabled(monkeypatch):
    _cfg(monkeypatch, enabled=False)
    assert wa.session_state() == "disabled"


def test_state_unreachable_on_error(monkeypatch):
    _cfg(monkeypatch)
    wa._transport = httpx.MockTransport(lambda r: httpx.Response(500, text="down"))
    assert wa.session_state() == "unreachable"


def test_state_disconnected(monkeypatch):
    _cfg(monkeypatch)
    wa._transport = httpx.MockTransport(lambda r: httpx.Response(200, json={"status": "UNPAIRED"}))
    assert wa.session_state() == "disconnected"


def test_state_connected(monkeypatch):
    _cfg(monkeypatch)
    wa._transport = httpx.MockTransport(lambda r: httpx.Response(200, json={"status": "CONNECTED"}))
    assert wa.session_state() == "connected"


def test_fetch_qr_none_on_error(monkeypatch):
    _cfg(monkeypatch)
    paths: list[str] = []

    def handler(request):
        paths.append(request.url.path)
        return httpx.Response(500, text="x")

    wa._transport = httpx.MockTransport(handler)
    assert wa.fetch_qr() is None
    # Single bounded status probe only — never falls through to /restart or /auth/qr.
    assert paths == ["/api/sessions/s"]


def _qr_router(statuses, calls):
    """Mock WAHA: /restart records the call, /auth/qr serves a PNG, else session status.

    ``statuses`` is consumed one entry per status probe; the last entry sticks.
    """
    png = b"\x89PNG\r\n\x1a\nDEADBEEF"

    def handle(request):
        path = request.url.path
        if path.endswith("/restart"):
            calls.append("restart")
            return httpx.Response(201, json={"status": "STARTING"})
        if path.endswith("/auth/qr"):
            calls.append("qr")
            return httpx.Response(200, content=png, headers={"content-type": "image/png"})
        return httpx.Response(
            200, json={"status": statuses.pop(0) if len(statuses) > 1 else statuses[0]}
        )

    return handle


def test_fetch_qr_starts_a_stopped_session(monkeypatch):
    """WAHA force-stops the session ~90s after an unscanned QR — the dialog must revive it."""
    _cfg(monkeypatch)
    calls = []
    wa._transport = httpx.MockTransport(_qr_router(["STOPPED", "SCAN_QR_CODE"], calls))
    assert wa.fetch_qr() is not None
    assert calls == ["restart", "qr"]


def test_fetch_qr_restarts_a_failed_session(monkeypatch):
    _cfg(monkeypatch)
    calls = []
    wa._transport = httpx.MockTransport(_qr_router(["FAILED", "SCAN_QR_CODE"], calls))
    assert wa.fetch_qr() is not None
    assert calls == ["restart", "qr"]


def test_fetch_qr_does_not_restart_while_scanning(monkeypatch):
    """The dialog polls every 20s; restarting a live QR session would reset it each time."""
    _cfg(monkeypatch)
    calls = []
    wa._transport = httpx.MockTransport(_qr_router(["SCAN_QR_CODE"], calls))
    assert wa.fetch_qr() is not None
    assert calls == ["qr"]


def test_fetch_qr_does_not_restart_while_starting(monkeypatch):
    """STARTING is mid-handshake — neither restart it nor call slow /auth/qr prematurely."""
    _cfg(monkeypatch)
    calls = []
    wa._transport = httpx.MockTransport(_qr_router(["STARTING"], calls))
    assert wa.fetch_qr() is None
    assert calls == []


def test_fetch_qr_short_circuits_a_working_session(monkeypatch):
    """Linked means nothing to scan — and WAHA stalls ~10s before 422ing that request."""
    _cfg(monkeypatch)
    for connected_status in ("WORKING", "CONNECTED", "READY"):
        calls: list[str] = []
        wa._transport = httpx.MockTransport(_qr_router([connected_status], calls))
        assert wa.fetch_qr() is None
        assert calls == []  # neither restarted (would unlink) nor asked for a QR


def test_fetch_qr_disabled_makes_no_http_calls(monkeypatch):
    _cfg(monkeypatch, enabled=False)
    calls: list[str] = []
    wa._transport = httpx.MockTransport(_qr_router(["SCAN_QR_CODE"], calls))
    assert wa.fetch_qr() is None
    assert calls == []


def test_fetch_qr_resumes_after_restart_without_premature_qr_call(monkeypatch):
    """STOPPED -> restart -> STARTING returns None with bounded probes; next poll fetches QR."""
    _cfg(monkeypatch)
    requests_seen: list[str] = []
    statuses = ["STOPPED", "STARTING", "STARTING", "SCAN_QR_CODE"]
    png = b"\x89PNG\r\n\x1a\nDEADBEEF"

    def handler(request):
        path = request.url.path
        requests_seen.append(path)
        if path.endswith("/restart"):
            return httpx.Response(201, json={"status": "STARTING"})
        if path.endswith("/auth/qr"):
            return httpx.Response(200, content=png, headers={"content-type": "image/png"})
        return httpx.Response(
            200, json={"status": statuses.pop(0) if len(statuses) > 1 else statuses[0]}
        )

    wa._transport = httpx.MockTransport(handler)

    # First call: STOPPED -> restart -> single post-restart probe sees STARTING -> None, no /auth/qr.
    assert wa.fetch_qr() is None
    assert requests_seen == [
        "/api/sessions/s",
        "/api/sessions/s/restart",
        "/api/sessions/s",
    ]

    # Second call while still STARTING: single status probe -> None, no restart, no /auth/qr.
    assert wa.fetch_qr() is None
    assert requests_seen == [
        "/api/sessions/s",
        "/api/sessions/s/restart",
        "/api/sessions/s",
        "/api/sessions/s",
    ]

    # Third call once WAHA reaches SCAN_QR_CODE: fetches QR without restarting again.
    qr = wa.fetch_qr()
    assert qr is not None and qr.startswith("data:image/png;base64,")
    assert requests_seen[-2:] == ["/api/sessions/s", "/api/s/auth/qr"]
    assert requests_seen.count("/api/sessions/s/restart") == 1


def test_fetch_qr_throttles_repeated_restarts_on_gateway_error(monkeypatch):
    """If restart fails or session stays FAILED, cooldown avoids hammering /restart every poll."""
    _cfg(monkeypatch)
    now = _clock(monkeypatch)
    requests_seen: list[str] = []

    def handler(request):
        path = request.url.path
        requests_seen.append(path)
        if path.endswith("/restart"):
            return httpx.Response(500, text="busy")
        return httpx.Response(200, json={"status": "FAILED"})

    wa._transport = httpx.MockTransport(handler)

    # First poll attempts restart once, does not re-probe or call /auth/qr when restart fails.
    assert wa.fetch_qr() is None
    assert requests_seen == ["/api/sessions/s", "/api/sessions/s/restart"]

    # Immediate follow-up poll (2s later) sees FAILED but skips /restart during cooldown.
    now[0] += 2.0
    assert wa.fetch_qr() is None
    assert requests_seen == ["/api/sessions/s", "/api/sessions/s/restart", "/api/sessions/s"]

    # Once cooldown elapses, a retry is permitted again.
    now[0] += wa._QR_RESTART_COOLDOWN
    assert wa.fetch_qr() is None
    assert requests_seen == [
        "/api/sessions/s",
        "/api/sessions/s/restart",
        "/api/sessions/s",
        "/api/sessions/s",
        "/api/sessions/s/restart",
    ]

    # Unlink starts a new attempt even inside the cooldown for the old session.
    wa.reset_status_cache()
    assert wa.fetch_qr() is None
    assert requests_seen[-2:] == ["/api/sessions/s", "/api/sessions/s/restart"]


def test_qr_does_not_return_a_code_fetched_before_unlink(monkeypatch):
    _cfg(monkeypatch)
    fetching = Event()
    release = Event()

    def handler(request):
        if request.url.path.endswith("/auth/qr"):
            fetching.set()
            assert release.wait(2)
            return httpx.Response(200, content=b"old QR")
        return httpx.Response(200, json={"status": "SCAN_QR_CODE"})

    wa._transport = httpx.MockTransport(handler)
    with ThreadPoolExecutor(max_workers=1) as pool:
        before_unlink = pool.submit(wa.fetch_qr)
        try:
            assert fetching.wait(2)
            wa.reset_status_cache()
        finally:
            release.set()
        assert before_unlink.result(timeout=2) is None


def test_qr_does_not_restart_twice_while_a_slow_restart_is_in_flight(monkeypatch):
    _cfg(monkeypatch)
    now = _clock(monkeypatch)
    restarting = Event()
    release = Event()

    def handler(request):
        if request.url.path.endswith("/restart"):
            assert not restarting.is_set(), "sent a second restart during an active restart"
            restarting.set()
            assert release.wait(2)
            return httpx.Response(500)
        return httpx.Response(200, json={"status": "FAILED"})

    wa._transport = httpx.MockTransport(handler)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(wa.fetch_qr)
        try:
            assert restarting.wait(2)
            now[0] += wa._QR_RESTART_COOLDOWN
            assert pool.submit(wa.fetch_qr).result(timeout=2) is None
        finally:
            release.set()
        assert first.result(timeout=2) is None


def test_logout_true_on_2xx(monkeypatch):
    _cfg(monkeypatch)
    wa._transport = httpx.MockTransport(lambda r: httpx.Response(200, json={"ok": True}))
    assert wa.logout() is True


def test_logout_false_on_error(monkeypatch):
    _cfg(monkeypatch)
    wa._transport = httpx.MockTransport(lambda r: httpx.Response(500, text="x"))
    assert wa.logout() is False


def test_logout_false_on_transport_error(monkeypatch):
    _cfg(monkeypatch)

    def boom(r):
        raise httpx.ConnectError("down")

    wa._transport = httpx.MockTransport(boom)
    assert wa.logout() is False


def test_probe_timeout_is_short():
    assert wa._PROBE_TIMEOUT.read == 3.0


def test_status_serves_bounded_stale_sample_while_one_refresh_runs(monkeypatch):
    _cfg(monkeypatch)
    now = _clock(monkeypatch)
    refreshing = Event()
    release = Event()
    calls: list[str] = []

    def handler(request):
        calls.append(request.url.path)
        if len(calls) == 1:
            return httpx.Response(200, json={"status": "WORKING"})
        refreshing.set()
        assert release.wait(2)
        return httpx.Response(503)

    wa._transport = httpx.MockTransport(handler)
    initial = wa.read_session_status()
    now[0] += 60  # Normal header polling interval
    with ThreadPoolExecutor(max_workers=2) as pool:
        try:
            refresh = pool.submit(wa.read_session_status)
            assert refreshing.wait(2)
            cached_read = pool.submit(wa.read_session_status)
            for caller in (refresh, cached_read):
                sample = caller.result(timeout=1)
                assert sample.state == "connected" and sample.stale
                assert sample.checked_at == initial.checked_at

            now[0] += wa._STATUS_MAX_AGE
            expired = pool.submit(wa.read_session_status)
            with pytest.raises(TimeoutError):
                expired.result(timeout=0.05)
        finally:
            release.set()
        latest = expired.result(timeout=2)
    assert latest.state == "unreachable" and not latest.stale
    assert latest.checked_at != initial.checked_at
    assert len(calls) == 2


def test_cold_status_callers_share_the_same_transport_failure(monkeypatch):
    _cfg(monkeypatch)
    probing = Event()
    release = Event()
    calls: list[str] = []

    def handler(request):
        calls.append(request.url.path)
        probing.set()
        assert release.wait(2)
        raise httpx.ReadTimeout("synthetic timeout", request=request)

    wa._transport = httpx.MockTransport(handler)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(wa.read_session_status, fresh=True)
        try:
            assert probing.wait(2)
            second = pool.submit(wa.read_session_status)
            with pytest.raises(TimeoutError):
                second.result(timeout=0.05)
        finally:
            release.set()
        assert first.result(timeout=2).state == second.result(timeout=2).state == "unreachable"
    assert len(calls) == 1


def test_reset_discards_a_connected_probe_started_before_unlink(monkeypatch):
    _cfg(monkeypatch)
    probing = Event()
    release = Event()
    calls: list[str] = []

    def handler(request):
        calls.append(request.url.path)
        if len(calls) == 1:
            probing.set()
            assert release.wait(2)
            return httpx.Response(200, json={"status": "WORKING"})
        return httpx.Response(200, json={"status": "SCAN_QR_CODE"})

    wa._transport = httpx.MockTransport(handler)
    with ThreadPoolExecutor(max_workers=2) as pool:
        before_unlink = pool.submit(wa.read_session_status)
        try:
            assert probing.wait(2)
            wa.reset_status_cache()
            after_unlink = pool.submit(wa.read_session_status)
        finally:
            release.set()
        assert before_unlink.result(timeout=2).state == "disconnected"
        assert after_unlink.result(timeout=2).state == "disconnected"
    assert wa.read_session_status().state == "disconnected"
    assert len(calls) == 2


def test_disabled_status_ignores_an_existing_connected_cache(monkeypatch):
    _cfg(monkeypatch)
    wa._transport = httpx.MockTransport(
        lambda request: httpx.Response(200, json={"status": "WORKING"})
    )
    assert wa.read_session_status().state == "connected"

    def unexpected_request(request):
        pytest.fail("Disabled gateway must not receive a status or logout request")

    _cfg(monkeypatch, enabled=False)
    wa._transport = httpx.MockTransport(unexpected_request)
    assert wa.read_session_status().state == "disabled"
    assert wa.read_session_status(fresh=True).checked_at is None
    assert wa.logout() is False
