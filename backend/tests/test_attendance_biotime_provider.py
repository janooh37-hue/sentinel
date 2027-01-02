"""BioTime adapter behaviour, pinned to shapes recorded from the installed build.

The payload fragments below are the field sets the probe observed on
`gssbiotime` (values replaced): the `{code,count,data,msg,next,previous}`
envelope, `punch_state` 255, naive local timestamps, and `emp` as the join key.
"""

from __future__ import annotations

import errno
import json
import logging
import socket
import ssl
import threading
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest

from app.api.v1 import workforce
from app.config import get_settings
from app.services import attendance_biotime_provider
from app.services.attendance_biotime_provider import (
    BioTimeAttendanceProvider,
    BioTimeContractError,
    SiteScope,
    build_provider_from_settings,
)

DUBAI_OFFSET_HOURS = 4

_HTML_SOFT_404 = (
    "<!DOCTYPE HTML><html><head><title>Page not found</title></head>"
    "<body><h2>Page not found</h2>"
    "<p>Sorry,you have no the permission or the page doesn&#39;t exist!</p></body></html>"
)


def _envelope(data: list[dict], *, count: int | None = None, next_url: str | None = None) -> dict:
    return {
        "code": 0,
        "msg": "success",
        "count": count if count is not None else len(data),
        "next": next_url,
        "previous": None,
        "data": data,
    }


def _punch_row(**overrides) -> dict:
    row = {
        "id": 5001,
        "emp": 1077,
        "emp_code": "3082",
        "punch_time": "2026-08-18 09:11:32",
        "punch_state": "255",
        "punch_state_display": "Unknown",
        "verify_type": 15,
        "terminal_sn": "RYQ1252000369",
        "terminal_alias": "Al Watbha Prison 2",
        "area_alias": "Al Watbha Prison 2",
        "upload_time": "2026-08-18 09:11:33",
    }
    row.update(overrides)
    return row


def _person_row(**overrides) -> dict:
    row = {
        "id": 1077,
        "emp_code": "3082",
        "first_name": "Sample",
        "full_name": "Sample Person",
        "format_name": "3082 Sample Person",
        "department": {"id": 4, "dept_code": "4", "dept_name": "Al Watbha Prison 2"},
        "area": [{"id": 8, "area_code": "8", "area_name": "Al Watbha Prison 2"}],
        "update_time": "2026-06-01 13:09:35",
    }
    row.update(overrides)
    return row


def _provider(handler, **kwargs) -> BioTimeAttendanceProvider:
    client = httpx.Client(base_url="http://biotime.test", transport=httpx.MockTransport(handler))
    return BioTimeAttendanceProvider(
        base_url="http://biotime.test",
        username="probe",
        password="secret",
        client=client,
        **kwargs,
    )


def _auth_ok(request: httpx.Request) -> httpx.Response | None:
    if request.url.path == "/jwt-api-token-auth/":
        return httpx.Response(200, json={"token": "tok"})
    return None


def test_authenticates_with_jwt_scheme_and_reads_punches():
    seen: dict[str, str] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        auth = _auth_ok(request)
        if auth is not None:
            return auth
        seen["authorization"] = request.headers.get("authorization", "")
        seen["path"] = request.url.path
        return httpx.Response(200, json=_envelope([_punch_row()]))

    page = _provider(handler).list_punches(
        cursor=None,
        since=datetime(2026, 8, 18, 0, 0, tzinfo=UTC),
        until=datetime(2026, 8, 18, 6, 0, tzinfo=UTC),
    )

    assert seen["authorization"] == "JWT tok"
    assert seen["path"] == "/iclock/api/transactions/"
    assert len(page.items) == 1


def test_punch_window_overlaps_start_by_one_second_in_site_wall_time():
    """BioTime excludes both bounds; overlap keeps a punch on the shared boundary."""
    captured: dict[str, str] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        auth = _auth_ok(request)
        if auth is not None:
            return auth
        captured.update(dict(request.url.params))
        return httpx.Response(200, json=_envelope([]))

    _provider(handler).list_punches(
        cursor=None,
        since=datetime(2026, 8, 18, 4, 0, tzinfo=UTC),
        until=datetime(2026, 8, 18, 10, 0, tzinfo=UTC),
    )

    # 04:00Z and 10:00Z are 08:00 and 14:00 in Asia/Dubai. The start overlaps
    # one second because BioTime excludes a punch exactly equal to start_time.
    assert captured["start_time"] == "2026-08-18 07:59:59"
    assert captured["end_time"] == "2026-08-18 14:00:00"


