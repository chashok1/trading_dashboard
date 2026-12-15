"""Provisional P/L for trades marked Done on the Actionable screen (2026-12-15, user).

During the day the positions files (CS / F) still show last night's holdings, so today's change counts every share you
have since sold as if it were still held, and misses shares you bought. The Done table (user_plan_done) has your
trades. For each one that the latest positions file does not show yet, this works out:

    SELL  shares x (sell price - live price)      -> change to today's gain (the sold shares stop moving at the sale)
    BUY   shares x (live price - buy price)       -> change to today's gain (the new shares start moving at the buy)
    SELL  shares x (sell price - average cost)    -> estimated realized gain
    holdings / cash change, and the unrealized gain / cost basis that move with them

Price = the fill price typed in the Done form, else the live price (then the gain change is 0).
Shares = the share count typed, else amount / price. A sell is never more than the shares the file shows.
Nothing is stored or written back: it is added on the fly while the live layer of /api/portfolio/summary is on,
and it ends by itself because a trade only counts for an account whose latest positions file is OLDER than the
trading day (the real file / transactions take over then).
"""
from __future__ import annotations

import logging
from collections import defaultdict

from sqlalchemy import text

log = logging.getLogger(__name__)


def compute(session, session_day, holidays, held, qmap) -> dict:
    """{account_tag: {gain, realized, hold, cash, unreal, cost, n}} for the Done trades of `session_day`.

    held = rows with account_tag, symbol, qty, snap (positions-file date), cost_total.
    qmap = {symbol: (live price, ...)}.
    """
    from etl.market_date import market_date_for
    try:
        rows = session.execute(text(
            "SELECT account_short, tos_symbol, side, amount_usd, price, shares, created_at FROM user_plan_done "
            "WHERE created_at >= CAST(:lo AS DATE) - 4 ORDER BY id"), {"lo": session_day}).all()
    except Exception as e:      # table / columns missing (run python -m db.init_db)
        log.warning("done_overlay: %s", e)
        session.rollback()
        return {}
    idx = {}
    for h in held:
        k = (h["account_tag"], h["symbol"])
        a = idx.setdefault(k, {"qty": 0.0, "cost": 0.0, "snap": h["snap"]})
        a["qty"] += float(h["qty"] or 0)
        a["cost"] += float(h["cost_total"] or 0)
    snap_by_tag = {}
    for h in held:
        snap_by_tag[h["account_tag"]] = min(snap_by_tag.get(h["account_tag"], h["snap"]), h["snap"])
    out: dict = defaultdict(lambda: {"gain": 0.0, "realized": 0.0, "hold": 0.0, "cash": 0.0, "unreal": 0.0, "cost": 0.0, "n": 0})
    used_qty: dict = defaultdict(float)       # shares already taken off by an earlier Done on the same stock / account
    for acct, sym, side, amount, price, shares, at in rows:
        if market_date_for(at, holidays) != session_day:
            continue
        snap = snap_by_tag.get(acct)
        if snap is None or snap >= session_day:      # the account's positions file already covers today: the real numbers win
            continue
        q = qmap.get(sym)
        live = float(q[0]) if q and q[0] else None
        px = float(price) if price else live
        if not px:
            continue
        live = live or px
        sh = float(shares) if shares else float(amount or 0) / px
        if sh <= 0:
            continue
        pos = idx.get((acct, sym), {"qty": 0.0, "cost": 0.0})
        avg = (pos["cost"] / pos["qty"]) if pos["qty"] else None
        o = out[acct]
        if str(side).upper() == "SELL":
            sh = min(sh, max(0.0, pos["qty"] - used_qty[(acct, sym)])) if pos["qty"] else sh
            used_qty[(acct, sym)] += sh
            o["gain"] += (px - live) * sh
            o["realized"] += (px - avg) * sh if avg is not None else 0.0
            o["hold"] -= sh * live
            o["cash"] += sh * px
            o["unreal"] -= (live - avg) * sh if avg is not None else 0.0
            o["cost"] -= (avg * sh) if avg is not None else 0.0
        else:
            o["gain"] += (live - px) * sh
            o["hold"] += sh * live
            o["cash"] -= sh * px
            o["unreal"] += (live - px) * sh
            o["cost"] += sh * px
        o["n"] += 1
    return dict(out)
