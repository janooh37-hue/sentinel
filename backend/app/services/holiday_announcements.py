"""Private-sector bulletins from Emirates News Agency (WAM).

The public monthly index survives outages longer than the live news feed's
48-hour window. WAM's website JSON supplies the Arabic counterpart. These are
links to announcements, not structured dates: a publication day, a conditional
Eid extension or a federal-only day must never turn into an attendance rule.
"""

from __future__ import annotations

import logging
from datetime import date, timedelta
from functools import lru_cache
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.parse import unquote

import httpx
from lxml import etree
from pydantic import AwareDatetime, BaseModel, Field, TypeAdapter, ValidationError

from app.config import get_settings
from app.core.clock import ORGANIZATION_TIMEZONE, organization_today
from app.schemas.workforce import HolidayAnnouncementRead
from app.services import uae_almanac

log = logging.getLogger(__name__)
_ORIGIN = "https://www.wam.ae"
_ARTICLE = f"{_ORIGIN}/en/article/"
_NS = "{http://www.sitemaps.org/schemas/sitemap/0.9}"
_NEWS = "{http://www.google.com/schemas/sitemap-news/0.9}"
_CACHE = TypeAdapter(list[HolidayAnnouncementRead])


class _Translation(BaseModel):
    extensionData: str | None = None
    route: str | None = None


class _Article(BaseModel):
    articleDate: AwareDatetime
    title: str = Field(min_length=1, max_length=500)
    body: str
    translationLanguages: list[_Translation] = Field(default_factory=list)


def _get(client: httpx.Client, path: str, limit: int, **params: str) -> bytes:
    with client.stream("GET", _ORIGIN + path, params=params) as response:
        response.raise_for_status()
        data = bytearray()
        for chunk in response.iter_bytes(chunk_size=65536):
            if len(data) + len(chunk) > limit:
                raise ValueError("WAM response too large")
            data.extend(chunk)
        return bytes(data)


def _candidates(content: bytes) -> set[str]:
    root = etree.fromstring(
        content, parser=etree.XMLParser(resolve_entities=False, no_network=True)
    )
    if root.tag != _NS + "urlset" or not root.findtext(f"{_NS}url/{_NEWS}news/{_NEWS}title"):
        raise ValueError("Unexpected WAM news index")
    slugs = set[str]()
    for item in root.iterfind(_NS + "url"):
        title = (item.findtext(f"{_NEWS}news/{_NEWS}title") or "").lower().replace("-", " ")
        if "holiday" not in title or not ("private sector" in title or "mohre" in title):
            continue
        loc = item.findtext(_NS + "loc") or ""
        if loc.startswith(_ARTICLE):
            slugs.add(unquote(loc[len(_ARTICLE) :]))
    if len(slugs) > 12:
        raise ValueError("Unexpected number of WAM holiday notices")
    return slugs


def _article(client: httpx.Client, slug: str) -> _Article:
    return _Article.model_validate_json(
        _get(client, "/api/app/articles/GetArticleBySlug", 128_000, slug=slug)
    )


def _notice(client: httpx.Client, slug: str) -> HolidayAnnouncementRead | None:
    article = _article(client, slug)
    text = article.body.lower().replace("-", " ")
    if "private sector" not in text or not (
        "mohre" in text or "ministry of human resources and emiratisation" in text
    ):
        return None
    ar = next((t.route for t in article.translationLanguages if t.extensionData == "ar"), None)
    return HolidayAnnouncementRead(
        published=article.articleDate.astimezone(ORGANIZATION_TIMEZONE).date(),
        slug=slug,
        title=article.title,
        slug_ar=ar,
        title_ar=_article(client, ar).title if ar else None,
    )


def _cache_path() -> Path:
    return get_settings().data_dir / "wam-holiday-notices.json"


@lru_cache(maxsize=1)
def _read(path: Path) -> list[HolidayAnnouncementRead]:
    try:
        return _CACHE.validate_json(path.read_bytes())
    except FileNotFoundError:
        return []
    except (OSError, ValidationError):
        log.warning("Cannot load cached WAM holiday notices", exc_info=True)
        return []


def _previous_month(day: date) -> date:
    return (day.replace(day=1) - timedelta(days=1)).replace(day=1)


def for_period(start: date, end: date) -> list[HolidayAnnouncementRead]:
    # Announcements are often published the month before the holiday.
    since = _previous_month(start) if (start.year, start.month) != (1, 1) else date.min
    return [notice for notice in _read(_cache_path()) if since <= notice.published <= end]


def refresh(client: httpx.Client, today: date) -> None:
    path = _cache_path()
    existing = _read(path)
    notices = {item.slug: item for item in existing}
    for month in (_previous_month(today), today):
        try:
            index = _get(
                client, f"/sitemap/news/en/{month.year}/{month.month}/english.xml", 5_000_000
            )
            candidates = _candidates(index)
        except (httpx.HTTPError, etree.XMLSyntaxError, ValueError):
            log.warning(
                "WAM holiday index unavailable for %s-%s", month.year, month.month, exc_info=True
            )
            continue
        for slug in candidates:
            try:
                notice = _notice(client, slug)
            except (httpx.HTTPError, ValueError):
                log.warning("WAM holiday article unavailable", exc_info=True)
                continue
            if notice is not None:
                notices[slug] = notice
    updated = sorted(notices.values(), key=lambda n: (n.published, n.slug), reverse=True)
    if updated != existing:
        with NamedTemporaryFile(dir=path.parent, delete=False) as stream:
            temp = Path(stream.name)
            stream.write(_CACHE.dump_json(updated))
        try:
            temp.replace(path)
            _read.cache_clear()
        finally:
            temp.unlink(missing_ok=True)


def refresh_scheduled() -> None:
    with httpx.Client(timeout=10) as client:
        uae_almanac.refresh(client)
        refresh(client, organization_today())
