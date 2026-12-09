import httpx

from app.services import openwa_client as wa


def _mock(handler):
    wa._transport = httpx.MockTransport(handler)


def teardown_function():
    wa._transport = None


def test_send_to_chat_posts_group_chat_id(monkeypatch):
    seen = {}

    def handler(req: httpx.Request) -> httpx.Response:
        seen["url"] = str(req.url)
        seen["json"] = __import__("json").loads(req.content)
        return httpx.Response(200, json={"id": "G1"})

    _mock(handler)
    monkeypatch.setattr(
        wa,
        "get_settings",
        lambda: __import__("types").SimpleNamespace(
            openwa_api_base="http://x", openwa_api_key="k", openwa_session="s"
        ),
    )
    res = wa.send_to_chat("123-456@g.us", "hi")
    assert res.ok and res.message_id == "G1"
    assert seen["json"]["chatId"] == "123-456@g.us"  # group id passed verbatim, no @c.us
    assert seen["url"].endswith("/api/sendText")


def test_list_groups_empty_on_error(monkeypatch):
    _mock(lambda req: httpx.Response(500, text="boom"))
    monkeypatch.setattr(
        wa,
        "get_settings",
        lambda: __import__("types").SimpleNamespace(
            openwa_api_base="http://x", openwa_api_key="k", openwa_session="s"
        ),
    )
    assert wa.list_groups() == []


def test_list_groups_parses_waha_dict_keyed(monkeypatch):
    # WAHA NOWEB returns groups as a dict keyed by group id (not an array); name is `subject`.
    def handler(req):
        return httpx.Response(
            200,
            json={
                "120363405495104404@g.us": {"id": "120363405495104404@g.us", "subject": "مرضيات"},
                "120363364341009448@g.us": {"id": "120363364341009448@g.us", "subject": "الغيابات"},
            },
        )

    _mock(handler)
    monkeypatch.setattr(
        wa,
        "get_settings",
        lambda: __import__("types").SimpleNamespace(
            openwa_api_base="http://x", openwa_api_key="k", openwa_session="s"
        ),
    )
    groups = wa.list_groups()
    assert {(g.id, g.name) for g in groups} == {
        ("120363405495104404@g.us", "مرضيات"),
        ("120363364341009448@g.us", "الغيابات"),
    }
