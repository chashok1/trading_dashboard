"""Locked morning record (2026-12-05, user: "save the gauges so we can evaluate later").

One row per trading day in hist_window_morning: what the "How careful" box and the Risk Dial showed once that day's market
report had arrived (before the close). Written once and never replaced; after the close only the day's results are added.
Docs: docs/market_window_logic.md.
"""
from __future__ import annotations

import json
import logging
from datetime import date, datetime
from typing import Optional
from zoneinfo import ZoneInfo

from sqlalchemy import text

from etl import market_window as mw
from etl.db import session_scope
from etl.market_date import close_time, is_past_close, is_trading_day

log = logging.getLogger(__name__)

_INSERT = text(
    "INSERT INTO hist_window_morning (snapshot_date, captured_at, data_date, score, level, gamma, gamma_throttle, flow, "
    "reading, jumpy, vix, vix_zone, vol_funds, risk_budget, risk_label, box, gauges) VALUES (:day, :at, :data, :score, "
    ":level, :gamma, :thr, :flow, :reading, :jumpy, :vix, :zone, :funds, :budget, :label, CAST(:box AS JSONB), "
    "CAST(:gauges AS JSONB)) ON CONFLICT (snapshot_date) DO NOTHING")


def capture_due(now_et: datetime) -> bool:
    """Only on a trading day and before its close: a later capture would no longer be what was seen going into it."""
    d = now_et.date()
    return is_trading_day(d) and now_et.time().replace(tzinfo=None) < close_time(d)


def _report(session, day: date):
    return session.execute(text(
        "SELECT gamma_throttle FROM hist_msr WHERE snapshot_date = :d AND gamma_throttle IS NOT NULL"), {"d": day}).first()


def snapshot_row(session, anchor: date, now_et: datetime, dial: dict) -> Optional[dict]:
    """The row to save for today, or None when the box is not yet describing today with today's report."""
    day = now_et.date()
    rep = _report(session, day)
    box = mw.card(session, anchor, today=day, now_et=now_et)
    if rep is None or box["date"] != day.isoformat() or box["report_date"] != day.isoformat():
        return None
    inp = mw.load_inputs(session, day)
    gauges = [{k: g.get(k) for k in ("key", "label", "fired", "weight", "value", "detail")}
              for part in ("fired", "amber", "quiet") for g in dial.get(part) or []]
    return {"day": day, "at": now_et.replace(tzinfo=None), "data": anchor, "score": box["score"], "level": box["level"],
            "gamma": box["gamma"], "thr": rep[0], "flow": box["flow"], "reading": box["reading"], "jumpy": box["jumpy"],
            "vix": inp["vix"], "zone": inp["vix_zone"], "funds": box["vol_funds"]["state"],
            "budget": dial.get("risk_budget"), "label": dial.get("risk_label"),
            "box": json.dumps(box, default=str), "gauges": json.dumps(gauges, default=str)}


def capture(now_et: datetime) -> bool:
    """Save today's row once, as soon as today's report is in. Recalculates the dial first so it reflects that report."""
    from etl.derive import get_anchor_date
    if not capture_due(now_et):
        return False
    day = now_et.date()
    with session_scope() as s:
        if s.execute(text("SELECT 1 FROM hist_window_morning WHERE snapshot_date = :d"), {"d": day}).first():
            return False
        anchor = get_anchor_date(s)
        if anchor is None or _report(s, day) is None:
            return False
    from api.routers.cockpit import get_risk_dial
    from etl.derive_market_stat import derive_market_stat
    with session_scope() as s:
        derive_market_stat(s, anchor)
    dial = get_risk_dial(date=anchor.isoformat())
    with session_scope() as s:
        row = snapshot_row(s, anchor, now_et, dial)
        if row is None:
            return False
        s.execute(_INSERT, row)
    log.info("morning record saved for %s: %s %s, dial %s %s", day, row["level"], row["score"], row["budget"], row["label"])
    return True


def fill_results(session, now_et: datetime) -> int:
    """Add what the day did to rows that lack it (today only from 30 minutes after the close). The morning columns are never touched."""
    today = now_et.date()
    last = today if is_past_close(now_et, 30) else date.fromordinal(today.toordinal() - 1)
    days = [r[0] for r in session.execute(text(
        "SELECT snapshot_date FROM hist_window_morning WHERE results_at IS NULL AND snapshot_date <= :d ORDER BY 1"),
        {"d": last})]
    n = 0
    for d in days:
        after = date.fromordinal(d.toordinal() + 1)
        spx, vix = mw._closes(session, "^SPX", after, 5), mw._closes(session, "^VIX", after, 5)
        if len(spx) < 2 or len(vix) < 2 or spx[-1][0] != d or vix[-1][0] != d:
            continue                                      # closes not loaded yet: try again later
        hl = session.execute(text(
            "SELECT high_price, low_price FROM hist_td WHERE tos_symbol = 'SPX' AND export_date = :d "
            "ORDER BY sequence DESC LIMIT 1"), {"d": d}).first()
        rng = (float(hl[0]) - float(hl[1])) / spx[-2][1] * 100 if hl and hl[0] is not None and hl[1] is not None else None
        session.execute(text(
            "UPDATE hist_window_morning SET spx_chg_pct = :c, spx_range_pct = :r, vix_close = :v, vix_chg_pct = :vc, "
            "results_at = :at WHERE snapshot_date = :d"),
            {"c": (spx[-1][1] / spx[-2][1] - 1) * 100, "r": rng, "v": vix[-1][1],
             "vc": (vix[-1][1] / vix[-2][1] - 1) * 100, "at": now_et.replace(tzinfo=None), "d": d})
        n += 1
    return n


def run(now_et: Optional[datetime] = None) -> str:
    """Scheduler entry point: cheap when there is nothing to do."""
    now_et = now_et or datetime.now(ZoneInfo("America/New_York"))
    saved = capture(now_et)
    with session_scope() as s:
        filled = fill_results(s, now_et)
    return ", ".join((["morning reading saved"] if saved else []) +
                     ([f"results added for {filled} day(s)"] if filled else []))
