"""Stocks that look like they no longer trade (bought out, delisted, halted), 2026-12-28.

A buyout leaves the price frozen at the deal price, which the chart rules read as a tight range with a buy point.
Two tests, either one is enough:
  TOS   -- no volume in each of the last 3 TOSL export dates.
  Yahoo -- the last daily bar is older than the session the fetch was made in.
Stocks and ETFs only (indexes, futures and FX have no volume to begin with).
"""
from datetime import date
from zoneinfo import ZoneInfo

from sqlalchemy import text

from etl.market_date import is_trading_day, previous_trading_day

_ET = ZoneInfo("America/New_York")
_TOS_DAYS = 3


def expected_session(fetched_at) -> date:
    """The session a listed stock must have traded in by `fetched_at`: today from noon ET on, else the one before."""
    t = fetched_at.astimezone(_ET)
    if t.hour >= 12 and is_trading_day(t.date()):
        return t.date()
    return previous_trading_day(t.date())


def not_trading_notes(session, d: date) -> dict[str, str]:
    """{tos_symbol: why it looks like it is not trading} as of data date `d`."""
    kinds = dict(session.execute(text(
        "SELECT tos_symbol, quote_type FROM cache_yahoo_quote WHERE quote_type IN ('EQUITY', 'ETF')")).all())
    out: dict[str, str] = {}
    for sym, days in session.execute(text("""
        WITH days AS (SELECT DISTINCT export_date FROM hist_tl WHERE export_date <= :d ORDER BY 1 DESC LIMIT :n),
        t AS (SELECT DISTINCT ON (tos_symbol, export_date) tos_symbol, export_date, volume FROM hist_tl
              WHERE export_date IN (SELECT export_date FROM days) ORDER BY tos_symbol, export_date, sequence DESC)
        SELECT tos_symbol, COUNT(*) FROM t GROUP BY 1 HAVING COUNT(*) = :n AND MAX(COALESCE(volume, 0)) = 0
    """), {"d": d, "n": _TOS_DAYS}):
        if sym in kinds:
            out[sym] = f"No volume in the last {days} TOS loads"
    for sym, last, fetched in session.execute(text(
            "SELECT tos_symbol, last_trade_date, fetched_at FROM cache_yahoo_quote "
            "WHERE last_trade_date IS NOT NULL AND quote_type IN ('EQUITY', 'ETF')")):
        if last < expected_session(fetched):
            out[sym] = f"Yahoo shows no trade since {last.month}/{last.day}"
    return out
