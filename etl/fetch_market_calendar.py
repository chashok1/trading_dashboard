"""Yearly read of the NYSE holiday and early-close list into ref_holiday / ref_early_close (user, 2026-12-24).

Add-only: nothing saved is changed or removed. A saved date the NYSE page does not list, or a page that cannot be read,
becomes a status-bar note (ref_settings.market_calendar_note). Run by hand: python -m etl.fetch_market_calendar
"""
from __future__ import annotations

import html
import logging
import re
import urllib.request
from datetime import date, time

from sqlalchemy import text

log = logging.getLogger(__name__)

URL = "https://www.nyse.com/markets/hours-calendars"
FETCHED_SETTING = "market_calendar_fetched"
NOTE_SETTING = "market_calendar_note"
_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October",
           "November", "December"]
_MONTH_RE = "|".join(_MONTHS)
_DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]


def _cell_date(cell: str, year: int):
    """"Friday, March 263" -> 2027-03-26. Footnote digits are glued to the day, so the weekday decides."""
    m = re.search(rf"({'|'.join(_DAYS)}), ({_MONTH_RE}) (\d{{1,3}})", cell)
    if not m:
        return None
    for n in (2, 1):
        try:
            d = date(year, _MONTHS.index(m[2]) + 1, int(m[3][:n]))
        except ValueError:
            continue
        if d.weekday() == _DAYS.index(m[1]):
            return d
    raise ValueError(f"weekday does not match the date: {cell!r} {year}")


def parse(page: str) -> tuple[dict, dict]:
    """({holiday date: name}, {early-close date: name}). Raises ValueError when the page does not look as expected."""
    def plain(s):
        return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", s)).replace("\xa0", " ")).strip()

    table = re.search(r"<table.*?</table>", page, re.S)
    if not table:
        raise ValueError("no holiday table on the page")
    rows = [[plain(c) for c in re.findall(r"<t[hd][^>]*>(.*?)</t[hd]>", r, re.S)]
            for r in re.findall(r"<tr.*?</tr>", table[0], re.S)]
    years = [int(m[0]) for c in rows[0][1:] if (m := re.match(r"20\d\d", c))]
    holidays = {}
    for row in rows[1:]:
        name = re.sub(r"\s*\d+$", "", row[0])
        for year, cell in zip(years, row[1:]):
            d = _cell_date(cell, year)
            if d:
                holidays[d] = name
    for year in years:
        n = sum(1 for d in holidays if d.year == year)
        if not 8 <= n <= 11:
            raise ValueError(f"{n} holidays read for {year}")
    early = {}
    for part in plain(page).split("close early at 1:00 p.m.")[1:]:
        part = part.split("NYSE American")[0]
        for m in re.finditer(rf"({_MONTH_RE}) (\d{{1,2}}), (20\d\d)", part):
            d = date(int(m[3]), _MONTHS.index(m[1]) + 1, int(m[2]))
            if d.year in years and d.weekday() < 5:
                early[d] = {7: "Day before Independence Day", 11: "Day after Thanksgiving",
                            12: "Christmas Eve"}.get(d.month, "Early close")
    if not years or not early or set(early) & set(holidays):
        raise ValueError("early closes did not read correctly")
    return holidays, early


def _save_setting(s, name: str, value: str) -> None:
    s.execute(text("DELETE FROM ref_settings WHERE setting_name = :n"), {"n": name})
    s.execute(text("INSERT INTO ref_settings (setting_name, setting_value) VALUES (:n, :v)"), {"n": name, "v": value})


def fetch_due(today: date) -> bool:
    """Not yet read successfully this calendar year."""
    from etl.db import session_scope
    with session_scope() as s:
        v = s.execute(text("SELECT setting_value FROM ref_settings WHERE setting_name = :n"),
                      {"n": FETCHED_SETTING}).scalar()
    return not v or str(v)[:4] < str(today.year)


def fetch_market_calendar(page: str | None = None) -> dict:
    from etl.db import session_scope
    from etl.market_date import _now_et
    try:
        if page is None:
            req = urllib.request.Request(URL, headers={"User-Agent": "Mozilla/5.0 (compatible; calendar-check)"})
            page = urllib.request.urlopen(req, timeout=30).read().decode("utf-8", "replace")
        holidays, early = parse(page)
    except Exception as e:
        log.warning("NYSE calendar read failed: %s", e)
        with session_scope() as s:
            _save_setting(s, NOTE_SETTING, "Could not read the NYSE holiday list; check the market calendar by hand.")
        return {"ok": False, "error": str(e)}
    added = {"holidays": 0, "early_closes": 0}
    with session_scope() as s:
        for d, name in sorted(holidays.items()):
            added["holidays"] += s.execute(text(
                "INSERT INTO ref_holiday (holiday_date, description) VALUES (:d, :n) ON CONFLICT (holiday_date) DO NOTHING"),
                {"d": d, "n": name}).rowcount
        for d, name in sorted(early.items()):
            added["early_closes"] += s.execute(text(
                "INSERT INTO ref_early_close (close_date, close_time, description) VALUES (:d, :t, :n) "
                "ON CONFLICT (close_date) DO NOTHING"), {"d": d, "t": time(13, 0), "n": name}).rowcount
        years = sorted({d.year for d in holidays})
        extra = []
        for table, col, listed in (("ref_holiday", "holiday_date", holidays), ("ref_early_close", "close_date", early)):
            rows = s.execute(text(f"SELECT {col} FROM {table} WHERE {col} BETWEEN :a AND :b"),
                             {"a": date(years[0], 1, 1), "b": date(years[-1], 12, 31)}).all()
            extra += [r[0] for r in rows if r[0] not in listed]
        note = ("Saved market dates not on the NYSE list: " + ", ".join(f"{d:%m/%d/%Y}" for d in sorted(extra))
                if extra else "")
        _save_setting(s, NOTE_SETTING, note)
        _save_setting(s, FETCHED_SETTING, _now_et().date().isoformat())
    return {"ok": True, "years": years, "added": added, "not_on_nyse_list": [d.isoformat() for d in extra]}


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    print(fetch_market_calendar())