def test_punch_time_is_interpreted_as_local_and_stored_as_utc():
    def handler(request: httpx.Request) -> httpx.Response:
        auth = _auth_ok(request)
        if auth is not None:
            return auth
        return httpx.Response(200, json=_envelope([_punch_row(punch_time="2026-08-18 09:11:32")]))

    page = _provider(handler).list_punches(
        cursor=None, since=None, until=datetime(2026, 8, 18, 12, 0, tzinfo=UTC)
    )

    assert page.items[0].occurred_at == datetime(2026, 8, 18, 5, 11, 32, tzinfo=UTC)


def test_unknown_punch_state_yields_no_direction():
    """Every observed row reports 255/Unknown; inventing in/out would be a fabrication."""

    def handler(request: httpx.Request) -> httpx.Response:
        auth = _auth_ok(request)
        if auth is not None:
            return auth
        return httpx.Response(200, json=_envelope([_punch_row(punch_state="255")]))

    page = _provider(handler).list_punches(
        cursor=None, since=None, until=datetime(2026, 8, 18, 12, 0, tzinfo=UTC)
    )

    assert page.items[0].direction is None


@pytest.mark.parametrize(("state", "expected"), [("0", "in"), ("1", "out")])
def test_recognised_punch_states_are_reported(state, expected):
    def handler(request: httpx.Request) -> httpx.Response:
        auth = _auth_ok(request)
        if auth is not None:
            return auth
        return httpx.Response(200, json=_envelope([_punch_row(punch_state=state)]))

    page = _provider(handler).list_punches(
        cursor=None, since=None, until=datetime(2026, 8, 18, 12, 0, tzinfo=UTC)
    )

    assert page.items[0].direction == expected


def test_html_body_with_status_200_is_rejected_not_read_as_empty():
    """The verified soft-404. Accepting it would advance freshness over unread time."""

    def handler(request: httpx.Request) -> httpx.Response:
        auth = _auth_ok(request)
        if auth is not None:
            return auth
        return httpx.Response(200, text=_HTML_SOFT_404, headers={"content-type": "text/html"})

    with pytest.raises(BioTimeContractError):
        _provider(handler).list_punches(
            cursor=None, since=None, until=datetime(2026, 8, 18, 12, 0, tzinfo=UTC)
        )


def test_fresh_through_only_advances_on_the_final_page():
    """A partially imported window is not trustworthy yet."""
    until = datetime(2026, 8, 18, 12, 0, tzinfo=UTC)

    def handler(request: httpx.Request) -> httpx.Response:
        auth = _auth_ok(request)
        if auth is not None:
            return auth
        page = request.url.params.get("page")
        if page == "1":
            return httpx.Response(200, json=_envelope([_punch_row()], count=2, next_url="?page=2"))
        return httpx.Response(200, json=_envelope([_punch_row(id=5002)], count=2))

    provider = _provider(handler)

    first = provider.list_punches(cursor=None, since=None, until=until)
    assert first.exhausted is False
    assert first.next_cursor == "2"
    assert first.fresh_through is None

    second = provider.list_punches(cursor=first.next_cursor, since=None, until=until)
    assert second.exhausted is True
    assert second.next_cursor is None
    assert second.fresh_through == until


def test_site_filtering_never_signals_end_of_window():
    """Dropping another site's rows must not be mistaken for exhaustion."""

    def handler(request: httpx.Request) -> httpx.Response:
        auth = _auth_ok(request)
        if auth is not None:
            return auth
        return httpx.Response(
            200,
            json=_envelope(
                [_punch_row(area_alias="Depot", terminal_sn="SN-OTHER")],
                count=2,
                next_url="?page=2",
            ),
        )

    page = _provider(
        handler, scope=SiteScope(area_names=frozenset({"Al Watbha Prison 2"}))
    ).list_punches(cursor=None, since=None, until=datetime(2026, 8, 18, 12, 0, tzinfo=UTC))

    assert page.items == []
    assert page.exhausted is False
    assert page.next_cursor == "2"


