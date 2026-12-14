from datetime import date
from xml.sax.saxutils import escape

import httpx
import pytest

from app.services import holiday_announcements as wam
from app.services.office_holidays import office_holiday_name

NOW = date(2026, 12, 14)
SLUG = "c38h3xn-december-2026-declared-official-holiday-for"
ARABIC = "c38gw8u-ديسمبر-عطلة-القطاع-الخاص"
TITLE = "2 & 3 December 2026 declared as official holiday for private sector"
TITLE_AR = "2 و3 ديسمبر عطلة القطاع الخاص بمناسبة عيد الاتحاد"


def index(items):
    urls = "".join(
        f"<url><loc>{escape(loc)}</loc><news:news><news:title>{escape(title)}</news:title></news:news></url>"
        for loc, title in items
    )
    return f'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">{urls}</urlset>'.encode()


@pytest.fixture(autouse=True)
def isolated_cache(monkeypatch, tmp_path):
    monkeypatch.setattr(wam, "_cache_path", lambda: tmp_path / "news.json")


def serve(request):
    assert request.url.host == "www.wam.ae"
    assert request.method == "GET"
    if request.url.path.endswith("/12/english.xml"):
        return httpx.Response(
            200,
            content=index(
                [
                    (
                        "https://www.wam.ae/en/article/x1-dubai",
                        "Dubai Government announces holiday",
                    ),
                    ("https://other.invalid/en/article/x2-notice", TITLE),
                    (
                        "https://www.wam.ae/en/article/x3-unrelated",
                        "Private sector holiday sales up",
                    ),
                ]
            ),
        )
    if request.url.path.endswith("/11/english.xml"):
        return httpx.Response(
            200, content=index([("https://www.wam.ae/en/article/" + SLUG, TITLE)])
        )
    assert request.url.path == "/api/app/articles/GetArticleBySlug"
    slug = request.url.params["slug"]
    assert slug in (ARABIC, SLUG, "x3-unrelated")
    return httpx.Response(
        200,
        json={
            "articleDate": "2026-11-12T22:30:00+00:00",
            "title": TITLE_AR if slug == ARABIC else TITLE,
            "body": "Travel tips"
            if slug == "x3-unrelated"
            else "<p>MoHRE announces private sector holiday.</p>",
            "translationLanguages": [{"extensionData": "ar", "route": ARABIC}],
        },
    )


def test_archive_recovers_missed_publication_in_both_languages_without_changing_verdicts(
    db_session,
):
    with httpx.Client(transport=httpx.MockTransport(serve)) as client:
        wam.refresh(client, NOW)
        wam.refresh(client, NOW)
    wam._read.cache_clear()
    [notice] = wam.for_period(date(2026, 12, 1), date(2026, 12, 31))
    assert (notice.published, notice.slug, notice.title) == (date(2026, 11, 13), SLUG, TITLE)
    assert (notice.slug_ar, notice.title_ar) == (ARABIC, TITLE_AR)
    assert office_holiday_name(db_session, notice.published, "office_day", "office") is None
    assert office_holiday_name(db_session, date(2026, 12, 4), "office_day", "office") is None
    assert wam.for_period(date(2027, 1, 1), date(2027, 1, 31)) == []


@pytest.mark.parametrize(
    "body",
    [None, b"<bad", b"<html/>", b"not json", b"x" * 5_000_001],
    ids=["outage", "syntax", "html", "text", "oversize"],
)
def test_outage_or_changed_contract_does_not_erase_prior_announcements(body):
    with httpx.Client(transport=httpx.MockTransport(serve)) as client:
        wam.refresh(client, NOW)

    def failure(request):
        if body is None:
            raise httpx.ConnectTimeout("no network")
        if body == b"not json" and request.url.path.endswith(".xml"):
            return serve(request)
        return httpx.Response(200, content=body)

    with httpx.Client(transport=httpx.MockTransport(failure)) as client:
        wam.refresh(client, NOW)
    wam._read.cache_clear()
    assert [item.slug for item in wam.for_period(NOW, NOW)] == [SLUG]


def test_corrupt_cache_does_not_block_calendar():
    wam._cache_path().write_bytes(b"{")
    assert wam.for_period(NOW, NOW) == []
    with httpx.Client(transport=httpx.MockTransport(serve)) as client:
        wam.refresh(client, NOW)
    assert [n.title for n in wam.for_period(NOW, NOW)] == [TITLE]
