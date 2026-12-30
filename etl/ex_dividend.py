"""Ex-dividend warning (display only, never changes the Final Call).

On the ex-dividend date a price drops by about the dividend; this is not a loss. Dates come from Yahoo once a
day for held and watched symbols (hist_ex_dividend). A date Yahoo has not published yet is estimated from the
symbol's own payment spacing. Logic: docs/ex_dividend_logic.md.

Manual run: python -m etl.ex_dividend
"""
from __future__ import annotations

import logging
import time
from datetime import date, timedelta
from statistics import median_low

from sqlalchemy import text

from etl.db import session_scope

log = logging.getLogger(__name__)

DAYS_BEFORE = 5      # calendar days ahead the warning starts
DAYS_AFTER = 5       # and how long it stays after the date
MIN_PCT = 0.5        # smaller dividends move the price too little to matter
_KEEP_DAYS = 800     # history saved per symbol (enough to read an annual payer's spacing)


def ex_div_note(history: list[tuple[date, float | None]], d: date, price: float | None) -> dict | None:
    """history = [(ex_date, amount or None)] for one symbol. Returns the warning for screen date d, or None."""
    past = sorted(history)
    if not past:
        return None
    hit = next(((x, a) for x, a in past if -DAYS_AFTER <= (x - d).days <= DAYS_BEFORE), None)
    estimated = False
    if hit:
        ex, amount = hit
        if amount is None:   # announced date without an amount yet: show the last one paid
            amount = next((a for x, a in reversed(past) if x < ex and a is not None), None)
    else:
        paid = [(x, a) for x, a in past if a is not None and x < d]
        if len(paid) < 2:
            return None
        dates = [x for x, _ in paid][-5:]
        gap = median_low([(b - a).days for a, b in zip(dates, dates[1:])])
        if gap < 20:
            return None
        ex, amount, estimated = dates[-1] + timedelta(days=gap), paid[-1][1], True
        if not -DAYS_AFTER <= (ex - d).days <= DAYS_BEFORE:
            return None
    pct = amount / price * 100 if amount and price else None
    if pct is not None and pct < MIN_PCT:
        return None
    days = (ex - d).days
    return {"ex_date": ex.isoformat(), "days": days, "amount": amount,
            "pct": round(pct, 1) if pct is not None else None, "estimated": estimated}


def notes_for(s, d: date, rows) -> dict:
    """{tos_symbol: note} for the held or watched rows of the Actionable screen."""
    wanted = {r["tos_symbol"]: r.get("last_price") for r in rows if r.get("held_qty") or r.get("watch_id")}
    if not wanted:
        return {}
    history: dict[str, list] = {}
    for sym, ex, amount in s.execute(text(
            "SELECT tos_symbol, ex_date, amount FROM hist_ex_dividend WHERE tos_symbol = ANY(:s)"),
            {"s": list(wanted)}):
        history.setdefault(sym, []).append((ex, float(amount) if amount is not None else None))
    live = s.execute(text("SELECT max(last_trade_date) FROM cache_yahoo_quote")).scalar()
    priced = live if live and 0 <= (live - d).days <= 4 else d
    out = {}
    for sym, h in history.items():
        price = wanted[sym]
        note = ex_div_note(h, d, float(price) if price is not None else None)
        if note:
            note["paid"] = not note["estimated"] and date.fromisoformat(note["ex_date"]) <= priced
            out[sym] = note
    return out


def _symbols() -> list[tuple[str, str]]:
    """Held (latest position snapshots) and actively watched symbols, with their Yahoo ticker."""
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT u.tos_symbol, COALESCE(r.y_ticker, u.tos_symbol)
            FROM (
                SELECT tos_symbol FROM hist_f
                 WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM hist_f) AND qty > 0
                UNION
                SELECT tos_symbol FROM hist_cs
                 WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM hist_cs) AND qty > 0
                UNION
                SELECT tos_symbol FROM ref_watch WHERE status = 'ACTIVE'
            ) u
            LEFT JOIN LATERAL (SELECT y_ticker FROM ref_rrt WHERE tos_ticker = u.tos_symbol
                               AND y_ticker IS NOT NULL LIMIT 1) r ON TRUE
            WHERE u.tos_symbol IS NOT NULL
        """)).fetchall()
    # futures, indices and option-style codes pay no dividend
    return [(a, b) for a, b in rows if b[0] not in "$/^" and not b.endswith(("=F", "=X", "-USD"))]


_SAVE = text("""
    INSERT INTO hist_ex_dividend (tos_symbol, ex_date, amount) VALUES (:sym, :ex, :amt)
    ON CONFLICT (tos_symbol, ex_date) DO UPDATE SET amount = EXCLUDED.amount
     WHERE hist_ex_dividend.amount IS NULL
""")


def fetch_ex_dividends(delay_sec: float = 0.5) -> dict:
    """Pull paid ex-dates (and the next announced one, when Yahoo has it) for held and watched symbols."""
    import yfinance as yf

    cutoff = date.today() - timedelta(days=_KEEP_DAYS)
    symbols = _symbols()
    saved = errors = 0
    for sym, y_ticker in symbols:
        found: dict[date, float | None] = {}
        try:
            ticker = yf.Ticker(y_ticker)
            for ts, amount in ticker.dividends.items():
                if ts.date() >= cutoff:
                    found[ts.date()] = float(amount)
        except Exception as exc:
            errors += 1
            log.warning("ex-dividend history failed for %s: %s", sym, exc)
            continue
        try:
            nxt = (ticker.calendar or {}).get("Ex-Dividend Date")
            if isinstance(nxt, date) and nxt >= date.today():
                found.setdefault(nxt, None)
        except Exception:
            pass   # most ETFs have no calendar at Yahoo
        if found:
            with session_scope() as s:
                for ex, amount in found.items():
                    saved += s.execute(_SAVE, {"sym": sym, "ex": ex, "amt": amount}).rowcount
        time.sleep(delay_sec)
    return {"symbols": len(symbols), "rows_saved": saved, "errors": errors}


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    print(fetch_ex_dividends())