def test_punches_outside_the_site_allow_list_are_dropped():
    def handler(request: httpx.Request) -> httpx.Response:
        auth = _auth_ok(request)
        if auth is not None:
            return auth
        return httpx.Response(
            200,
            json=_envelope(
                [
                    _punch_row(id=1, area_alias="Al Watbha Prison 2"),
                    _punch_row(id=2, area_alias="Depot", terminal_sn="SN-DEPOT"),
                ]
            ),
        )

    page = _provider(
        handler, scope=SiteScope(area_names=frozenset({"Al Watbha Prison 2"}))
    ).list_punches(cursor=None, since=None, until=datetime(2026, 8, 18, 12, 0, tzinfo=UTC))

    assert [item.external_event_id for item in page.items] == ["1"]


def test_terminal_serial_also_admits_a_punch():
    def handler(request: httpx.Request) -> httpx.Response:
        auth = _auth_ok(request)
        if auth is not None:
            return auth
        return httpx.Response(200, json=_envelope([_punch_row(area_alias=None)]))

    page = _provider(
        handler, scope=SiteScope(terminal_sns=frozenset({"RYQ1252000369"}))
    ).list_punches(cursor=None, since=None, until=datetime(2026, 8, 18, 12, 0, tzinfo=UTC))

    assert len(page.items) == 1


def test_connection_reports_offline_clock_even_when_people_endpoint_works():
    def handler(request):
        if auth := _auth_ok(request):
            return auth
        if request.url.path == "/iclock/api/terminals/":
            rows = [{"sn": "fixture-device", "last_activity": "2020-08-18 09:11:32"}]
        else:
            rows = [_person_row()]
        return httpx.Response(200, json=_envelope(rows))

    provider = _provider(handler, scope=SiteScope(terminal_sns=frozenset({"fixture-device"})))
    try:
        health = provider.test_connection()
        assert health.status == "error"
        assert health.summary and "fixture-device" not in health.summary
    finally:
        provider.close()


def test_person_uses_emp_join_key_and_employee_code():
    def handler(request: httpx.Request) -> httpx.Response:
        auth = _auth_ok(request)
        if auth is not None:
            return auth
        return httpx.Response(200, json=_envelope([_person_row()]))

    page = _provider(handler).list_people(cursor=None)
    person = page.items[0]

    assert person.external_person_id == "1077"
    assert person.external_employee_code == "3082"
    assert person.display_name_snapshot == "Sample Person"
    assert person.source_updated_at == datetime(2026, 6, 1, 9, 9, 35, tzinfo=UTC)


def test_punch_joins_on_emp_not_emp_code():
    """`emp_code` is written inconsistently; `emp` is the employees primary key."""

    def handler(request: httpx.Request) -> httpx.Response:
        auth = _auth_ok(request)
        if auth is not None:
            return auth
        return httpx.Response(200, json=_envelope([_punch_row(emp=1077, emp_code="G3082")]))

    page = _provider(handler).list_punches(
        cursor=None, since=None, until=datetime(2026, 8, 18, 12, 0, tzinfo=UTC)
    )

    assert page.items[0].external_person_id == "1077"


def test_people_outside_the_department_scope_are_dropped():
    def handler(request: httpx.Request) -> httpx.Response:
        auth = _auth_ok(request)
        if auth is not None:
            return auth
        return httpx.Response(
            200,
            json=_envelope(
                [
                    _person_row(id=1, department={"id": 4, "dept_name": "Al Watbha Prison 2"}),
                    _person_row(id=2, department={"id": 9, "dept_name": "Head Office"}),
                ]
            ),
        )

    page = _provider(handler, scope=SiteScope(department_ids=frozenset({"4"}))).list_people(
        cursor=None
    )

    assert [item.external_person_id for item in page.items] == ["1"]


def test_rows_missing_identity_or_instant_are_skipped_not_stored():
    def handler(request: httpx.Request) -> httpx.Response:
        auth = _auth_ok(request)
        if auth is not None:
            return auth
        return httpx.Response(
            200,
            json=_envelope(
                [
                    _punch_row(id=1),
                    _punch_row(id=2, punch_time=None),
                    _punch_row(id=3, emp=None),
                ]
            ),
        )

    page = _provider(handler).list_punches(
        cursor=None, since=None, until=datetime(2026, 8, 18, 12, 0, tzinfo=UTC)
    )

    assert [item.external_event_id for item in page.items] == ["1"]


def test_expired_token_is_refreshed_once_without_operator_action():
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/jwt-api-token-auth/":
            calls.append("auth")
            return httpx.Response(200, json={"token": f"tok{calls.count('auth')}"})
        calls.append(request.headers.get("authorization", ""))
        if calls.count("auth") == 1:
            return httpx.Response(401, json={"detail": "Token expired."})
        return httpx.Response(200, json=_envelope([_punch_row()]))

    page = _provider(handler).list_punches(
        cursor=None, since=None, until=datetime(2026, 8, 18, 12, 0, tzinfo=UTC)
    )

    assert len(page.items) == 1
    assert calls.count("auth") == 2


