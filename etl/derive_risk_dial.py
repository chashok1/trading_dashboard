"""
etl/derive_risk_dial.py — TASK_133 Phase 3.5: the Risk Dial.

Turns market context into a single 0-100 "how much size should I use today"
number. Called by etl/derive_market_stat.py (which has already computed
vrp/breadth/participation for the same as_of_date and passes them in via
`extra_ctx`) — this module does NOT write to the DB itself; it returns
(gauges_fired: list[dict], summary: dict) for the caller to persist into
drv_market_stat.gauges_fired / risk_budget / risk_label.

Each Gauge is a (key, predicate) pair. predicate(ctx) -> bool | None:
    True  -> fired (risk-off condition present)
    False -> quiet (evaluated, did not fire)
    None  -> cannot evaluate (data missing) -- excluded from BOTH the
             numerator and denominator of risk_budget, never counted as
             passing (spec: "a None gauge is excluded ... never counted as
             passing").

risk_budget = round(100 * (1 - fired_weight / evaluable_weight))
  80-100 CLEAR | 55-79 CAUTION | 30-54 DEFENSIVE | 0-29 NOT INVESTABLE

Weights/active-flags come from ref_risk_gauge (a tuning surface); the
predicate logic itself lives here, per the table's own comment.
"""
from __future__ import annotations

import logging
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo
from typing import Callable, Optional

from sqlalchemy import text
from sqlalchemy.orm import Session

from etl.market_date import is_trading_day

from api._helpers import rr_pos
from etl.market_date import is_trading_day, market_calendar, previous_trading_day
from etl.market_window import DEEP_GAMMA, deep_negative, vol_fund_state

log = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Thresholds not covered by ref_vol_threshold / ref_level_watch (spec Phase
# 3.5 table). These are gauge PREDICATE logic, not tuning knobs -- per
# ref_risk_gauge's own header comment, weight/active live in the DB table,
# the condition itself lives here.
# ---------------------------------------------------------------------------
CREDIT_WIDEN_BP = 25.0     # BAMLH0A0HYM2 widened >= this over CREDIT_WIDEN_DAYS
CREDIT_WIDEN_DAYS = 10
# 2026-10-17, user-directed: a slower, one-month leg for the same gauge. The 10-day leg missed a +53bp/20d widening that
# had flattened out over the last 10 days (backtest since Oct 2024: 40bp/20d fires on 8% of days in 9 episodes, the 25bp/10d
# leg on 8% in 15 episodes -- no noisier, fewer flip-flops).
CREDIT_WIDEN_BP_1M = 40.0
CREDIT_WIDEN_DAYS_1M = 20
CURVE_INVERT_BP = 15.0     # T10Y2Y fell >= this over CURVE_INVERT_DAYS
CURVE_INVERT_DAYS = 5
# 2026-08-14 -- IG (BAMLC0A0CM) runs far tighter/less volatile than HY --
# checked live history: 0.78-0.81% over the trailing 2 weeks (1-3bp of
# day-to-day noise). 25bp (HY's own threshold) would be an oversized bar
# for IG -- a move that big would nearly double the current spread. 10bp
# over the same CREDIT_WIDEN_DAYS window is scaled to IG's actual
# volatility instead of reusing HY's number as-is.
IG_WIDEN_BP = 10.0
# 2026-10-17, user-directed: BBB (BAMLC0A4CBBB) -- the weakest investment-grade tier, so the first place credit stress shows
# up beyond high yield. The IG gauge above fired on only 2% of days since Oct 2023 (too slow to warn); BBB >= 15bp over 20
# trading days fires on 4% of days in 7 episodes (backtest since Oct 2023) and was quiet (+10bp) when this was added.
BBB_WIDEN_BP = 15.0
BBB_WIDEN_DAYS = 20

# 2026-09-24, user-directed: "Generally Quad 2 is good for risk assets but
# there is a caveat. if inflation/energy/rates all going up too much too
# fast, it is not good for risk assets." -- Quad 2 (growth accelerating,
# inflation decelerating) is the historically bullish-for-risk-assets
# regime, but that playbook assumes inflation is COOLING; if inflation
# expectations, energy, and rates are all running hot together even inside
# a nominal Quad 2 read, that's the classic setup that forces the Fed
# hawkish and drags risk assets down anyway (stagflation-adjacent, not the
# "goldilocks" Quad 2 the playbook expects).
#
# 2026-09-24 follow-up, user-directed: "you are only checking today's
# values. instead can we [use] the tags BULLISH?" -- first cut used a
# 10-trading-day %-change threshold per leg; replaced with each source's
# own categorical trend tag instead (same spirit as the Gold cross-asset
# rule's outlook veto, etl/derive_cross_asset_rules.py), for consistency
# and because a 2-point delta is noisy in a way a trend tag isn't:
#   - Rates: TNX:CGI (10Y) AND TYX:CGI (30Y) outlook == BULLISH
#   - Energy: /CL (WTI) outlook == BULLISH
#   - Inflation: Hedgeye's own Monthly Inflation Nowcast (HE_CPI_NOWCAST,
#     see etl/hedgeye/parsers.py::parse_inflation_nowcast) trending up --
#     latest reading > the one before it. Not the email's own stated
#     "accelerating"/"decelerating" word -- that parser deliberately
#     doesn't extract it anymore (the surrounding sentence changed at
#     least 3 times in 2.5 months of live samples checked 2026-09-24;
#     the plain "+3.34% y/y" number was the only stable token). Computing
#     the trend ourselves from 2 consecutive readings is the outlook-tag
#     equivalent for a series that has no BULLISH/BEARISH tag of its own.


def _normalize_tnx(last: Optional[float]) -> Optional[float]:
    """TNX:CGI's drv_quote is inconsistently scaled day to day (TL/TD source:
    x10 index-level ~45-47; 'Y' source: plain percent ~4.5-4.7 -- see
    api/_helpers.py::rr_pos docstring / DEV_HANDOFF.md for the live-DB
    evidence). ref_level_watch's TNX:CGI rows are seeded on the x10 scale
    (predominant scale) so this normalizes any percent-scale reading up
    before comparing against them."""
    if last is None:
        return None
    last = float(last)
    return last * 10 if last < 15 else last


def _dominant_quad(session: Session, as_of_date: date) -> Optional[int]:
    """The dashboard's own "which quad are we in" number (1-4) -- same
    60-day sliding-window blend api/routers/dash.py::_compute_quad_window
    computes for the Regime Band's "Win (Q1)" label (GET /api/quad-window).
    Trimmed to just the dominant-quad int (no months_out/quarter legs, this
    module doesn't need them) so etl doesn't import from api (that would
    invert the usual api-depends-on-etl direction) -- reuses the same pure
    helpers (etl.derive_macro) dash.py's own version calls, so this can
    never disagree with what the Regime Band shows. Feeds _g_quad2_overheat
    below."""
    from etl.derive_macro import window_weights, build_effective_distribution

    h, decay_hl = 60, 0.0
    rows = session.execute(text(
        "SELECT setting_name, setting_value FROM ref_settings"
        " WHERE setting_name IN ('quad_lookahead_days','quad_lookahead_decay_hl')"
    )).fetchall()
    cfg = {r[0]: r[1] for r in rows}
    try: h = int(cfg.get('quad_lookahead_days', h))
    except (TypeError, ValueError): pass
    try: decay_hl = float(cfg.get('quad_lookahead_decay_hl', decay_hl))
    except (TypeError, ValueError): pass

    all_monthly = session.execute(text(
        "SELECT year, period_num, quad1_pct, quad2_pct, quad3_pct, quad4_pct"
        " FROM ref_quad_periods WHERE period_type='monthly'"
        " AND (quad1_pct IS NOT NULL OR quad2_pct IS NOT NULL"
        "   OR quad3_pct IS NOT NULL OR quad4_pct IS NOT NULL)"
    )).mappings().all()
    if not all_monthly:
        return None

    def _frac(p):
        v = [p["quad1_pct"], p["quad2_pct"], p["quad3_pct"], p["quad4_pct"]]
        total = sum(float(x or 0) for x in v) or 1.0
        return [float(x or 0) / total for x in v]

    pcts_by_month = {(p["year"], p["period_num"]): _frac(p) for p in all_monthly}
    weighted, _coverage = window_weights(as_of_date, list(pcts_by_month.keys()), h, decay_hl)
    eff_frac = build_effective_distribution(weighted, pcts_by_month)
    if not any(eff_frac):
        return None
    return max(range(4), key=lambda i: eff_frac[i]) + 1


# ---------------------------------------------------------------------------
# Context builder — one round-trip per source table, reused across gauges.
# ---------------------------------------------------------------------------

_RR_SYMS = ["SPX", "HYG", "TNX:CGI", "TYX:CGI", "DGS2:FRED", "$DXY", "/CL"]
_QUOTE_SYMS = ["SPX", "HYG", "TNX:CGI", "TYX:CGI", "DGS2:FRED", "$DXY", "/CL", "VIX", "MOVE:GIF",
               "GVZ:CGI", "OVX:CGI", "/6J", "VXN:CGI", "RVX"]


# 2026-11-09, user-directed: "Markets at records" -- live price per ref_record_level market (BTC-USD, not BTC: that is a trust).
_RECORD_QUOTE_SYM = {
    "spx": "SPX", "rut": "RUT", "dji": "$DJI", "vix": "VIX", "move": "MOVE:GIF", "dxy": "$DXY",
    "gold": "/GC", "silver": "/SI", "btc": "BTC-USD", "wti": "/CL", "us10y": "TNX:CGI", "us30y": "TYX:CGI",
}
_RECORD_MACRO = {"us2y": "DGS2", "us3m": "DGS3MO"}


def _load_records(session: Session, as_of_date: date, is_latest: bool) -> list:
    """ref_record_level rows that have a live price. On the newest date a price beyond its stored record moves the record
    (high always; low only where use_low). Older re-derives read the records as they stand."""
    rows = session.execute(text(
        "SELECT market_key, label, high_value, high_date, low_value, low_date, near_pct, use_low "
        "FROM ref_record_level")).mappings().all()
    if not rows:
        return []
    q = {r[0]: float(r[1]) for r in session.execute(text(
        "SELECT tos_symbol, last_price FROM drv_quote WHERE as_of_date = :d AND tos_symbol = ANY(:s) "
        "AND last_price IS NOT NULL"), {"d": as_of_date, "s": list(_RECORD_QUOTE_SYM.values())}).all()}
    out = []
    for r in rows:
        k = r["market_key"]
        px = q.get(_RECORD_QUOTE_SYM.get(k))
        if px is None and k in _RECORD_MACRO:
            row = session.execute(text(
                "SELECT value FROM hist_macro WHERE series_id = :s AND obs_date <= :d AND value IS NOT NULL "
                "ORDER BY obs_date DESC LIMIT 1"), {"s": _RECORD_MACRO[k], "d": as_of_date}).first()
            px = float(row[0]) if row else None
        if px is None:
            continue
        if k in ("us10y", "us30y") and px >= 15:  # quote is sometimes the x10 index scale
            px /= 10.0
        rec = {"key": k, "label": r["label"], "price": px,
               "high": float(r["high_value"]) if r["high_value"] is not None else None, "high_date": r["high_date"],
               "low": float(r["low_value"]) if r["low_value"] is not None else None, "low_date": r["low_date"],
               "near_pct": float(r["near_pct"]), "use_low": bool(r["use_low"])}
        if is_latest and rec["high"] is not None and px > rec["high"]:
            session.execute(text("UPDATE ref_record_level SET high_value = :v, high_date = :d, updated_at = now() "
                                 "WHERE market_key = :k"), {"v": px, "d": as_of_date, "k": k})
            rec["high"], rec["high_date"] = px, as_of_date
        if is_latest and rec["use_low"] and rec["low"] is not None and px < rec["low"]:
            session.execute(text("UPDATE ref_record_level SET low_value = :v, low_date = :d, updated_at = now() "
                                 "WHERE market_key = :k"), {"v": px, "d": as_of_date, "k": k})
            rec["low"], rec["low_date"] = px, as_of_date
        out.append(rec)
    return out


def build_context(session: Session, as_of_date: date, extra: dict) -> dict:
    """extra: {'vrp': float|None, 'pct_above_sma50': float|None,
    'pct_above_sma50_5d_chg': float|None} -- computed by derive_market_stat.py
    in the same run, passed straight through."""
    rr_rows = session.execute(text(
        "SELECT tos_symbol, lrr, trr, outlook FROM drv_rr "
        "WHERE as_of_date = :d AND tos_symbol = ANY(:syms)"
    ), {"d": as_of_date, "syms": _RR_SYMS}).mappings().all()
    rr_map = {r["tos_symbol"]: {"lrr": float(r["lrr"]) if r["lrr"] is not None else None,
                                 "trr": float(r["trr"]) if r["trr"] is not None else None,
                                 "outlook": r["outlook"]} for r in rr_rows}

    q_rows = session.execute(text(
        "SELECT tos_symbol, last_price, pct_change FROM drv_quote "
        "WHERE as_of_date = :d AND tos_symbol = ANY(:syms)"
    ), {"d": as_of_date, "syms": _QUOTE_SYMS}).mappings().all()
    quote_map = {r["tos_symbol"]: float(r["last_price"])
                 for r in q_rows if r["last_price"] is not None}
    # 2026-08-14 -- day's own %change per symbol, feeds _g_vix_spx_divergence
    # below (needs VIX's/SPX's OWN daily move, not just their level).
    quote_chg_map = {r["tos_symbol"]: float(r["pct_change"])
                      for r in q_rows if r["pct_change"] is not None}

    # 2026-10-22 -- VIX's last 4 closes (newest first; the newest may be intraday) for the 3-session jump in _g_vix_jump, and the
    # two jump thresholds (ref_settings, % -- tunable).
    # 2026-11-06 -- from hist_td (one close per export day, newest sequence) NOT drv_quote: drv_quote repeats the prior day on many days
    # and its dates are offset, so the last two rows could be the same price (showed "-0.0% on the day" while VIX was -9%).
    vix_closes = [float(r[0]) for r in session.execute(text(
        "SELECT last_price FROM (SELECT DISTINCT ON (export_date) export_date, last_price FROM hist_td "
        "WHERE tos_symbol = 'VIX' AND export_date <= :d AND last_price IS NOT NULL "
        "AND EXTRACT(DOW FROM export_date) BETWEEN 1 AND 5 ORDER BY export_date, sequence DESC) t "
        "ORDER BY export_date DESC LIMIT 4"), {"d": as_of_date}).all()]
    vix_jump_th = {}
    for nm, dflt in (("rd_vix_jump_1d_pct", 9.0), ("rd_vix_jump_3d_pct", 20.0)):
        v = session.execute(text("SELECT setting_value FROM ref_settings WHERE setting_name = :n"), {"n": nm}).scalar()
        try:
            vix_jump_th[nm] = float(v) if v is not None else dflt
        except (TypeError, ValueError):
            vix_jump_th[nm] = dflt

    # 2026-11-05 -- hedge-cycle gauges (event_hedging / hedge_removal_rally / rally_fuel_spent): VIX + SPX closes side by side (newest
    # first), the last 6 VIX9D closes, whether a major scheduled event is near, and the tunable settings (ref_settings rd_hedge_*).
    # 2026-11-30 -- from hist_td like vix_closes, NOT drv_quote: its dates are offset, so the day's move came out wrong.
    day_close = ("(SELECT DISTINCT ON (export_date) export_date, last_price FROM hist_td WHERE tos_symbol = '{}' "
                 "AND export_date <= :d AND last_price IS NOT NULL ORDER BY export_date, sequence DESC)")
    hedge_hist = [{"vix": float(r[0]), "spx": float(r[1])} for r in session.execute(text(
        f"SELECT v.last_price, s.last_price FROM {day_close.format('VIX')} v "
        f"JOIN {day_close.format('SPX')} s USING (export_date) "
        "WHERE EXTRACT(DOW FROM export_date) BETWEEN 1 AND 5 ORDER BY export_date DESC LIMIT 9"), {"d": as_of_date}).all()]
    vix9d_rows = session.execute(text(
        "SELECT close, obs_date FROM hist_quote_daily WHERE source = 'yfinance' AND symbol = '^VIX9D' AND obs_date <= :d "
        "AND close IS NOT NULL ORDER BY obs_date DESC LIMIT 6"), {"d": as_of_date}).all()
    vix9d_hist = [float(r[0]) for r in vix9d_rows]
    # 2026-11-30 -- VIX close of the SAME day as the newest VIX9D (it arrives later than VIX), so event_hedging compares like with like.
    vix9d_date = vix9d_rows[0][1] if vix9d_rows else None
    def _vix_close(day):
        v = session.execute(text(
            "SELECT last_price FROM hist_td WHERE tos_symbol = 'VIX' AND export_date = :d AND last_price IS NOT NULL "
            "ORDER BY sequence DESC LIMIT 1"), {"d": day}).scalar() if day else None
        return None if v is None else float(v)

    vix9d_day_vix = _vix_close(vix9d_date)
    # 2026-11-30 -- short_vol_spike gauge: the reading before the newest one, VIX on that day, the level, and how old is too old.
    vix9d_prev_date = vix9d_rows[1][1] if len(vix9d_rows) > 1 else None
    vix9d_prev_vix = _vix_close(vix9d_prev_date)
    spike_level = session.execute(text(
        "SELECT setting_value FROM ref_settings WHERE setting_name = 'rd_spike_9d_level'")).scalar()
    try:
        spike_level = float(spike_level)
    except (TypeError, ValueError):
        spike_level = 20.0
    vix9d_oldest_ok = previous_trading_day(as_of_date)
    hedge_th = {}
    for nm, dflt in (("rd_hedge_event_days", 5.0), ("rd_hedge_9d_rise_pct", 40.0), ("rd_hedge_event_rise_pct", 10.0), ("rd_hedge_vix_drop_pct", 15.0), ("rd_hedge_fuel_days", 5.0)):
        v = session.execute(text("SELECT setting_value FROM ref_settings WHERE setting_name = :n"), {"n": nm}).scalar()
        try:
            hedge_th[nm] = float(v) if v is not None else dflt
        except (TypeError, ValueError):
            hedge_th[nm] = dflt
    cats_raw = session.execute(text("SELECT setting_value FROM ref_settings WHERE setting_name = 'rd_hedge_event_cats'")).scalar()
    event_cats = [c.strip() for c in (cats_raw or "Fed Meeting,CPI MoM,NFP,PCE,Jackson hole fed speech").split(",") if c.strip()]
    always_raw = session.execute(text("SELECT setting_value FROM ref_settings WHERE setting_name = 'rd_hedge_event_always_cats'")).scalar()
    event_always = [c.strip() for c in (always_raw or "Fed Meeting,CPI MoM,NFP").split(",") if c.strip()]
    # 2026-11-11, user: same rule as the Macro Week events list (cockpit.py). On the live (latest) data date the window starts from
    # the calendar day today, so yesterday's release (CPI 11/10 when today is 11/11) is no longer "upcoming". If the data date IS
    # today, today's events still count (day in progress). A past date picked keeps exact matching from that date.
    import datetime as _dt
    from etl.derive import get_anchor_date as _anchor
    ev_start = as_of_date
    if as_of_date >= (_anchor(session) or as_of_date) and _dt.date.today() > as_of_date:
        ev_start = _dt.date.today()
    event_next = session.execute(text(
        "SELECT category, event_date FROM ref_calendar_event WHERE category = ANY(:c) AND event_date >= :d "
        "AND event_date <= :d + CAST(:n AS INTEGER) ORDER BY event_date LIMIT 1"),
        {"c": event_cats, "d": ev_start, "n": int(hedge_th["rd_hedge_event_days"])}).first()

    # 2026-11-21, user-directed -- calendar gauges (opex_monthly / opex_quarterly / econ_events): the next 14 days of calendar rows from
    # the same start day as the event_hedging gauge, the user's chosen event types (the dashboard_calendar_types setting) and the
    # warning windows. Informational only (weight 0).
    cal_events = [(r[0], r[1]) for r in session.execute(text(
        "SELECT category, event_date FROM ref_calendar_event WHERE event_date >= :d AND event_date <= :d + 14 "
        "ORDER BY event_date, category"), {"d": ev_start}).all()]
    cal_th = {}
    for nm, dflt in (("rd_opex_monthly_days", 3.0), ("rd_opex_qtly_days", 5.0), ("rd_events_days", 5.0), ("rd_month_end_days", 4.0)):
        v = session.execute(text("SELECT setting_value FROM ref_settings WHERE setting_name = :n"), {"n": nm}).scalar()
        try:
            cal_th[nm] = float(v) if v is not None else dflt
        except (TypeError, ValueError):
            cal_th[nm] = dflt
    sel_raw = session.execute(text("SELECT setting_value FROM ref_settings WHERE setting_name = 'dashboard_calendar_types'")).scalar()
    cal_selected = [c.strip() for c in (sel_raw or "").split(",") if c.strip()] or list(event_cats)

    vol_rows = session.execute(text(
        "SELECT tos_symbol, low, high FROM ref_vol_threshold"
    )).mappings().all()
    vol_map = {r["tos_symbol"]: {"low": float(r["low"]), "high": float(r["high"])}
               for r in vol_rows}

    level_rows = session.execute(text(
        "SELECT tos_symbol, level_value, tolerance FROM ref_level_watch "
        "WHERE is_active"
    )).mappings().all()
    levels_by_sym: dict[str, list] = {}
    for r in level_rows:
        levels_by_sym.setdefault(r["tos_symbol"], []).append(
            (float(r["level_value"]), float(r["tolerance"])))

    # 2026-10-22 -- the Market Situation Report arrives before the open and is stamped with that day, which is AFTER the derive
    # anchor (the last TOSD export). When deriving the newest date, use the newest report instead of skipping it for being
    # "in the future"; older dates keep the report as of that date.
    from etl.derive import get_anchor_date
    is_latest = as_of_date >= (get_anchor_date(session) or as_of_date)
    gamma_row = session.execute(text(
        "SELECT gamma_throttle, rvol_10day, spx_flip_line, snapshot_date, flow_light FROM hist_msr "
        + ("" if is_latest else "WHERE snapshot_date <= :d ") + "ORDER BY snapshot_date DESC LIMIT 1"
    ), {"d": as_of_date}).first()
    # 2026-10-21 -- the hand-entered SPX flip line is a same-day level; a stale one (older than the as-of date) is ignored.
    from etl.hedgeye.msr_flip import flip_status
    spx_flip = (flip_status(session, float(gamma_row[2]), as_of_date)
                if gamma_row and gamma_row[2] is not None and gamma_row[3] >= as_of_date else None)
    gamma_throttle = float(gamma_row[0]) if gamma_row and gamma_row[0] is not None else None
    rvol_10day = float(gamma_row[1]) if gamma_row and gamma_row[1] is not None else None
    flow_light = gamma_row[4] if gamma_row else None

    # 2026-08-14 -- USD's rolling 30d correlation vs gold/SPX (drv_usd_
    # correlation, already computed for the Dollar Correlation panel) --
    # feeds _g_usd_gold_decorrelation/_g_usd_spx_decorrelation below. Both
    # normally run strongly negative (dollar up = gold/stocks down); a
    # weakening toward zero signals something else is driving that asset,
    # not just dollar strength. User inferred this from a macro note's own
    # "-0.91 inverse correlation" framing (originally about Bitcoin) ->
    # "instead of USD/Bitcoin, can you do USD/gold? USD/stocks?"
    corr_rows = session.execute(text(
        "SELECT asset_key, w30 FROM drv_usd_correlation "
        "WHERE as_of_date = (SELECT MAX(as_of_date) FROM drv_usd_correlation WHERE as_of_date <= :d) "
        "AND asset_key = ANY(:keys)"
    ), {"d": as_of_date, "keys": ["gold", "spx"]}).mappings().all()
    usd_corr_map = {r["asset_key"]: float(r["w30"]) for r in corr_rows if r["w30"] is not None}

    # 2026-08-14 -- VIX9D (CBOE 9-day/short-dated implied vol), feeds
    # _g_short_vol_disc below. etl/fetch_vix9d.py (yfinance, symbol
    # '^VIX9D') writes here, separate from ref_corr_asset (that table also
    # drives the Dollar Correlation panel; VIX9D isn't a USD-correlation
    # asset). User: "Short dated volatility calendar... close to 10 and
    # Imp vol disc is -ve" -> "use it" -- VIX9D vs rvol_10day is the
    # standardized, independently-verifiable version of that MSR chart
    # reading (vs OCR'ing Hedgeye's own proprietary number).
    vix9d_row = session.execute(text(
        "SELECT close FROM hist_quote_daily WHERE source = 'yfinance' AND symbol = '^VIX9D' "
        "AND obs_date <= :d ORDER BY obs_date DESC LIMIT 1"
    ), {"d": as_of_date}).first()
    vix9d = float(vix9d_row[0]) if vix9d_row and vix9d_row[0] is not None else None

    # 2026-08-14 -- ISM Mfg/Svcs actual readings (no free feed exists for
    # ISM's own PMI print -- see ref_indicator_actual's own comment in
    # db/baseline.sql) -- user-entered from the Indicator/Event panel
    # (GET/PUT /api/dashboard/econ-indicators/actual), feeds
    # _g_ism_mfg_contraction/_g_ism_svcs_contraction below.
    def _latest_indicator_actual(indicator: str):
        row = session.execute(text(
            "SELECT obs_date, actual FROM ref_indicator_actual "
            "WHERE LOWER(REGEXP_REPLACE(indicator, '\\s+', '', 'g')) "
            "    = LOWER(REGEXP_REPLACE(:ind, '\\s+', '', 'g')) "
            "AND obs_date <= :d AND actual IS NOT NULL "
            "ORDER BY obs_date DESC LIMIT 1"
        ), {"ind": indicator, "d": as_of_date}).first()
        return (row[0], float(row[1])) if row else None

    def _macro_series(series_id: str, lookback_days: int) -> Optional[list]:
        rows = session.execute(text(
            "SELECT obs_date, value FROM hist_macro WHERE series_id = :sid "
            "AND obs_date <= :d ORDER BY obs_date DESC LIMIT :n"
        ), {"sid": series_id, "d": as_of_date, "n": lookback_days + 2}).all()
        return [(r[0], float(r[1])) for r in rows if r[1] is not None]

    # 2026-10-19 -- SPX realized vol for _g_vol_funds_selling: newest 6 sessions of rv21 (1M) / rv63 (3M), newest first.
    rv_rows = session.execute(text(
        "SELECT rv21, rv63 FROM drv_market_stat WHERE as_of_date <= :d AND rv21 IS NOT NULL "
        "ORDER BY as_of_date DESC LIMIT 6"
    ), {"d": as_of_date}).all()
    rv_hist = [(float(r[0]), None if r[1] is None else float(r[1])) for r in rv_rows]
    # 2026-12-01 -- can 1M fall below 3M at tomorrow's close (for _g_vol_funds_buying's quiet text); None if SPX history is short.
    try:
        from etl.derive_market_stat import _load_spx_ohlc, _close_returns, cross_tomorrow
        rv_tomorrow = cross_tomorrow(_close_returns(_load_spx_ohlc(session, as_of_date)))
    except Exception:
        rv_tomorrow = None

    return {
        "rv_tomorrow": rv_tomorrow,
        "rr": rr_map,
        "quote": quote_map,
        "yield_hist": _load_yield_hist(session, as_of_date),
        "quote_chg": quote_chg_map,
        "vix_closes": vix_closes,
        "vix_jump_th": vix_jump_th,
        "hedge_hist": hedge_hist,
        "vix9d_hist": vix9d_hist,
        "vix9d_date": vix9d_date,
        "vix9d_day_vix": vix9d_day_vix,
        "vix9d_prev_date": vix9d_prev_date,
        "vix9d_prev_vix": vix9d_prev_vix,
        "spike_level": spike_level,
        "vix9d_oldest_ok": vix9d_oldest_ok,
        "hedge_th": hedge_th,
        "event_always": event_always,
        "event_next": (event_next[0], event_next[1]) if event_next else None,
        "cal_start": ev_start,
        "cal_events": cal_events,
        "holidays": market_calendar()[0],
        "cal_th": cal_th,
        "cal_selected": cal_selected,
        "vol": vol_map,
        "levels": levels_by_sym,
        "gamma_throttle": gamma_throttle,
        "rvol_10day": rvol_10day,
        "flow_light": flow_light,
        "spx_flip": spx_flip,
        "rv_hist": rv_hist,
        "vix9d": vix9d,
        "usd_corr": usd_corr_map,
        "hy_oas": _macro_series("BAMLH0A0HYM2", CREDIT_WIDEN_DAYS_1M),
        "bbb_oas": _macro_series("BAMLC0A4CBBB", BBB_WIDEN_DAYS),
        "t10y2y": _macro_series("T10Y2Y", CURVE_INVERT_DAYS),
        "dgs10": _macro_series("DGS10", 3),
        "dgs3mo": _macro_series("DGS3MO", 3),
        "ig_oas": _macro_series("BAMLC0A0CM", CREDIT_WIDEN_DAYS),
        # 2026-09-24 -- _g_quad2_overheat's inflation leg: Hedgeye's own
        # Monthly Inflation Nowcast (weekly cadence despite the name), 2
        # most recent readings so the gauge can tell latest-vs-prior.
        "he_cpi_nowcast": _macro_series("HE_CPI_NOWCAST", 2),
        "dominant_quad": _dominant_quad(session, as_of_date),
        "sahm_rule": _macro_series("SAHMREALTIME", 3),
        "nfci": _macro_series("NFCI", 3),
        "icsa": _macro_series("ICSA", 90),
        "ism_mfg": _latest_indicator_actual("ISM Mfg"),
        "ism_svcs": _latest_indicator_actual("ISM Svcs"),
        "vrp": extra.get("vrp"),
        "pct_above_sma50": extra.get("pct_above_sma50"),
        "pct_above_sma50_5d_chg": extra.get("pct_above_sma50_5d_chg"),
        "market_read": _build_market_read_context(session, as_of_date),
        "records": _load_records(session, as_of_date, is_latest),
        # 2026-10-19 -- Quad market check (etl/derive_quad_check.py): newest 3 rows up to D, for _g_quad_growth_break.
        "quad_check_hist": [dict(r) for r in session.execute(text(
            "SELECT as_of_date, ref_quad, growth_score, risk, label_shown FROM drv_quad_check WHERE as_of_date <= :d "
            "ORDER BY as_of_date DESC LIMIT 3"), {"d": as_of_date}).mappings().all()],
    }


# ---------------------------------------------------------------------------
# TASK_146 -- Market Read positioning context (drv_source_breadth,
# drv_sss_breadth, drv_theme_stance, drv_category_perf via
# ref_symbol_theme). Fetched once here, consumed by the 6 new
# category='positioning'/'self' gauges below. Reads only -- never writes to
# any of TASK_143/144's tables.
# ---------------------------------------------------------------------------

def _build_market_read_context(session: Session, as_of_date: date) -> dict:
    settings = {}
    for name, default in (
        ("rd_lists_derisk_pct", 25), ("rd_sss_collapse_pct", 40),
        ("rd_rr_flip_min", 9), ("rd_conflict_min", 4), ("rd_exposed_pct", 15),
    ):
        row = session.execute(text(
            "SELECT setting_value FROM ref_settings WHERE setting_name = :n"
        ), {"n": name}).scalar()
        try:
            settings[name] = float(row) if row is not None else default
        except (TypeError, ValueError):
            settings[name] = default

    breadth_4wk = {}
    for source_code in ("RR", "ETF", "PS", "SSS"):
        rows = session.execute(text(
            "SELECT as_of_date, net, n_total FROM drv_source_breadth "
            "WHERE source_code = :sc AND as_of_date <= :d ORDER BY as_of_date DESC LIMIT 20"
        ), {"sc": source_code, "d": as_of_date}).fetchall()
        if not rows:
            breadth_4wk[source_code] = None
            continue
        cur_val = rows[0].net if source_code in ("RR", "ETF") else rows[0].n_total
        # ~4 calendar weeks back -- the furthest-back row within 20 trading
        # days that is also >= 20 calendar days old, else the oldest row.
        prior = None
        for r in rows:
            if (as_of_date - r.as_of_date).days >= 20:
                prior = r
                break
        prior = prior or rows[-1]
        prior_val = prior.net if source_code in ("RR", "ETF") else prior.n_total
        breadth_4wk[source_code] = {"cur": cur_val, "prior": prior_val, "prior_date": prior.as_of_date}

    rr_flip_rows = session.execute(text(
        "SELECT as_of_date, flips_vs_prior FROM drv_source_breadth "
        "WHERE source_code = 'RR' AND as_of_date <= :d ORDER BY as_of_date DESC LIMIT 3"
    ), {"d": as_of_date}).fetchall()

    sss_total_rows = session.execute(text(   # the last 4 calendar weeks (rows are daily)
        "SELECT as_of_date, n_rows FROM drv_sss_breadth WHERE sector = '_TOTAL' "
        "AND as_of_date <= :d AND as_of_date >= :since ORDER BY as_of_date DESC"
    ), {"d": as_of_date, "since": as_of_date - timedelta(days=28)}).fetchall()

    conflict_rows = session.execute(text(
        "SELECT theme FROM drv_theme_stance WHERE as_of_date = :d AND quad_conflict"
    ), {"d": as_of_date}).scalars().all()

    total_value = session.execute(text(
        "SELECT SUM(market_value) FROM drv_category_perf WHERE axis = 'asset_class' AND as_of_date = :d"
    ), {"d": as_of_date}).scalar()
    cash_value = session.execute(text(
        "SELECT market_value FROM drv_category_perf WHERE axis = 'asset_class' "
        "AND category = 'Cash' AND as_of_date = :d"
    ), {"d": as_of_date}).scalar()
    total_value = float(total_value) if total_value else None
    risk_value = (total_value - float(cash_value or 0)) if total_value is not None else None

    bear_theme_dollar = 0.0
    if risk_value:
        from etl.derive_market_read import THEME_CATEGORY_MAP
        bear_themes = session.execute(text(
            "SELECT theme FROM drv_theme_stance WHERE as_of_date = :d AND stance = 'S'"
        ), {"d": as_of_date}).scalars().all()
        for theme in bear_themes:
            for axis, category in THEME_CATEGORY_MAP.get(theme, []):
                v = session.execute(text(
                    "SELECT market_value FROM drv_category_perf "
                    "WHERE as_of_date = :d AND axis = :axis AND category = :cat"
                ), {"d": as_of_date, "axis": axis, "cat": category}).scalar()
                bear_theme_dollar += float(v) if v else 0.0

    return {
        "settings": settings,
        "breadth_4wk": breadth_4wk,
        "rr_flip_rows": [(r.as_of_date, r.flips_vs_prior) for r in rr_flip_rows],
        "sss_total_rows": [(r.as_of_date, r.n_rows) for r in sss_total_rows],
        "n_quad_conflicts": len(conflict_rows),
        "conflict_themes": list(conflict_rows),
        "risk_value": risk_value,
        "bear_theme_dollar": bear_theme_dollar,
    }


def _rr_pos_sym(ctx: dict, sym: str) -> Optional[float]:
    rr = ctx["rr"].get(sym)
    last = ctx["quote"].get(sym)
    if not rr or last is None:
        return None
    return rr_pos(last, rr.get("lrr"), rr.get("trr"))


def _vol_value(ctx: dict, sym: str) -> Optional[float]:
    return ctx["quote"].get(sym)


def _series_delta(series: Optional[list], days: int) -> Optional[tuple]:
    """(latest_value, delta_over_n_trading_days) from a DESC-ordered
    [(date, value), ...] list, or None if not enough history."""
    if not series or len(series) <= days:
        return None
    latest = series[0][1]
    past = series[days][1]
    return latest, latest - past


def _leg_detail(legs: list, fired: bool) -> str:
    """TASK_134 B.1 -- shared leg-selection logic for multi-leg gauges.

    `legs` is a list of (leg_fired: bool, margin: float, text: str), given in
    the gauge's own leg-definition order (its "most decisive"/primary-signal
    order -- e.g. WTI before its OVX confirmation, HYG before the HY OAS
    confirmation). `margin` is <= 0 once a leg has fired, > 0 while quiet
    (smaller = nearer to firing) -- used only to rank quiet legs.

    When the gauge fired overall, returns only the legs that themselves
    fired, in that definition order -- never mentions a leg that did not
    fire alongside one that did (this was the reported bug: "WTI 39% of
    range; OVX 63" leading with the non-triggering leg). When the gauge did
    not fire, returns only the single nearest-to-firing leg.
    """
    if not legs:
        return "no data"
    if fired:
        firing = [t for f, _m, t in legs if f]
        return "; ".join(firing) or "no data"
    quiet = sorted(((m, t) for f, m, t in legs if not f), key=lambda x: x[0])
    return quiet[0][1] if quiet else "no data"


# ---------------------------------------------------------------------------
# Gauges — (key, fn(ctx) -> (fired: bool|None, value: float|None, detail: str))
# ---------------------------------------------------------------------------

def _spx_range_detail(ctx: dict, v: float) -> str:
    """Detail-string builder for _g_spx_top_range below -- adds upside-to-TRR
    / downside-to-LRR round-trip percentages (both relative to the current
    price, not the range width) alongside the existing %-of-range/LRR/TRR
    text. Also consumed directly by the Dashboard's Risk Dial UI, which reads
    this gauge's `value` (0..1 position within LRR/TRR) every day -- fired or
    not -- to draw an always-visible vertical range indicator (2026-08-14
    follow-up: text line replaced by the bar; gauge itself fires only at
    >=85%, per user: "Only fire the gauge if above 85%")."""
    last = ctx["quote"].get("SPX")
    rr = ctx["rr"].get("SPX", {})
    lrr, trr = rr.get("lrr"), rr.get("trr")
    base = f"SPX {last:.0f} — {v*100:.0f}% of range (LRR {lrr} / TRR {trr})"
    if last and lrr is not None and trr is not None:
        upside_pct = (float(trr) - last) / last * 100.0
        downside_pct = (last - float(lrr)) / last * 100.0
        base += f" · +{upside_pct:.1f}% to TRR / -{downside_pct:.1f}% to LRR"
    return base


def _g_spx_top_range(ctx):
    v = _rr_pos_sym(ctx, "SPX")
    if v is None:
        return None, None, "SPX risk range unavailable"
    return v >= 0.85, v, _spx_range_detail(ctx, v)


def _g_spx_bottom_range(ctx):
    v = _rr_pos_sym(ctx, "SPX")
    if v is None:
        return None, None, "SPX risk range unavailable"
    return v <= 0.15, v, f"SPX {v*100:.0f}% of range"


# 2026-08-14 -- VIX and SPX normally move inversely (~-70 to -80%
# correlation historically); when that breaks down on a big up-day --
# VIX green (any positive tick) WHILE SPX rallies >=1.5% -- it's often
# read as dealers/hedgers buying protection INTO the rally rather than
# believing it, a real divergence signal rather than noise. User: "if VIX
# is green and SPY is up massively => Get out of the market" -- thresholds
# (SPX >=1.5%, VIX simply >0) confirmed with the user; SPX chosen over SPY
# to match every other equity gauge already in this file.
def _g_vix_spx_divergence(ctx):
    vix_chg = ctx["quote_chg"].get("VIX")
    spx_chg = ctx["quote_chg"].get("SPX")
    if vix_chg is None or spx_chg is None:
        return None, None, "VIX or SPX %change unavailable"
    fired = vix_chg > 0 and spx_chg >= 1.5
    # 2026-08-14 BUGFIX -- "(inverse relationship broken)" was hardcoded
    # onto the detail string unconditionally, so a normal/quiet day (e.g.
    # SPX -0.2% with VIX -2.7%, the expected inverse move) still claimed
    # the relationship was "broken" -- only true when fired.
    tag = "inverse relationship broken" if fired else "normal inverse move"
    return fired, spx_chg, f"SPX {spx_chg:+.1f}% with VIX {vix_chg:+.1f}% ({tag})"


def _g_vix_elevated(ctx):
    v = _vol_value(ctx, "VIX")
    th = ctx["vol"].get("VIX")
    if v is None or th is None:
        return None, v, "VIX unavailable"
    return v > th["high"], v, f"VIX {v:.1f} vs elevated>{th['high']:.0f}"


def _g_vix_jump(ctx):
    # 2026-10-22 -- a fast VIX rise matters more than its level: volatility-following funds sell on the jump. Fires on a big one-day
    # rise or a big rise over 3 sessions (thresholds ref_settings rd_vix_jump_1d_pct / rd_vix_jump_3d_pct).
    th = ctx["vix_jump_th"]
    c = ctx["vix_closes"]
    # 1-day from the closes themselves: drv_quote.pct_change is stored as a fraction (0.10) on some days and a percent (10.0) on others.
    chg1 = (c[0] / c[1] - 1.0) * 100.0 if len(c) >= 2 and c[1] else ctx["quote_chg"].get("VIX")
    chg3 = (c[0] / c[3] - 1.0) * 100.0 if len(c) >= 4 and c[3] else None
    if chg1 is None and chg3 is None:
        return None, None, "VIX change unavailable"
    t1, t3 = th["rd_vix_jump_1d_pct"], th["rd_vix_jump_3d_pct"]
    fired = (chg1 is not None and chg1 >= t1) or (chg3 is not None and chg3 >= t3)
    p1 = f"{chg1:+.1f}% on the day" if chg1 is not None else "day change n/a"
    p3 = f"{chg3:+.1f}% over 3 sessions" if chg3 is not None else "3-session change n/a"
    return fired, chg1 if chg1 is not None else chg3, f"VIX {p1}, {p3} (fires at +{t1:.0f}% in a day or +{t3:.0f}% over 3 sessions)"


# 2026-11-05 -- hedge cycle (stage 1: hedges building).
def _g_event_hedging(ctx):
    th = ctx["hedge_th"]
    h9, vix = ctx.get("vix9d_hist") or [], ctx.get("vix9d_day_vix")
    day = ctx.get("vix9d_date")
    rise =(h9[0] / h9[5] - 1.0) * 100.0 if len(h9) >= 6 and h9[5] else None
    ev = ctx.get("event_next")
    inverted = (h9[0] > vix) if (h9 and vix is not None) else None
    if rise is None and not (ev and inverted is not None):
        return None, None, "VIX9D history or event data unavailable"
    by_rise = rise is not None and rise >= th["rd_hedge_9d_rise_pct"]
    # 2026-11-05, user: Fed, CPI and jobs events always count -- no extra rise needed, just VIX9D above VIX (list = setting
    # rd_hedge_event_always_cats). Other events also need the rise.
    fed = bool(ev) and ev[0] in (ctx.get("event_always") or ["Fed Meeting", "CPI MoM", "NFP"])
    by_event = bool(ev) and bool(inverted) and (fed or (rise is not None and rise >= th["rd_hedge_event_rise_pct"]))
    parts = []
    if rise is not None:
        parts.append(f"VIX9D {rise:+.0f}% over 5 sessions (fires at +{th['rd_hedge_9d_rise_pct']:.0f}%)")
    if ev:
        need = "" if fed else f" (event leg needs +{th['rd_hedge_event_rise_pct']:.0f}% too)"
        on = f" ({day:%m/%d} closes)" if day else ""
        side = "not comparable with" if inverted is None else "above" if inverted else "below"
        parts.append(f"{ev[0]} on {ev[1]}, VIX9D {side} VIX{on}{need}")
    else:
        parts.append("no major event in the next " + f"{th['rd_hedge_event_days']:.0f} days")
    return by_rise or by_event, rise, "; ".join(parts)


# 2026-11-30, user-directed -- short-dated volatility spike: only the FIRST 9-day reading above the level. Which way to read it
# depends on VIX the day BEFORE the spike: investable (at or below its low line) = fade it, buy; otherwise don't buy.
# Information only (weight 0).
def _g_short_vol_spike(ctx):
    h9, level = ctx.get("vix9d_hist") or [], ctx.get("spike_level")
    day, prev_day = ctx.get("vix9d_date"), ctx.get("vix9d_prev_date")
    if len(h9) < 2 or level is None or day is None or prev_day is None:
        return None, None, "VIX9D history unavailable"
    now, before = h9[0], h9[1]
    oldest = ctx.get("vix9d_oldest_ok")
    if oldest and day < oldest:
        return None, now, f"9-day VIX not updated since {day:%m/%d}"
    if not (now > level >= before):
        state = f"already above {level:.0f}" if now > level else f"not above {level:.0f}"
        return False, now, f"No new spike: 9-day VIX {now:.1f} on {day:%m/%d} ({state})"
    vix, th = ctx.get("vix9d_prev_vix"), (ctx.get("vol") or {}).get("VIX")
    if vix is None or th is None:
        return None, now, f"VIX close for {prev_day:%m/%d} unavailable"
    if vix <= th["low"]:
        call = "investable: fade it, buy stocks"
    elif vix <= th["high"]:
        call = "in chop: don't buy"
    else:
        call = "too high: don't buy"
    return True, now, (f"VIX {vix:.1f} on {prev_day:%m/%d} was {call}. "
                       f"9-day VIX {before:.1f} to {now:.1f} on {day:%m/%d}")


# 2026-11-21, user-directed -- calendar gauges, replacing the OPEX/events panel on the dashboard's right side. Informational only:
# weight 0 in ref_risk_gauge, so they never move the risk budget. Quarterly = the Monthly Exp row in Mar/Jun/Sep/Dec (quad witching);
# monthly = the other months' Monthly Exp rows, so a quad-witching day is never shown twice.
_QUAD_MONTHS = (3, 6, 9, 12)


def _cal_gauge(ctx, rows, days_key, none_label):
    """rows = [(label, event_date)] sorted by date. Fires when the first one is within the window (setting days_key)."""
    start = ctx.get("cal_start")
    window = (ctx.get("cal_th") or {}).get(days_key)
    if start is None or window is None:
        return None, None, "calendar data unavailable"
    if not rows:
        return False, None, f"no {none_label} in the next 14 days"
    label, dt = rows[0]
    days = (dt - start).days
    when = "today" if days == 0 else f"in {days}d"
    fired = days <= window
    extra = "" if fired else f" (warns within {window:.0f}d)"
    return fired, float(days), f"{label} {dt.strftime('%m/%d')} {when}{extra}"


def _g_opex_monthly(ctx):
    rows = [("Monthly options expiration", d) for c, d in (ctx.get("cal_events") or [])
            if c == "Monthly Exp" and d.month not in _QUAD_MONTHS]
    return _cal_gauge(ctx, rows, "rd_opex_monthly_days", "monthly options expiration")


def _g_opex_quarterly(ctx):
    rows = [("Quarterly options expiration (triple witching)", d) for c, d in (ctx.get("cal_events") or [])
            if c == "Monthly Exp" and d.month in _QUAD_MONTHS]
    return _cal_gauge(ctx, rows, "rd_opex_qtly_days", "quarterly options expiration")


def _g_econ_events(ctx):
    """The user's chosen event types (other than the two expirations) inside the window; detail lists all of them."""
    start, th = ctx.get("cal_start"), (ctx.get("cal_th") or {}).get("rd_events_days")
    if start is None or th is None:
        return None, None, "calendar data unavailable"
    sel = set(ctx.get("cal_selected") or [])
    near = [(c, d, (d - start).days) for c, d in (ctx.get("cal_events") or [])
            if c in sel and c not in ("Monthly Exp", "Qtly Exp") and (d - start).days <= th]
    if not near:
        return False, None, f"none of your chosen events in the next {th:.0f} days"
    parts = [f"{c} {d.strftime('%m/%d')} ({'today' if n == 0 else str(n) + 'd'})" for c, d, n in near]
    return True, float(near[0][2]), "; ".join(parts)


# 2026-12-01, user-directed -- month-end window: the last N trading days of a month (setting rd_month_end_days). Informational only
# (weight 0): the stored index history shows no reliable market-wide edge since 2021; the documented pumping is in hedge-fund-heavy
# stocks on the last day of a quarter, reversing the next morning (Ben-David et al., Journal of Finance 2013).
def _g_month_end_window(ctx):
    start = ctx.get("cal_start")
    window = (ctx.get("cal_th") or {}).get("rd_month_end_days")
    if start is None or window is None:
        return None, None, "calendar data unavailable"
    hol = ctx.get("holidays") or set()
    day = start
    while not is_trading_day(day, hol):
        day += timedelta(days=1)
    days, x = [], day
    while x.month == day.month:
        if is_trading_day(x, hol):
            days.append(x)
        x += timedelta(days=1)
    left = len(days)                       # trading days left in the month, today included
    if left > window:
        return False, float(left), f"month-end window starts {days[-int(window)]:%m/%d}"
    when = "last trading day today" if left == 1 else f"{left} trading days left, last is {days[-1]:%m/%d}"
    msg = f"Month-end flows can move prices for a few days. Don't chase a late rise ({when})."
    if day.month in _QUAD_MONTHS:
        msg += " Quarter-end: last-day gains in hedge-fund favorites have often faded the next morning."
    return True, float(left), msg


def _hedge_rally_day(vix_now, vix_prev, spx_now, spx_prev, drop_pct):
    """True when VIX fell at least drop_pct% in the day while SPX rose."""
    if not vix_prev or not spx_prev:
        return False
    return (vix_now / vix_prev - 1.0) * 100.0 <= -drop_pct and spx_now > spx_prev


# 2026-11-05 -- hedge cycle (stage 2: rally from hedge removal).
def _g_hedge_removal_rally(ctx):
    h = ctx.get("hedge_hist") or []
    if len(h) < 2:
        return None, None, "VIX/SPX history unavailable"
    drop = ctx["hedge_th"]["rd_hedge_vix_drop_pct"]
    chg_v, chg_s = (h[0]["vix"] / h[1]["vix"] - 1.0) * 100.0, (h[0]["spx"] / h[1]["spx"] - 1.0) * 100.0
    fired = _hedge_rally_day(h[0]["vix"], h[1]["vix"], h[0]["spx"], h[1]["spx"], drop)
    return fired, chg_v, f"VIX {chg_v:+.1f}%, SPX {chg_s:+.2f}% on the day (fires at VIX -{drop:.0f}% or more with SPX up)"


# 2026-11-05 -- hedge cycle (stage 3: the forced buying is used up).
def _g_rally_fuel_spent(ctx):
    h = ctx.get("hedge_hist") or []
    th = ctx["hedge_th"]
    n = int(th["rd_hedge_fuel_days"])
    if len(h) < 3:
        return None, None, "VIX/SPX history unavailable"
    # a hedge-removal rally day k sessions ago (1..n): today must be after it, VIX no longer falling, SPX below the highest close since.
    for k in range(1, min(n, len(h) - 2) + 1):
        if _hedge_rally_day(h[k]["vix"], h[k + 1]["vix"], h[k]["spx"], h[k + 1]["spx"], th["rd_hedge_vix_drop_pct"]):
            peak = max(x["spx"] for x in h[: k + 1])
            vix_flat = h[0]["vix"] >= h[1]["vix"]
            no_high = h[0]["spx"] < peak
            return vix_flat and no_high, h[0]["vix"] - h[1]["vix"], (
                f"Hedge-removal rally {k} session(s) ago; VIX {'not falling' if vix_flat else 'still falling'}, "
                f"SPX {'below' if no_high else 'at'} its post-rally high {peak:,.0f}")
    return False, None, "No hedge-removal rally in the last " + f"{n} sessions"


def _g_vix_chop(ctx):
    v = _vol_value(ctx, "VIX")
    th = ctx["vol"].get("VIX")
    if v is None or th is None:
        return None, v, "VIX unavailable"
    return th["low"] <= v <= th["high"], v, f"VIX {v:.1f} in chop {th['low']:.0f}-{th['high']:.0f}"


# 2026-10-17, user-directed: Nasdaq (VXN) and Russell 2000 (RVX) volatility, same chop / elevated zones and weights as VIX
# (ref_vol_threshold has their low/high lines). Tech or small caps can be stressed while the S&P still looks calm.
def _make_vol_gauges(sym: str, name: str):
    def chop(ctx):
        v = _vol_value(ctx, sym)
        th = ctx["vol"].get(sym)
        if v is None or th is None:
            return None, v, f"{name} unavailable"
        return th["low"] <= v <= th["high"], v, f"{name} {v:.1f} in chop {th['low']:.0f}-{th['high']:.0f}"

    def elevated(ctx):
        v = _vol_value(ctx, sym)
        th = ctx["vol"].get(sym)
        if v is None or th is None:
            return None, v, f"{name} unavailable"
        return v > th["high"], v, f"{name} {v:.1f} vs elevated>{th['high']:.0f}"
    return chop, elevated


_g_vxn_chop, _g_vxn_elevated = _make_vol_gauges("VXN:CGI", "VXN")
_g_rvx_chop, _g_rvx_elevated = _make_vol_gauges("RVX", "RVX")


def _g_move_elevated(ctx):
    v = _vol_value(ctx, "MOVE:GIF")
    th = ctx["vol"].get("MOVE:GIF")
    if v is None or th is None:
        return None, v, "MOVE unavailable"
    return v > th["high"], v, f"MOVE {v:.0f} vs elevated>{th['high']:.0f}"


# 2026-08-14 -- MOVE's own "chop zone" companion, mirroring _g_vix_chop
# above -- ref_vol_threshold's MOVE:GIF low (100) was already seeded but
# unused by any gauge until now. User: "What do you consider as high risk
# when bond volatility moves higher..." -> discussed move_elevated's
# existing >120 threshold -> "yes" (add this, leave move_elevated as-is).
def _g_move_chop(ctx):
    v = _vol_value(ctx, "MOVE:GIF")
    th = ctx["vol"].get("MOVE:GIF")
    if v is None or th is None:
        return None, v, "MOVE unavailable"
    return th["low"] <= v <= th["high"], v, f"MOVE {v:.0f} in chop {th['low']:.0f}-{th['high']:.0f}"


def _g_credit_stress(ctx):
    """2026-12-24, user: rising borrowing costs only. The "HYG at the bottom of its range" leg was dropped: the S&P did no
    worse after it than on any other day."""
    v = _rr_pos_sym(ctx, "HYG")
    hy_widen = _series_delta(ctx.get("hy_oas"), CREDIT_WIDEN_DAYS)
    widened = hy_widen is not None and hy_widen[1] * 100 >= CREDIT_WIDEN_BP
    hy_widen_1m = _series_delta(ctx.get("hy_oas"), CREDIT_WIDEN_DAYS_1M)
    widened_1m = hy_widen_1m is not None and hy_widen_1m[1] * 100 >= CREDIT_WIDEN_BP_1M
    if hy_widen is None and hy_widen_1m is None:
        return None, None, "HY OAS unavailable"
    fired = widened or widened_1m
    legs = []
    if hy_widen is not None:
        legs.append((widened, (CREDIT_WIDEN_BP - hy_widen[1] * 100) / CREDIT_WIDEN_BP,
                     f"HY OAS {hy_widen[0]:.2f}% ({hy_widen[1]*100:+.0f}bp/{CREDIT_WIDEN_DAYS}d)"))
    if hy_widen_1m is not None:
        legs.append((widened_1m, (CREDIT_WIDEN_BP_1M - hy_widen_1m[1] * 100) / CREDIT_WIDEN_BP_1M,
                     f"HY OAS {hy_widen_1m[0]:.2f}% ({hy_widen_1m[1]*100:+.0f}bp/{CREDIT_WIDEN_DAYS_1M}d)"))
    return fired, v, _leg_detail(legs, fired)


# 2026-10-28, user-directed: credit_stress switches off once HY spreads stop widening fast, even while they are still well above where
# they were a month ago (backtest since Jun 2023: spreads widened another 25bp+ within 20 days after 6 of 17 switch-offs). This
# amber state says "elevated, not worsening". Display only -- never counted in the risk budget (compute_budget reads `fired` only).
CREDIT_ELEVATED_BP = 15.0


def _amber_credit_stress(ctx):
    d = _series_delta(ctx.get("hy_oas"), CREDIT_WIDEN_DAYS_1M)
    if d is None or d[1] * 100 < CREDIT_ELEVATED_BP:
        return None
    return (f"Elevated, not worsening — HY OAS {d[0]:.2f}% is {d[1]*100:+.0f}bp vs {CREDIT_WIDEN_DAYS_1M} trading days ago "
            f"(shown when still >= {CREDIT_ELEVATED_BP:.0f}bp wider; not counted in the risk budget)")


AMBER_GAUGES = {"credit_stress": _amber_credit_stress}


# 2026-08-14 -- credit-equity divergence: HY spreads widening WHILE SPX is
# still near the top of its own risk range -- credit flashing a warning
# equities haven't priced in yet (a classic "credit leads equities"
# leading indicator, same spirit as vix_spx_divergence but credit vs
# equities instead of vol vs equities). Distinct from _g_credit_stress
# above, which fires on HY widening OR HYG breakdown alone, regardless of
# what equities are doing -- this one specifically needs the divergence
# (both legs), not either alone. Reuses hy_oas (already fetched for
# credit_stress) and SPX's own risk-range position -- no new data. User:
# "Build all 3" (in response to a list including this one).
def _g_credit_equity_divergence(ctx):
    hy_widen = _series_delta(ctx.get("hy_oas"), CREDIT_WIDEN_DAYS)
    spx_pos = _rr_pos_sym(ctx, "SPX")
    if hy_widen is None or spx_pos is None:
        return None, None, "HY OAS delta or SPX range unavailable"
    widened = hy_widen[1] * 100 >= CREDIT_WIDEN_BP
    spx_elevated = spx_pos >= 0.7
    fired = widened and spx_elevated
    return fired, hy_widen[1] * 100, (
        f"HY OAS {hy_widen[0]:.2f}% ({hy_widen[1]*100:+.0f}bp/{CREDIT_WIDEN_DAYS}d) "
        f"while SPX {spx_pos*100:.0f}% of range"
    )


# 2026-11-13, user: covers the 2Y and 30Y as well as the 10Y. 2026-12-24, user: on only at a 6-month high (at it, or within
# 0.05 points of it) -- "near a level" and "top of the risk range" both kept it on too often.
_YIELD_WATCH = (("10Y", "TNX:CGI"), ("2Y", "DGS2:FRED"), ("30Y", "TYX:CGI"))
YIELD_HIGH_DAYS = 183
YIELD_HIGH_TOL = 0.5      # on the x10 scale of _normalize_tnx: 0.05 points
YIELD_MIN_READINGS = 60   # less history than this cannot say what a 6-month high is


def _load_yield_hist(session: Session, as_of_date: date) -> dict:
    out = {}
    for _, sym in _YIELD_WATCH:
        rows = session.execute(text(
            "SELECT last_price FROM drv_quote WHERE tos_symbol = :s AND last_price IS NOT NULL "
            "AND as_of_date > :f AND as_of_date <= :d ORDER BY as_of_date"),
            {"s": sym, "f": as_of_date - timedelta(days=YIELD_HIGH_DAYS), "d": as_of_date}).scalars().all()
        out[sym] = [_normalize_tnx(v) for v in rows]
    return out


def _g_yield_level_watch(ctx):
    legs = []
    fired = False
    best_gap = None
    for lab, sym in _YIELD_WATCH:
        y = _normalize_tnx(ctx["quote"].get(sym))
        hist = (ctx.get("yield_hist") or {}).get(sym) or []
        if y is None or len(hist) < YIELD_MIN_READINGS:
            continue
        high = max(max(hist), y)
        gap = high - y
        top = gap <= YIELD_HIGH_TOL
        fired = fired or top
        best_gap = gap if best_gap is None else min(best_gap, gap)
        text_ = (f"{lab} {y/10:.2f}% — at its 6-month high" if top
                 else f"{lab} {y/10:.2f}% — 6-month high {high/10:.2f}%")
        legs.append((top, -gap / high, text_))
    if not legs:
        return None, None, "not enough yield history"
    return fired, best_gap / 10, _leg_detail(legs, fired)


def _g_curve_inverting(ctx):
    d = _series_delta(ctx.get("t10y2y"), CURVE_INVERT_DAYS)
    if d is None:
        return None, None, "2s10s history unavailable"
    latest, delta = d
    fired = (delta * 100) <= -CURVE_INVERT_BP
    return fired, latest, f"2s10s {latest*100:.0f}bp ({delta*100:+.0f}bp/{CURVE_INVERT_DAYS}d)"


# 2026-08-14 -- 3M10Y curve, distinct from 2s10s above -- this is the
# spread the NY Fed's own recession-probability model actually uses
# (historically a more reliable predictor than 2s10s). Level-based (fires
# when the spread actually goes negative -- true inversion), not delta-
# based like _g_curve_inverting -- the NY Fed model uses the LEVEL, not
# its rate of change, so this complements rather than duplicates the
# existing gauge. User: "Is there anything else that we can build rates &
# duration and credit?" -> "build both".
def _g_3m10y_inverted(ctx):
    dgs10 = ctx.get("dgs10")
    dgs3mo = ctx.get("dgs3mo")
    if not dgs10 or not dgs3mo:
        return None, None, "3M/10Y Treasury history unavailable"
    _, y10 = dgs10[0]
    _, y3mo = dgs3mo[0]
    spread = y10 - y3mo
    return spread < 0, spread, f"3M10Y {spread*100:.0f}bp (10Y {y10:.2f}% - 3M {y3mo:.2f}%)"


# 2026-08-14 -- IG credit spread widening, distinct from credit_stress
# above (which is HY-only). Widening in IG without HY confirming (or vice
# versa) shows WHERE stress is concentrated -- investment-grade vs
# speculative-grade credit. IG_WIDEN_BP (10bp) is scaled to IG's own much
# lower volatility, not HY's 25bp reused as-is. User: "build both".
def _g_ig_spread_widening(ctx):
    d = _series_delta(ctx.get("ig_oas"), CREDIT_WIDEN_DAYS)
    if d is None:
        return None, None, "IG OAS history unavailable"
    latest, delta = d
    fired = (delta * 100) >= IG_WIDEN_BP
    return fired, latest, f"IG OAS {latest:.2f}% ({delta*100:+.0f}bp/{CREDIT_WIDEN_DAYS}d)"


def _g_bbb_spread_widening(ctx):
    d = _series_delta(ctx.get("bbb_oas"), BBB_WIDEN_DAYS)
    if d is None:
        return None, None, "BBB OAS history unavailable"
    latest, delta = d
    fired = (delta * 100) >= BBB_WIDEN_BP
    return fired, latest, f"BBB OAS {latest:.2f}% ({delta*100:+.0f}bp/{BBB_WIDEN_DAYS}d)"


# 2026-08-14 -- Sahm Rule recession indicator (economist Claudia Sahm):
# fires when the 3-month average of the national unemployment rate rises
# >=0.50pp above its own low over the trailing 12 months -- a well-
# documented, historically reliable real-time recession signal. Tracks
# FRED's own SAHMREALTIME series directly (db/seeds_macro.sql) rather
# than recomputing the moving-average math from UNRATE ourselves -- it's
# the authoritative, point-in-time-correct version. User: "Implement Sahm
# rule (claudia sahm) unemployment rises by 0.5% on 3 month average vs
# lowest in last 12 months" -- a precise, standard definition, no
# clarification needed (unlike the vaguer gauge requests).
def _g_sahm_rule(ctx):
    series = ctx.get("sahm_rule")
    if not series:
        return None, None, "SAHMREALTIME unavailable"
    latest_date, v = series[0]
    return v >= 0.50, v, f"Sahm Rule {v:+.2f}pp (as of {latest_date.strftime('%b %Y')})"


# 2026-08-14 -- NFCI (Chicago Fed National Financial Conditions Index):
# standardized so 0 = average conditions, positive = tighter-than-average,
# negative = looser. Already tracked (db/seeds_macro.sql), unused by any
# gauge until now. Threshold 0 (not some arbitrary positive number) --
# checked the actual 2020+ history: NFCI has only gone positive during the
# Apr-May 2020 COVID crash (range -0.694 to +0.304 since 2020, avg -0.42)
# -- crossing zero at all has been a genuinely rare, crisis-level event in
# this era, not noise. User: "Build all 3."
def _g_nfci_tightening(ctx):
    series = ctx.get("nfci")
    if not series:
        return None, None, "NFCI unavailable"
    latest_date, v = series[0]
    return v > 0, v, f"NFCI {v:+.2f} (as of {latest_date.strftime('%b %d')})"


# 2026-08-14 -- initial jobless claims trending up -- a real-time labor-
# market-weakening signal that leads UNRATE/the Sahm Rule itself. Raw
# weekly ICSA is noisy (single-week swings of +-10%+ are routine), so this
# compares a 4-week average against the 4-week average from 4 weeks
# earlier (8-12 weeks back) rather than a single-point delta, filtering
# out routine week-to-week noise. User: "Build all 3."
def _g_claims_rising(ctx):
    series = ctx.get("icsa")
    if not series or len(series) < 12:
        return None, None, "Initial claims history unavailable"
    recent, prior = series[:4], series[8:12]
    if len(recent) < 4 or len(prior) < 4:
        return None, None, "Initial claims history unavailable"
    recent_avg = sum(v for _, v in recent) / 4
    prior_avg = sum(v for _, v in prior) / 4
    if not prior_avg:
        return None, None, "Initial claims history unavailable"
    pct_chg = (recent_avg - prior_avg) / prior_avg * 100
    return pct_chg >= 10, pct_chg, (
        f"Claims 4wk avg {recent_avg/1000:.0f}k vs 8wk-ago {prior_avg/1000:.0f}k ({pct_chg:+.0f}%)"
    )


def _g_dollar_strong(ctx):
    v = _rr_pos_sym(ctx, "$DXY")
    if v is None:
        return None, None, "DXY range unavailable"
    return v >= 0.85, v, f"DXY {v*100:.0f}% of range"


# 2026-08-14 -- Yen carry-trade unwind risk. Investors borrow JPY (cheap
# funding currency) to buy higher-yielding assets elsewhere; a sharp JPY
# appreciation makes the loan more expensive to repay, forcing leveraged
# unwinds (sell the assets, buy back JPY) that push JPY even higher --
# a self-reinforcing cascade (real case study: Aug 2024, BOJ surprise
# hike + weak US labor data -> fast USD/JPY plunge -> Nikkei's worst day
# since 1987, S&P/Nasdaq hit within the same week). /6J (CME JPY futures,
# quoted USD-per-JPY) rising sharply in one day IS that appreciation --
# fires at >=1.0%. User: "what can go wrong with this and how to detect?
# investors have borrowed money from economies with low interest rates
# such as Japan or Switzerland..." -> "build it".
def _g_jpy_carry_unwind(ctx):
    chg = ctx["quote_chg"].get("/6J")
    if chg is None:
        return None, None, "/6J %change unavailable"
    return chg >= 1.0, chg, f"JPY futures {chg:+.1f}% (carry-unwind risk if leveraged JPY-funded positions get squeezed)"


# 2026-08-14 -- ISM PMI is a diffusion index: >50 = expansion, <50 =
# contraction. "Well below 50" (not just a marginal 48-49 dip) is the read
# that actually signals a meaningfully shrinking sector -- 45 as the
# cutoff (a defensible, commonly-used "well below" line, not a single
# universal standard; adjustable). No free feed exists for the real print
# (ISM stopped freely redistributing it) -- value comes from
# ref_indicator_actual, hand-entered via the Indicator/Event panel. User:
# "ISM PMIs are well below 50" -> "Manual entry... do we need to do this
# wholestically... for other readings?" -> "yes, build it."
def _g_ism_mfg_contraction(ctx):
    r = ctx.get("ism_mfg")
    if r is None:
        return None, None, "ISM Mfg actual not entered"
    obs_date, v = r
    return v < 45, v, f"ISM Mfg {v:.1f} (as of {obs_date.strftime('%b %Y')})"


def _g_ism_svcs_contraction(ctx):
    r = ctx.get("ism_svcs")
    if r is None:
        return None, None, "ISM Svcs actual not entered"
    obs_date, v = r
    return v < 45, v, f"ISM Svcs {v:.1f} (as of {obs_date.strftime('%b %Y')})"


def _g_oil_shock(ctx):
    """2026-12-24, user: oil volatility only. Oil at the top or bottom of its range no longer fires it (value stays the
    WTI range position)."""
    ovx = _vol_value(ctx, "OVX:CGI")
    th = ctx["vol"].get("OVX:CGI")
    if ovx is None or th is None:
        return None, None, "OVX unavailable"
    fired = ovx > th["high"]
    return fired, _rr_pos_sym(ctx, "/CL"), f"OVX {ovx:.0f} vs elevated>{th['high']:.0f}"


def _g_vrp_gone(ctx):
    v = ctx.get("vrp")
    if v is None:
        return None, None, "VRP unavailable (needs rv21 backfill)"
    # 2026-12-24, user: not counted while VIX is calm (under its low line); the gap then only reflects a rough month past.
    vix, th = _vol_value(ctx, "VIX"), (ctx.get("vol") or {}).get("VIX")
    if v <= 0 and vix is not None and th is not None and vix < th["low"]:
        return False, v, f"VRP {v:+.1f} (VIX - RV21); not counted, VIX {vix:.1f} is under {th['low']:.0f}"
    return v <= 0, v, f"VRP {v:+.1f} (VIX - RV21)"


# 2026-10-19, user-directed: volatility-control / CTA / risk-parity funds size their stock holding to realized volatility
# (typically the higher of the 1M and 3M readings), so they SELL when 1M is above 3M AND 1M is still rising. 1M above 3M but
# falling = they are buying; 1M rising but still below 3M = they have not started selling. "Rising" = higher than 5 sessions
# ago. Same rule drives the "Vol funds" line in web/spx_rv.js's popup.
def _g_vol_funds_selling(ctx):
    h = ctx.get("rv_hist") or []
    if len(h) < 6 or h[0][1] is None:
        return None, None, "SPX realized vol (1M/3M) unavailable"
    rv1, rv3, prior = h[0][0], h[0][1], h[5][0]
    chg = rv1 - prior
    fired = rv1 > rv3 and chg > 0
    state = "SELLING" if fired else "not selling"
    return fired, chg, (f"Vol funds {state}: 1M {rv1:.1f}% vs 3M {rv3:.1f}%, 1M {'up' if chg > 0 else 'down'} "
                        f"{abs(chg):.1f} pts over 5 sessions")


# 2026-12-01, user-directed: the good-news mirror of vol_funds_selling (informational, weight 0). 2026-12-05: it waited for
# 1M to cross below 3M; funds size on the HIGHER of the two, so they buy as soon as that figure falls (market_window rule).
def _g_vol_funds_buying(ctx):
    h = ctx.get("rv_hist") or []
    if len(h) < 6 or h[0][1] is None or h[5][1] is None:
        return None, None, "SPX realized vol (1M/3M) unavailable"
    (rv1, rv3), (p1, p3) = h[0], h[5]
    gap = rv1 - rv3
    state, chg = vol_fund_state(rv1, rv3, p1, p3)
    head = (f"Vol funds {'buying' if state == 'buying' else 'not buying'}: 1M {rv1:.1f}% vs 3M {rv3:.1f}%, the higher one "
            f"{'down' if chg < 0 else 'up'} {abs(chg):.1f} pts over 5 sessions")
    t = ctx.get("rv_tomorrow")
    if gap >= 0 and t is not None:
        head += (f". 1M can drop below 3M tomorrow if SPX moves less than {t['max_move']:.1f}%" if t["cross"]
                 else ". 1M will not drop below 3M tomorrow")
    return state == "buying", gap, head


# 2026-08-14 -- short-dated companion to _g_vrp_gone above -- same "implied
# vol discount gone negative" shape (VIX - RV21 <= 0), but VIX9D (CBOE
# 9-day/short-dated implied vol, etl/fetch_vix9d.py) vs rvol_10day (MSR's
# own 10-day realized vol) instead of the standard 30-day VIX vs 21-day
# realized. The short end of the vol curve moves first -- this can fire
# (and did, live: VIX9D 10.96 vs rvol_10day) before vrp_gone does on the
# same underlying dynamic. User: "Short dated volatility calendar -> close
# to 10 and Imp vol disc is -ve. Should not buy stocks" -> confirmed
# "Imp vol disc is implied vol vs hist vol" -> "use it" (VIX9D, not OCR).
def _g_short_vol_disc(ctx):
    vix9d, rv10 = ctx.get("vix9d"), ctx.get("rvol_10day")
    if vix9d is None or rv10 is None:
        return None, None, "VIX9D or rvol_10day unavailable"
    disc = vix9d - rv10
    return disc <= 0, disc, f"Short vol disc {disc:+.1f} (VIX9D {vix9d:.1f} - RV10 {rv10:.1f})"


# 2026-08-14 -- separate, absolute-level companion to _g_short_vol_disc
# above -- that one is RELATIVE (VIX9D vs realized vol); this one is
# VIX9D's own level against its typical 10-30 range, low end only. User:
# "Typically ranges from 10 to 30. 10 - sell stocks. 30 - buy stocks" --
# only the low/bearish end fires here (Risk Dial gauges only ever fire on
# caution/reduce-budget conditions; there's no mechanism for a fired gauge
# to signal "buy" the way the 30-end would need to -- discussed and user
# confirmed: "Low end only, as a Risk Dial gauge"). 12 (not a literal 10)
# as the cutoff -- a small buffer catching "near the low end" per the
# user's own "close to 10" framing of the live reading that prompted this,
# rather than requiring VIX9D to touch the exact floor.
def _g_short_vol_low(ctx):
    v = ctx.get("vix9d")
    if v is None:
        return None, None, "VIX9D unavailable"
    return v <= 12, v, f"VIX9D {v:.1f} (low end of its typical 10-30 range)"


def _flip_note(f) -> str:
    """Detail-text only (does not change whether the gauge fires): where SPX sits vs the GEX flip line."""
    if not f:
        return ""
    s = f"; SPX {f['spx']:.0f} is {abs(f['diff']):.0f} pts {f['side']} the flip line {f['flip']:.0f} ({'steadier' if f['side'] == 'above' else 'jumpier'} side)"
    if f["crossed"]:
        s += f" -- CROSSED to {f['side']} the flip since last close"
    elif f["near"]:
        s += " -- near the flip"
    return s


def _spx_below_flip(ctx) -> bool:
    f = ctx.get("spx_flip")
    return bool(f) and f["side"] == "below"


# 2026-12-24, user: the gamma gauge's points follow how negative the throttle is. Below GAMMA_FULL = all of the row's
# points; below market_window.DEEP_GAMMA (-5) = half; between that and zero = shown as a warning, no points. SPX below
# the flip line counts at least half.
# 2026-12-25, user: with Bearish fund flows the same two steps take 2 and 3 points instead of 1 and 2 (row weight 2).
# The row still counts as its own weight in the total.
GAMMA_BEARISH_SHARE = {0.0: 0.0, 0.5: 1.0, 1.0: 1.5}
GAMMA_FULL = -15.0


def _gamma_share(ctx) -> float:
    v = ctx.get("gamma_throttle")
    share = 0.0 if v is None else 1.0 if v < GAMMA_FULL else 0.5 if v < DEEP_GAMMA else 0.0
    if _spx_below_flip(ctx):
        share = max(share, 0.5)
    return GAMMA_BEARISH_SHARE[share] if ctx.get("flow_light") == "Bearish" else share


# 2026-12-25, user: weak week on top of negative gamma adds 3 / 2 / 1 points (row weight 3) by fund flows.
def _weak_week_share(ctx) -> float:
    return {"Bearish": 1.0, "Bullish": 1 / 3}.get(ctx.get("flow_light"), 2 / 3)


# gauge_key -> share of the row's points to apply while it is fired
FIRED_SHARE = {"gamma_negative": _gamma_share, "weak_week_gamma": _weak_week_share}


def _g_weak_week_gamma(ctx):
    """Week after monthly expiry while the gamma gauge takes points (throttle below -5 or SPX below the flip line)."""
    view = ctx.get("window_view")
    if not view or (ctx.get("gamma_throttle") is None and not _spx_below_flip(ctx)):
        return None, None, "market window or gamma unavailable"
    weak = "WINDOW_OF_WEAKNESS" in view["tags"]
    fired = weak and _gamma_share(ctx) > 0
    detail = (f"{view['date']:%a %b %d} {'is' if weak else 'is not'} in a weak week, "
              f"fund flows {ctx.get('flow_light') or 'unknown'}")
    return fired, None, detail


def _g_gamma_negative(ctx):
    # 2026-10-22 -- the throttle is a snapshot from the morning report (nobody updates it during the day), but the flip line is the
    # price where dealer gamma is zero: SPX below it means dealers are in negative gamma NOW. So either one fires the gauge.
    v = ctx.get("gamma_throttle")
    below = _spx_below_flip(ctx)
    if v is None and not below:
        return None, None, "gamma_throttle unavailable"
    if below and (v is None or v >= 0):
        f = ctx["spx_flip"]
        thr = f"; the throttle {v:+.2f} is this morning's report" if v is not None else ""
        return True, v, (f"SPX {f['spx']:.0f} is {abs(f['diff']):.0f} pts below the flip line {f['flip']:.0f} -- dealers are in negative gamma now{thr}"
                         + (" -- CROSSED to below the flip since last close" if f["crossed"] else ""))
    return v < 0 or below, v, f"Dealer gamma throttle {v:+.2f}" + _flip_note(ctx.get("spx_flip"))


# 2026-08-14 -- "neutral zone" companion to _g_gamma_negative above,
# mirroring the vix_chop/move_chop pattern -- a macro note's own framing
# ("SPX has slipped back into neutral dealer gamma -- the supportive,
# mean-reverting hedging flows that normally buffer large moves are
# fading") described neutral as ALREADY a meaningful shift, before gamma
# actually turns negative. Band is 0 to 2 specifically (not -2 to 2) so it
# never overlaps _g_gamma_negative's own <0 trigger -- each gamma_throttle
# reading fires at most one of the two gauges, never both. Calibrated
# against real history: gamma_throttle has ranged -11.61 to +17.40
# (n=27, avg +4.4); 0-2 sits right at the observed transition zone (e.g.
# 2026-07-31 printed -1.94, the day before a -11.61 print).
def _g_gamma_neutral(ctx):
    v = ctx.get("gamma_throttle")
    if v is None:
        return None, None, "gamma_throttle unavailable"
    if _spx_below_flip(ctx):   # below the flip _g_gamma_negative already fires; keep the two from both firing
        return False, v, f"Dealer gamma throttle {v:+.2f}" + _flip_note(ctx.get("spx_flip"))
    return 0 <= v <= 2, v, f"Dealer gamma throttle {v:+.2f} (neutral zone -- hedging support fading)" + _flip_note(ctx.get("spx_flip"))


# 2026-08-14 -- USD's rolling 30d correlation vs gold/SPX weakening from
# its normal strongly-negative level -- signals something other than
# dollar strength is driving that asset. Threshold -0.3 (meaningfully
# weaker than "strongly negative", not just a noisy tick off -0.7ish).
# User inferred the underlying idea from a macro note's own "-0.91 inverse
# USD/Bitcoin correlation" framing -> "instead of USD/Bitcoin, can you do
# USD/gold? USD/stocks?"
def _g_usd_gold_decorrelation(ctx):
    v = ctx.get("usd_corr", {}).get("gold")
    if v is None:
        return None, None, "USD-Gold correlation unavailable"
    return v > -0.3, v, f"USD-Gold 30d corr {v:+.2f} (normally strongly negative)"


# 2026-12-24, user: a clear break only (above -0.10); at -0.30 it was on about half of all days.
def _g_usd_spx_decorrelation(ctx):
    v = ctx.get("usd_corr", {}).get("spx")
    if v is None:
        return None, None, "USD-SPX correlation unavailable"
    return v > -0.1, v, f"USD-SPX 30d corr {v:+.2f} (normally strongly negative)"


def _g_breadth_deteriorating(ctx):
    pct = ctx.get("pct_above_sma50")
    chg = ctx.get("pct_above_sma50_5d_chg")
    if pct is None or chg is None:
        return None, pct, "breadth unavailable"
    return (pct < 40 and chg < 0), pct, f"{pct:.0f}% above 50-DMA ({chg:+.0f}pp/5d)"


def _g_gold_vol_elevated(ctx):
    v = _vol_value(ctx, "GVZ:CGI")
    th = ctx["vol"].get("GVZ:CGI")
    if v is None or th is None:
        return None, v, "GVZ unavailable"
    return v > th["high"], v, f"GVZ {v:.0f} vs elevated>{th['high']:.0f}"


def _g_volume_breadth_weak(ctx):
    """Phase 4.1 -- NULL/None until hist_internals ($UVOL/$DVOL) is flowing.
    Seeded is_active=FALSE in ref_risk_gauge until then."""
    vb = ctx.get("vol_breadth")
    if vb is None:
        return None, None, "hist_internals not yet flowing"
    return vb < 0.35, vb, f"up/down volume breadth {vb:.2f}"


# ---------------------------------------------------------------------------
# TASK_146 -- positioning gauges (Addendum H). Shipped is_active=FALSE in
# ref_risk_gauge; the loop in evaluate_gauges() below already skips any
# gauge_key whose row isn't active, so these are inert until the user flips
# the flag -- no extra gating needed here.
# ---------------------------------------------------------------------------

def _g_lists_derisking(ctx):
    mr = ctx.get("market_read") or {}
    breadth = mr.get("breadth_4wk") or {}
    pct = mr.get("settings", {}).get("rd_lists_derisk_pct", 25)
    down = []
    evaluated = 0
    for source_code, b in breadth.items():
        if not b or not b.get("prior"):
            continue
        evaluated += 1
        chg = (b["cur"] - b["prior"]) / abs(b["prior"]) * 100 if b["prior"] else 0
        if chg <= -pct:
            down.append(source_code)
    if evaluated < 3:
        return None, None, "not enough list history to evaluate de-risking"
    fired = len(down) >= 3
    return fired, len(down), f"{len(down)}/{evaluated} lists down >{pct:.0f}% vs ~4wk ago ({', '.join(down) or 'none'})"


def _g_etf_net_short(ctx):
    mr = ctx.get("market_read") or {}
    b = (mr.get("breadth_4wk") or {}).get("ETF")
    if not b:
        return None, None, "ETF Pro breadth unavailable"
    net = b["cur"]
    return net <= 0, net, f"ETF Pro net {net:+d}"


def _g_sss_book_collapse(ctx):
    mr = ctx.get("market_read") or {}
    rows = mr.get("sss_total_rows") or []
    if not rows or (rows[0][0] - rows[-1][0]).days < 21:
        return None, None, "SSS breadth unavailable (needs about 4 weeks of history)"
    cur = rows[0][1]
    high4 = max(n for _d, n in rows if n is not None)
    pct = mr.get("settings", {}).get("rd_sss_collapse_pct", 40)
    if not high4:
        return None, None, "SSS breadth unavailable"
    drop = (high4 - cur) / high4 * 100
    return drop >= pct, drop, f"SSS rows {cur} vs 4wk high {high4} (-{drop:.0f}%)"


def _g_rr_flip_day(ctx):
    mr = ctx.get("market_read") or {}
    rows = mr.get("rr_flip_rows") or []
    if not rows:
        return None, None, "RR flip history unavailable"
    min_flips = mr.get("settings", {}).get("rd_rr_flip_min", 9)
    hits = [(d, f) for d, f in rows if f is not None and f >= min_flips]
    fired = bool(hits)
    if hits:
        detail = "; ".join(f"{d.isoformat()} ({f})" for d, f in hits)
        return True, hits[0][1], f"RR flip day(s) in the last 3 sessions: {detail}"
    latest = rows[0][1]
    return False, latest, f"RR flips {latest if latest is not None else 'n/a'} (last session, threshold {min_flips:.0f})"


def _g_lists_quad_conflict(ctx):
    mr = ctx.get("market_read") or {}
    n = mr.get("n_quad_conflicts")
    if n is None:
        return None, None, "theme stance unavailable"
    min_conflicts = mr.get("settings", {}).get("rd_conflict_min", 4)
    themes = mr.get("conflict_themes") or []
    return n >= min_conflicts, n, f"{n} themes conflict with the Quad playbook ({', '.join(themes) or 'none'})"


def _g_exposed_bear_themes(ctx):
    mr = ctx.get("market_read") or {}
    risk_value = mr.get("risk_value")
    bear_dollar = mr.get("bear_theme_dollar")
    if not risk_value:
        return None, None, "portfolio risk $ unavailable"
    pct = bear_dollar / risk_value * 100
    threshold = mr.get("settings", {}).get("rd_exposed_pct", 15)
    return pct >= threshold, pct, f"${bear_dollar:,.0f} in bear-stance themes ({pct:.0f}% of risk $)"


# 2026-09-24, user-directed: "Gernerally Quad 2 is good for risk assets but
# there is a caveat. if inflation/energy/rates all going up too much too
# fast, it is not good for risk assets." See the module-level comment above
# (near the old QUAD2_OVERHEAT_DAYS constant) for the full reasoning and the
# 2026-09-24 outlook-tag redesign. Only evaluates/fires when the dashboard's
# own dominant-quad read (_dominant_quad) is 2 -- every other quad returns a
# quiet (not-fired) reading, since the caveat is specifically about Quad 2's
# own playbook, not a general inflation/energy/rates gauge.
def _g_quad2_overheat(ctx):
    quad = ctx.get("dominant_quad")
    if quad is None:
        return None, None, "Quad regime unavailable"
    if quad != 2:
        return False, quad, f"Quad {quad} (this caveat only applies in Quad 2)"

    rr = ctx["rr"]
    tnx_outlook = (rr.get("TNX:CGI") or {}).get("outlook")
    tyx_outlook = (rr.get("TYX:CGI") or {}).get("outlook")
    wti_outlook = (rr.get("/CL") or {}).get("outlook")
    if tnx_outlook is None or tyx_outlook is None or wti_outlook is None:
        return None, None, "Quad 2, but rates/energy outlook unavailable to check the overheat caveat"

    nowcast = ctx.get("he_cpi_nowcast") or []
    if len(nowcast) < 2:
        return None, None, "Quad 2, but Hedgeye inflation nowcast history unavailable to check the overheat caveat"
    (latest_date, latest_val), (_prior_date, prior_val) = nowcast[0], nowcast[1]
    inflation_hot = latest_val > prior_val

    rates_hot = str(tnx_outlook).upper() == "BULLISH" and str(tyx_outlook).upper() == "BULLISH"   # drv_rr.outlook mixes BULLISH / Bullish
    energy_hot = str(wti_outlook).upper() == "BULLISH"

    fired = rates_hot and energy_hot and inflation_hot
    parts = (f"10Y {tnx_outlook or 'n/a'}/30Y {tyx_outlook or 'n/a'}, "
             f"WTI {wti_outlook or 'n/a'}, "
             f"CPI nowcast {latest_val:+.2f}% y/y ({'up' if inflation_hot else 'down'} "
             f"from {prior_val:+.2f}%)")
    if fired:
        detail = (f"Quad 2, but inflation/energy/rates are overheating together ({parts}) "
                  "-- historically bad for risk assets despite Quad 2 usually being favorable")
    else:
        detail = f"Quad 2 ({parts} -- not overheating)"
    return fired, latest_val, detail


def _g_quad_growth_break(ctx):
    """2026-10-19 -- Growth signals breaking the Quad: the reference (60-day) Quad expects growth UP (Quad 1 or 2) but the market
    growth meter (drv_quad_check) is at or below -20 for the confirm days. The risk-off half of a Quad transition only; other
    directions are not risk for sizing. Ships inactive (ref_risk_gauge.is_active = FALSE) until the forward-return test is run."""
    hist = ctx.get("quad_check_hist") or []
    if not hist or hist[0].get("growth_score") is None or hist[0].get("ref_quad") is None:
        return None, None, "Quad market check unavailable"
    ref = hist[0]["ref_quad"]
    if ref not in (1, 2):
        return False, float(hist[0]["growth_score"]), f"Quad {ref}: growth is already expected down"
    need = 2   # confirm days (quad_check_confirm_days default)
    recent = [float(h["growth_score"]) for h in hist[:need] if h.get("growth_score") is not None]
    fired = len(recent) >= need and all(v <= -20 for v in recent)
    g = float(hist[0]["growth_score"])
    return fired, g, (f"Quad {ref} expects growth up; market growth meter {g:+.0f}" +
                      (" (at or below -20 for 2 dates)" if fired else " (not broken)"))


def _g_quad_transition(ctx):
    """2026-11-21, user-directed -- the Quad market check's own transition label (drv_quad_check.label_shown, which already needs
    quad_check_confirm_days dates in a row) is TRANSITION: transition risk 60 or more against the dashboard's 60-day Quad. Unlike
    quad_growth_break it also catches an inflation-led break. Weight 1 so the two together do not double-count the same story."""
    hist = ctx.get("quad_check_hist") or []
    if not hist or hist[0].get("risk") is None or hist[0].get("ref_quad") is None:
        return None, None, "Quad market check unavailable"
    risk, ref = float(hist[0]["risk"]), hist[0]["ref_quad"]
    fired = hist[0].get("label_shown") == "TRANSITION"
    return fired, risk, (f"Transition risk {risk:.0f}/100 against Quad {ref}" +
                         (" (transition likely, confirmed)" if fired else " (below 60 or not yet confirmed)"))


def _record_gap(price: float, record: float, side: str) -> float:
    """Percent of the record still to go (<= 0 means at or past it)."""
    if side == "high":
        return (record - price) / abs(record) * 100.0
    return (price - record) / abs(record) * 100.0


def _g_markets_at_records(ctx):
    recs = ctx.get("records") or []
    if not recs:
        return None, None, "no record-level data"
    hits, closest = [], None
    for r in recs:
        for side, rec, dt in (("high", r["high"], r["high_date"]), ("low", r["low"], r["low_date"])):
            if rec is None or (side == "low" and (not r["use_low"] or rec <= 0)):
                continue
            gap = _record_gap(r["price"], rec, side)
            where = "at a new record" if gap <= 0 else f"{gap:.1f}% from it"
            txt = f"{r['label']} {r['price']:,.2f} vs record {side} {rec:,.2f} ({dt}), {where}"
            if gap <= r["near_pct"]:
                hits.append((gap, txt))
            if closest is None or gap < closest[0]:
                closest = (gap, txt)
    if hits:
        hits.sort(key=lambda h: h[0])
        return True, float(len(hits)), "; ".join(t for _g, t in hits)
    return False, 0.0, f"Closest: {closest[1]}" if closest else "no record-level data"


GAUGES: list[tuple[str, Callable]] = [
    ("markets_at_records", _g_markets_at_records),
    ("quad_growth_break", _g_quad_growth_break),
    ("quad_transition", _g_quad_transition),
    ("spx_top_range", _g_spx_top_range),
    ("spx_bottom_range", _g_spx_bottom_range),
    ("vix_spx_divergence", _g_vix_spx_divergence),
    ("vix_elevated", _g_vix_elevated),
    ("vix_jump", _g_vix_jump),
    ("short_vol_spike", _g_short_vol_spike),
    ("event_hedging", _g_event_hedging),
    ("opex_monthly", _g_opex_monthly),
    ("opex_quarterly", _g_opex_quarterly),
    ("econ_events", _g_econ_events),
    ("month_end_window", _g_month_end_window),
    ("hedge_removal_rally", _g_hedge_removal_rally),
    ("rally_fuel_spent", _g_rally_fuel_spent),
    ("vix_chop", _g_vix_chop),
    ("vxn_chop", _g_vxn_chop),
    ("vxn_elevated", _g_vxn_elevated),
    ("rvx_chop", _g_rvx_chop),
    ("rvx_elevated", _g_rvx_elevated),
    ("move_elevated", _g_move_elevated),
    ("move_chop", _g_move_chop),
    ("credit_stress", _g_credit_stress),
    ("ig_spread_widening", _g_ig_spread_widening),
    ("bbb_spread_widening", _g_bbb_spread_widening),
    ("credit_equity_divergence", _g_credit_equity_divergence),
    ("yield_level_watch", _g_yield_level_watch),
    ("curve_inverting", _g_curve_inverting),
    ("3m10y_inverted", _g_3m10y_inverted),
    ("sahm_rule", _g_sahm_rule),
    ("nfci_tightening", _g_nfci_tightening),
    ("claims_rising", _g_claims_rising),
    ("dollar_strong", _g_dollar_strong),
    ("jpy_carry_unwind", _g_jpy_carry_unwind),
    ("ism_mfg_contraction", _g_ism_mfg_contraction),
    ("ism_svcs_contraction", _g_ism_svcs_contraction),
    ("oil_shock", _g_oil_shock),
    ("vrp_gone", _g_vrp_gone),
    ("short_vol_disc", _g_short_vol_disc),
    ("short_vol_low", _g_short_vol_low),
    ("vol_funds_selling", _g_vol_funds_selling),
    ("vol_funds_buying", _g_vol_funds_buying),
    ("gamma_negative", _g_gamma_negative),
    ("gamma_neutral", _g_gamma_neutral),
    ("usd_gold_decorrelation", _g_usd_gold_decorrelation),
    ("usd_spx_decorrelation", _g_usd_spx_decorrelation),
    ("breadth_deteriorating", _g_breadth_deteriorating),
    ("gold_vol_elevated", _g_gold_vol_elevated),
    ("volume_breadth_weak", _g_volume_breadth_weak),
    ("lists_derisking", _g_lists_derisking),
    ("etf_net_short", _g_etf_net_short),
    ("sss_book_collapse", _g_sss_book_collapse),
    ("rr_flip_day", _g_rr_flip_day),
    ("lists_quad_conflict", _g_lists_quad_conflict),
    ("exposed_bear_themes", _g_exposed_bear_themes),
    ("quad2_overheat", _g_quad2_overheat),
]


def spx_vs_average(session: Session, as_of_date: date, n: int) -> Optional[tuple]:
    """(S&P price, average of the last n daily closes up to the date), or None when history is short. On the latest date the
    price is today's live one (drv_quote); on an older date it is that day's close (drv_quote rows of past dates can hold a
    later price)."""
    rows = session.execute(text("""
        SELECT DISTINCT ON (export_date) export_date, last_price FROM hist_td
        WHERE tos_symbol = 'SPX' AND last_price IS NOT NULL AND export_date <= :d
        ORDER BY export_date DESC, sequence DESC LIMIT :n
    """), {"d": as_of_date, "n": n}).all()
    if len(rows) < n:
        return None
    last = float(rows[0][1])
    if as_of_date == session.execute(text("SELECT MAX(export_date) FROM hist_td")).scalar():
        live = session.execute(text("SELECT last_price FROM drv_quote WHERE tos_symbol = 'SPX' AND as_of_date = :d"),
                               {"d": as_of_date}).scalar()
        if live is not None:
            last = float(live)
    return last, sum(float(r[1]) for r in rows) / n


def _g_spx_below_20d(ctx):
    """2026-12-04, user: S&P below its 20-day average. Weight 0 -- it takes no points; while on, compute_budget holds the
    dial at Caution or lower (CAUTION_CAP_GAUGES)."""
    v = ctx.get("spx_vs_20d")
    if v is None:
        return None, None, "not enough S&P history for a 20-day average"
    last, avg = v
    gap = (last / avg - 1) * 100
    side = "below" if last < avg else "above"
    return last < avg, round(gap, 2), f"S&P {last:,.0f} is {abs(gap):.1f}% {side} its 20-day average ({avg:,.0f})"


GAUGES.append(("spx_below_20d", _g_spx_below_20d))

MARKET_MAX_AGE_MIN = 360   # futures come with the 8:00 / 9:00 / 9:15 fetches, index prices with 10:00 / 3:00; longest gap 5 hours
# The same three prices the dashboard's market chips show: (name, index symbol in drv_quote)
MARKET_CHIPS = [("S&P", "SPX"), ("Nasdaq", "$COMP"), ("Russell", "RUT")]


def futures_state(session: Session, as_of_date: date, now_et: Optional[datetime] = None) -> Optional[dict]:
    """How the market is doing now: from 9:30 ET the index prices of the market chips (drv_quote, loaded today after the
    open), before that the index futures. {'kind': 'Market'|'Futures', 'items': [(name, pct)], 'levels': {name: price},
    'fresh': bool, 'down_pct': float}. Current conditions only, so None for any date but the latest one."""
    if as_of_date != session.execute(text("SELECT MAX(export_date) FROM hist_td")).scalar():
        return None
    now_et = now_et or datetime.now(ZoneInfo("America/New_York"))
    kind, rows = "Futures", []
    if is_trading_day(now_et.date()) and (now_et.hour, now_et.minute) >= (9, 30):
        got = {r.tos_symbol: r for r in session.execute(text(
            "SELECT tos_symbol, last_price AS price, net_chng, EXTRACT(EPOCH FROM (LOCALTIMESTAMP - loaded_at)) / 60 AS age "
            "FROM drv_quote WHERE as_of_date = :d AND tos_symbol = ANY(:syms) AND loaded_at >= :since"),
            {"d": as_of_date, "syms": [s for _n, s in MARKET_CHIPS],
             "since": datetime.combine(now_et.date(), time(9, 30))})}
        # % from the point change: drv_quote.pct_change is a fraction on some days and a percent on others
        rows = [(n, float(got[s].net_chng) / float(got[s].price - got[s].net_chng) * 100, float(got[s].price), float(got[s].age))
                for n, s in MARKET_CHIPS if s in got and got[s].net_chng is not None and got[s].price is not None]
        if rows:
            kind = "Market"
    if not rows:
        rows = [(r.name, float(r.pct_change), float(r.last_price), float(r.age)) for r in session.execute(text(
            "SELECT name, pct_change, last_price, EXTRACT(EPOCH FROM (now() - quote_time)) / 60 AS age FROM cache_futures_quote "
            "WHERE tos_symbol LIKE '/%' ORDER BY CASE tos_symbol WHEN '/ES' THEN 1 WHEN '/NQ' THEN 2 ELSE 3 END"))]
    if not rows:
        return None
    down = session.execute(text("SELECT setting_value FROM ref_settings WHERE setting_name = 'rd_futures_down_pct'")).scalar()
    # 2026-12-28, user: this morning's worst pre-open futures price holds all day; a trading day with no morning
    # reading (from 8:00) is flagged instead of passing as fine.
    am = [(r.name, float(r.am_low_pct)) for r in session.execute(text(
        "SELECT name, am_low_pct FROM cache_futures_quote WHERE am_date = :t AND am_low_pct IS NOT NULL "
        "ORDER BY am_low_pct"), {"t": now_et.date()})]
    am_down = session.execute(text("SELECT setting_value FROM ref_settings WHERE setting_name = 'rd_futures_am_down_pct'")).scalar()
    return {"kind": kind, "items": [(r[0], r[1]) for r in rows], "levels": {r[0]: r[2] for r in rows},
            "fresh": max(r[3] for r in rows) <= MARKET_MAX_AGE_MIN, "down_pct": float(down or 1.0),
            "am": am, "am_down_pct": float(am_down or 0.5),
            "am_missing": is_trading_day(now_et.date()) and now_et.hour >= 8 and not am}


def _g_futures_down(ctx):
    """2026-12-04, user: the market (before 9:30: its futures) well down right now. Weight 0; holds the dial at Caution (CAUTION_CAP_GAUGES)."""
    f = ctx.get("futures")
    morning = [(n, p) for n, p in (f or {}).get("am", []) if p <= -f["am_down_pct"]]
    if morning:     # 2026-12-28: stays on for the rest of the day, whatever the market does later
        return True, round(morning[0][1], 2), "futures were down this morning: " + ", ".join(f"{n} {p:+.1f}%" for n, p in morning)
    if f is None or not f["fresh"]:
        return None, None, "no current futures or index price"
    worst = min(p for _n, p in f["items"])
    detail = ", ".join(f"{n} {p:+.1f}%" for n, p in f["items"])
    kind = f.get("kind", "Futures").lower()
    return worst <= -f["down_pct"], round(worst, 2), f"{kind} {detail} (holds at {f['down_pct']:.1f}% down)"


GAUGES.append(("futures_down", _g_futures_down))


def _g_futures_missing(ctx):
    """2026-12-28, user: a trading day with no morning futures reading must not read Clear. Weight 0; holds Caution."""
    f = ctx.get("futures")
    if f is None:
        return None, None, "latest date only"
    missing = bool(f.get("am_missing"))
    return missing, None, "no futures reading for this morning" if missing else "morning futures were read"


GAUGES.append(("futures_missing", _g_futures_missing))

def window_gauge(view: Optional[dict]) -> tuple:
    """2026-12-05, user: the market-window box says "Be very careful". view = etl.market_window.day_view() result."""
    if not view:
        return None, None, "market window unavailable"
    why = ", ".join(view["forced"]) or f"{view['score']} points"
    if view.get("major"):
        why += f": {view['major']}"
    day = f"{view['date']:%a %b %d}"
    return view["level"] == "VERY", float(view["score"]), f"{day} is '{view['level_label']}' ({why})"


def load_vix_live(session: Session, as_of_date: date) -> Optional[dict]:
    try:
        from etl.market_window import vix_live
        with session.begin_nested():
            return vix_live(session, as_of_date)
    except Exception:
        log.exception("live VIX failed (non-fatal)")
        return None


def load_window_view(session: Session, as_of_date: date) -> Optional[dict]:
    try:
        from etl.market_window import day_view, target_day
        with session.begin_nested():
            return day_view(session, target_day(session, as_of_date))
    except Exception:
        log.exception("market window view failed (non-fatal)")
        return None


def _g_very_careful_day(ctx):
    return window_gauge(ctx.get("window_view"))


GAUGES.append(("very_careful_day", _g_very_careful_day))


def _g_gamma_flow_danger(ctx):
    """2026-12-05, user: negative gamma with Bearish fund flows = fast drops, the most dangerous mix. Weight 0; holds the
    dial at Defensive (DEFENSIVE_CAP_GAUGES). Same report inputs as the "How careful" box."""
    view = ctx.get("window_view")
    inp = (view or {}).get("inputs") or {}
    gamma, flow = inp.get("gamma"), inp.get("flow")
    if gamma is None or flow is None:
        return None, None, "no current market report for gamma and fund flows"
    fired = deep_negative(gamma, inp.get("throttle")) and flow == "Bearish"
    detail = f"Gamma {gamma}, fund flows {flow} (report {inp['report_date']:%b %d})"
    from etl.market_window import report_wait_started
    if inp["report_date"] < view["date"] and report_wait_started(view["date"]):
        detail += f", waiting for the {view['date']:%b %d} report"
    return fired, None, detail + (": fast drops, the most dangerous mix" if fired else "")


GAUGES.append(("gamma_flow_danger", _g_gamma_flow_danger))
GAUGES.append(("weak_week_gamma", _g_weak_week_gamma))


def _g_spx_jumpy(ctx):
    """2026-12-25, user: the "How careful" box's "jumpy lately" reading, shown on the dial as a warning. Weight 0."""
    inp = (ctx.get("window_view") or {}).get("inputs") or {}
    if inp.get("jumpy") is None:
        return None, None, "not enough S&P history"
    detail = (f"The S&P's last 10 days swung more than on {inp['rv_rank']:.0f}% of days in the past year "
              f"(warns from {inp['jumpy_cut']:.0f}%)")
    return inp["jumpy"], round(inp["rv_rank"], 0), detail


GAUGES.append(("spx_jumpy", _g_spx_jumpy))


def _g_year_down_december(ctx):
    """2026-12-25, user: in December of a year that was down, big falls have been far more common (S&P 1928-2025)."""
    view = ctx.get("window_view")
    if not view:
        return None, None, "market window unavailable"
    flag = next((f for f in view["inputs"]["flags"] if f["flag"] in ("YTD_UP", "YTD_DOWN")), None)
    if view["date"].month != 12:
        return False, None, "counts only in December"
    if flag is None:
        return None, None, "year-to-date S&P change unavailable"
    return flag["flag"] == "YTD_DOWN", flag["pct"], f"December: {flag['text'].lower()}"


GAUGES.append(("year_down_december", _g_year_down_december))


def _g_vix_falling_fast(ctx):
    """2026-12-05, user: VIX dropping hard during the day brings volatility-sizing funds in. Good news only, weight 0."""
    v = ctx.get("vix_live")
    if not v:
        return None, None, "no VIX price from today's session"
    return v["fast"], round(v["chg_pct"], 2), v["text"]


GAUGES.append(("vix_falling_fast", _g_vix_falling_fast))


def _g_vix_rising_today(ctx):
    """2026-12-25, user: the live counterpart of vix_falling_fast (the "How careful" box's "VIX today" line). Weight 0."""
    v = ctx.get("vix_live")
    if not v:
        return None, None, "no VIX price from today's session"
    return v["rising_fast"], round(v["chg_pct"], 2), v["text"]


GAUGES.append(("vix_rising_today", _g_vix_rising_today))


def load_sectors_live(session: Session, as_of_date: date) -> Optional[dict]:
    try:
        from etl.market_window import sectors_live
        with session.begin_nested():
            return sectors_live(session, as_of_date)
    except Exception:
        log.exception("live sectors failed (non-fatal)")
        return None


def _g_nowhere_to_hide(ctx):
    """2026-12-11, user: all 11 sectors down today, defensives too -> wait and watch, don't buy. Weight 0, holds at Caution.
    Market hours only (None outside them or without fresh prices)."""
    v = ctx.get("sectors_live")
    if not v:
        return None, None, "no sector prices from today's session"
    return v["fired"], v["n_down"], v["text"]


GAUGES.append(("nowhere_to_hide", _g_nowhere_to_hide))

# While one of these is on, the dial reads no better than Caution (79 is the top of that band).
CAUTION_CAP_GAUGES = {"spx_below_20d", "futures_down", "very_careful_day", "gamma_flow_danger", "nowhere_to_hide", "futures_missing"}
CAUTION_CAP = 79
# The stronger hold (also listed above so it shows with the other holds): no better than Defensive (54 = top of that band).
DEFENSIVE_CAP_GAUGES = {"gamma_flow_danger"}
DEFENSIVE_CAP = 54


def _risk_label(budget: Optional[int]) -> Optional[str]:
    if budget is None:
        return None
    if budget >= 80:
        return "CLEAR"
    if budget >= 55:
        return "CAUTION"
    if budget >= 30:
        return "DEFENSIVE"
    return "NOT INVESTABLE"


def compute_budget(gauges_fired: list[dict]) -> dict:
    """Pure weight-arithmetic step, extracted from evaluate_gauges() so it's
    unit-testable without a DB session (tests/test_risk_dial.py).

    fired=None gauges (data missing, can't evaluate) are excluded from BOTH
    the numerator and the denominator -- never counted as passing (spec 3.5).
    """
    fired_weight = 0.0
    evaluable_weight = 0.0
    for g in gauges_fired:
        if g.get("fired") is None:
            continue
        weight = float(g.get("weight") or 0)
        evaluable_weight += float(g.get("max_weight", weight) or 0)
        if g["fired"]:
            fired_weight += weight
    risk_budget = (max(0, round(100 * (1 - fired_weight / evaluable_weight)))
                   if evaluable_weight > 0 else None)
    if risk_budget is not None and any(g.get("fired") and g.get("key") in CAUTION_CAP_GAUGES for g in gauges_fired):
        risk_budget = min(risk_budget, CAUTION_CAP)
    if risk_budget is not None and any(g.get("fired") and g.get("key") in DEFENSIVE_CAP_GAUGES for g in gauges_fired):
        risk_budget = min(risk_budget, DEFENSIVE_CAP)
    return {
        "risk_budget": risk_budget,
        "risk_label": _risk_label(risk_budget),
        "fired_weight": fired_weight,
        "evaluable_weight": evaluable_weight,
    }


def evaluate_gauges(session: Session, as_of_date: date, extra_ctx: dict) -> tuple[list, dict]:
    """Returns (gauges_fired: list[dict], summary: dict).

    summary = {risk_budget, risk_label, fired_weight, evaluable_weight}
    """
    gauge_rows = session.execute(text(
        "SELECT gauge_key, label, weight, is_active FROM ref_risk_gauge"
    )).mappings().all()
    reg = {r["gauge_key"]: r for r in gauge_rows}

    ctx = build_context(session, as_of_date, extra_ctx)
    ctx["vol_breadth"] = extra_ctx.get("vol_breadth")
    ctx["spx_vs_20d"] = spx_vs_average(session, as_of_date, 20)
    ctx["futures"] = futures_state(session, as_of_date)
    ctx["window_view"] = load_window_view(session, as_of_date)
    ctx["vix_live"] = load_vix_live(session, as_of_date)
    ctx["sectors_live"] = load_sectors_live(session, as_of_date)

    gauges_fired: list[dict] = []

    for key, fn in GAUGES:
        row = reg.get(key)
        if row is None or not row["is_active"]:
            continue
        try:
            fired, value, detail = fn(ctx)
        except Exception as e:  # a single gauge crashing must not break the dial
            log.exception("risk gauge %s raised: %s", key, e)
            fired, value, detail = None, None, f"error evaluating gauge: {e}"
        weight = float(row["weight"])
        entry = {
            "key": key,
            "label": row["label"],
            "fired": fired,
            "weight": weight,
            "value": value,
            "detail": detail,
        }
        if fired and key in FIRED_SHARE:      # fewer points now, but the full row still counts in the total
            entry["max_weight"], entry["weight"] = weight, weight * FIRED_SHARE[key](ctx)
        amber_fn = AMBER_GAUGES.get(key)
        if amber_fn is not None and fired is False:
            try:
                amber = amber_fn(ctx)
            except Exception as e:
                log.exception("amber state for %s raised: %s", key, e)
                amber = None
            if amber:
                entry["amber"] = amber
        gauges_fired.append(entry)

    summary = compute_budget(gauges_fired)
    return gauges_fired, summary
