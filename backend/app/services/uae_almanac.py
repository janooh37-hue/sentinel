"""Planning dates only. SZGMC publishes date pairs, not leave entitlements."""

import logging
from collections.abc import Iterator
from datetime import date, timedelta
from pathlib import Path
from tempfile import NamedTemporaryFile

import httpx
from hijri_converter.convert import Gregorian, Hijri
from lxml import etree
from pydantic import TypeAdapter, ValidationError

from app.config import get_settings

log = logging.getLogger(__name__)
_URL = "https://hijri.szgmc.gov.ae/en/hijri-calendar/occasions"
_MONTHS = {
    "Muharram": 1,
    "Rabi al-Awwal": 3,
    "Rabi' al-Awwal": 3,
    "Ramadan": 9,
    "Shawwal": 10,
    "Dhu al-Hijjah": 12,
}
_ENGLISH = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
]
_CACHE = TypeAdapter(dict[str, date])
# Published pairs on pages 2-3 of SZGMC's 1448 almanac: 1 Ramadan,
# 6 Shawwal (15 March), 9 Dhu al-Hijjah (15 May). Keep an offline seed.
_SEED = {
    "1448-9": date(2027, 2, 8),
    "1448-10": date(2027, 3, 10),
    "1448-12": date(2027, 5, 7),
    # IAC Eastern astronomical projection, appendix 1, p. 15:
    # https://astronomycenter.net/pdf/2001_UHD.pdf. Prefer UAE pairs once published.
    "1449-1": date(2027, 6, 6),
    "1449-3": date(2027, 8, 4),
    "1449-9": date(2028, 1, 28),
    "1449-10": date(2028, 2, 27),
    "1449-12": date(2028, 4, 26),
    "1450-1": date(2028, 5, 25),
    "1450-3": date(2028, 7, 23),
    "1450-12": date(2029, 4, 15),
}


def _path() -> Path:
    return get_settings().data_dir / "uae-hijri-months.json"


def _read() -> dict[str, date]:
    try:
        return _CACHE.validate_json(_path().read_bytes())
    except FileNotFoundError:
        return {}
    except (OSError, ValidationError):
        log.warning("Cannot load UAE almanac cache", exc_info=True)
        return {}


def month_starts(year: int) -> Iterator[tuple[int, date]]:
    # Umm al-Qura is a fallback estimate, not the UAE moon-sighting decision.
    # The underlying table ends in November 2077. Include holidays straddling
    # January and the occasional second occurrence in one Gregorian year.
    if not 2027 <= year <= 2076:
        return
    published = _SEED | _read()
    first = Gregorian(year - 1, 12, 1).to_hijri().year
    last = Gregorian(year + 1, 1, 2).to_hijri().year
    for lunar in range(first, last + 1):
        for month in (1, 3, 9, 10, 12):
            start = published.get(f"{lunar}-{month}") or Hijri(lunar, month, 1).to_gregorian()
            if month == 9:
                shawwal = published.get(f"{lunar}-10") or Hijri(lunar, 10, 1).to_gregorian()
                if (shawwal - start).days != 30:
                    continue
            yield month, start


def _download(client: httpx.Client) -> dict[str, date]:
    starts: dict[str, date] = {}
    page = last = 1
    while page <= last:
        content = bytearray()
        with client.stream("GET", _URL, params={"page": page}) as response:
            response.raise_for_status()
            for chunk in response.iter_bytes(chunk_size=65536):
                if len(content) + len(chunk) > 2_000_000:
                    raise ValueError("Oversized UAE almanac page")
                content.extend(chunk)
        root = etree.HTML(bytes(content), parser=etree.HTMLParser(no_network=True))
        if root is None or not root.findall(".//*[@data-date-hijri]"):
            raise ValueError("Unexpected UAE almanac layout")
        for link in root.iterfind(".//a[@href]"):
            href = str(link.get("href"))
            if href.startswith("/en/hijri-calendar/occasions?page="):
                last = max(last, int(href.split("=")[-1]))
                if last > 24:
                    raise ValueError("Unexpected UAE almanac page count")
        for pair in root.iterfind(".//*[@data-date-hijri]"):
            day, *words, year = str(pair.get("data-date-hijri")).split()
            month = _MONTHS.get(" ".join(words))
            if month is None:
                continue
            d, m, y = str(pair.get("data-date-gregorian")).split()
            start = date(int(y), _ENGLISH.index(m) + 1, int(d)) - timedelta(days=int(day) - 1)
            ref = Hijri(int(year), month, 1).to_gregorian()
            key = f"{int(year)}-{month}"
            if (
                not 1 <= int(day) <= 30
                or abs((start - ref).days) > 2
                or starts.setdefault(key, start) != start
            ):
                raise ValueError("Inconsistent UAE almanac date pair")
        page += 1
    return starts


def refresh(client: httpx.Client) -> None:
    """Only replace the local file after a complete, consistent download."""
    try:
        updates = _download(client)
        previous = _read()
        merged = previous | updates
        if merged == previous:
            return
        path = _path()
        with NamedTemporaryFile(dir=path.parent, delete=False) as stream:
            temp = Path(stream.name)
            stream.write(_CACHE.dump_json(merged))
        try:
            temp.replace(path)
        finally:
            temp.unlink(missing_ok=True)
    except (httpx.HTTPError, etree.LxmlError, OSError, ValueError, OverflowError):
        log.warning("UAE almanac unavailable; keeping previous estimates", exc_info=True)
