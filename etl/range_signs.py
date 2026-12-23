"""The Action popup's Signs line (2026-12-24, user): for a stock with a bullish or bearish outlook, whether the risk range is making
higher lows / lower highs and whether price has just crossed the Trade or Trend line. A sign that goes against the outlook is a
warning. Display only -- never changes any call.
See docs/actionable_logic.md (Signs line)."""
from __future__ import annotations

from sqlalchemy import text

KEEP_DAYS = 5        # trading days a cross stays shown, today included
HISTORY_DAYS = 30    # how far back a higher-low / lower-high run is counted
_BEFORE = 3          # days on the other side before a cross counts (same rule as derive_actionable's stop signal)


def side_of(outlook):
    o = str(outlook or "").lower()
    return "bull" if "bull" in o else "bear" if "bear" in o else None


def small_move(price, hv):
    """A quarter of a normal day's move: the size below which a dip in the range, or a poke through a line, does not count."""
    return 0.25 * price * hv / (252 ** 0.5) if price and price > 0 and hv and hv > 0 else 0.0


def range_run(days, side, small=0.0):
    """days: newest first, (lrr, trr, source) or None. Higher lows ("bull"): how many days the bottom has been climbing from its low
    point, today above every earlier day in the count. One flat day or dip of up to `small` does not restart it; two in a row, or a
    bigger one, do. Lower highs ("bear") are the mirror on the top. Only numbers from the same source are compared."""
    i, sign = (0, 1) if side == "bull" else (1, -1)
    values = []
    for d in days:
        if not d or d[i] is None or d[2] != days[0][2]:
            break
        values.append(sign * d[i])
    best, paused = 0, False
    for n in range(1, len(values)):
        rise = values[n - 1] - values[n]
        if rise > 0:
            paused = False
        elif -rise <= small and not paused:
            paused = True
        else:
            break
        if rise > 0 and values[n] == min(values[:n + 1]) and values[0] > max(values[1:n + 1]):
            best = n
    return best


def line_sign(days, hv):
    """days: newest first, (price, line) or None. -> {"cross": "up"/"down"/None, "ago": days back, "now": "above"/"below"/None}.
    A cross: the 3 days before were all on one side, that day was on the other by more than a quarter of a normal day's move, and
    price has stayed there since. Only the last KEEP_DAYS days are looked at."""
    def at(k):
        if k >= len(days) or not days[k]:
            return None
        price, line = days[k]
        return None if price is None or not line else (price, line)

    def on(pair, side):
        return bool(pair) and (pair[0] > pair[1] if side == "above" else pair[0] < pair[1])

    today = at(0)
    if not today:
        return {"cross": None, "ago": None, "now": None}
    now = "above" if on(today, "above") else "below" if on(today, "below") else None
    for k in range(KEEP_DAYS):
        window = [at(j) for j in range(k, k + _BEFORE + 1)]
        if now is None or any(w is None for w in window):
            continue
        price, line = window[0]
        tol = small_move(price, hv)
        past = price > line + tol if now == "above" else price < line - tol
        other = "below" if now == "above" else "above"
        if past and all(on(w, other) for w in window[1:]) and all(on(at(j), now) for j in range(k)):
            return {"cross": "up" if now == "above" else "down", "ago": k, "now": now}
    return {"cross": None, "ago": None, "now": now}


def verdict(*directions):
    """One word for the signs that point somewhere: Bullish (all up), Bearish (all down), Mixed; None when there are none."""
    found = {d for d in directions if d}
    if not found:
        return None
    if len(found) > 1:
        return "Mixed"
    return "Bullish" if "up" in found else "Bearish"


def build(side, ranges, trade_days, trend_days, hv):
    """All lists newest first; see range_run and line_sign."""
    price = next((days[0][0] for days in (trade_days, trend_days) if days and days[0]), None)
    small = small_move(price, hv)
    low, high = range_run(ranges, "bull", small), range_run(ranges, "bear", small)     # higher lows, lower highs
    trade, trend = line_sign(trade_days, hv), line_sign(trend_days, hv)
    source = None
    if ranges and ranges[0]:
        source = "HE" if ranges[0][2] == "RR" else "TOS"
    found = ("up" if low else None, "down" if high else None, trade["cross"], trend["cross"])
    return {"side": side, "source": source,
            "low": {"days": low, "capped": low >= HISTORY_DAYS - 1}, "high": {"days": high, "capped": high >= HISTORY_DAYS - 1},
            "trade": trade, "trend": trend, "verdict": verdict(*found),
            "warning": ("down" if side == "bull" else "up") in found}


def _f(v):
    return float(v) if v is not None else None


def signs_for(session, as_of_date, rows):
    """rows: the Actionable grid's rows -> {tos_symbol: signs}. A neutral or missing outlook gets nothing."""
    want = {r["tos_symbol"]: (side_of(r.get("rr_outlook")), r) for r in rows if side_of(r.get("rr_outlook"))}
    if not want:
        return {}
    dates = list(session.execute(text(
        "SELECT DISTINCT as_of_date FROM drv_technicals WHERE as_of_date <= :d ORDER BY as_of_date DESC LIMIT :n"),
        {"d": as_of_date, "n": HISTORY_DAYS}).scalars())
    params = {"ds": dates, "s": list(want)}
    tech = {(d, sym): (_f(trade), _f(trend), _f(price)) for d, sym, trade, trend, price in session.execute(text(
        "SELECT as_of_date, tos_symbol, a_trade_value, a_trend_value, last_price FROM drv_technicals "
        "WHERE as_of_date = ANY(:ds) AND tos_symbol = ANY(:s)"), params)}
    ranges = {(d, sym): (_f(lrr), _f(trr), source) for d, sym, lrr, trr, source in session.execute(text(
        "SELECT as_of_date, tos_symbol, lrr, trr, source FROM drv_rr WHERE as_of_date = ANY(:ds) AND tos_symbol = ANY(:s)"),
        params)}
    out = {}
    for sym, (side, row) in want.items():
        t = [tech.get((d, sym)) for d in dates]
        # today's price is the live quote, as the grid shows it
        if t and t[0] and str(dates[0]) == str(as_of_date) and row.get("last_price") is not None:
            t[0] = (t[0][0], t[0][1], _f(row["last_price"]))
        out[sym] = build(side, [ranges.get((d, sym)) for d in dates],
                         [(x[2], x[0]) if x else None for x in t], [(x[2], x[1]) if x else None for x in t], _f(row.get("hv")))
    return out