def test_persistent_denial_raises_rather_than_reporting_an_empty_window(monkeypatch):
    delays = []
    monkeypatch.setattr(attendance_biotime_provider, "sleep", delays.append)
    methods = []

    def handler(request: httpx.Request) -> httpx.Response:
        methods.append(request.method)
        auth = _auth_ok(request)
        if auth is not None:
            return auth
        return httpx.Response(403, json={"detail": "You do not have permission."})

    with pytest.raises(BioTimeContractError) as failed:
        _provider(handler, retry_transient_reads=True).list_punches(
            cursor=None, since=None, until=datetime(2026, 8, 18, 12, 0, tzinfo=UTC)
        )
    assert (failed.value.category, failed.value.http_status) == ("auth", 403)
    assert methods == ["POST", "GET", "POST", "GET"]
    assert not delays


def test_unexpected_envelope_is_rejected():
    def handler(request: httpx.Request) -> httpx.Response:
        auth = _auth_ok(request)
        if auth is not None:
            return auth
        return httpx.Response(200, json={"unexpected": True})

    with pytest.raises(BioTimeContractError):
        _provider(handler).list_people(cursor=None)


def test_test_connection_reports_error_without_leaking_vendor_text():
    def handler(request: httpx.Request) -> httpx.Response:
        auth = _auth_ok(request)
        if auth is not None:
            return auth
        return httpx.Response(200, text=_HTML_SOFT_404, headers={"content-type": "text/html"})

    health = _provider(handler).test_connection()

    assert health.status == "error"
    assert "biotime.test" not in (health.summary or "")


def test_test_connection_reports_healthy_on_a_valid_page():
    def handler(request: httpx.Request) -> httpx.Response:
        auth = _auth_ok(request)
        if auth is not None:
            return auth
        return httpx.Response(200, json=_envelope([_person_row()]))

    assert _provider(handler).test_connection().status == "healthy"


def test_malformed_cursor_is_rejected():
    def handler(request: httpx.Request) -> httpx.Response:
        auth = _auth_ok(request)
        if auth is not None:
            return auth
        return httpx.Response(200, json=_envelope([]))

    with pytest.raises(BioTimeContractError):
        _provider(handler).list_people(cursor="not-a-page")


@pytest.mark.parametrize(
    "fault",
    [
        httpx.ReadTimeout("fixture timeout"),
        httpx.RemoteProtocolError("Server disconnected without sending a response."),
    ],
)
def test_transient_read_retries_the_same_page_after_a_short_backoff(monkeypatch, fault):
    delays = []
    monkeypatch.setattr(attendance_biotime_provider, "sleep", delays.append)
    reads = []

    def handler(request):
        if auth := _auth_ok(request):
            return auth
        reads.append((request.url, request.headers["authorization"], request.extensions["timeout"]))
        if len(reads) == 1:
            raise fault
        return httpx.Response(200, json=_envelope([_punch_row()]))

    with httpx.Client(
        base_url="http://biotime.test", timeout=30, transport=httpx.MockTransport(handler)
    ) as client:
        provider = BioTimeAttendanceProvider(
            base_url="http://biotime.test",
            username="probe",
            password="fixture-password",
            client=client,
            retry_transient_reads=True,
        )
        page = provider.list_punches(
            cursor="2",
            since=datetime(2026, 8, 18, 4, tzinfo=UTC),
            until=datetime(2026, 8, 18, 12, tzinfo=UTC),
        )

    assert len(page.items) == 1
    first, second = reads
    assert first[:2] == second[:2]
    assert second[2]["read"] < first[2]["read"]
    assert len(delays) == 1 and 0 < delays[0] < 1


def test_initial_auth_can_reconnect_but_does_not_get_a_second_read_retry(monkeypatch):
    delays = []
    monkeypatch.setattr(attendance_biotime_provider, "sleep", delays.append)
    methods = []

    def handler(request):
        methods.append(request.method)
        if len(methods) == 1:
            raise httpx.ConnectError("fixture connect failed") from OSError(
                errno.ETIMEDOUT, "fixture"
            )
        if auth := _auth_ok(request):
            return auth
        raise httpx.ReadTimeout("fixture timeout")

    with pytest.raises(BioTimeContractError) as failed:
        _provider(handler, retry_transient_reads=True).list_people(cursor=None)

    assert (failed.value.category, failed.value.phase) == ("timeout", "read")
    assert methods == ["POST", "POST", "GET"]
    assert len(delays) == 1


