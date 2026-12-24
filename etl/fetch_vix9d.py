"""
VIX9D daily-close feed — feeds the Risk Dial's short_vol_disc gauge
(etl/derive_risk_dial.py) with the CBOE 9-day (short-dated) implied
volatility index, VIX9D. Same yfinance-pull mechanics as
etl/fetch_quotes.py, but a dedicated single-symbol script rather than
piggybacking on ref_corr_asset -- that table also drives the Dollar
Correlation panel's UI, and VIX9D isn't a "correlation to USD" asset;
adding it there would leak it into that unrelated panel.

Writes to hist_quote_daily (source='yfinance', symbol='^VIX9D' -- the raw
yfinance ticker, same convention as the other yfinance-sourced symbols
already in that table, e.g. '^SPX', '^GSPC'). ON CONFLICT DO NOTHING
(convention 1 -- raw hist_* is append-only).

Usage:
    python -m etl.fetch_vix9d              # incremental: only new dates
    python -m etl.fetch_vix9d --full        # full history backfill
    python -m etl.fetch_vix9d --dry-run     # print rows, no DB write
"""
from __future__ import annotations

import argparse
import logging
from datetime import date

from sqlalchemy import text

from etl._logging import setup_logging
from etl.db import session_scope

setup_logging()
from etl.market_date import is_past_close

log = logging.getLogger("fetch_vix9d")

YF_SYMBOL = "^VIX9D"
# 2026-11-24: ^VIX3M (3-month implied vol) added for the VIX term-structure test (1M vs 3M). Same table, same mechanics.
YF_SYMBOLS = ["^VIX9D", "^VIX3M", "^VIX", "^IXIC", "^RUT", "^DJI", "^VXN", "^RVX", "^VXD"]


def _et_now():
    from datetime import datetime
    from zoneinfo import ZoneInfo
    return datetime.now(ZoneInfo("America/New_York"))


def _fetch_yfinance(full: bool, sym: str = YF_SYMBOL) -> list[dict]:
    """Download yfinance daily closes for VIX9D. Returns [{symbol, obs_date, close}]."""
    import yfinance as yf
    import pandas as pd

    period = "max" if full else "10d"
    ticker = yf.Ticker(sym)
    hist = ticker.history(period=period, auto_adjust=True)
    if hist is None or hist.empty:
        return []

    rows = []
    for dt, row in hist.iterrows():
        close_val = row.get("Close")
        if close_val is None or (hasattr(close_val, "__class__") and pd.isna(close_val)):
            continue
        try:
            obs_date = dt.date() if hasattr(dt, "date") else date.fromisoformat(str(dt)[:10])
            # 2026-11-24: today's Yahoo daily bar is a live mid-session price until the close. Saving it would freeze a wrong "close"
            # (loads never overwrite), so skip today's bar until 30 minutes after the close; the nightly run picks up the real close.
            if obs_date == _et_now().date() and not is_past_close(_et_now(), 30) and _et_now().weekday() < 5:
                continue
            rows.append({"symbol": sym, "obs_date": obs_date, "close": float(close_val)})
        except Exception:
            continue
    return rows


def _existing_dates(session, sym: str = YF_SYMBOL) -> set:
    result = session.execute(text("""
        SELECT obs_date FROM hist_quote_daily
        WHERE source = 'yfinance' AND symbol = :sym
    """), {"sym": sym}).all()
    return {r[0] for r in result}


def _insert_rows(session, rows: list[dict]) -> int:
    if not rows:
        return 0
    inserted = 0
    for r in rows:
        session.execute(text("""
            INSERT INTO hist_quote_daily (source, symbol, obs_date, close)
            VALUES ('yfinance', :sym, :d, :c)
            ON CONFLICT (source, symbol, obs_date) DO NOTHING
        """), {"sym": r["symbol"], "d": r["obs_date"], "c": r["close"]})
        inserted += 1
    session.commit()
    return inserted


def _fetch_one(sym: str, full: bool, dry_run: bool) -> dict:
    summary = {"rows_fetched": 0, "rows_inserted": 0, "error": None}
    try:
        rows = _fetch_yfinance(full, sym)
    except Exception as exc:
        log.error("fetch_vix9d: yfinance '%s' failed: %s", sym, exc)
        summary["error"] = str(exc)
        return summary

    summary["rows_fetched"] = len(rows)
    log.info("fetch_vix9d: '%s' -> %d rows from yfinance", sym, len(rows))

    if dry_run:
        log.info("fetch_vix9d: dry-run -> %d rows (not written)", len(rows))
        return summary

    if not full:
        with session_scope() as s:
            existing = _existing_dates(s, sym)
        rows = [r for r in rows if r["obs_date"] not in existing]

    if rows:
        with session_scope() as s:
            inserted = _insert_rows(s, rows)
        summary["rows_inserted"] = inserted
        log.info("fetch_vix9d: '%s' %d new rows inserted", sym, inserted)
    else:
        log.info("fetch_vix9d: '%s' no new rows (all already loaded)", sym)
    return summary


def fetch_vix9d(full: bool = False, dry_run: bool = False) -> dict:
    """Fetches every symbol in YF_SYMBOLS; returns {symbol: summary}."""
    return {sym: _fetch_one(sym, full, dry_run) for sym in YF_SYMBOLS}


# 2026-12-05 -- self-healing. The only fetch used to sit near the end of the 11 PM nightly chain, so a sleeping PC or a
# run that slipped past midnight left the closes days behind, and the Risk Dial kept its derive-time value.
KEY_SYMBOLS = ("^VIX9D", "^VIX", "^VIX3M")


def expected_close_date(now_et=None) -> date:
    """Newest trading day whose daily close should be saved by now (today only from 30 minutes after the close)."""
    from etl.market_date import is_past_close, is_trading_day, previous_trading_day
    now_et = now_et or _et_now()
    d = now_et.date()
    if is_trading_day(d) and is_past_close(now_et, 30):
        return d
    return previous_trading_day(d)          # strictly before d


def stale_symbols(session, now_et=None) -> list[str]:
    need = expected_close_date(now_et)
    out = []
    for sym in KEY_SYMBOLS:
        have = session.execute(text(
            "SELECT MAX(obs_date) FROM hist_quote_daily WHERE source = 'yfinance' AND symbol = :s"), {"s": sym}).scalar()
        if have is None or have < need:
            out.append(sym)
    return out


def refresh_vol_closes() -> dict:
    """Fetch, then recalculate the Risk Dial for the newest data date when new closes arrived."""
    result = fetch_vix9d()
    if sum(r["rows_inserted"] for r in result.values()):
        from etl.derive import get_anchor_date
        from etl.derive_market_stat import derive_market_stat
        from etl.market_window import derive_market_window
        with session_scope() as s:
            anchor = get_anchor_date(s)
        if anchor:
            with session_scope() as s:
                derive_market_stat(s, anchor)
            with session_scope() as s:
                derive_market_window(s, anchor)
            log.info("fetch_vix9d: new closes -> Risk Dial recalculated for %s", anchor)
    return result


def main() -> None:
    ap = argparse.ArgumentParser(description="VIX9D daily-close feed")
    ap.add_argument("--full", action="store_true", help="Backfill full history (default: incremental)")
    ap.add_argument("--dry-run", action="store_true", help="Parse rows but do not write to DB")
    args = ap.parse_args()
    result = fetch_vix9d(full=args.full, dry_run=args.dry_run)
    print(result)


if __name__ == "__main__":
    main()
