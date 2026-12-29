"""What-if for the Actionable "Below Trend" sections (2026-12-29, user): for a stock at or above its Trade line but
below its Trend line, what would Technical say if it were above the Trend line? Same classifier as the real call
(etl/technical_rules.py). Display only: nothing is stored and no call changes. See docs/actionable_logic.md."""
from __future__ import annotations

from datetime import date

import pandas as pd
from sqlalchemy import text

from etl.technical_rules import LRR_ZONE, classify

_BUY = {8: "BMN", 9: "BS", 10: "BM"}

_SQL = """
SELECT r.tos_symbol AS s, r.trend_trade_rule AS qe, r.bb_rng_strk_rule AS qj, r.bounce_exempt AS bx,
       r.zone_recent, r.fell_below_trade AS fell3, COALESCE(r.lrr_idx_eff, a.lrr_idx) AS eff,
       a.perf1d_sd_rule AS p1, q.last_price AS px, q.high_price AS hi, q.low_price AS lo, rr.lrr, rr.trr,
       r.trr_5d_ago AS trr5, r.min_trade5_prev AS min5
FROM drv_tn_td_bb_rr r
JOIN drv_quote q ON q.as_of_date = r.as_of_date AND q.tos_symbol = r.tos_symbol
LEFT JOIN drv_rr rr ON rr.as_of_date = r.as_of_date AND rr.tos_symbol = r.tos_symbol
LEFT JOIN drv_cat_atomic_input a ON a.as_of_date = r.as_of_date AND a.tos_symbol = r.tos_symbol
JOIN LATERAL (SELECT a_trade_value, a_trend_value FROM hist_td
              WHERE tos_symbol = r.tos_symbol AND snapshot_date <= r.as_of_date
              ORDER BY snapshot_date DESC, sequence DESC LIMIT 1) ln ON TRUE
WHERE r.as_of_date = :d AND q.last_price >= ln.a_trade_value AND q.last_price < ln.a_trend_value
"""


def what_if_buys(df: pd.DataFrame, lrr_zone: float = LRR_ZONE) -> dict:
    """symbol -> 'BM' / 'BS' / 'BMN' for the rows Technical would buy if they were above the Trend line."""
    if df.empty:
        return {}
    f = df.copy()
    for c in ("qe", "qj", "eff", "p1", "px", "hi", "lo", "lrr", "trr", "min5", "trr5"):
        f[c] = pd.to_numeric(f[c], errors="coerce")
    for c in ("bx", "zone_recent", "fell3"):
        f[c] = f[c].fillna(False).astype(bool)
    f["up"] = f["p1"] > 0
    f["below5"] = f["px"] < f["min5"]
    f["trr_up5"] = f["trr"] >= 1.02 * f["trr5"]
    f["brk"] = f["eff"] == -1
    f["qe"] = 3                 # pretend: above both lines
    f["above_both"] = True
    codes = classify(f, lrr_zone=lrr_zone)["code"]
    return {s: _BUY[int(c)] for s, c in zip(f["s"], codes) if pd.notna(c) and int(c) in _BUY}


def no_trend_calls(session, as_of_date: date) -> dict:
    zone = LRR_ZONE
    row = session.execute(text(
        "SELECT setting_value FROM ref_settings WHERE setting_name = 'range_lrr_zone_pct'")).first()
    if row and row[0] is not None and 0 < float(row[0]) < 1:
        zone = float(row[0])
    rows = session.execute(text(_SQL), {"d": as_of_date}).mappings().all()
    return what_if_buys(pd.DataFrame([dict(x) for x in rows]), zone)