def test_token_refresh_does_not_reset_transport_retry_budget(monkeypatch):
    delays = []
    monkeypatch.setattr(attendance_biotime_provider, "sleep", delays.append)
    methods = []

    def handler(request):
        methods.append(request.method)
        if auth := _auth_ok(request):
            return auth
        if methods.count("GET") == 2:
            return httpx.Response(401)
        raise httpx.ReadTimeout("fixture timeout")

    with pytest.raises(BioTimeContractError) as failed:
        _provider(handler, retry_transient_reads=True).list_people(cursor=None)

    assert (failed.value.category, failed.value.phase) == ("timeout", "read")
    assert methods == ["POST", "GET", "GET", "POST", "GET"]
    assert len(delays) == 1


@pytest.mark.parametrize("failure", ["ambiguous-login", "refresh-connect"])
def test_no_resend_of_ambiguous_login_or_failed_refresh(monkeypatch, failure):
    delays = []
    monkeypatch.setattr(attendance_biotime_provider, "sleep", delays.append)
    methods = []

    def handler(request):
        methods.append(request.method)
        if failure == "ambiguous-login":
            raise httpx.ReadTimeout("fixture login timeout")
        if len(methods) == 1:
            return httpx.Response(200, json={"token": "fixture-token"})
        if request.method == "GET":
            return httpx.Response(403)
        raise httpx.ConnectTimeout("fixture refresh timeout")

    with pytest.raises(BioTimeContractError) as failed:
        _provider(handler, retry_transient_reads=True).list_people(cursor=None)

    assert (failed.value.category, failed.value.phase) == ("timeout", "auth")
    assert methods == (["POST"] if failure == "ambiguous-login" else ["POST", "GET", "POST"])
    assert not delays


@pytest.mark.parametrize(
    ("fault", "enabled", "category", "status"),
    [
        ("timeout", False, "timeout", None),
        ("certificate", True, "transport", None),
        ("dns", True, "transport", None),
        ("malformed-http", True, "transport", None),
        ("unavailable", True, "http", 503),
        ("rate-limited", True, "http", 429),
        ("soft-denial", True, "contract", None),
    ],
)
def test_permanent_and_non_opted_in_reads_are_never_retried(
    monkeypatch, fault, enabled, category, status
):
    delays = []
    monkeypatch.setattr(attendance_biotime_provider, "sleep", delays.append)
    reads = []

    def handler(request):
        if auth := _auth_ok(request):
            return auth
        reads.append(request.url)
        if fault == "timeout":
            raise httpx.ReadTimeout("fixture timeout")
        if fault == "certificate":
            raise httpx.ConnectError("fixture TLS error") from ssl.SSLCertVerificationError(
                "fixture rejected certificate"
            )
        if fault == "dns":
            raise httpx.ConnectError("fixture DNS error") from socket.gaierror(
                socket.EAI_NONAME, "fixture DNS miss"
            )
        if fault == "malformed-http":
            raise httpx.RemoteProtocolError("fixture invalid status line")
        if fault == "soft-denial":
            return httpx.Response(200, text=_HTML_SOFT_404)
        return httpx.Response(status)

    with pytest.raises(BioTimeContractError) as failed:
        _provider(handler, retry_transient_reads=enabled).list_people(cursor=None)

    assert (failed.value.category, failed.value.http_status) == (category, status)
    assert len(reads) == 1
    assert not delays


def test_wire_logs_do_not_reveal_the_provider_or_employee_filter(caplog):
    caplog.set_level(logging.DEBUG)
    # The app configuration silences these loggers at WARNING; enable them here
    # to prove the provider filter, not the level, keeps its URLs out of logs.
    caplog.set_level(logging.DEBUG, logger="httpcore.connection")
    caplog.set_level(logging.INFO, logger="httpx")

    def handler(request):
        logging.getLogger("httpcore.connection").debug(
            "fixture trace %s %s %r", request.url, request.headers, request.content
        )
        if auth := _auth_ok(request):
            return auth
        return httpx.Response(503, json={"detail": "fixture-private-body"})

    provider = _provider(handler)
    try:
        with pytest.raises(BioTimeContractError) as failed:
            provider.list_person_punches(
                external_employee_code="fixture-private-employee",
                since=datetime(2026, 8, 18, 4, tzinfo=UTC),
                until=datetime(2026, 8, 18, 12, tzinfo=UTC),
                cursor=None,
            )
    finally:
        provider.close()

    with httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(204))) as client:
        client.get("http://unrelated.test")

    diagnostics = caplog.text + str(failed.value)
    for token in (
        "biotime.test",
        "/jwt-api-token-auth/",
        "/iclock/api/transactions/",
        "fixture-private-employee",
        "fixture-private-body",
        "fixture trace",
        "JWT tok",
    ):
        assert token not in diagnostics
    assert "unrelated.test" in caplog.text


