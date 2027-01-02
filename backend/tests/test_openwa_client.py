import httpx
import pytest

from app.config import get_settings
from app.services import openwa_client


@pytest.fixture(autouse=True)
def _cfg(monkeypatch):
    get_settings.cache_clear()
    monkeypatch.setenv("GSSG_OPENWA_ENABLED", "1")
    monkeypatch.setenv("GSSG_OPENWA_API_BASE", "http://openwa.test:2785")
    monkeypatch.setenv("GSSG_OPENWA_API_KEY", "k")
    monkeypatch.setenv("GSSG_OPENWA_SESSION", "default")
    yield
    get_settings.cache_clear()
    openwa_client._transport = None


def _mock(handler):
    openwa_client._transport = httpx.MockTransport(handler)


def test_send_ok_posts_sendtext_with_session_body():
    def handler(req):
        assert req.headers["X-API-Key"] == "k"
        assert req.url.path == "/api/sendText"
        import json

        body = json.loads(req.content)
        assert body == {"session": "default", "chatId": "971500000000@c.us", "text": "hi"}
        return httpx.Response(201, json={"id": "true_971500000000@c.us_3EB0"})

    _mock(handler)
    r = openwa_client.send("971500000000", "hi")
    assert r.ok and r.message_id == "true_971500000000@c.us_3EB0"


def test_send_extracts_serialized_id_object():
    def handler(req):
        return httpx.Response(201, json={"id": {"_serialized": "true_x@c.us_9F"}})

    _mock(handler)
    r = openwa_client.send("971500000000", "hi")
    assert r.ok and r.message_id == "true_x@c.us_9F"


def test_send_not_registered_maps_flag():
    def handler(req):
        return httpx.Response(422, json={"message": "not a WhatsApp user"})

    _mock(handler)
    r = openwa_client.send("971500000000", "hi")
    assert not r.ok and r.not_registered


def test_send_transport_error_retries_then_fails():
    calls = {"n": 0}

    def handler(req):
        calls["n"] += 1
        raise httpx.ConnectError("boom")

    _mock(handler)
    r = openwa_client.send("971500000000", "hi")
    assert not r.ok and calls["n"] == 2


def test_send_not_registered_from_body_text_non_422():
    def handler(req):
        return httpx.Response(400, json={"message": "not registered"})

    _mock(handler)
    r = openwa_client.send("971500000000", "hi")
    assert not r.ok and r.not_registered


def test_send_file_posts_sendfile_with_file_object():
    import base64
    import json

    def handler(req):
        assert req.url.path == "/api/sendFile"
        body = json.loads(req.content)
        assert body["session"] == "default"
        assert body["chatId"] == "123@g.us"
        assert body["file"] == {
            "mimetype": "application/pdf",
            "filename": "book.pdf",
            "data": base64.b64encode(b"PDFDATA").decode("ascii"),
        }
        assert body["caption"] == "cap"
        return httpx.Response(201, json={"id": "true_123@g.us_AA"})

    _mock(handler)
    r = openwa_client.send_file("123@g.us", data=b"PDFDATA", filename="book.pdf", caption="cap")
    assert r.ok and r.message_id == "true_123@g.us_AA"


def test_get_ack_retries_on_transport_error():
    calls = {"n": 0}

    def handler(req):
        calls["n"] += 1
        raise httpx.ConnectError("boom")

    _mock(handler)
    r = openwa_client.get_ack("m1", "971500000000@c.us")
    assert not r.ok and calls["n"] == 2


def test_get_ack_maps_ack_int_to_state():
    def handler(req):
        assert req.url.path == "/api/default/chats/971500000000@c.us/messages/m1"
        return httpx.Response(200, json={"ack": 3})

    _mock(handler)
    r = openwa_client.get_ack("m1", "971500000000@c.us")
    assert r.ok and r.state == "read"


def test_get_ack_tells_a_gateway_without_a_message_store_from_other_refusals():
    replies = iter(
        [
            httpx.Response(
                400, json={"message": 'Enable NOWEB store "config.noweb.store.enabled=True"'}
            ),
            httpx.Response(400, json={"message": "bad message id"}),
        ]
    )
    _mock(lambda req: next(replies))
    assert openwa_client.get_ack("m1", "971500000000@c.us").no_store
    other = openwa_client.get_ack("m1", "971500000000@c.us")
    assert not other.ok and not other.no_store


def test_is_registered_true():
    def handler(req):
        assert req.url.path == "/api/contacts/check-exists"
        assert req.url.params["phone"] == "971500000000"
        assert req.url.params["session"] == "default"
        return httpx.Response(200, json={"numberExists": True, "chatId": "971500000000@c.us"})

    _mock(handler)
    assert openwa_client.is_registered("971500000000") is True


