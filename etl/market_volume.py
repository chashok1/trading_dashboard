"""2026-12-23, user: NYSE + Nasdaq share volume from Yahoo (^NYA / ^IXIC) for the Today panel's "Market volume" line.
Two small requests per run; the scheduler runs it about 8:00 AM, 4:30 PM and 8:05 PM ET on trading days. Display only.
Kept in cache_market_volume and overwritten on each run, because Yahoo's same-day figure can still change.
Not total market volume: OTC trading is not included."""
from __future__ import annotations

import datetime as dt
import json
import logging
import urllib.request
from zoneinfo import ZoneInfo

from sqlalchemy import text

from etl.market_date import is_past_close

log = logging.getLogger(__name__)

EXCHANGES = {"NYSE": "%5ENYA", "NASDAQ": "%5EIXIC"}
_URL = "https://query1.finance.yahoo.com/v8/finance/chart/{}?range=2y&interval=1d"
_ET = ZoneInfo("America/New_York")
_WINDOWS = (("prior", 1), ("m1", 21), ("m3", 63), ("y1", 252))


def _download(ticker: str) -> list:
    """[(date, volume)] for two years; days with no volume yet are left out."""
    req = urllib.request.Request(_URL.format(ticker), headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=25) as resp:
        r = json.load(resp)["chart"]["result"][0]
    return [(dt.datetime.fromtimestamp(t, _ET).date(), int(v))
            for t, v in zip(r["timestamp"], r["indicators"]["quote"][0]["volume"]) if v]


def fetch_market_volume() -> dict:
    from etl.db import session_scope
    now = dt.datetime.now(_ET)
    out = {}
    for name, ticker in EXCHANGES.items():
        try:
            rows = _download(ticker)
        except Exception as e:                       # the other exchange is still saved
            log.error("market volume %s failed: %s", name, e)
            out[name] = "error"
            continue
        if not is_past_close(now, 30):        # today's figure is only part of the day
            rows = [x for x in rows if x[0] < now.date()]
        with session_scope() as s:
            s.execute(text(
                "INSERT INTO cache_market_volume (trade_date, exchange, volume) VALUES (:d, :e, :v) "
                "ON CONFLICT (trade_date, exchange) DO UPDATE SET volume = EXCLUDED.volume, fetched_at = now()"),
                [{"d": d, "e": name, "v": v} for d, v in rows])
        out[name] = len(rows)
    return out


def summary(session, as_of_date) -> dict | None:
    """The newest day up to as_of_date that has both exchanges, against the prior day and the 1M / 3M / 1Y averages before it."""
    rows = session.execute(text(
        "SELECT trade_date, SUM(volume) FILTER (WHERE exchange = 'NYSE'), SUM(volume) FILTER (WHERE exchange = 'NASDAQ') "
        "FROM cache_market_volume WHERE trade_date <= :d GROUP BY trade_date HAVING COUNT(*) = 2 "
        "ORDER BY trade_date DESC LIMIT 253"), {"d": as_of_date}).all()
    if not rows:
        return None
    day, nyse, nasdaq = rows[0][0], float(rows[0][1]), float(rows[0][2])
    total = nyse + nasdaq
    before = [float(r[1]) + float(r[2]) for r in rows[1:]]
    chg = {}
    for key, n in _WINDOWS:
        w = before[:n]
        chg[key] = round((total / (sum(w) / len(w)) - 1) * 100, 1) if len(w) >= n * 0.95 else None
    return {"date": day.isoformat(), "total": total, "nyse": nyse, "nasdaq": nasdaq, "chg": chg}


if __name__ == "__main__":
    print(fetch_market_volume())