def test_interactive_provider_leaves_an_unreachable_server_alone_for_a_while(monkeypatch):
    now = 1000.0
    monkeypatch.setattr(attendance_biotime_provider, "monotonic", lambda: now)
    attempts = 0
    online = False

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        if not online:
            raise httpx.ConnectTimeout("unreachable", request=request)
        return _auth_ok(request) or httpx.Response(200, json=_envelope([_person_row()]))

    provider = _provider(handler, failure_cooldown=60)
    for _ in range(3):
        with pytest.raises(BioTimeContractError):
            provider.list_people(cursor=None)
    assert attempts == 1  # the page answers from synced evidence meanwhile

    online = True
    now += 61
    assert len(provider.list_people(cursor=None).items) == 1


def test_scheduled_provider_never_skips_a_read_after_a_failure():
    attempts = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        raise httpx.ConnectTimeout("unreachable", request=request)

    provider = _provider(handler)
    for _ in range(2):
        with pytest.raises(BioTimeContractError):
            provider.list_people(cursor=None)
    assert attempts == 2


def test_one_slow_read_does_not_cut_off_other_readers():
    slow = True

    def handler(request: httpx.Request) -> httpx.Response:
        if auth := _auth_ok(request):
            return auth
        if slow:
            raise httpx.ReadTimeout("slow", request=request)
        return httpx.Response(200, json=_envelope([_person_row()]))

    provider = _provider(handler, failure_cooldown=60)
    with pytest.raises(BioTimeContractError):
        provider.list_people(cursor=None)
    slow = False
    assert len(provider.list_people(cursor=None).items) == 1


@pytest.fixture()
def biotime_server(monkeypatch) -> Iterator[list[str]]:
    """A BioTime on a real socket, configured the way the server is; yields its requests."""
    seen: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def _reply(self, body: dict) -> None:
            seen.append(self.path.split("?")[0])
            self.rfile.read(int(self.headers.get("Content-Length", 0)))
            data = json.dumps(body).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self) -> None:
            self._reply({"token": "tok"})

        def do_GET(self) -> None:
            self._reply(_envelope([_punch_row()]))

        def log_message(self, *_args: object) -> None: ...

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setenv("GSSG_BIOTIME_BASE_URL", f"http://127.0.0.1:{server.server_port}")
    monkeypatch.setenv("GSSG_BIOTIME_USERNAME", "probe")
    monkeypatch.setenv("GSSG_BIOTIME_PASSWORD", "secret")
    monkeypatch.setattr(workforce, "_attendance_provider", None)
    get_settings.cache_clear()
    yield seen
    server.shutdown()
    server.server_close()
    get_settings.cache_clear()


def test_history_page_reads_live_punches_from_the_configured_server(biotime_server) -> None:
    """The page's own provider, not a double: a broken setup looks like an offline server."""
    provider = workforce.get_attendance_provider()
    assert provider is not None and provider is workforce.get_attendance_provider()

    def read(_reader: int) -> int:
        page = provider.list_person_punches(
            external_employee_code="3082",
            cursor=None,
            since=datetime(2026, 8, 18, 0, 0, tzinfo=UTC),
            until=datetime(2026, 8, 18, 12, 0, tzinfo=UTC),
        )
        return len(page.items)

    with ThreadPoolExecutor(8) as readers:  # one client serves every open page
        assert list(readers.map(read, range(24))) == [1] * 24
    provider.close()


@pytest.mark.parametrize("interactive", [True, False])
def test_only_a_waiting_person_gives_up_on_connecting_early(biotime_server, interactive) -> None:
    provider = build_provider_from_settings(get_settings(), interactive=interactive)
    assert provider is not None
    timeout = provider._client.timeout
    assert (timeout.connect, timeout.read) == (5.0 if interactive else 30.0, 30.0)
    provider.close()