def test_a_named_session_replaces_the_office_number():
    import json

    seen = []

    def handler(req):
        body = json.loads(req.content) if req.content else {}
        seen.append(
            body.get("session") or req.url.params.get("session") or req.url.path.split("/")[-1]
        )
        return httpx.Response(200, json={"id": "x", "numberExists": True, "status": "WORKING"})

    _mock(handler)
    assert openwa_client.send("971500000000", "hi", session="portal").ok
    assert openwa_client.is_registered("971500000000", session="portal") is True
    assert openwa_client.health("portal") is True
    assert openwa_client.health() is True
    assert seen == ["portal", "portal", "portal", "default"]


def test_is_registered_unknown_on_error():
    def handler(req):
        return httpx.Response(500, text="err")

    _mock(handler)
    assert openwa_client.is_registered("971500000000") is None


def test_list_groups_parses_waha_shape():
    def handler(req):
        assert req.url.path == "/api/default/groups"
        return httpx.Response(
            200,
            json=[
                {"id": {"_serialized": "123@g.us"}, "name": "Ops"},
                {"id": "456@g.us", "name": "HR"},
            ],
        )

    _mock(handler)
    groups = openwa_client.list_groups()
    assert [(g.id, g.name) for g in groups] == [("123@g.us", "Ops"), ("456@g.us", "HR")]


def test_fetch_qr_returns_data_url_from_png():
    import base64

    png = b"\x89PNG\r\n\x1a\nDEADBEEF"

    def handler(req):
        # fetch_qr probes the session first so it can revive a stopped one.
        if req.url.path == "/api/sessions/default":
            return httpx.Response(200, json={"status": "SCAN_QR_CODE"})
        assert req.url.path == "/api/default/auth/qr"
        return httpx.Response(200, content=png, headers={"content-type": "image/png"})

    _mock(handler)
    out = openwa_client.fetch_qr()
    assert out == "data:image/png;base64," + base64.b64encode(png).decode("ascii")


def test_health_true_when_connected():
    def handler(req):
        return httpx.Response(200, json={"status": "CONNECTED"})

    _mock(handler)
    assert openwa_client.health() is True


def test_send_to_chat_includes_mentions():
    import json

    captured: dict[str, object] = {}

    def handler(req):
        captured.update(json.loads(req.content))
        return httpx.Response(201, json={"id": "true_123@g.us_ABC"})

    _mock(handler)
    res = openwa_client.send_to_chat("123@g.us", "Hi @971509059931", mentions=["971509059931@c.us"])
    assert res.ok
    assert captured["mentions"] == ["971509059931@c.us"]


def test_send_to_chat_omits_mentions_key_when_none():
    import json

    captured: dict[str, object] = {}

    def handler(req):
        captured.update(json.loads(req.content))
        return httpx.Response(201, json={"id": "x"})

    _mock(handler)
    openwa_client.send_to_chat("123@g.us", "plain")
    assert "mentions" not in captured


def test_send_file_includes_mentions():
    import json

    captured: dict[str, object] = {}

    def handler(req):
        captured.update(json.loads(req.content))
        return httpx.Response(201, json={"id": "x"})

    _mock(handler)
    openwa_client.send_file(
        "123@g.us",
        data=b"pdf",
        filename="a.pdf",
        caption="hi",
        mentions=["971509059931@c.us"],
    )
    assert captured["mentions"] == ["971509059931@c.us"]


@pytest.mark.parametrize(
    ("raws", "expected"),
    [
        (["+971 50 905 9931"], ["971509059931@c.us"]),
        (["00971509059931"], ["971509059931@c.us"]),
        (["0509059931"], ["971509059931@c.us"]),  # org-local leading 0 -> 971
        (["589911905"], ["971589911905@c.us"]),  # bare 9-digit local (5xxxxxxxx) -> 971
        (["50 112 2877"], ["971501122877@c.us"]),  # same, with spaces
        (["971509059931", "971509059931"], ["971509059931@c.us"]),  # dedupe
        (["", "  ", "abc", "....."], []),  # nothing usable
    ],
)
def test_mention_chat_ids(raws, expected):
    assert openwa_client.mention_chat_ids(raws) == expected


@pytest.mark.parametrize(
    ("answer", "not_taken", "unknown", "calls"),
    [
        (httpx.ConnectTimeout, True, False, 2),
        (httpx.ReadTimeout, False, True, 1),
        (httpx.RemoteProtocolError, False, True, 1),
        (422, True, False, 1),
        (503, True, False, 1),
        (500, False, False, 1),
    ],
)
def test_send_says_whether_the_gateway_may_have_the_message(answer, not_taken, unknown, calls):
    seen = []

    def handler(request):
        seen.append(request)
        if isinstance(answer, int):
            return httpx.Response(answer, text="no")
        raise answer("boom", request=request)

    _mock(handler)
    for send in (
        lambda: openwa_client.send_to_chat("1@g.us", "hi"),
        lambda: openwa_client.send_file("1@g.us", data=b"x", filename="x.pdf", caption="hi"),
    ):
        seen.clear()
        result = send()
        assert (result.not_taken, result.unknown, len(seen)) == (not_taken, unknown, calls)
