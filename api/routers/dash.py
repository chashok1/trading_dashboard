"""Dashboard, stks, actionable, portfolio, and per-symbol history endpoints."""
from __future__ import annotations

import json
import logging
import re
from datetime import datetime, timedelta
from decimal import Decimal
from typing import Optional

from fastapi import APIRouter, HTTPException, Query, Response
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from etl.db import session_scope
from etl.below_trend import no_trend_calls
from etl.cashflows import load_flows
from etl.derive_macro import _classify_style, _STANCE
from etl.ex_dividend import notes_for as ex_dividend_notes
from etl.not_trading import not_trading_notes
from etl.range_signs import signs_for

from api.models import (
    DashRow, DashSummary, StksRow, SymbolHistoryRow,
)
from api._helpers import _resolve_date, periodic_cap
from api._cache import cached as _cached


# ---------------------------------------------------------------------------
# Cash detection — applies to both hist_f (Fidelity) and hist_cs (Schwab)
# ---------------------------------------------------------------------------
# Fidelity (hist_f) holds cash either as the SPAXX** money-market fund or
# anything whose description contains "HELD IN MONEY MARKET". Regular brokerage
# accounts have a sweep cash row too, but IRAs use SPAXX** exclusively.
#
# Schwab (hist_cs) marks cash with symbol "Cash & Cash Investments" OR with
# the security_type column set to "Cash and Money Market" (used for some
# money-market positions).
#
# These SQL fragments are interpolated into f-strings; the `%%` escape is
# necessary because the queries are sent through psycopg's pyformat
# parameter handler, which would otherwise interpret a bare `%` as a
# parameter placeholder.
F_IS_CASH = """(
    COALESCE(symbol,'') = 'SPAXX**'
    OR UPPER(COALESCE(symbol,'')) = 'PENDING ACTIVITY'
    OR UPPER(COALESCE(description,'')) LIKE '%HELD IN MONEY MARKET%'
)"""
F_IS_NOT_CASH = "NOT " + F_IS_CASH

# Fidelity's own export leaves total_gl_dollar/total_gl_pct blank ('--') for
# some lots even though current_value/cost_basis_total are populated (seen on
# recently-adjusted lots). Backfill from those two columns wherever Fidelity
# doesn't provide a confident number, so Tot $/Tot % aren't blank when we
# could compute them ourselves.
F_TOTAL_GAIN_DOLLAR = "COALESCE(total_gl_dollar, current_value - cost_basis_total)"
F_TOTAL_GAIN_PCT = """COALESCE(total_gl_pct,
    CASE WHEN cost_basis_total IS NOT NULL AND cost_basis_total <> 0
         THEN (current_value - cost_basis_total) / cost_basis_total * 100
    END)"""

CS_IS_CASH = """(
    COALESCE(symbol,'') = 'Cash & Cash Investments'
    OR COALESCE(security_type,'') = 'Cash and Money Market'
)"""
CS_IS_NOT_CASH = "NOT " + CS_IS_CASH

# Alias-qualified variants for queries that JOIN hist_cs (aliased as `c`) with
# other tables that also have a `symbol` column (e.g. drv_cs_realized_gain).
# Using a bare `symbol` reference in those queries would be ambiguous.
CS_IS_CASH_C = """(
    COALESCE(c.symbol,'') = 'Cash & Cash Investments'
    OR COALESCE(c.security_type,'') = 'Cash and Money Market'
)"""
CS_IS_NOT_CASH_C = "NOT " + CS_IS_CASH_C

router = APIRouter()


# -----------------------------------------------------------------------------
# Dashboard endpoints
# -----------------------------------------------------------------------------

@router.get("/api/dash", response_model=list[DashRow])
def get_dash(
    date: Optional[str] = Query(None, description="Snapshot date (default = latest)"),
    section: Optional[str] = Query(None, description="Filter to one section"),
):
    d = _resolve_date(date)
    sql = "SELECT * FROM v_dash(:d)"
    params = {"d": d}
    if section:
        sql = "SELECT * FROM v_dash(:d) WHERE section = :sec"
        params["sec"] = section
    with session_scope() as s:
        rows = s.execute(text(sql), params).mappings().all()
    return rows


@router.get("/api/dash/summary", response_model=Optional[DashSummary])
def get_dash_summary(date: Optional[str] = Query(None)):
    d = _resolve_date(date)
    with session_scope() as s:
        row = s.execute(text("SELECT * FROM v_dash_summary(:d)"),
                        {"d": d}).mappings().first()
    if not row:
        return None
    return row


@router.get("/api/briefing", response_model=dict)
def get_briefing(date: Optional[str] = Query(None,
                 description="Snapshot date for the briefing — default = latest")):
    """One-shot morning briefing for the Dashboard landing card.

    Aggregates three things for the user's first-glance check:
      1. yesterday_actions — actions logged in user_action_log on the prior day
         with their forward 5d return (if known)
      2. outlook_flips — count of symbols with non-HOLD actions in
         drv_outlook_action today (and the top 5 held flips)
      3. load_failures — files that the most recent scheduler run touched
         but ended in 'error' status (meta_etl_run)

    All three blocks are independent — a failure in one is logged in
    `warnings` and the rest still return.
    """
    d = _resolve_date(date)
    warnings: list[str] = []

    with session_scope() as s:
        # 1. Yesterday's actions + outcome if known
        yesterday_actions = []
        try:
            rows = s.execute(text("""
                SELECT u.id, u.as_of_date,
                       COALESCE(u.tos_symbol, u.symbol) AS tos_symbol,
                       u.action_code, u.user_action, u.created_at,
                       o.fwd_5d_pct, o.hit
                FROM user_action_log u
                LEFT JOIN drv_rule_outcome o
                  ON o.tos_symbol = COALESCE(u.tos_symbol, u.symbol)
                 AND o.as_of_date = u.as_of_date
                WHERE u.as_of_date >= :d - INTERVAL '7 days'
                  AND u.as_of_date <= :d
                ORDER BY u.created_at DESC
                LIMIT 50
            """), {"d": d}).mappings().all()
            yesterday_actions = [dict(r) for r in rows]
        except Exception as e:
            warnings.append(f"yesterday_actions failed: {e}")

        # 2. Outlook flips today
        outlook_flips = {"total": 0, "held": 0, "top_held": []}
        try:
            agg = s.execute(text("""
                SELECT COUNT(*) AS total,
                       SUM(CASE WHEN held_today THEN 1 ELSE 0 END) AS held
                FROM v_outlook_changes(:d)
            """), {"d": d}).mappings().first()
            if agg:
                outlook_flips["total"] = int(agg["total"] or 0)
                outlook_flips["held"]  = int(agg["held"]  or 0)
            top = s.execute(text("""
                SELECT tos_symbol, dominant_action, sources, n_sources_changed
                FROM v_outlook_changes(:d)
                WHERE held_today = TRUE
                ORDER BY n_sources_changed DESC
                LIMIT 5
            """), {"d": d}).mappings().all()
            outlook_flips["top_held"] = [dict(r) for r in top]
        except Exception as e:
            warnings.append(f"outlook_flips failed: {e}")

        # 4. Recent ETL failures
        load_failures = []
        try:
            rows = s.execute(text("""
                SELECT file_path, file_type, status, error_msg, started_at
                FROM meta_etl_run
                WHERE status = 'error'
                  AND started_at >= now() - INTERVAL '36 hours'
                ORDER BY started_at DESC
                LIMIT 20
            """)).mappings().all()
            load_failures = [dict(r) for r in rows]
        except Exception as e:
            warnings.append(f"load_failures failed: {e}")

    return {
        "as_of_date":         d.isoformat() if hasattr(d, "isoformat") else str(d),
        "yesterday_actions":  yesterday_actions,
        "outlook_flips":      outlook_flips,
        "load_failures":      load_failures,
        "warnings":           warnings,
    }


@router.get("/api/outlook/changes", response_model=list[dict])
def get_outlook_changes(
    date: Optional[str] = Query(None, description="Snapshot date (default = latest)"),
    held_only: bool = Query(False, description="Restrict to currently-held symbols"),
    limit: int = Query(100, ge=1, le=1000),
):
    """Per-symbol outlook-change roll-up for the Dashboard banner.

    Returns rows from v_outlook_changes(date) — one row per symbol that had at
    least one non-HOLD action in drv_outlook_action on that date. Sorted by
    n_sources_changed DESC. Use ?held_only=true to restrict to positions you
    actually hold.

    Response item shape:
      {
        "tos_symbol": "AAPL",
        "n_sources_changed": 3,
        "sources":  ["RR", "ETF", "CALL"],   # ordered by dominance priority
        "actions":  ["REMOVE", "REDUCE", "REDUCE"],
        "dominant_action": "REMOVE",         # REMOVE > REDUCE > ADD > INCREASE
        "held_today": true,
        "total_delta": -4.5,
        "reasons":  ["weight 2 → -1 ...", ...]
      }
    """
    d = _resolve_date(date)
    sql = "SELECT * FROM v_outlook_changes(:d)"
    params: dict = {"d": d}
    if held_only:
        sql += " WHERE held_today = TRUE"
    sql += " LIMIT :lim"
    params["lim"] = limit
    with session_scope() as s:
        rows = s.execute(text(sql), params).mappings().all()
    return [dict(r) for r in rows]


@router.get("/api/stks", response_model=list[StksRow])
def get_stks(
    date: Optional[str] = Query(None),
    sector: Optional[str] = Query(None),
    asset_class: Optional[str] = Query(None),
    min_brr: Optional[float] = Query(None, description="Filter rr_brr >= this"),
    max_brr: Optional[float] = Query(None, description="Filter rr_brr <= this"),
    outlook: Optional[str] = Query(None, description="BULLISH | BEARISH | NEUTRAL"),
    limit: int = Query(500, ge=1, le=5000),
):
    d = _resolve_date(date)
    where = []
    params: dict = {"d": d, "lim": limit}
    if sector:
        where.append("sector = :sector"); params["sector"] = sector
    if asset_class:
        where.append("asset_class = :ac"); params["ac"] = asset_class
    if min_brr is not None:
        where.append("rr_brr >= :minbrr"); params["minbrr"] = min_brr
    if max_brr is not None:
        where.append("rr_brr <= :maxbrr"); params["maxbrr"] = max_brr
    if outlook:
        where.append("UPPER(composite_label) = :ol"); params["ol"] = outlook.upper()

    where_clause = " AND ".join(["ma.as_of_date = :d"] + where) if where else "ma.as_of_date = :d"
    sql = f"""
        SELECT
            ma.as_of_date, ma.tos_symbol, ma.description, ma.sector, ma.asset_class,
            ma.sub_asset_class, ma.equity_sector, ma.last_price, ma.a_trend_value, ma.a_trade_value,
            ma.a_bb_top, ma.a_bb_bottom, ma.a_bb_streak, ma.a_macd_brr, ma.a_macdh_d_brr,
            ma.pct_brr, ma.rr_outlook, ma.rr_brr, ma.call_outlook, ma.call_modifier,
            ma.etf_outlook, ma.ii_outlook, ma.sss_signal_sign, ma.iv_percentile, ma.imp_volatility,
            ma.hv_percentile, ma.range_compression, ma.d_iv_to_hv, ma.rsi, ma.earnings_days,
            ma.sma_20, ma.sma_50, ma.sma_200, ma.volume, ma.vlm_projected, ma.market_cap_str,
            ma.beta, ma.pe_ratio, ma.eps, ma.div_yield,
            stks.composite_outlook, stks.composite_label,
            stks.triggered_atomic_ids, stks.triggered_composite_ids
        FROM drv_ma ma
        LEFT JOIN drv_stks stks ON ma.as_of_date = stks.as_of_date AND ma.tos_symbol = stks.tos_symbol
        WHERE {where_clause}
        ORDER BY ma.tos_symbol
        LIMIT :lim
    """
    with session_scope() as s:
        rows = s.execute(text(sql), params).mappings().all()
    return rows


# -----------------------------------------------------------------------------
# Actionable Stocks
# -----------------------------------------------------------------------------

@router.get("/api/actionable/dates")
def list_actionable_dates():
    """Dates where drv_actionable has rows. Used to populate actionable screen date picker."""
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT DISTINCT as_of_date FROM drv_actionable
            WHERE as_of_date <= COALESCE((SELECT MAX(export_date) FROM hist_td), as_of_date)
            ORDER BY 1 DESC
        """)).fetchall()
    return [r[0].isoformat() for r in rows]


@router.get("/api/actionable/accounts")
def list_actionable_accounts(date: Optional[str] = Query(None)):
    """Distinct accounts by account_number from latest hist_f + hist_cs snapshots,
    joined with ref_accounts for display names."""
    from api._helpers import _resolve_date
    d = _resolve_date(date)
    with session_scope() as s:
        max_f = s.execute(
            text("SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date<=:d"),
            {"d": d},
        ).scalar()
        max_cs = s.execute(
            text("SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date<=:d"),
            {"d": d},
        ).scalar()
        rows = s.execute(text(
            "SELECT DISTINCT acct_num, acct_name FROM ("
            " SELECT account_number AS acct_num,"
            "  COALESCE(account_name,account_number) AS acct_name FROM hist_f"
            "  WHERE snapshot_date=:mf"
            " UNION"
            " SELECT account AS acct_num, account AS acct_name FROM hist_cs"
            "  WHERE snapshot_date=:mc"
            ") _a WHERE acct_num IS NOT NULL"
            " AND acct_num NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)"
            " ORDER BY acct_num"
        ), {"mf": max_f, "mc": max_cs}).fetchall()
        refs = s.execute(text(
            "SELECT account_number, short_name, custom_name"
            " FROM ref_accounts"
        )).fetchall()
    ref_map = {r[0]: (r[1], r[2]) for r in refs}
    result = []
    for r in rows:
        acct_num, acct_name = r[0], r[1]
        short_name, custom_name = ref_map.get(acct_num, (None, None))
        display_name = custom_name or short_name or acct_name or acct_num
        result.append({
            "account_number": acct_num,
            "account_name": acct_name,
            "short_name": short_name,
            "custom_name": custom_name,
            "display_name": display_name,
        })
    return result


@router.get("/api/actionable/sources")
def list_actionable_sources():
    """source_code -> base_weight_method for active outlook sources. Lets the
    Actionable screen pick the Metric-column sort direction per source (rank
    sorts ascending, outlook weight descending, etc.)."""
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT source_code, base_weight_method
            FROM ref_outlook_source
            WHERE deprecated_at IS NULL
            ORDER BY source_code
        """)).fetchall()
    return [{"source_code": r[0], "base_weight_method": r[1]} for r in rows]


@router.get("/api/actionable/signal-winrate")
def get_signal_winrate():
    """TASK_154: track record of each Technical step (drv_signal_winrate). Display only.
    {history_from, history_to, steps: {id: {"all": {h: {...}}, "splits": {key: {...}}}}}; counts signals, not stocks."""
    with session_scope() as s:
        rows = s.execute(text(
            "SELECT step_id, horizon_days, split_key, n_signals, n_stocks, n_followup, pct_up, pct_down,"
            " history_from, history_to FROM drv_signal_winrate")).fetchall()
    steps: dict = {}
    for r in rows:
        e = {"n_signals": r[3], "n_stocks": r[4], "n_followup": r[5],
             "pct_up": None if r[6] is None else float(r[6]), "pct_down": None if r[7] is None else float(r[7])}
        st = steps.setdefault(r[0], {"all": {}, "splits": {}})
        if r[2] == "all":
            st["all"][str(r[1])] = e
        else:
            st["splits"][r[2]] = e
    return {"history_from": str(rows[0][8]) if rows else None,
            "history_to": str(rows[0][9]) if rows else None, "steps": steps}


@router.get("/api/actionable/settings")
def get_actionable_settings():
    """Tunable Actionable-screen settings (F5), fetched once at client
    bootstrap instead of hardcoding thresholds in JS.
    conviction_proven_edge_min (ref_settings, default 0.5); TASK_124 adds
    trade_mode_weak_buy_sources (default 'PS,ETF,II') for the Trade Mode
    WEAK SRC pill. rsi_overbought/rsi_oversold (default 70/30) and
    vlm_rvol_avoid_threshold (default 1.5) drive the Action-column
    don't-buy warning icon's RSI and VLM checks."""
    with session_scope() as s:
        rows = s.execute(text(
            "SELECT setting_name, setting_value FROM ref_settings"
            " WHERE setting_name IN ('conviction_proven_edge_min',"
            " 'trade_mode_weak_buy_sources',"
            " 'rsi_overbought', 'rsi_oversold', 'vlm_rvol_avoid_threshold',"
            " 'source_order_mode', 'unproven_sell_mode', 'range_trr_zone_pct', 'range_lrr_zone_pct',"
            " 'premature_drop_up_pct')"
        )).fetchall()
    settings = {r[0]: r[1] for r in rows}
    return {
        "conviction_proven_edge_min": float(
            settings.get("conviction_proven_edge_min", 0.5)),
        "trade_mode_weak_buy_sources": settings.get(
            "trade_mode_weak_buy_sources", "PS,ETF,II"),
        "rsi_overbought": float(settings.get("rsi_overbought", 70)),
        "rsi_oversold": float(settings.get("rsi_oversold", 30)),
        "vlm_rvol_avoid_threshold": float(
            settings.get("vlm_rvol_avoid_threshold", 1.5)),
        # TASK_140/141: read-only mode flags so the UI can show/hide the
        # measured-edge winning-source display and the unproven-sell
        # suppression legend without a separate round-trip. Both default OFF.
        "source_order_mode": settings.get("source_order_mode", "static"),
        "unproven_sell_mode": settings.get("unproven_sell_mode", "annotate"),
        # 2026-10-20: the ONE "at TRR" width (top fraction of the LRR-TRR range); also drives the grid's "price at TRR" caution.
        "range_trr_zone_pct": float(settings.get("range_trr_zone_pct", 0.20)),
        # 2026-10-22: bottom fraction of the range that counts as "at LRR" (popup "LRR · low" pill).
        "range_lrr_zone_pct": float(settings.get("range_lrr_zone_pct", 0.25)),
        # 2026-11-30: gain since a list drop that flags it (drop-marker hover text).
        "premature_drop_up_pct": float(settings.get("premature_drop_up_pct", 4)),
    }


@router.get("/api/actionable/live")
def get_actionable_live(date: Optional[str] = Query(None)):
    """TASK_152/153: live advice for the LIVE column + "Today's actions" panel.
    Latest saved check (hist_advice_live) merged with the frozen night plan
    (hist_advice_plan): per-stock tier/lines/tooltip fields plus the `today`
    block (must / consider / buyideas / not_listed / messages). Read-only --
    checks are written by etl/derive_live_advice.run_live_check on price pulls.
    `date` = a plan date (default: latest plan on or before today ET)."""
    from datetime import date as _date
    pd_ = None
    if date:
        try:
            pd_ = _date.fromisoformat(date)
        except ValueError:
            raise HTTPException(status_code=400, detail="date must be YYYY-MM-DD")
    from etl.derive_live_advice import build_live_payload
    with session_scope() as s:
        return build_live_payload(s, pd_)


@router.get("/api/actionable/unrated")
def get_actionable_unrated(date: Optional[str] = Query(None)):
    """Holdings with no Actionable row (e.g. mutual funds), per account -- listed as "No call"."""
    from etl.daily_brief import held_positions
    d = _resolve_date(date)
    with session_scope() as s:
        rated = set(s.execute(text("SELECT tos_symbol FROM drv_actionable WHERE as_of_date = :d"),
                              {"d": d}).scalars())
        return [{"account": p["account"], "symbol": p["sym"], "value": float(p["value"] or 0)}
                for p in held_positions(s, d) if p["sym"] not in rated]


@router.post("/api/actionable/email-trade-mode")
def post_email_trade_mode():
    """Manual, on-demand send of the evening daily brief (etl/daily_brief.py).
    Skips the scheduled job's NOTIFY_EMAIL / closed-day / today's-TOSD guards:
    clicking the button means "send it now"."""
    from config.settings import settings as app_settings
    if not (app_settings.smtp_host and app_settings.notify_email_to):
        raise HTTPException(400, "Email isn't configured -- set SMTP_HOST/NOTIFY_EMAIL_TO in .env")
    from etl.daily_brief import build
    from etl.notify import send_email
    try:
        brief = build("night")
    except Exception as e:
        raise HTTPException(502, f"Could not build the daily brief: {e}")
    if not send_email(brief["subject"], brief["plain"], brief["html"]):
        raise HTTPException(502, "Email send failed -- check SMTP settings/logs")
    return {"sent": True, "as_of_date": brief["as_of_date"], "sells": brief["sells"],
            "adds": brief["adds"], "new": brief["new"]}


def _build_macro_engine(d):
    """Build the per-date MacroNet quad engine: loads ref_settings/quad-outlook
    lookups and returns (compute_macro, quad_m_label, quad_q_label). Shared by
    get_actionable() (grid rows, include_detail=False -> cheap) and the lazy
    /api/actionable/macro-detail endpoint (include_detail=True -> full detail).
    """
    # --- Macro quad enrichment + MacroNet (separate queries, no extra join) ---
    # Phase 1: join fix + period truth + monthly-weight schema
    # Phase 2: style-factor classification
    # Phase 3: MacroNet backend (distribution-weighted monthly + fixed quarterly)
    # Phase 4: vocab + confidence + turn + structured detail

    # ── Outlook text → stance (+1/0/-1) ─────────────────────────────────────
    _STANCE: dict[str, int] = {
        "bullish": 1, "neutral": 0, "bearish": -1,
    }

    # ── Asset class near-synonym map → ref_quad_outlook sub_category ─────────
    _AC_ALIAS: dict[str, str] = {
        "domestic equities":         "equities",
        "global equities":           "equities",
        "international equities":    "equities",
        "emerging markets equities": "equities",
        "us fixed income":           "fixed income",
        "domestic fixed income":     "fixed income",
        "foreign currencies":        "fx",
        "foreign currency":          "fx",
        "cash":                      "fixed income",
    }

    # ── Period data class (holds pct distribution) ───────────────────────────
    class _Period:
        __slots__ = ("quad", "start_date", "end_date", "dtb", "pcts")
        def __init__(self, quad, start_date, end_date, dtb, pcts):
            self.quad = quad
            self.start_date = start_date
            self.end_date = end_date
            self.dtb = dtb   # calendar days to end_date from anchor d
            self.pcts = pcts  # dict quad1..4 pct or None

    _mp_cur: _Period | None = None   # monthly current
    _mp_nxt: _Period | None = None   # monthly next
    _qp_cur: _Period | None = None   # quarterly current
    _qp_nxt: _Period | None = None   # quarterly next
    _qp_cur_label: str | None = None  # display-only: effective quad col (computed after fn defs)
    _qp_cur_pcts_tmp: dict | None = None  # raw pcts saved during try block for label use

    # (category, sub_category_lower) -> {quad1..4: text}
    _quad_lookup: dict[tuple[str, str], dict[str, str | None]] = {}

    # ticker -> (category, sub_category_lower) for direct ticker-keyed match
    _ticker_lookup: dict[str, tuple[str, str]] = {}

    # top-level quarterly stance: "Asset Class" → "Equities" per quad col
    _qtr_top: dict[str, int] = {}  # "quad1"..4 → stance (+1/0/-1)

    # fund lookup (set inside try; default here guards against early raise)
    _fund: dict[str, dict] = {}

    # Tunable params — new naming (TASK_74 Phase 1).
    # Legacy names (macro_N_m, macro_N_q, macro_wm_max, macro_wq_max,
    # macro_a, macro_b) are still in ref_settings for rollback; new names take
    # precedence. Defaults align with those legacy fallbacks.
    _ramp_mo_begin:  int = 12   # quad_month_ramp_begin_days
    _lead_mo:        int = 5    # quad_month_lead_days
    _ramp_qtr_begin: int = 20   # quad_qtr_ramp_begin_days
    _lead_qtr:       int = 10   # quad_qtr_lead_days
    _a: float            = 0.35  # quad_horizon_weight_qtr  (quarterly weight)
    _b: float            = 0.65  # quad_horizon_weight_mo   (monthly weight)

    # MacroNet → vocabulary thresholds
    _THR_SA:  float = -1.5
    _THR_STM: float = -0.5
    _THR_BS:  float = 0.5
    _THR_BM:  float = 1.5

    try:
        with session_scope() as _qs:
            # Load all tunable params from ref_settings in one query
            _settings = dict(_qs.execute(text(
                "SELECT setting_name, setting_value FROM ref_settings"
                " WHERE setting_name IN"
                " ('quad_month_ramp_begin_days','quad_month_lead_days',"
                "  'quad_qtr_ramp_begin_days','quad_qtr_lead_days',"
                "  'quad_horizon_weight_qtr','quad_horizon_weight_mo',"
                "  'macro_thr_sa','macro_thr_stm','macro_thr_bs','macro_thr_bm')"
            )).fetchall() or [])
            if "quad_month_ramp_begin_days" in _settings:
                _ramp_mo_begin = int(_settings["quad_month_ramp_begin_days"])
            if "quad_month_lead_days" in _settings:
                _lead_mo = int(_settings["quad_month_lead_days"])
            if "quad_qtr_ramp_begin_days" in _settings:
                _ramp_qtr_begin = int(_settings["quad_qtr_ramp_begin_days"])
            if "quad_qtr_lead_days" in _settings:
                _lead_qtr = int(_settings["quad_qtr_lead_days"])
            if "quad_horizon_weight_qtr" in _settings:
                _a = float(_settings["quad_horizon_weight_qtr"])
            if "quad_horizon_weight_mo" in _settings:
                _b = float(_settings["quad_horizon_weight_mo"])
            if "macro_thr_sa"  in _settings: _THR_SA  = float(_settings["macro_thr_sa"])
            if "macro_thr_stm" in _settings: _THR_STM = float(_settings["macro_thr_stm"])
            if "macro_thr_bs"  in _settings: _THR_BS  = float(_settings["macro_thr_bs"])
            if "macro_thr_bm"  in _settings: _THR_BM  = float(_settings["macro_thr_bm"])

            # Standard calendar period end-dates — no stored start/end in DB.
            import calendar as _cal
            from datetime import date as _date_cls

            def _std_end(ptype: str, yr: int, pnum: int):
                """Last calendar day of the given month (pnum=1-12) or quarter (pnum=1-4)."""
                end_m = pnum if ptype == 'monthly' else pnum * 3
                return _date_cls(yr, end_m, _cal.monthrange(yr, end_m)[1])

            def _dtb(end_date):
                if end_date is None:
                    return 9999
                return (end_date - d).days if isinstance(end_date, _date_cls) else (
                    _date_cls.fromisoformat(str(end_date))
                    - _date_cls.fromisoformat(str(d))
                ).days

            def _pcts(p):
                v = [p["quad1_pct"], p["quad2_pct"],
                     p["quad3_pct"], p["quad4_pct"]]
                if all(x is None for x in v):
                    return None
                return {f"quad{i+1}": (float(v[i]) if v[i] is not None else 0.0)
                        for i in range(4)}

            # Current and next calendar periods derived from anchor date d
            _cur_mo_y, _cur_mo_n = d.year, d.month
            _cur_qtr_y = d.year
            _cur_qtr_n = (d.month - 1) // 3 + 1
            _nxt_mo_n = d.month + 1 if d.month < 12 else 1
            _nxt_mo_y = d.year if d.month < 12 else d.year + 1
            _nxt_qtr_n = _cur_qtr_n + 1 if _cur_qtr_n < 4 else 1
            _nxt_qtr_y = d.year if _cur_qtr_n < 4 else d.year + 1

            # Load exactly the 4 needed periods by (year, period_num)
            _period_rows = _qs.execute(text(
                "SELECT period_type, year, period_num, quad,"
                " quad1_pct, quad2_pct, quad3_pct, quad4_pct"
                " FROM ref_quad_periods"
                " WHERE (period_type='monthly' AND year=:cmy AND period_num=:cmn)"
                " OR (period_type='monthly' AND year=:nmy AND period_num=:nmn)"
                " OR (period_type='quarterly' AND year=:cqy AND period_num=:cqn)"
                " OR (period_type='quarterly' AND year=:nqy AND period_num=:nqn)"
            ), {
                'cmy': _cur_mo_y,  'cmn': _cur_mo_n,
                'nmy': _nxt_mo_y,  'nmn': _nxt_mo_n,
                'cqy': _cur_qtr_y, 'cqn': _cur_qtr_n,
                'nqy': _nxt_qtr_y, 'nqn': _nxt_qtr_n,
            }).mappings().all()

            def _fp(ptype, yr, pnum):
                for _p in _period_rows:
                    if (_p["period_type"] == ptype
                            and _p["year"] == yr and _p["period_num"] == pnum):
                        return _p
                return None

            _pm_cur = _fp('monthly',   _cur_mo_y,  _cur_mo_n)
            _pm_nxt = _fp('monthly',   _nxt_mo_y,  _nxt_mo_n)
            _pq_cur = _fp('quarterly', _cur_qtr_y, _cur_qtr_n)
            _pq_nxt = _fp('quarterly', _nxt_qtr_y, _nxt_qtr_n)

            if _pm_cur:
                _mo_end = _std_end('monthly', _cur_mo_y, _cur_mo_n)
                _mp_cur = _Period(
                    _pm_cur["quad"], None, _mo_end, _dtb(_mo_end), _pcts(_pm_cur))
            if _pm_nxt:
                _nxt_mo_end = _std_end('monthly', _nxt_mo_y, _nxt_mo_n)
                _mp_nxt = _Period(
                    _pm_nxt["quad"], None, _nxt_mo_end, _dtb(_nxt_mo_end), _pcts(_pm_nxt))
            if _pq_cur:
                _qtr_end = _std_end('quarterly', _cur_qtr_y, _cur_qtr_n)
                _qp_cur = _Period(
                    _pq_cur["quad"], None, _qtr_end, _dtb(_qtr_end), None)
                _qp_cur_pcts_tmp = _pcts(_pq_cur)
            if _pq_nxt:
                _nxt_qtr_end = _std_end('quarterly', _nxt_qtr_y, _nxt_qtr_n)
                _qp_nxt = _Period(
                    _pq_nxt["quad"], None, _nxt_qtr_end, _dtb(_nxt_qtr_end), None)

            # Load all quad outlook rows (including Equity Style)
            _qrows = _qs.execute(text(
                "SELECT category, sub_category, ticker,"
                " quad1, quad2, quad3, quad4"
                " FROM ref_quad_outlook"
            )).mappings().all()
            for qr in _qrows:
                key = (qr["category"], (qr["sub_category"] or "").lower())
                _quad_lookup[key] = {
                    "quad1": qr["quad1"], "quad2": qr["quad2"],
                    "quad3": qr["quad3"], "quad4": qr["quad4"],
                }
                if qr["ticker"]:
                    _ticker_lookup[qr["ticker"].upper()] = (
                        qr["category"], (qr["sub_category"] or "").lower()
                    )

            # Top-level quarterly anchor: "Asset Class → Equities" per quad
            _eq_row = _quad_lookup.get(("Asset Class", "equities"), {})
            for _qk in ("quad1", "quad2", "quad3", "quad4"):
                _qtr_top[_qk] = _STANCE.get(
                    (_eq_row.get(_qk) or "").strip().lower(), 0)

            # Load fundamentals for style classification -- from drv_ma (not
            # drv_fundamentals directly) so this matches exactly what
            # etl/derive_macro.py::_derive_macro_impl queries, since the
            # style tags below are computed via that module's own
            # _classify_style() (same inputs in -> same tags out).
            _fund_rows = _qs.execute(text(
                "SELECT tos_symbol, market_cap_str, beta, pe_ratio, eps, div_yield, rsi"
                " FROM drv_ma WHERE as_of_date = :d"
            ), {"d": d}).mappings().all()
            for fr in _fund_rows:
                _fund[fr["tos_symbol"]] = dict(fr)

    except Exception as _exc:
        import logging
        logging.getLogger("dash").warning("quad enrichment load failed: %s", _exc)

    def _quad_col(quad_str: str | None) -> str | None:
        """Map 'Quad N' / 'N' → 'quadN'; return None if unrecognised."""
        if not quad_str:
            return None
        m_ = re.search(r"(\d)", quad_str)
        return ("quad" + m_.group(1)) if m_ else None

    def _effective_quad_col(pcts: dict | None, fallback_col: str | None) -> str | None:
        """Return the quadN key with the highest % from distribution.
        Falls back to fallback_col when distribution is missing/all-zero."""
        if pcts:
            best = max(pcts, key=lambda k: pcts[k])
            if pcts[best] > 0:
                return best
        return fallback_col

    # Compute quarterly display label now that _quad_col / _effective_quad_col exist
    _qp_cur_label = _effective_quad_col(
        _qp_cur_pcts_tmp,
        _quad_col(_qp_cur.quad if _qp_cur else None),
    )
    # Monthly display label -- same argmax-of-pcts inference (monthly `quad`
    # is NULL in the DB as of 2026-08-31, so this is now the only source).
    _mp_cur_label = _effective_quad_col(
        _mp_cur.pcts if _mp_cur else None,
        _quad_col(_mp_cur.quad if _mp_cur else None),
    )

    def _col_to_quad_name(col: str | None) -> str | None:
        """Convert 'quadN' → 'Quad N' for display."""
        if not col:
            return None
        m_ = re.search(r"(\d)", col)
        return f"Quad {m_.group(1)}" if m_ else col

    def _outlook_stance(text_: str | None) -> int:
        """Map BULLISH/Neutral/BEARISH → +1/0/-1."""
        return _STANCE.get((text_ or "").strip().lower(), 0)

    def _dist_weighted_stance(
        memberships: list[dict],
        pcts: dict | None,
        one_hot_col: str | None,
    ) -> float:
        """Distribution-weighted net stance.

        When pcts are available (monthly): sum over each quad's
        distribution share × that quad's membership net.
        Falls back to one-hot (single quad column) when pcts=None.
        """
        if not memberships:
            return 0.0
        if pcts is None or one_hot_col is None:
            # One-hot fallback: just use the dominant quad column
            if one_hot_col is None:
                return 0.0
            net = 0.0
            for m in memberships:
                net += m["weight"] * _outlook_stance(m.get(one_hot_col))
            return net
        # Distribution-weighted
        net = 0.0
        for qk in ("quad1", "quad2", "quad3", "quad4"):
            pct = pcts.get(qk, 0.0) / 100.0
            if pct <= 0:
                continue
            q_net = 0.0
            for m in memberships:
                q_net += m["weight"] * _outlook_stance(m.get(qk))
            net += pct * q_net
        return net

    def _resolve_memberships(
        sym: str,
        real_asset_class: str | None,
        sector: str | None,
        sub_asset_class: str | None = None,
    ) -> list[dict]:
        """Return per-membership list: {label, category, sub_cat, weight, quad1..4}."""
        memberships: list[dict] = []

        def _add(label: str, cat: str, sub_cat: str,
                 cat_key: tuple[str, str], weight: float) -> None:
            row = _quad_lookup.get(cat_key)
            if row:
                memberships.append({
                    "label": label, "category": cat, "sub_cat": sub_cat,
                    "weight": weight,
                    "quad1": row["quad1"], "quad2": row["quad2"],
                    "quad3": row["quad3"], "quad4": row["quad4"],
                })

        # ── Ticker-keyed match (highest priority) ───────────────────────────
        tk_key = _ticker_lookup.get(sym.upper())
        if tk_key:
            row = _quad_lookup.get(tk_key)
            if row:
                memberships.append({
                    "label": f"ticker={sym}", "category": tk_key[0],
                    "sub_cat": tk_key[1], "weight": 2.0,
                    "quad1": row["quad1"], "quad2": row["quad2"],
                    "quad3": row["quad3"], "quad4": row["quad4"],
                    "_match": "ticker",
                })
                return memberships

        rac = (real_asset_class or "").strip()
        sec = (sector or "").strip()

        # ── Equity-sector lookup (case-insensitive) ─────────────────────────
        # Fixed Income instruments (HYG, LQD, TLT, ...): `sector` here is
        # ref_sector.equity_sector, a generic "Financials" default for
        # anything non-equity -- NOT a real GICS sector. Mirrors
        # etl/derive_macro.py's _derive_macro_impl (2026-08-27 fix, same
        # HYG/XLF-identical-score bug found there) -- redirect to
        # ref_quad_outlook's dedicated 'Fixed Income' category (HY Credit,
        # IG Credit, Long Bond, ...) via sub_asset_class instead, so this
        # popover's Category Drivers table doesn't drift from the (already
        # fixed) MacroNet/Window/Quarter numbers shown above it in the same
        # popover -- the exact kind of drift this function's own docstring
        # was written to prevent (see 2026-07-16 LQD comment above _add).
        sub_ac = (sub_asset_class or "").strip()
        if rac == "Fixed Income":
            if sub_ac:
                _add(f"sector={sub_ac}", "Fixed Income", sub_ac,
                     ("Fixed Income", sub_ac.lower()), 2.0)
        elif sec and sec.lower() not in ("n/a", "none"):
            _add(f"sector={sec}", "Equity Sectors", sec,
                 ("Equity Sectors", sec.lower()), 2.0)

        # ── Asset-class lookup ───────────────────────────────────────────────
        if rac:
            ac_key = _AC_ALIAS.get(rac.lower(), rac.lower())
            _add(f"asset={rac}", "Asset Class", rac,
                 ("Asset Class", ac_key), 1.0)

        # ── Style-factor classification ──────────────────────────────────────
        # Delegates to etl.derive_macro._classify_style -- the exact same
        # function _derive_macro_impl uses to compute the real
        # quarterly_score/monthly_score -- so this tooltip's Category
        # Drivers / Quarter breakdown always reconciles with the numbers
        # shown in the MacroNet formula. Previously this was a hand-rolled
        # duplicate that had silently drifted from it: different beta
        # threshold (>1.3 vs >=1.5), a conflicting label for high P/E
        # ("Momentum" here vs "Secular" in the real derive), an RSI-based
        # Momentum tag the real derive has and this never did, an ETF/AUM
        # size-tag exclusion the real derive doesn't apply, and no
        # Cyclical/Defensive sector tag at all -- any symbol picking up one
        # of those differences would show a tooltip Score that didn't match
        # its real quarterly_score/monthly_score (found via a user report
        # on LQD, 2026-07-16).
        fund = _fund.get(sym, {})
        beta_v = float(fund["beta"])      if fund.get("beta")      is not None else None
        pe_v   = float(fund["pe_ratio"])  if fund.get("pe_ratio")  is not None else None
        dy_v   = float(fund["div_yield"]) if fund.get("div_yield") is not None else None
        rsi_v  = float(fund["rsi"])       if fund.get("rsi")       is not None else None
        mc_v   = fund.get("market_cap_str")

        for cat, sub, wt in _classify_style(beta_v, pe_v, dy_v, rsi_v, mc_v, sec, rac):
            _add(f"style={sub}", cat, sub, (cat, sub.lower()), wt)

        return memberships

    def _next_weight(dtb: int, ramp_begin: int | None = None,
                     lead_days: int | None = None) -> float:
        """Ramp/lead: clamp((ramp_begin - dtb) / (ramp_begin - lead_days), 0, 1).
        Defaults to monthly params; pass quarterly params explicitly for Q blend."""
        rb = ramp_begin if ramp_begin is not None else _ramp_mo_begin
        ld = lead_days  if lead_days  is not None else _lead_mo
        denom = rb - ld
        if denom <= 0:
            return 1.0 if dtb <= ld else 0.0
        raw = (rb - dtb) / denom
        return max(0.0, min(1.0, raw))

    def _macronet_to_vocab(mn: float, m: float | None = None, q: float | None = None) -> str:
        # Mirrors etl/derive_macro.py::to_action — score cut-offs only. The
        # month/quarter sign-agreement override was removed 2026-10-18 (m, q
        # kept in the signature for callers, unused).
        if mn >= _THR_BM:  return "BM"
        if mn >= _THR_BS:  return "BS"
        if mn <= _THR_SA:  return "SA"
        if mn <= _THR_STM: return "STM"
        return "HOLD"

    def _compute_macro(
        sym: str,
        real_asset_class: str | None,
        sector: str | None,
        include_detail: bool = True,
        sub_asset_class: str | None = None,
    ) -> dict:
        """Full MacroNet computation per symbol.

        Returns: macro_value, macro_conf, macro_turn, macro_detail, macro_howto.
        All blank/None on no data — never raises.
        """
        _blank = {
            "macro_value": None, "macro_conf": None,
            "macro_turn": None, "macro_detail": None, "macro_howto": None, "macronet": None,
        }
        memberships = _resolve_memberships(sym, real_asset_class, sector, sub_asset_class)
        if not memberships:
            return _blank

        m_cur_q = _quad_col(_mp_cur.quad if _mp_cur else None)
        m_nxt_q = _quad_col(_mp_nxt.quad if _mp_nxt else None)
        q_cur_q = _quad_col(_qp_cur.quad if _qp_cur else None)
        q_nxt_q = _quad_col(_qp_nxt.quad if _qp_nxt else None)

        # Effective quad: highest-% from distribution; fallback to declared quad
        m_eff_q   = _effective_quad_col(_mp_cur.pcts if _mp_cur else None, m_cur_q)
        m_nxt_eff = _effective_quad_col(_mp_nxt.pcts if _mp_nxt else None, m_nxt_q)
        q_eff_q   = _effective_quad_col(_qp_cur.pcts if _qp_cur else None, q_cur_q)
        q_nxt_eff = _effective_quad_col(_qp_nxt.pcts if _qp_nxt else None, q_nxt_q)

        if not m_eff_q and not q_eff_q:
            return _blank

        # ── Monthly M: distribution-weighted + ramp/lead blend ──────────────
        dtb_m = _mp_cur.dtb if _mp_cur else 9999
        S_m_cur = _dist_weighted_stance(
            memberships, _mp_cur.pcts if _mp_cur else None, m_eff_q)
        S_m_nxt = _dist_weighted_stance(
            memberships, _mp_nxt.pcts if _mp_nxt else None, m_nxt_eff
        ) if m_nxt_eff else S_m_cur

        nw = _next_weight(dtb_m)
        M = round((1.0 - nw) * S_m_cur + nw * S_m_nxt, 4)

        # Confidence = max quadk_pct of current month (1.0 for one-hot)
        conf: float | None
        if _mp_cur and _mp_cur.pcts:
            conf = round(max(_mp_cur.pcts.values()) / 100.0, 3)
        else:
            conf = 1.0 if m_cur_q else None

        # ── Quarterly Qtr: fixed top-level stance, no blend ─────────────────
        # Source: "Asset Class → Equities" outlook for the current quarter's quad.
        # Use effective quad (highest-% from distribution; fallback to declared).
        Qtr: float
        _q_for_top = q_eff_q or m_eff_q
        Qtr = float(_qtr_top.get(_q_for_top, 0)) if (_q_for_top and _qtr_top) else 0.0

        # ── Combine ──────────────────────────────────────────────────────────
        macro_net = round(_a * Qtr + _b * M, 4)
        vocab = _macronet_to_vocab(macro_net, M, Qtr)

        # ── Turn signal ──────────────────────────────────────────────────────
        # Monthly divergence near month-end
        turn: str | None = None
        turn_extra: str = ""
        if m_nxt_eff and abs(S_m_cur - S_m_nxt) >= 0.5 and dtb_m <= _ramp_mo_begin:
            turn = "↗" if S_m_nxt > S_m_cur else "↘"
            if _mp_nxt:
                nxt_conf = int(max(_mp_nxt.pcts.values())) if _mp_nxt.pcts else 100
                turn_extra = f" {_col_to_quad_name(m_nxt_eff)} {nxt_conf}%"
        # Quarterly alert near quarter-end (discrete, separate from M)
        elif q_nxt_eff and _qp_cur and _qp_cur.dtb <= _ramp_qtr_begin:
            q_nxt_stance = float(_qtr_top.get(q_nxt_eff, 0))
            if abs(Qtr - q_nxt_stance) >= 1.0:
                turn = "↗" if q_nxt_stance > Qtr else "↘"
                if _qp_nxt:
                    turn_extra = f" {_qp_nxt.quad} (Qtr)"

        detail = None
        howto_str = None
        if include_detail:
            # ── Structured detail for tooltip ────────────────────────────────────
            # Month distribution block
            m_dist_now: list[dict] = []
            if _mp_cur and _mp_cur.pcts:
                for qk in ("quad1", "quad2", "quad3", "quad4"):
                    pv = _mp_cur.pcts.get(qk, 0.0)
                    if pv > 0:
                        m_dist_now.append({"quad": qk.replace("quad", "Quad "),
                                            "pct": pv})
            m_dist_nxt: list[dict] = []
            if _mp_nxt and _mp_nxt.pcts:
                for qk in ("quad1", "quad2", "quad3", "quad4"):
                    pv = _mp_nxt.pcts.get(qk, 0.0)
                    if pv > 0:
                        m_dist_nxt.append({"quad": qk.replace("quad", "Quad "),
                                            "pct": pv})

            # Per-membership outlook — include per-period stances for tooltip sections
            mem_detail: list[dict] = []
            for mb in memberships:
                out_cur = mb.get(m_eff_q or "quad1")
                out_nxt = mb.get(m_nxt_eff) if m_nxt_eff else None
                out_qtr = mb.get(q_eff_q) if q_eff_q else None
                mem_detail.append({
                    "label": mb["label"],
                    "category": mb.get("category", ""),
                    "sub_cat": mb.get("sub_cat", ""),
                    "weight": mb["weight"],
                    "outlook": out_cur,
                    "nxt_outlook": out_nxt,
                    "qtr_outlook": out_qtr,
                    "stance": _outlook_stance(out_cur),
                    # Full quad1..4 outlook texts (not just the single
                    # nearest-month/qtr reads above) -- lets callers recompute
                    # a per-window-month breakdown without re-resolving the
                    # asset-class alias (mb["sub_cat"] is a display label,
                    # e.g. "Domestic Fixed Income", that only matches
                    # ref_quad_outlook after _AC_ALIAS translation -- these
                    # texts are already resolved through that, so re-lookup
                    # by sub_cat elsewhere would silently miss).
                    "quad1": mb.get("quad1"), "quad2": mb.get("quad2"),
                    "quad3": mb.get("quad3"), "quad4": mb.get("quad4"),
                })

            detail = {
                "month": {
                    "now": {
                        "quad": _col_to_quad_name(m_eff_q),
                        "dist": m_dist_now,
                        "net": round(S_m_cur, 3),
                        "dtb": dtb_m,
                    },
                    "next": {
                        "quad": _col_to_quad_name(m_nxt_eff),
                        "dist": m_dist_nxt,
                        "net": round(S_m_nxt, 3),
                    } if m_nxt_eff else None,
                    "blend_now_pct": round((1.0 - nw) * 100),
                    "blend_nxt_pct": round(nw * 100),
                    "M": round(M, 3),
                },
                "quarter": {
                    "now": _col_to_quad_name(q_eff_q),
                    "quad_label": _col_to_quad_name(_qp_cur_label),
                    "Qtr": Qtr,
                    "dtb": _qp_cur.dtb if _qp_cur else None,
                    "next": _col_to_quad_name(q_nxt_eff),
                    "turn_alert": (turn == "↘" or turn == "↗") and bool(turn_extra and "(Qtr)" in turn_extra),
                },
                "macro_net": macro_net,
                "a": _a, "b": _b,
                "conf": conf,
                "vocab": vocab,
                "memberships": mem_detail,
            }

            # ── How-to directive ─────────────────────────────────────────────────
            conf_str = f"{int((conf or 0) * 100)}%" if conf is not None else "?"
            howto_parts: list[str] = []
            if vocab in ("BM", "BS"):
                howto_parts.append(f"Macro favors LONG ({vocab}). "
                                    f"Press bottom-up BUY calls at {conf_str} confidence.")
            elif vocab in ("SA", "STM"):
                howto_parts.append(f"Macro favors SHORT/TRIM ({vocab}). "
                                    f"Back off BUY calls at {conf_str} confidence.")
            else:
                howto_parts.append(f"Macro neutral (HOLD). "
                                    f"No conviction adjustment ({conf_str}).")
            if turn:
                howto_parts.append(
                    f"Turn signal {turn}{turn_extra}: next period diverges — watch for regime shift.")
            howto_parts.append(
                "Technical/Sources is always master — MACRO adjusts conviction only.")
            howto_str = " ".join(howto_parts)

        return {
            "macro_value": vocab,
            "macro_conf": conf,
            "macro_turn": (turn + turn_extra) if turn else None,
            "macro_detail": detail,
            "macro_howto": howto_str,
            "macronet": macro_net,
        }

    return _compute_macro, _col_to_quad_name(_mp_cur_label), _col_to_quad_name(_qp_cur_label)


def _json_default(o):
    """json.dumps hook matching what FastAPI's encoder produced for the row values (dates, decimals, sets)."""
    import datetime as _dt, decimal as _dc
    if isinstance(o, (_dt.datetime, _dt.date, _dt.time)):
        return o.isoformat()
    if isinstance(o, _dc.Decimal):
        return int(o) if o == o.to_integral_value() and o.as_tuple().exponent >= 0 else float(o)
    if isinstance(o, (set, frozenset, tuple)):
        return list(o)
    return str(o)


def get_actionable(
    date: Optional[str] = Query(None),
    action: Optional[str] = Query(None, description="Filter to one action"),
    category: Optional[str] = Query(None),
    my_list_only: bool = Query(False),
    show_acted: bool = Query(False),
    show_suppressed: bool = Query(False),
    keep_acted: bool = False,   # keep Done and Skipped rows (the grid lists them); plain default so direct callers get False
):
    d = _resolve_date(date)
    where = ["a.as_of_date = :d"]
    params: dict = {"d": d}
    if action:
        where.append("a.consolidated_action = :action")
        params["action"] = action.upper()
    if category:
        where.append("a.position_category = :cat")
        params["cat"] = category
    if my_list_only:
        where.append("a.in_my_list IS TRUE")
    if not show_suppressed:
        # Over-Max rows must remain visible — the frontend overlays SELL→MAX
        # on them. Only suppress rows that aren't over their category ceiling.
        # User decision 2026-09-15: a suppressed_reason (ALREADY ESTABLISHED,
        # AT CEILING, ...) exists to silence redundant *buy* noise — it must
        # never bury a row whose reconciled Final Call is actually a SELL
        # (Sources said ADD/INCREASE but Technical/rules flipped it).
        # 2026-12-24, user: a fired watch you have not reviewed stays on screen (also past Hidden, below).
        where.append(
            "(a.suppressed_reason IS NULL OR a.final_side = 'sell' OR "
            " (w.triggered_at IS NOT NULL AND w.reviewed_at IS NULL) OR "
            " (a.held_today = TRUE AND (a.suppressed_reason LIKE 'ALREADY ESTABLISHED%' "
            "  OR a.suppressed_reason LIKE 'AT CEILING%')) OR "   # shown dimmed as "Held, at target" (2026-10-19)
            " (a.held_today = TRUE AND EXISTS (SELECT 1 FROM drv_account_size s "
            "  WHERE s.as_of_date = a.as_of_date AND s.tos_symbol = a.tos_symbol AND s.over_max)))"
        )

    # Pre-compute max position snapshot dates (two fast date lookups)
    with session_scope() as _s:
        max_f_snap = _s.execute(
            text("SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d"),
            {"d": d},
        ).scalar()
        max_cs_snap = _s.execute(
            text("SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date <= :d"),
            {"d": d},
        ).scalar()
    params["max_f_snap"] = max_f_snap
    params["max_cs_snap"] = max_cs_snap

    # Use drv_technicals/drv_outlooks directly instead of drv_ma VIEW (which
    # expands to 5 tables) to keep join count below GEQO threshold (12).
    # drv_cat_atomic_input is also dropped — no columns from it are selected.
    # IV percentile exactly 0 means TOS sent none (its real lowest reads 0.1): sent as empty, so the screen shows a dash.
    sql = f"""
        SELECT a.*,
               COALESCE(a.source_asset_class, mt.asset_class) AS real_asset_class,
               NULLIF(mt.iv_percentile, 0) AS iv_percentile, mt.hv_percentile, mt.range_compression, mt.d_iv_to_hv,
               mt.volume, mt.vlm_projected,
               mt.a_macd_brr, mt.a_macdh_d_brr, mt.rsi,
               mt.earnings_days, mt.d_vlt_caution, mt.iv_ratio,
               mt.a_trade_value, mt.a_trend_value,
               mt.sma_20 AS avg_20, mt.sma_50 AS avg_50, mt.sma_200 AS avg_200,
               mo.pct_brr AS ma_pct_brr,
               dr.lrr, dr.mrr, dr.trr, dr.outlook AS rr_outlook, dr.source AS rr_source,
               q.last_price, q.net_chng, q.pct_change, q.export_date, q.export_time, q.loaded_at,
               q.open_price, q.high_price, q.low_price, q.imp_volatility, q.iv_to_hv_discount,
               q.pct_brr AS quote_pct_brr, q.zone_signal AS quote_zone,
               q.is_intraday AS quote_is_intraday, q.source AS quote_source,
               u.user_action AS last_user_action,
               u.snooze_until AS snooze_until,
               u.call_code AS acted_call_code,
               u.action_code AS acted_did_code,
               rr.td_tn_bb_action_desc AS rr_action,
               rr.tn_td_rule_desc AS tn_td_desc,
               rr.bb_rng_strk_desc AS bb_desc,
               rr.bb_rng_strk_rule,
               rr.tn_td_rule_action AS tn_td_score,
               rr.bb_rng_strk_action AS bb_score,
               COALESCE(rr.rr_zone_score, rr.risk_rng_longs_action) AS zone_score,
               rr.td_tn_bb_rr_action AS tech_score,
               rr.rr_desc,
               rr.rr_why,
               rr.rr_bull_bear,
               rr.trade_trend_sd,
               -- 2026-10-28: the volatility scale (AC = MIN(sd, median_sd)) the rules engine measures distance from the
               -- Trade / Trend lines in. A correlated subquery, not a join, to stay under the GEQO join threshold.
               (SELECT ci.ac FROM drv_cat_atomic_input ci
                 WHERE ci.tos_symbol = a.tos_symbol AND ci.as_of_date = a.as_of_date LIMIT 1) AS ac,
               -- 2026-12-25: -3 = the last unusual-volume day was a sharp price drop (the popup / Watch box "Heavy-selling day")
               (SELECT cv.vs_lt_outlook_rule FROM drv_cat_atomic_input cv
                 WHERE cv.tos_symbol = a.tos_symbol AND cv.as_of_date = a.as_of_date LIMIT 1) AS vs_spike_outlook,
               _ha.held_accounts, _ha.held_qty, _ha.held_cost,
               hy.company_name,
               si.industry,
               tw.rvol, tw.rvol_prior, tw.w_volume,
               tw.avg_vlm_10d_d AS volume_avg_10d,
               tw.avg_vlm_3m_d  AS volume_avg_3m,
               tw.vlm_rate_change_d AS volume_rate_change,
               tw.vlm_3m_pct, tw.vlm_desc, tw.vlm_action,
               hv_td.historical_vol AS hv,
               htw.a_volume_spike,
               htw.a_3mn_high, htw.a_3mn_low,
               ms.macronet, ms.macro_action,
               ms.quad1_net, ms.quad2_net, ms.quad3_net, ms.quad4_net,
               ms.monthly_score, ms.quarterly_score,
               ms.month_now_net, ms.month_next_net, ms.month_weight,
               ms.qtr_now_net, ms.qtr_next_net, ms.qtr_weight,
               ms.monthly_scores_json, ms.detail AS macro_window,
               ms.sector_stance, ms.asset_class_stance, ms.style_stances,
               si.sp500 AS idx_sp500, si.nasdaq AS idx_nasdaq,
               si.dow AS idx_dow, si.russell AS idx_russell,
               pv.decision AS pvv_decision, pv.detail AS pvv_detail,
               vsp.iv_ratio AS vs_iv_ratio, vsp.iv_spiked AS vs_iv_spiked, vsp.iv_event AS vs_iv_event,
               vsp.iv_spike_days_ago AS vs_iv_spike_ago, vsp.iv_norm_days_ago AS vs_iv_norm_ago,
               vsp.hv_ratio AS vs_hv_ratio, vsp.hv_spiked AS vs_hv_spiked, vsp.hv_spike_days_ago AS vs_hv_spike_ago,
               vsp.px_chg_5d AS vs_px_chg_5d, vsp.stress AS vs_stress,
               bg.drift_flag AS bb_rr_drift_flag,
               bg.ape_top_med20 AS bb_rr_ape_top_med20,
               bg.ape_bottom_med20 AS bb_rr_ape_bottom_med20,
               rrt.rr_name,
               -- 2026-08-25: Trade Mode buy-list quality fix -- ref_rrt.y_ticker
               -- follows Yahoo's own convention for non-equity instruments
               -- ('^' prefix = index, e.g. ^SPX/^RUT/^TNX; '=F' suffix = futures
               -- contract, e.g. HG=F; '=X' suffix = FX pair, e.g. EURUSD=X) --
               -- a real stock/ETF ticker is always plain (XOP, AAPL, ...). RR's
               -- outlook source covers macro/index/FX/futures instruments as
               -- well as stocks, and asset_class='RR' doesn't distinguish them
               -- (XOP the ETF and SPX the index both carry it) -- y_ticker's
               -- format is the reliable signal. NULL rrt.y_ticker (no ref_rrt
               -- row at all) means "not a macro instrument" by default.
               -- 2026-10-28, user: every TOS futures symbol starts with '/' (/BTC maps to Yahoo's plain
               -- 'BTC-USD', which the '=F' test above misses), so those count as macro instruments too.
               (rrt.y_ticker LIKE '^%' OR rrt.y_ticker LIKE '%=F' OR rrt.y_ticker LIKE '%=X'
                 OR a.tos_symbol LIKE '/%')
                 AS is_macro_instrument,
               etfchg.event_date AS etfchg_date, etfchg.outlook AS etfchg_outlook,
               etfchg.change_str AS etfchg_desc,
               iichg.event_date AS iichg_date, iichg.outlook AS iichg_outlook,
               iichg.change_str AS iichg_desc,
               (cv.thesis_note IS NOT NULL) AS conviction_hold,
               cv.thesis_note AS conviction_note,
               cv.target_date AS conviction_target_date,
               cv.direction AS conviction_direction,
               w.id AS watch_id, w.note AS watch_note,
               w.trigger_pct AS watch_trigger_pct, w.trigger_pct_dir AS watch_trigger_pct_dir,
               w.trigger_lrr AS watch_trigger_lrr, w.trigger_trr AS watch_trigger_trr,
               w.trigger_trade AS watch_trigger_trade, w.trigger_trend AS watch_trigger_trend,
               w.trigger_price AS watch_trigger_price, w.trigger_call AS watch_trigger_call,
               w.action AS watch_action, w.action_amount AS watch_action_amount,
               w.start_mode AS watch_start_mode, w.started_at AS watch_started_at, w.expires_on AS watch_expires_on,
               (w.triggered_at IS NOT NULL) AS watch_triggered,
               w.triggered_reason AS watch_triggered_reason,
               (w.reviewed_at IS NOT NULL) AS watch_reviewed, w.down_day AS watch_down_day
        FROM drv_actionable a
        LEFT JOIN drv_tn_td_bb_rr rr
               ON rr.tos_symbol = a.tos_symbol AND rr.as_of_date = a.as_of_date
        LEFT JOIN drv_rr dr
               ON dr.tos_symbol = a.tos_symbol AND dr.as_of_date = a.as_of_date
        LEFT JOIN drv_technicals mt
               ON mt.tos_symbol = a.tos_symbol AND mt.as_of_date = a.as_of_date
        LEFT JOIN drv_outlooks mo
               ON mo.tos_symbol = a.tos_symbol AND mo.as_of_date = a.as_of_date
        LEFT JOIN drv_quote q
               ON q.tos_symbol = a.tos_symbol AND q.as_of_date = a.as_of_date
        LEFT JOIN ref_sector si
               ON si.ticker = a.tos_symbol
        LEFT JOIN LATERAL (
            SELECT company_name FROM hist_y
            WHERE tos_symbol = a.tos_symbol
            ORDER BY snapshot_date DESC LIMIT 1
        ) hy ON TRUE
        LEFT JOIN LATERAL (
            -- the latest click: it counts on its own day; a snooze also counts until its date, or (no date) until the call changes
            SELECT * FROM (
                SELECT user_action, snooze_until, call_code, action_code, as_of_date
                FROM user_action_log
                WHERE user_action_log.tos_symbol = a.tos_symbol AND user_action_log.as_of_date <= a.as_of_date
                  AND NOT (user_action_log.account IS NOT NULL AND user_action_log.user_action IN ('SKIPPED','SNOOZED'))
                ORDER BY acted_at DESC LIMIT 1) last_click
            WHERE last_click.as_of_date = a.as_of_date
               OR (last_click.user_action = 'SNOOZED' AND last_click.snooze_until >= a.as_of_date)
               OR (last_click.user_action = 'SNOOZED' AND last_click.snooze_until IS NULL AND NOT EXISTS (
                   SELECT 1 FROM drv_actionable x WHERE x.tos_symbol = a.tos_symbol
                     AND x.as_of_date > last_click.as_of_date AND x.as_of_date < a.as_of_date
                     AND UPPER(x.final_code) <> UPPER(last_click.call_code)))
        ) u ON TRUE
        LEFT JOIN LATERAL (
            -- 2026-08-15: live override for a.conviction_hold/conviction_note
            -- (drv_actionable's copy is only as fresh as the last derive —
            -- adding/closing a hold via the popover doesn't re-derive, so the
            -- grid was showing stale state right after an add). Same pattern
            -- as the user_action_log join above: query the live table here
            -- instead of waiting for the next derive cascade.
            SELECT thesis_note, target_date, direction
            FROM ref_conviction_hold
            WHERE ref_conviction_hold.tos_symbol = a.tos_symbol
              AND ref_conviction_hold.status = 'ACTIVE'
            LIMIT 1
        ) cv ON TRUE
        LEFT JOIN LATERAL (
            -- Live, same reason as the ref_conviction_hold join above --
            -- ref_watch isn't baked into drv_actionable at all (see its own
            -- baseline.sql comment), this IS the only source for it.
            SELECT id, note, trigger_pct, trigger_pct_dir, trigger_lrr, trigger_trr, trigger_trade,
                   trigger_trend, trigger_price, trigger_call, action, action_amount, start_mode, started_at, expires_on, triggered_at, triggered_reason, reviewed_at, down_day
            FROM ref_watch
            WHERE ref_watch.tos_symbol = a.tos_symbol
              AND ref_watch.status = 'ACTIVE'
            LIMIT 1
        ) w ON TRUE
        LEFT JOIN (
            SELECT tos_symbol,
                   STRING_AGG(DISTINCT acct, ', ' ORDER BY acct) AS held_accounts,
                   -- 2026-10-01: total shares + total cost across accounts, for the
                   -- "your cost vs Trade line" note on the Technical explanation.
                   -- held_cost is NULL if any lot has no cost basis (avoids a
                   -- misleadingly low average).
                   SUM(q) AS held_qty,
                   CASE WHEN COUNT(*) = COUNT(cost) THEN SUM(cost) END AS held_cost
            FROM (
                SELECT f.tos_symbol,
                       f.account_number AS acct,
                       f.qty AS q, f.cost_basis_total AS cost
                FROM hist_f f
                WHERE f.snapshot_date = :max_f_snap AND f.qty > 0
                  AND f.tos_symbol IS NOT NULL
                  AND f.account_number NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
                UNION ALL
                SELECT c.tos_symbol, c.account AS acct,
                       c.qty AS q, c.cost_basis AS cost
                FROM hist_cs c
                WHERE c.snapshot_date = :max_cs_snap AND c.qty > 0
                  AND c.tos_symbol IS NOT NULL
                  AND c.account NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
            ) _pos
            GROUP BY tos_symbol
        ) _ha ON _ha.tos_symbol = a.tos_symbol
        LEFT JOIN LATERAL (
            SELECT w_vlm_expn_ratio AS rvol,
                   w_prior_day_vlm_expn_ratio AS rvol_prior,
                   w_volume, avg_vlm_10d_d, avg_vlm_3m_d, vlm_rate_change_d,
                   vlm_3m_pct, vlm_desc, vlm_action
            FROM drv_tw
            WHERE tos_symbol = a.tos_symbol
              AND snapshot_date = a.as_of_date
            ORDER BY sequence DESC LIMIT 1
        ) tw ON TRUE
        LEFT JOIN LATERAL (
            SELECT historical_vol
            FROM hist_td
            WHERE tos_symbol = a.tos_symbol
              AND snapshot_date <= a.as_of_date
            ORDER BY snapshot_date DESC, sequence DESC LIMIT 1
        ) hv_td ON TRUE
        LEFT JOIN LATERAL (
            SELECT a_volume_spike, a_3mn_high, a_3mn_low
            FROM hist_tw
            WHERE tos_symbol = a.tos_symbol
              AND snapshot_date <= a.as_of_date
            ORDER BY snapshot_date DESC, sequence DESC LIMIT 1
        ) htw ON TRUE
        LEFT JOIN drv_macro_score ms
               ON ms.tos_symbol = a.tos_symbol AND ms.as_of_date = a.as_of_date
        LEFT JOIN drv_pvv pv
               ON pv.tos_symbol = a.tos_symbol AND pv.as_of_date = a.as_of_date
        LEFT JOIN drv_vol_spike vsp
               ON vsp.tos_symbol = a.tos_symbol AND vsp.as_of_date = a.as_of_date
        LEFT JOIN drv_bb_rr_gap bg
               ON bg.tos_symbol = a.tos_symbol AND bg.as_of_date = a.as_of_date
        LEFT JOIN LATERAL (
            SELECT rr_name, y_ticker FROM ref_rrt
            WHERE tos_ticker = a.tos_symbol
            ORDER BY preferred_display DESC, rr_name
            LIMIT 1
        ) rrt ON TRUE
        LEFT JOIN LATERAL (
            SELECT event_date, outlook, change_str
            FROM hist_etfchg
            WHERE COALESCE(tos_symbol, symbol) = a.tos_symbol
              AND event_date <= a.as_of_date
              AND event_date >= a.as_of_date - 5
            ORDER BY event_date DESC LIMIT 1
        ) etfchg ON TRUE
        LEFT JOIN LATERAL (
            SELECT event_date, outlook, change_str
            FROM hist_iichg
            WHERE COALESCE(tos_symbol, symbol) = a.tos_symbol
              AND event_date <= a.as_of_date
              AND event_date >= a.as_of_date - 5
            ORDER BY event_date DESC LIMIT 1
        ) iichg ON TRUE
        WHERE {' AND '.join(where)}
    """
    with session_scope() as s:
        rows = s.execute(text(sql), params).mappings().all()
        # 2026-12-09, user: Analyst dropdown -- the Hedgeye analyst on the current Signal Strength list, cleaned to the real name.
        # Separate small query (not a join in the big one above, which is held under the GEQO join threshold).
        from etl.analyst_lookup import analyst_map
        _sss_analyst = analyst_map(s, d)            # {sym: (analyst, 'list' | 'call' | 'est')}

    _compute_macro, _quad_m_label, _quad_q_label = _build_macro_engine(d)

    # 2026-10-01: last buy / last sell per symbol ("Bought 10/1" tags, and parking
    # of rows you traded today) -- display-only, see api/_recent_buys.py.
    # "Today" = the current market session (not the screen/anchor date, which lags during
    # the day) -- see api/_recent_buys.py.
    from api._recent_buys import (trade_dates, is_today, today_flows, classify_today,
                                  current_session_day, flags_apply, done_accounts_for_session,
                                  done_detail_for_session, done_reopens)
    from etl.plan_check import done_pending
    _sess, _flows, _done_today = None, {}, set()
    _done_detail = {}
    try:
        with session_scope() as _rs:
            _sd, _hol = current_session_day(_rs)
            if flags_apply(d, _sd, _hol):
                _sess = _sd
            _trades = trade_dates(_rs, _sess or d)
            if _sess:
                _flows = today_flows(_rs, _sess)
                _done_today = done_accounts_for_session(_rs, _sess, _hol)
                _done_detail = done_detail_for_session(_rs, _sess, _hol)
    except Exception:
        _trades, _flows = {}, {}

    # 2026-12-17, user: Skip and Snooze belong to one account. The latest click per account decides; same life as the
    # stock-level ones (Skip: its data day; Snooze: to its date, or until the call changes). A call change ends both.
    _acct_clicks = {}
    with session_scope() as _cs:
        for _c in _cs.execute(text("""
            SELECT DISTINCT ON (l.tos_symbol, l.account) l.tos_symbol, l.account, l.user_action, l.snooze_until,
                   l.call_code, l.as_of_date,
                   EXISTS (SELECT 1 FROM drv_actionable x WHERE x.tos_symbol = l.tos_symbol AND x.as_of_date > l.as_of_date
                           AND x.as_of_date < :d AND UPPER(x.final_code) <> UPPER(l.call_code)) AS moved
            FROM user_action_log l
            WHERE l.account IS NOT NULL AND l.as_of_date <= :d
            ORDER BY l.tos_symbol, l.account, l.acted_at DESC
        """), {"d": d}).mappings():
            if _c["user_action"] in ("SKIPPED", "SNOOZED"):
                _acct_clicks.setdefault(_c["tos_symbol"], []).append(dict(_c))

    # 2026-10-03: shares held per account (short_name from ref_accounts) for the Action popup's
    # "F-A: 10K (700 sh)" line. Same snapshot + active-account filter as the held_qty join above.
    _by_acct = {}
    try:
        with session_scope() as _as:
            for _sym, _nm, _q in _as.execute(text("""
                SELECT p.tos_symbol, COALESCE(ra.short_name, p.acct) AS nm, SUM(p.q) AS q
                FROM (
                    SELECT f.tos_symbol, f.account_number AS acct, f.qty AS q FROM hist_f f
                     WHERE f.snapshot_date = :f_snap AND f.qty > 0 AND f.tos_symbol IS NOT NULL
                    UNION ALL
                    SELECT c.tos_symbol, c.account, c.qty FROM hist_cs c
                     WHERE c.snapshot_date = :cs_snap AND c.qty > 0 AND c.tos_symbol IS NOT NULL
                ) p LEFT JOIN ref_accounts ra ON ra.account_number = p.acct
                WHERE COALESCE(ra.is_active, TRUE)
                GROUP BY 1, 2 ORDER BY 2
            """), {"f_snap": max_f_snap, "cs_snap": max_cs_snap}):
                _by_acct.setdefault(_sym, []).append({"name": _nm, "qty": float(_q)})
    except Exception:
        _by_acct = {}

    # TASK_149: area-driver flags per symbol (drv_driver_exposure, advisory
    # only -- feeds _signalReasons + the "In headwind area" chip, never the
    # Final Call). One generic list per row; the JS decides caution/confirm.
    _driver_flags = {}
    try:
        from api._helpers import _get_ref_setting
        _new_days = int(float(_get_ref_setting("area_verdict_new_days", "3")))
        with session_scope() as _ds:
            for _x in _ds.execute(text("""
                SELECT e.tos_symbol, e.area_key, ar.label, e.area_verdict, e.verdict,
                       e.tier, e.inverted, e.message, (:d - v.since_date) <= :nd AS is_new
                FROM drv_driver_exposure e
                JOIN ref_driver_area ar ON ar.area_key = e.area_key
                LEFT JOIN drv_area_verdict v
                       ON v.as_of_date = e.as_of_date AND v.area_key = e.area_key
                WHERE e.as_of_date = :d ORDER BY ar.sort_order
            """), {"d": d, "nd": _new_days}).mappings():
                _driver_flags.setdefault(_x["tos_symbol"], []).append({
                    "area_key": _x["area_key"], "label": _x["label"],
                    "area_verdict": _x["area_verdict"], "verdict": _x["verdict"],
                    "tier": _x["tier"], "inverted": _x["inverted"],
                    "message": _x["message"], "is_new": bool(_x["is_new"]),
                })
    except Exception:
        _driver_flags = {}

    # Per-account min/max/unit + held + over-max + suggested buy/sell (drv_account_size). Never added across accounts.
    _acct_sizes = {}
    # 2026-12-31, user: a buy / sell marked Done that the positions file does not show yet comes off the suggestion
    _done_marks = {}                 # (tos_symbol, account) -> Done rows
    try:
        with session_scope() as _dm:
            for _m in _dm.execute(text("SELECT tos_symbol, account_short, side, amount_usd, qty_at_done, shares, price FROM user_plan_done "
                                       "WHERE as_of_date = :d"), {"d": d}).mappings():
                _done_marks.setdefault((_m["tos_symbol"], _m["account_short"]), []).append(
                    {"sym": _m["tos_symbol"], "side": _m["side"], "amount": float(_m["amount_usd"] or 0),
                     "qty_at_done": float(_m["qty_at_done"] or 0), "shares": float(_m["shares"] or 0),
                     "price": float(_m["price"] or 0)})
    except Exception as _exc:
        logging.getLogger("dash").warning("done marks not read: %s", _exc)
    _px = {r["tos_symbol"]: float(r.get("last_price") or 0) for r in rows}
    try:
        with session_scope() as _zs:
            for _x in _zs.execute(text("""
                SELECT s.tos_symbol, s.account_short, s.size_mult, s.min_dollar,
                       s.max_dollar, s.unit_dollar, s.held_dollar, s.over_max,
                       s.buy_dollar, s.sell_dollar, s.size_note
                FROM drv_account_size s
                WHERE s.as_of_date = :d ORDER BY s.account_short
            """), {"d": d}).mappings():
                _acct_sizes.setdefault(_x["tos_symbol"], []).append({
                    "name": _x["account_short"], "mult": float(_x["size_mult"] or 0),
                    "min": float(_x["min_dollar"] or 0), "max": float(_x["max_dollar"] or 0),
                    "unit": float(_x["unit_dollar"] or 0),
                    "held": float(_x["held_dollar"] or 0), "over": bool(_x["over_max"]),
                    "buy": float(_x["buy_dollar"] or 0), "sell": float(_x["sell_dollar"] or 0),
                    "note": _x["size_note"],
                    "computed": _x["buy_dollar"] is not None,   # False = rows built without amounts (older run)
                })
                # 2026-12-16, user: a small buy or sell is not worth acting on -- shown as $0
                _a = _acct_sizes[_x["tos_symbol"]][-1]
                _sym = _x["tos_symbol"]
                _marks = _done_marks.get((_sym, _a["name"]))
                if _marks:
                    _qty = sum(h["qty"] for h in _by_acct.get(_sym, []) if h["name"] == _a["name"])
                    take_off_done(_a, done_pending(_marks, {_sym.upper(): {"qty": _qty, "price": _px.get(_sym, 0)}})
                                  .get(_sym.upper(), {}))
                drop_small_trades(_a)
    except Exception:
        _acct_sizes = {}

    # Cash-like bond funds (BUXX / CLOX / CLOZ): listed with the holds, whatever their call.
    with session_scope() as _cs:
        _cash_like = set(_cs.execute(text(
            "SELECT symbol FROM ref_symbol_theme WHERE theme = 'Cash/short FI'")).scalars())

    # 2026-12-28, user: mark stocks on no Hedgeye list (any view counts). RR = Hedgeye's newest daily file only, because
    # drv_source_standing's RR rows include the TOS-computed ranges. Top 5 / Macro Show are checked in the browser.
    with session_scope() as _he:
        _he_listed = set(_he.execute(text(
            "SELECT tos_symbol FROM drv_source_standing WHERE on_list AND source_code <> 'RR' AND as_of_date = "
            "(SELECT MAX(as_of_date) FROM drv_source_standing WHERE as_of_date <= :d)"), {"d": d}).scalars())
        _he_listed |= set(_he.execute(text(
            "SELECT tos_symbol FROM hist_rr WHERE snapshot_date = "
            "(SELECT MAX(snapshot_date) FROM hist_rr WHERE snapshot_date <= :d)"), {"d": d}).scalars())

    # 2026-12-28, user: a stock that looks bought out / delisted / halted keeps its row but shows no buy or sell signal.
    try:
        with session_scope() as _nt:
            _dead = not_trading_notes(_nt, d)
    except Exception as _exc:
        logging.getLogger("dash").warning("not-trading check failed: %s", _exc)
        _dead = {}

    # 2026-12-24, user: the Action popup's Signs line (higher lows / lower highs of the range, Trade / Trend crosses). Display only.
    try:
        with session_scope() as _sg:
            _signs = signs_for(_sg, d, rows)
    except Exception as _exc:
        logging.getLogger("dash").warning("signs line not built: %s", _exc)
        _signs = {}

    # 2026-12-26, user: ex-dividend warning on held / watched rows (etl/ex_dividend.py). Display only.
    try:
        with session_scope() as _xs:
            _exdiv = ex_dividend_notes(_xs, d, rows)
    except Exception as _exc:
        logging.getLogger("dash").warning("ex-dividend warning not built: %s", _exc)
        _exdiv = {}

    # 2026-12-29, user: the "Below Trend" sections -- what Technical would say above the Trend line. Display only.
    try:
        with session_scope() as _bt:
            _notrend = no_trend_calls(_bt, d)
    except Exception as _exc:
        logging.getLogger("dash").warning("below-trend what-if not built: %s", _exc)
        _notrend = {}

    out = []
    for r in rows:
        d_ = dict(r)
        d_["no_trend_call"] = None if d_.get("tos_symbol") in _dead else _notrend.get(d_.get("tos_symbol"))
        d_["signs"] = _signs.get(d_.get("tos_symbol"))
        d_["ex_div"] = _exdiv.get(d_.get("tos_symbol"))
        d_["is_cash_like"] = d_.get("tos_symbol") in _cash_like
        d_["he_listed"] = d_.get("tos_symbol") in _he_listed
        _an = _sss_analyst.get(d_.get("tos_symbol"))
        d_["sss_analyst"] = _an[0] if _an else None
        d_["analyst_src"] = _an[1] if _an else None     # 'list' | 'call' | 'last' | 'est' (estimate)
        d_["account_sizes"] = _acct_sizes.get(d_.get("tos_symbol"), [])
        d_["driver_flags"] = _driver_flags.get(d_.get("tos_symbol"), [])
        _t = _trades.get(d_.get("tos_symbol")) or {}
        _lb, _ls = _t.get("bought"), _t.get("sold")
        d_["last_bought_date"] = _lb.isoformat() if _lb else None
        d_["last_sold_date"] = _ls.isoformat() if _ls else None
        d_["session_day"] = _sess.isoformat() if _sess else None
        d_["held_by_account"] = _by_acct.get(d_.get("tos_symbol"), [])
        d_["done_today"] = bool(_sess) and d_.get("tos_symbol") in _done_today
        # accounts this stock was marked Done for today; "*" = a Done saved before accounts were stored (counts for every account)
        d_["done_accounts"] = sorted(_done_today.get(d_.get("tos_symbol"), ())) if d_["done_today"] else []
        d_["done_detail"] = _done_detail.get(d_.get("tos_symbol"), {}) if d_["done_today"] else {}
        _state = {}
        for _c in _acct_clicks.get(d_.get("tos_symbol"), []):
            _was, _is = str(_c["call_code"] or "").upper(), str(d_.get("final_code") or "").upper()
            if _was and _is and _was != _is:
                continue
            if _c["user_action"] == "SNOOZED" and _c["snooze_until"] is not None:
                if _c["snooze_until"] < (_sess or d):
                    continue
            elif _c["user_action"] == "SNOOZED":
                if _c["moved"]:
                    continue
            elif _c["as_of_date"] != d:
                continue
            _state[_c["account"]] = _c["user_action"]
        d_["acct_state"] = _state
        d_["actioned_today"] = bool(_sess) and (is_today(_lb, _sess) or is_today(_ls, _sess))
        _f = _flows.get(d_.get("tos_symbol"))
        d_["trade_kind_today"] = (
            classify_today(_f["pre"], _f["bought"], _f["sold"], _f["snap_post"]) if _f else None)
        d_["bought_qty_today"] = _f["bought"] if _f and _f["bought"] else None
        d_["sold_qty_today"] = _f["sold"] if _f and _f["sold"] else None
        # 2026-12-15, user: Skipped / Snoozed comes BACK if its Final Call has changed since the click.
        # 2026-12-16, user: Done comes back only when the new call asks for more or the opposite (done_reopens); otherwise it
        # stays actioned and the row says what the call is now.
        # 2026-12-17, user: a dated snooze holds until its date, measured against today's session (the data date lags)
        _snz = d_.get("snooze_until")
        if d_.get("last_user_action") == "SNOOZED" and _snz is not None and _snz < (_sess or d):
            d_["last_user_action"] = None
        _ua, _acc, _cur = d_.get("last_user_action"), d_.get("acted_call_code"), d_.get("final_code")
        _changed = bool(_acc and _cur) and str(_acc).upper() != str(_cur).upper()
        if _changed and _ua == "DONE" and not done_reopens(_acc, _cur, d_.get("acted_did_code")):
            d_["now_call"] = str(_cur).upper()
        elif _changed and _ua in ("DONE", "SKIPPED", "OVERRIDDEN", "SNOOZED"):
            d_["prior_action"] = {"user_action": _ua, "call_code": _acc, "accounts": d_["done_accounts"]}
            d_["last_user_action"] = None
            d_["done_today"] = False
            d_["done_accounts"] = []
        _hide = ("OVERRIDDEN",) if keep_acted else ("DONE", "SKIPPED", "OVERRIDDEN")
        _watch_fired = bool(d_.get("watch_triggered")) and not d_.get("watch_reviewed")
        if not show_acted and not _watch_fired and d_.get("last_user_action") in _hide:
            continue
        snooze = d_.get("snooze_until")
        if not show_acted and not _watch_fired and d_.get("last_user_action") == "SNOOZED" and (snooze is None or snooze >= (_sess or d)):
            continue
        sym = d_.get("tos_symbol", "")
        rac = d_.get("real_asset_class")
        sec = d_.get("sector")
        # backward-compat quad labels
        d_["quad_m"] = _quad_m_label
        d_["quad_q"] = _quad_q_label
        # TASK_126: drv_macro_score.macro_action (sliding-window derive) is
        # now the sole source of truth for the grid row — no more per-row
        # live recompute via the old ramp/lead engine when a derived row
        # exists (perf win + avoids showing a stale ramp-based confidence/
        # turn that would disagree with the window-based badge). `macro_turn`
        # (discrete ramp-proximity alert) is retired -- the sliding window is
        # continuous by construction, so there's no discrete "turn" event
        # left to flag.
        # 2026-08-12: `macro_conf` was "nearest window month's weight" (how
        # concentrated the window is on the near term) -- didn't actually
        # measure whether the window agrees with anything. Replaced with
        # technical-direction agreement %: the weight-sum of window months
        # whose own stance sign matches the symbol's technical direction
        # (months[].agrees, from etl/derive_macro.py — same signal
        # tracking_tag()/the Tracking row already use). None when there's no
        # technical direction to compare against (not low confidence, just
        # nothing to check). `macro_conflict` is a separate, stricter flag:
        # does the FINAL blended macronet sign (not just individual window
        # months) disagree with technical direction — surfaced on its own so
        # a "score says buy, price says no" case doesn't hide inside a
        # partial confidence percentage.
        win = d_.get("macro_window")
        if isinstance(win, str):
            try: win = json.loads(win)
            except Exception: win = None
        if d_.get("macro_action"):
            conf_pct = None
            if isinstance(win, dict):
                months = win.get("months") or []
                if any(m.get("agrees") is not None for m in months):
                    conf_pct = round(sum(m.get("w") or 0 for m in months
                                          if m.get("agrees") is True), 4)
            macro = {
                "macro_value": d_["macro_action"], "macro_conf": conf_pct,
                "macro_turn": None, "macro_detail": None, "macro_howto": None,
                "macronet": d_.get("macronet"),
                "macro_conflict": win.get("tracking_conflict") if isinstance(win, dict) else None,
            }
        else:
            # Fallback path (derive hasn't populated a row yet): old
            # per-row live engine, unchanged.
            try:
                macro = _compute_macro(sym, rac, sec, include_detail=False)
            except Exception:
                macro = {
                    "macro_value": None, "macro_conf": None,
                    "macro_turn": None, "macro_detail": None, "macro_howto": None,
                    "macronet": None,
                }
            macro.setdefault("macro_conflict", None)
        d_.update(macro)
        # F2: drop the (always-None here) heavy keys entirely rather than
        # shipping null placeholders — keeps the per-row payload measurably
        # smaller. Full detail is lazy-loaded via /api/actionable/macro-detail.
        d_.pop("macro_detail", None)
        d_.pop("macro_howto", None)
        d_.pop("macro_window", None)
        d_["not_trading"] = _dead.get(d_.get("tos_symbol"))
        if d_["not_trading"]:     # response only: nothing stored changes
            d_.update(final_action="Not trading", final_code="NOT_TRADING", final_side="neutral", fc_strength=0,
                      fc_confidence="none", fc_feasible=False, fc_signal_code=None, final_code_cal=None,
                      rr_action=None, trig_action=None)
            d_["account_sizes"] = [{**a, "buy": 0, "sell": 0} for a in d_["account_sizes"]]
        out.append(d_)
    return out



def take_off_done(a: dict, pending: dict) -> None:
    """2026-12-31, user: take today's Done (not in the positions file yet) off this account's suggested buy / sell.
    A remainder too small to act on shows $0 too: "at maximum" when the buy filled it, else "done today"."""
    sold = pending.get("SELL", 0.0)
    if sold > 0 and a.get("over"):      # "over max" goes by what is left after the sale
        a["over_held"] = max(0.0, a["held"] + pending.get("BUY", 0.0) - sold)
        a["over"] = a["over_held"] > a["max"]
    for k, side in (("buy", "BUY"), ("sell", "SELL")):
        done = pending.get(side, 0.0)
        if done <= 0 or a[k] <= 0:
            continue
        a[k] = max(0.0, a[k] - done)
        if a[k] <= (0.05 * a["max"] if a["max"] > 0 else 500.0):
            full = side == "BUY" and a["max"] > 0 and a["held"] + done >= 0.95 * a["max"]
            a[k], a["note"] = 0.0, "at maximum" if full else "done today"


def drop_small_trades(a: dict) -> None:
    """2026-12-23, user: a buy or sell of 5% of the stock's Max (in that account) or less is shown as $0; with no Max
    set, $500 or less. A sell of the whole holding is never hidden."""
    limit = 0.05 * a["max"] if a["max"] > 0 else 500.0
    for k in ("buy", "sell"):
        full_exit = k == "sell" and a["held"] > 0 and a["sell"] >= a["held"] - 1
        if 0 < a[k] <= limit and not full_exit:
            # 2026-12-31, user: what was hidden is kept, so the screen can say why it shows $0
            a["small"], a["small_side"] = a[k], k
            a[k], a["note"] = 0.0, "small amount"


@router.get("/api/actionable")
def get_actionable_http(
    date: Optional[str] = Query(None),
    action: Optional[str] = Query(None, description="Filter to one action"),
    category: Optional[str] = Query(None),
    my_list_only: bool = Query(False),
    show_acted: bool = Query(False),
    show_suppressed: bool = Query(False),
    keep_acted: bool = Query(False),
):
    # 2026-12-15: ~9 MB of rows -- FastAPI's generic encoder spent ~1.2 s on them; plain json.dumps with a type hook is ~5x faster.
    out = get_actionable(date, action, category, my_list_only, show_acted, show_suppressed, keep_acted)
    return Response(content=json.dumps(out, default=_json_default, separators=(",", ":")), media_type="application/json")

@router.get("/api/portfolio/beta-map")
def get_portfolio_beta_map(date: Optional[str] = Query(None)):
    """tos_symbol -> beta for a date, feeding the Actionable Portfolio Mix
    panel's low/mid/high-beta pie (beta isn't part of the /api/actionable
    payload -- kept out of that query to stay under the GEQO join threshold)."""
    d = _resolve_date(date)
    with session_scope() as s:
        rows = s.execute(
            text("SELECT tos_symbol, beta FROM drv_fundamentals "
                 "WHERE as_of_date = :d AND beta IS NOT NULL"),
            {"d": d},
        ).mappings().all()
    return {r["tos_symbol"]: float(r["beta"]) for r in rows}


@router.get("/api/portfolio/macro-map")
def get_portfolio_macro_map(date: Optional[str] = Query(None)):
    """tos_symbol -> macro_action (drv_macro_score's MACRO column vocab --
    SA/STM/HOLD/BS/BM -- /api/actionable exposes the same value under the
    row-level alias "macro_value") for a date. 2026-09-01, user request:
    moved the Actionable Portfolio Mix panel's Macro Stance pie to the
    Dashboard screen. Same lean-projection pattern as beta-map above -- a
    small single-table query, not the full /api/actionable payload (which
    is what Actionable's OWN Macro Stance pie already had loaded for its
    main grid anyway; Dashboard has no equivalent already-loaded dataset
    to piggyback on, so this exists to avoid fetching that whole payload
    just for one column)."""
    d = _resolve_date(date)
    with session_scope() as s:
        rows = s.execute(
            text("SELECT tos_symbol, macro_action FROM drv_macro_score "
                 "WHERE as_of_date = :d AND macro_action IS NOT NULL"),
            {"d": d},
        ).mappings().all()
    return {r["tos_symbol"]: r["macro_action"] for r in rows}


def _category_axis_map(s, d, axis: str) -> dict:
    """tos_symbol -> category for `axis` ("asset_class" | "sector"), using
    the EXACT SAME classification etl/derive_category_perf.py's factor-
    scorecard tables use (_build_category_map/_categories_for) -- reused,
    not reimplemented, so the Portfolio Mix panel's pies (both the
    Actionable sidebar and the Dashboard screen) classify every symbol
    identically to the tables shown alongside them, instead of each pie
    grouping by whatever raw field happened to be handy (real_asset_class /
    raw drv_ma.sector) and silently disagreeing with the table's own
    canonicalized/gated/fallback-resolved version of the same axis. User:
    "Shouldn't asset allocation and asset class below match?" / "What about
    other graphs? sector for ex?"

    Universe = every symbol drv_symbols (this date's tracked universe) or
    ref_sector knows about -- same lookup scope _build_category_map itself
    uses. A held symbol outside both simply has no key here; callers fall
    back to "Unmapped" for it too, matching _categories_for's own
    "symbol not in cat_map" -> "Unmapped" behavior."""
    from etl.derive_category_perf import _build_category_map, _categories_for
    universe = set(s.execute(text(
        "SELECT tos_symbol FROM drv_symbols WHERE as_of_date = :d"
    ), {"d": d}).scalars().all())
    universe |= set(s.execute(text("SELECT ticker FROM ref_sector")).scalars().all())
    cat_map = _build_category_map(s, d, universe)
    return {sym: _categories_for(sym, cat_map, axis)[0] for sym in cat_map}


@router.get("/api/portfolio/asset-class-map")
def get_portfolio_asset_class_map(date: Optional[str] = Query(None)):
    """See _category_axis_map -- asset_class axis: drv_ma.asset_class,
    falling back to ref_sector.asset_class, restricted to a fixed
    vocabulary; unresolved -> "Unmapped". Before this endpoint, the Asset
    Allocation pie grouped by drv_actionable.real_asset_class (the
    BROKER's own source asset-class tag, a different field/vocabulary
    entirely) while the Asset class table grouped by the
    technicals-derived asset_class -- the two could legitimately disagree
    per symbol."""
    d = _resolve_date(date)
    with session_scope() as s:
        return _category_axis_map(s, d, "asset_class")


@router.get("/api/portfolio/sector-map")
def get_portfolio_sector_map(date: Optional[str] = Query(None)):
    """See _category_axis_map -- sector axis: drv_ma.sector canonicalized
    via _canon_sector (case-variant folding, restricted to the 11 GICS
    sectors), falling back to ref_sector.equity_sector. Non-equity holdings
    (bond/gold/commodity/crypto ETFs -- their GICS sector tag is a
    data-vendor artifact of the issuer, not a real sector exposure) map to
    "Non-Equity (excluded)" here, same as the table's own row for it
    (api/routers/cockpit.py::get_factor_scorecard includes it as an
    ordinary row alongside every GICS sector, not a dropped/special
    bucket -- corrected 2026-08-14, an earlier version of this docstring
    described stale 2026-08-08 behavior that was reversed 2026-08-11)."""
    d = _resolve_date(date)
    with session_scope() as s:
        return _category_axis_map(s, d, "sector")


@router.get("/api/actionable/source-scorecard")
def get_actionable_source_scorecard():
    """source_code -> buy-family (ADD+INCREASE) AND sell-family (REDUCE+
    REMOVE) n-weighted 20d edge/win-rate from v_source_edge_scorecard
    (TASK_123; sell side added 2026-08-20 -- the view already computed it
    direction-aware, hit=(fwd20<0) for sell, just wasn't exposed here).
    Top-level n/edge_20d/win_rate_20d stay buy-family for back-compat with
    the Trade Mode hit-rate badge (web/actionable.js); buy/sell sub-objects
    (null if that source has <1 fire on that side) are the side-aware read,
    used by the Action popup's Source tradability item and driver bullets
    so a sell row shows a real sell win rate instead of a buy-only number."""
    def _q():
      with session_scope() as s:
        return [dict(r) for r in s.execute(text("""
            SELECT source_code,
                   SUM(n) FILTER (WHERE action IN ('ADD','INCREASE')) AS n_buy,
                   SUM(n*edge_20d) FILTER (WHERE action IN ('ADD','INCREASE'))
                     / NULLIF(SUM(n) FILTER (WHERE action IN ('ADD','INCREASE')), 0) AS edge_20d_buy,
                   SUM(n*win_rate_20d) FILTER (WHERE action IN ('ADD','INCREASE'))
                     / NULLIF(SUM(n) FILTER (WHERE action IN ('ADD','INCREASE')), 0) AS win_rate_20d_buy,
                   SUM(n) FILTER (WHERE action IN ('REDUCE','REMOVE')) AS n_sell,
                   SUM(n*edge_20d) FILTER (WHERE action IN ('REDUCE','REMOVE'))
                     / NULLIF(SUM(n) FILTER (WHERE action IN ('REDUCE','REMOVE')), 0) AS edge_20d_sell,
                   SUM(n*win_rate_20d) FILTER (WHERE action IN ('REDUCE','REMOVE'))
                     / NULLIF(SUM(n) FILTER (WHERE action IN ('REDUCE','REMOVE')), 0) AS win_rate_20d_sell
            FROM v_source_edge_scorecard
            WHERE action IN ('ADD', 'INCREASE', 'REDUCE', 'REMOVE')
            GROUP BY source_code
        """)).mappings().all()]
    rows = _cached("source_scorecard", 600, _q)     # 2026-12-15: ~3 s view, nightly data

    def _side(r, suffix):
        n = r[f"n_{suffix}"]
        if n is None:
            return None
        return {
            "n": int(n),
            "edge_20d": float(r[f"edge_20d_{suffix}"]) if r[f"edge_20d_{suffix}"] is not None else None,
            "win_rate_20d": float(r[f"win_rate_20d_{suffix}"]) if r[f"win_rate_20d_{suffix}"] is not None else None,
        }

    out = {}
    for r in rows:
        buy = _side(r, "buy")
        sell = _side(r, "sell")
        out[r["source_code"]] = {
            "n": buy["n"] if buy else 0,
            "edge_20d": buy["edge_20d"] if buy else None,
            "win_rate_20d": buy["win_rate_20d"] if buy else None,
            "buy": buy,
            "sell": sell,
        }
    return out


def _window_howto(macro_action: str | None, window: dict | None) -> str:
    """How-to directive for the window-based MacroNet (TASK_126). Mirrors the
    style of the old ramp-based howto text in _compute_macro(), but speaks to
    the sliding window instead of month/quarter ramps."""
    parts: list[str] = []
    if macro_action in ("BM", "BS"):
        parts.append(f"Macro favors LONG ({macro_action}). Press bottom-up BUY calls.")
    elif macro_action in ("SA", "STM"):
        parts.append(f"Macro favors SHORT/TRIM ({macro_action}). Back off BUY calls.")
    else:
        parts.append("Macro neutral (HOLD). No conviction adjustment.")
    if window:
        h = window.get("h")
        tracking = window.get("tracking")
        if tracking:
            parts.append(f"Technical direction tracks {tracking} within the {h}-day window.")
        else:
            parts.append("Technical direction is fighting the quad path — no forward "
                          "month in the window confirms it.")
        nv = window.get("near_vs_far") or {}
        override = nv.get("override")
        if override and override != "none":
            parts.append(f"Near-term and the rest of the window agree ({override}).")
        if window.get("fallback"):
            parts.append(f"Low calendar coverage ({window.get('coverage_pct')}%) — "
                          "fell back to a current-month one-hot read.")
    parts.append("Technical/Sources is always master — MACRO adjusts conviction only.")
    return " ".join(parts)


@router.get("/api/actionable/macro-detail")
def get_actionable_macro_detail(
    symbol: str = Query(...),
    date: Optional[str] = Query(None),
):
    """Lazy-load the full MacroNet breakdown for one symbol (F2). The grid
    payload only carries macro_value/conf/turn/macronet — this endpoint
    computes the heavy detail/how-to text on demand (hover popover).

    TASK_126: the authoritative window mix/eff-distribution/near-far/
    tracking data comes straight from drv_macro_score.detail (computed once
    at derive time) — added under `macro_detail.window`. The Category
    Drivers membership list (Stage 1-2, unaffected by the window change) is
    still resolved live via the pre-existing engine and layered in
    unchanged; its stale ramp-based "next month"/blend fields are dropped
    since that ramp model is retired (see docs/quad_design.md)."""
    d = _resolve_date(date)
    sym = symbol.strip().upper()
    with session_scope() as s:
        row = s.execute(text("""
            SELECT COALESCE(a.source_asset_class, mt.asset_class) AS real_asset_class,
                   a.sector, mt.sub_asset_class
            FROM drv_actionable a
            LEFT JOIN drv_technicals mt
                   ON mt.tos_symbol = a.tos_symbol AND mt.as_of_date = a.as_of_date
            WHERE a.tos_symbol = :sym AND a.as_of_date = :d
        """), {"sym": sym, "d": d}).mappings().first()
        ms_row = s.execute(text("""
            SELECT detail, macronet, macro_action, monthly_score, quarterly_score
            FROM drv_macro_score WHERE tos_symbol = :sym AND as_of_date = :d
        """), {"sym": sym, "d": d}).mappings().first()
        q_weight = s.execute(text(
            "SELECT setting_value FROM ref_settings WHERE setting_name = 'quad_horizon_weight_qtr'"
        )).scalar()
    if not row:
        raise HTTPException(404, f"no drv_actionable row for {sym} on {d}")

    _compute_macro, _quad_m_label, _quad_q_label = _build_macro_engine(d)
    try:
        macro = _compute_macro(sym, row["real_asset_class"], row["sector"], include_detail=True,
                               sub_asset_class=row["sub_asset_class"])
    except Exception:
        macro = {"macro_detail": None, "macro_howto": None}
    detail = macro.get("macro_detail") or {}

    window = None
    if ms_row and ms_row["detail"] is not None:
        window = ms_row["detail"]
        if isinstance(window, str):
            try: window = json.loads(window)
            except Exception: window = None

    if window is not None:
        detail["window"] = window
        if ms_row["macronet"] is not None:
            detail["macro_net"] = float(ms_row["macronet"])
        if ms_row["macro_action"]:
            detail["vocab"] = ms_row["macro_action"]
        detail["monthly_score"] = (
            float(ms_row["monthly_score"]) if ms_row["monthly_score"] is not None else None)
        detail["quarterly_score"] = (
            float(ms_row["quarterly_score"]) if ms_row["quarterly_score"] is not None else None)
        # 2026-08-12: promote the two new authoritative fields (from
        # etl/derive_macro.py) to top level, same pattern as macro_net/
        # quarterly_score above, so the popover doesn't have to reach into
        # detail.window for them.
        detail["quarter_window"] = window.get("quarter_window")
        detail["tracking_conflict"] = window.get("tracking_conflict")
        # Ramp-based "next month"/blend display is retired (TASK_126) —
        # the window itself supersedes it. Current-month dist/net stays for
        # Category Drivers context (Stage 1-2, unaffected by the change).
        if isinstance(detail.get("month"), dict):
            detail["month"].pop("next", None)
            detail["month"].pop("blend_now_pct", None)
            detail["month"].pop("blend_nxt_pct", None)
            detail["month"].pop("M", None)
        # a/b now mean quarter/window weight in the new combine (was
        # quad_horizon_weight_qtr/mo under the retired ramp model).
        try:
            q = float(q_weight) if q_weight is not None else 0.05
        except (TypeError, ValueError):
            q = 0.05
        detail["a"], detail["b"] = q, round(1.0 - q, 4)

        # Per-membership x per-window-month breakdown -- same _membership_net
        # math as the real derive (etl/derive_macro.py), exposed per
        # membership instead of only pre-summed, so the Category Drivers
        # table can show its own work and reconcile exactly to
        # window.months[].stance. Reuses detail["memberships"]'s quad1..4
        # fields (already resolved via _classify_style + the asset-class
        # alias table above) rather than re-looking those up by sub_cat,
        # which would miss on display-aliased categories like Asset Class.
        wmonths = window.get("months") or []
        mem_list = detail.get("memberships") or []
        if wmonths and mem_list:
            with session_scope() as s2:
                _period_rows = s2.execute(text(
                    "SELECT year, period_num, quad1_pct, quad2_pct, quad3_pct, quad4_pct"
                    " FROM ref_quad_periods WHERE period_type='monthly'"
                )).mappings().all()
            _pcts_by_key: dict[str, list[float]] = {}
            for p in _period_rows:
                vals = [float(p[f"quad{i+1}_pct"] or 0) for i in range(4)]
                tot = sum(vals) or 1.0
                _pcts_by_key[f"{p['year']:04d}-{p['period_num']:02d}"] = [v / tot for v in vals]

            rows_out = []
            for m in mem_list:
                texts = [m.get("quad1"), m.get("quad2"), m.get("quad3"), m.get("quad4")]
                wt = m.get("weight") or 0
                cells = []
                for wm in wmonths:
                    pcts = _pcts_by_key.get(wm.get("m"))
                    if any(t is not None for t in texts) and pcts:
                        stance_val = sum(pcts[i] * _STANCE.get((texts[i] or "").strip(), 0)
                                          for i in range(4))
                        cells.append(round(wt * stance_val, 4))
                    else:
                        cells.append(None)
                rows_out.append({
                    "label": m.get("label"), "category": m.get("category"),
                    "sub_cat": m.get("sub_cat"), "weight": wt, "cells": cells,
                })
            detail["month_breakdown"] = {
                "months": [wm.get("m") for wm in wmonths],
                "rows": rows_out,
            }

        howto = _window_howto(ms_row["macro_action"], window)
    else:
        howto = macro.get("macro_howto")

    return {"macro_detail": detail or None, "macro_howto": howto}


def _compute_quad_window(s, d):
    """Shared sliding look-ahead window mix (TASK_126) — the calendar-level
    month overlap/weights + blended quad distribution, symbol-independent.
    Returns weighted/pcts_by_month (for per-category stance scoring, see
    _window_stance_for callers) plus the serializable months_out/eff/dominant
    fields both GET /api/quad-window and GET /api/quad/factor-stance expose."""
    from etl.derive_macro import window_weights, build_effective_distribution, _dominant_quad_num

    h = 60
    decay_hl = 0.0
    rows = s.execute(text(
        "SELECT setting_name, setting_value FROM ref_settings"
        " WHERE setting_name IN ('quad_lookahead_days','quad_lookahead_decay_hl')"
    )).fetchall()
    cfg = {r[0]: r[1] for r in rows}
    try: h = int(cfg.get('quad_lookahead_days', h))
    except (TypeError, ValueError): pass
    try: decay_hl = float(cfg.get('quad_lookahead_decay_hl', decay_hl))
    except (TypeError, ValueError): pass

    all_monthly = s.execute(text(
        "SELECT year, period_num, quad, label,"
        " quad1_pct, quad2_pct, quad3_pct, quad4_pct"
        " FROM ref_quad_periods WHERE period_type='monthly'"
        " AND (quad1_pct IS NOT NULL OR quad2_pct IS NOT NULL"
        "   OR quad3_pct IS NOT NULL OR quad4_pct IS NOT NULL)"
        " ORDER BY year, period_num"
    )).mappings().all()

    def _frac(p):
        v = [p["quad1_pct"], p["quad2_pct"], p["quad3_pct"], p["quad4_pct"]]
        total = sum(float(x or 0) for x in v) or 1.0
        return [float(x or 0) / total for x in v]

    pcts_by_month = {(p["year"], p["period_num"]): _frac(p) for p in all_monthly}
    quad_by_month = {(p["year"], p["period_num"]): _dominant_quad_num(_frac(p), p["quad"])
                      for p in all_monthly}
    weighted, coverage_pct = window_weights(d, list(pcts_by_month.keys()), h, decay_hl)

    months_out = [{
        "m": f"{ym[0]:04d}-{ym[1]:02d}",
        "quad": quad_by_month.get(ym),
        "w": round(w, 4),
        "dist": {f"q{i+1}": round(pcts_by_month[ym][i] * 100, 1) for i in range(4)},
    } for ym, w in weighted]

    eff_frac = build_effective_distribution(weighted, pcts_by_month)
    eff = {f"q{i+1}": round(eff_frac[i] * 100, 1) for i in range(4)}
    dominant = (max(range(4), key=lambda i: eff_frac[i]) + 1) if any(eff_frac) else None

    # 2026-08-08 -- current-quarter one-hot leg (the small 5%-weighted anchor
    # blended into macronet, etl/derive_macro.py's `Qtr`) -- exposed here too
    # so the Regime Band line can show it at the end alongside the monthly
    # window, matching the per-category Quarter caret added earlier. User
    # request: "REGIME text in risk dial should have quarter entry at the
    # end Qtr - (Q4) with tooltip/hoverover".
    cur_qtr_y, cur_qtr_n = d.year, (d.month - 1) // 3 + 1
    qtr_row = s.execute(text(
        "SELECT quad FROM ref_quad_periods"
        " WHERE period_type='quarterly' AND year=:y AND period_num=:n"
    ), {"y": cur_qtr_y, "n": cur_qtr_n}).scalar()
    qtr_num = None
    if qtr_row:
        for tok in str(qtr_row).split():
            if tok.isdigit():
                qtr_num = int(tok)
                break

    # 2026-08-09 -- next-quarter one-hot leg + days-to-quarter-end, so the
    # caret cluster (per-category, GET /api/quad/factor-stance) and the
    # Regime Band line (GET /api/quad-window) can both show the upcoming
    # quarter's quad alongside the current one, cross-fading in as the
    # current quarter nears its end. User: "display next quarter quad caret
    # in category column next to current quarter quad caret" / "Regime text
    # -> display next quarter and quad in existing fashion".
    import calendar as _calmod
    nxt_qtr_n = cur_qtr_n + 1 if cur_qtr_n < 4 else 1
    nxt_qtr_y = cur_qtr_y if cur_qtr_n < 4 else cur_qtr_y + 1
    nxt_qtr_row = s.execute(text(
        "SELECT quad FROM ref_quad_periods"
        " WHERE period_type='quarterly' AND year=:y AND period_num=:n"
    ), {"y": nxt_qtr_y, "n": nxt_qtr_n}).scalar()
    nxt_qtr_num = None
    if nxt_qtr_row:
        for tok in str(nxt_qtr_row).split():
            if tok.isdigit():
                nxt_qtr_num = int(tok)
                break
    qtr_end_month = cur_qtr_n * 3
    qtr_end_day = _calmod.monthrange(cur_qtr_y, qtr_end_month)[1]
    qtr_end_date = d.replace(year=cur_qtr_y, month=qtr_end_month, day=qtr_end_day)
    days_to_qtr_end = (qtr_end_date - d).days

    return {
        "weighted": weighted,
        "pcts_by_month": pcts_by_month,
        "h": h,
        "decay_hl": decay_hl,
        "coverage_pct": coverage_pct,
        "months_out": months_out,
        "eff": eff,
        "dominant": dominant,
        "qtr_quad": qtr_num,
        "qtr_label": f"Q{cur_qtr_n} {cur_qtr_y}",
        "next_qtr_quad": nxt_qtr_num,
        "next_qtr_label": f"Q{nxt_qtr_n} {nxt_qtr_y}",
        "days_to_qtr_end": days_to_qtr_end,
    }


@router.get("/api/quad-window")
def get_quad_window(date: Optional[str] = Query(None, description="As-of date (defaults to today)")):
    """Aggregate (symbol-independent) sliding look-ahead window mix (TASK_126)
    — the calendar-level month overlap/weights + blended quad distribution,
    with no per-symbol membership scoring. Powers the Regime Band's window
    summary (replaces the old Month | Quarter ramp display). Quad regime is
    calendar-based, not tied to the trading anchor — defaults to real today,
    same convention as GET /api/dashboard/quads."""
    from datetime import datetime as _dt

    d = _dt.strptime(date, "%Y-%m-%d").date() if date else _dt.now().date()
    with session_scope() as s:
        win = _compute_quad_window(s, d)

    return {
        "as_of_date": d.isoformat(),
        "h": win["h"],
        "decay_hl": win["decay_hl"],
        "coverage_pct": win["coverage_pct"],
        "fallback": win["coverage_pct"] < 50.0,
        "months": win["months_out"],
        "eff": win["eff"],
        "dominant_quad": win["dominant"],
        "qtr_quad": win["qtr_quad"],
        "qtr_label": win["qtr_label"],
        "next_qtr_quad": win["next_qtr_quad"],
        "next_qtr_label": win["next_qtr_label"],
        "days_to_qtr_end": win["days_to_qtr_end"],
    }


# Cockpit factor-scorecard axis -> ref_quad_outlook category. Fixed Income
# isn't one of the cockpit's 3 axes (sector/asset_class/style) so it's left
# out here; add a 4th axis mapping if a Fixed Income scorecard card is added.
_QUAD_OUTLOOK_AXIS_MAP = {
    "sector": "Equity Sectors",
    "asset_class": "Asset Class",
    "style": "Equity Style",
}


_SOURCE_CODES = ("RR", "CALL", "ETF", "II", "SSS", "PS", "GOANY")


def _quad_factor_stance_by_source(s, axis: str, source: str, d):
    """2026-08-09 -- Market View Source filter ("add a filter above those
    graphs for filtering by source" -> confirmed: the RR/CALL/ETF/II/SSS/PS
    per-symbol outlook sources, drv_outlooks/drv_source_standing, already
    used elsewhere for Actionable recommendations -- not the quad outlook
    this endpoint otherwise reads). Counts + net bullish/bearish stance per
    category from ONE source's own per-symbol calls, instead of Hedgeye's
    quad-based sector/style/asset-class outlook. No month/quarter window
    data (RR/CALL/etc are point-in-time calls, not a monthly-distribution
    source like ref_quad_periods) -- caller must handle those fields being
    absent. Classification (which category a symbol belongs to) reuses the
    exact same etl.derive_category_perf logic as the $ grids/default quad
    view, so a symbol's sector/asset_class/style tag never disagrees
    between the two."""
    from etl.derive_category_perf import _build_category_map, _categories_for

    # 2026-08-09 BUGFIX -- same weekend/holiday gap as the style-count fix
    # above: `d` defaults to real "today" (this endpoint's own convention,
    # not the trading anchor), which returns zero rows on an exact match
    # whenever no derive ran for that exact date (e.g. Sunday). Latest-
    # available-at-or-before-d, same fallback pattern used everywhere else.
    latest_d = s.execute(text(
        "SELECT MAX(as_of_date) FROM drv_source_standing WHERE source_code = :src AND as_of_date <= :d"
    ), {"src": source, "d": d}).scalar()
    # 2026-08-09 BUGFIX -- "AND outlook IS NOT NULL" excluded SSS/PS
    # (Signal Strength / Price Strength -- rank-based signals, confirmed
    # live: outlook is NULL for every single row of both) entirely, not
    # just their non-directional rows -- symbols came back empty, cat_map/
    # tally stayed empty, "No rows." in the UI. Dropped the filter; the
    # stance-tally loop below already treats a null/non-BULL/BEAR outlook
    # as delta=0 (Neutral), so these sources now show real counts with a
    # Neutral stance instead of being excluded outright -- honest about
    # not having directional data, not silently empty. User: "Bottom
    # graphs filter -> SSS and PS -> resulting no rows."
    rows = s.execute(text(
        "SELECT tos_symbol, outlook, snapshot_date FROM drv_source_standing"
        " WHERE source_code = :src AND as_of_date = :ld AND on_list = TRUE"
    ), {"src": source, "ld": latest_d}).mappings().all()
    symbols = {r["tos_symbol"] for r in rows if r["tos_symbol"]}
    # latest_d, not d -- same reasoning as above; drv_ma (this function's
    # primary classification source) also only has rows for real derive
    # dates, so passing the weekend/holiday `d` here would silently push
    # every symbol onto the ref_sector fallback instead of drv_ma's more
    # current per-day classification.
    cat_map = _build_category_map(s, latest_d or d, symbols)

    # 2026-08-09 BUGFIX -- SSS/PS `outlook` is NULL for every row (see above),
    # so the BULL/BEAR text match below always fell through to delta=0 and
    # every category rendered Neutral (gray, dash caret -- "colors/carets
    # missing" for the SSS/PS Source filter). Both sources' real direction
    # already lives in drv_outlook_action.action (INCREASE/ADD = rank or
    # pct_delta improving = Bullish, REDUCE/REMOVE = worsening = Bearish),
    # computed by derive_outlook_action.py's _action_rank/_action_sss_pct_delta
    # from the same snapshot -- reuse it instead of re-deriving. Keyed by the
    # row's own snapshot_date since drv_outlook_action stamps periodic
    # sources (SSS/PS/ETF/II) on the period snapshot date, not the derive
    # anchor D. Only consulted when `outlook` is NULL so RR/CALL/ETF/II
    # (which already carry outlook text) are untouched.
    action_map: dict = {}
    snaps = {r["snapshot_date"] for r in rows if r["snapshot_date"]}
    if snaps and any(not r["outlook"] for r in rows):
        action_rows = s.execute(text(
            "SELECT tos_symbol, action FROM drv_outlook_action"
            " WHERE source_code = :src AND as_of_date = ANY(:snaps) AND tos_symbol = ANY(:syms)"
        ), {"src": source, "snaps": list(snaps), "syms": list(symbols)}).mappings().all()
        action_map = {r["tos_symbol"]: (r["action"] or "").upper() for r in action_rows}

    tally: dict = {}
    for r in rows:
        sym = r["tos_symbol"]
        if not sym:
            continue
        outlook = (r["outlook"] or "").upper()
        if outlook:
            delta = 1 if "BULL" in outlook else -1 if "BEAR" in outlook else 0
        else:
            act = action_map.get(sym, "")
            delta = 1 if act in ("INCREASE", "ADD") else -1 if act in ("REDUCE", "REMOVE") else 0
        for cat in _categories_for(sym, cat_map, axis):
            t = tally.setdefault(cat, {"count": 0, "net": 0})
            t["count"] += 1
            t["net"] += delta

    # 2026-08-10 -- Unmapped/Non-Equity (excluded) used to be dropped
    # outright here, same "no catch-all row" bug fixed in the default
    # (no-source) branch above -- total_count (len(symbols), the full
    # source-list size, e.g. 25 for PS) stayed correct, but individual
    # category rows silently fell short of it with no row to account for
    # the gap. Merged into one visible "Unmapped" row instead (same
    # treatment for genuine classification gaps and non-equity-for-this-
    # axis symbols -- this endpoint doesn't distinguish the two the way
    # the $ TWR grids do, matching the default branch's own Unmapped
    # catch-all above for consistency). User: "PS filter should match 25
    # but the total stocks are not matching 25."
    unmapped_count = tally.get("Unmapped", {}).get("count", 0) + tally.get("Non-Equity (excluded)", {}).get("count", 0)
    rows_out = []
    for cat, t in tally.items():
        if cat in ("Unmapped", "Non-Equity (excluded)"):
            continue
        stance = "Bullish" if t["net"] > 0 else "Bearish" if t["net"] < 0 else "Neutral"
        rows_out.append({"category": cat, "score": t["net"], "stance": stance, "count": t["count"],
                          "months": [], "qtr": None, "next_qtr": None})
    if unmapped_count > 0:
        rows_out.append({"category": "Unmapped", "score": None, "stance": "Neutral", "count": unmapped_count,
                          "months": [], "qtr": None, "next_qtr": None})
    return {
        "as_of_date": d.isoformat(), "axis": axis, "source": source,
        "h": None, "months": [], "eff": {}, "dominant_quad": None, "days_to_qtr_end": None,
        "count_universe": f"{source} source ({len(symbols)} tickers on that source's list)",
        "total_count": len(symbols),
        "rows": rows_out,
    }


@router.get("/api/quad/factor-stance")
def get_quad_factor_stance(
    axis: str = Query(..., description="sector | asset_class | style"),
    date: Optional[str] = Query(None, description="As-of date (defaults to today)"),
    source: Optional[str] = Query(None, description="Optional: RR|CALL|ETF|II|SSS|PS to compute "
                                   "count/stance from that source's own per-symbol calls instead "
                                   "of the default Hedgeye quad outlook"),
):
    """Per-category window-blended quad stance (2026-08-07) — answers "which
    factor is expected to do well based on the quads" for the cockpit's
    Sector/Asset-class/Style scorecard cards. Reuses the SAME sliding 60d
    look-ahead window blend as the Regime Band (_compute_quad_window) and the
    same per-membership weighting as the Actionable MACRO column's dots
    (etl.derive_macro._window_stance_for) — a single blended score per
    category, not a raw "current dominant quad" lookup and not one column
    per quad (see the "do you think we can add that many columns?" pushback
    this replaced: the 60d window mix already IS the blend across quads)."""
    from datetime import datetime as _dt
    from etl.derive_macro import _window_stance_for, _stance as _to_stance_num, _onehot

    category = _QUAD_OUTLOOK_AXIS_MAP.get(axis)
    if not category:
        return {"error": f"unknown axis {axis!r}", "rows": []}

    d = _dt.strptime(date, "%Y-%m-%d").date() if date else _dt.now().date()

    if source:
        if source not in _SOURCE_CODES:
            raise HTTPException(status_code=400, detail=f"source must be one of {_SOURCE_CODES}")
        with session_scope() as s:
            return _quad_factor_stance_by_source(s, axis, source, d)

    with session_scope() as s:
        win = _compute_quad_window(s, d)
        outlook_rows = s.execute(text(
            "SELECT sub_category, quad1, quad2, quad3, quad4"
            " FROM ref_quad_outlook WHERE category = :cat"
        ), {"cat": category}).mappings().all()
        # 2026-08-08 -- current-quarter one-hot leg, same source/shape as
        # etl/derive_macro.py::_derive_macro_impl's `Qtr` (the small 5%-
        # weighted anchor blended into macronet) -- exposed per-category here
        # so the Sector/Asset-class/Style scorecard's caret cluster can show
        # it alongside the monthly window carets (user request: "show
        # Quarter Caret ... same size as blended/first month").
        cur_qtr_y, cur_qtr_n = d.year, (d.month - 1) // 3 + 1
        qtr_now = s.execute(text(
            "SELECT quad FROM ref_quad_periods"
            " WHERE period_type='quarterly' AND year=:y AND period_num=:n"
        ), {"y": cur_qtr_y, "n": cur_qtr_n}).scalar()
        qtr_now_pcts = _onehot(qtr_now) if qtr_now else None
        # 2026-08-09 -- next-quarter one-hot leg, same shape as qtr_now_pcts
        # above -- lets the caret cluster show the upcoming quarter's stance
        # next to the current one, cross-fading in as days_to_qtr_end (from
        # _compute_quad_window, below) approaches 0. User: "display next
        # quarter quad caret in category column next to current quarter
        # quad caret".
        nxt_qtr_n = cur_qtr_n + 1 if cur_qtr_n < 4 else 1
        nxt_qtr_y = cur_qtr_y if cur_qtr_n < 4 else cur_qtr_y + 1
        qtr_next = s.execute(text(
            "SELECT quad FROM ref_quad_periods"
            " WHERE period_type='quarterly' AND year=:y AND period_num=:n"
        ), {"y": nxt_qtr_y, "n": nxt_qtr_n}).scalar()
        qtr_next_pcts = _onehot(qtr_next) if qtr_next else None

        # 2026-08-09 -- per-category stock COUNT, for the Market View's
        # breadth-sized bars (separate from the $ grids -- "how are you
        # deciding on VERDICT outcomes?" -> "can i see same graphs for
        # sources, only market data no money is involved" -> "number of
        # stocks in the source"). Sector/asset_class count from ref_sector
        # (the ~961-ticker reference universe, same table already backing
        # sector/asset_class classification elsewhere) -- broad, not
        # limited to symbols you hold or ToS tracks. Style has no such
        # static column (style tags are computed live per symbol from
        # beta/PE/div-yield/RSI/market-cap, only available for symbols ToS
        # currently tracks), so it counts from drv_macro_score's
        # style_stances instead -- a real but much smaller, ToS-tracked-
        # only universe; frontend labels this distinction, doesn't hide it.
        count_map: dict = {}
        # 2026-08-10 -- raw (display-cased) label per lower-key, alongside
        # count_map -- needed below to show a synthetic row for a category
        # that exists in the real universe but has no Hedgeye quad-outlook
        # entry (e.g. "Country ETF"), where there's no outlook_rows sub
        # to source a display label from otherwise. MIN() is an arbitrary
        # tie-break among casing variants (e.g. "Health Care" vs
        # "health care") -- fine for this display-only use; count_map's own
        # aggregation (by LOWER(TRIM())) is unchanged.
        label_map: dict = {}
        total_universe = 0
        # 2026-08-10 -- unified universe across all 3 axes: the
        # INTERSECTION of ref_sector (has a real sector/asset_class
        # classification) and drv_macro_score's latest date (ToS is
        # actively streaming live data for it -- required for Style's
        # beta/RSI/PE-driven tags to even be computable). Before this fix
        # each axis silently counted from a different universe (sector/
        # asset_class: all ~965 ref_sector tickers; style: whatever
        # drv_macro_score happened to track, ~1175, MORE than ref_sector's
        # total despite an old code comment claiming "smaller universe") --
        # neither ref_sector nor drv_macro_score is a subset of the other
        # (268 ToS-tracks-but-unclassified, 58 classified-but-not-live-
        # tracked), so the intersection is the only set every axis can
        # honestly agree represents "real, classified, trackable" symbols.
        # User: "why the count is different between bottom 3 grids?" ->
        # "i think it make sense to have the same universe. right?" -> "yes
        # go ahead."
        latest_mstance_d = s.execute(text(
            "SELECT MAX(as_of_date) FROM drv_macro_score WHERE as_of_date <= :d"
        ), {"d": d}).scalar()
        tracked_clause = (" AND ticker IN (SELECT tos_symbol FROM drv_macro_score WHERE as_of_date = :ld)"
                           if latest_mstance_d else "")
        # 2026-08-10 follow-up -- the intersection fix above still left
        # sector/asset_class's OWN total_count lower than the shared 907
        # (sector: 771, asset_class: 843) because tickers with no value for
        # THAT axis specifically (non-equity for sector, NULL asset_class)
        # were silently excluded from both count_map and total_universe --
        # same "no Unmapped row to catch it, count silently understates the
        # universe" bug _categories_for's own docstring already warns
        # about for the $ TWR views (TASK_133). full_universe is the same
        # 907 for every axis; sector/asset_class add an explicit
        # "Unmapped" bucket for the leftover so their own total_count
        # matches too, not just the underlying query universe. User:
        # "count doesn't match even now."
        full_universe = 0
        if latest_mstance_d:
            full_universe = s.execute(text(
                "SELECT COUNT(DISTINCT tos_symbol) FROM drv_macro_score"
                " WHERE as_of_date = :ld AND tos_symbol IN (SELECT ticker FROM ref_sector)"
            ), {"ld": latest_mstance_d}).scalar() or 0
        if axis in ("sector", "asset_class"):
            col = "equity_sector" if axis == "sector" else "asset_class"
            # 2026-08-10 -- sector count restricted to asset_class='Equities',
            # same equity-only guard etl/derive_category_perf.py::
            # _categories_for already applies for the $ TWR/weight views --
            # a handful of tickers have equity_sector set to an ASSET-CLASS
            # name instead of a real GICS sector (e.g. UUP sector='USD',
            # SLV sector='Gold') -- a data-vendor artifact of the fund
            # issuer, not a real equity-sector exposure, same root cause as
            # the Financials/Country-ETF mislabeling. Without this guard
            # those leaked into this endpoint's new "orphaned category"
            # synthetic rows below as bogus sector buckets ("Gold",
            # "Commodities", "USD", ...). Not applied to asset_class's own
            # count -- that axis is supposed to include non-equity
            # instruments, it IS the total-portfolio view. User: "fix that
            # too" (after: "for those, quads don't apply, you know that
            # right?" re: Country ETF, a DIFFERENT, legitimate equity
            # sub-bucket that still passes this guard).
            eq_guard = " AND asset_class = 'Equities'" if axis == "sector" else ""
            for r in s.execute(text(
                f"SELECT LOWER(TRIM({col})) AS k, MIN({col}) AS raw, COUNT(*) AS n FROM ref_sector "
                f"WHERE {col} IS NOT NULL{eq_guard}{tracked_clause} GROUP BY LOWER(TRIM({col}))"
            ), {"ld": latest_mstance_d}).mappings().all():
                count_map[r["k"]] = r["n"]
                label_map[r["k"]] = r["raw"]
            # Leftover = tickers in the shared universe with no value for
            # THIS axis (non-equity for sector, NULL asset_class for
            # asset_class) -- bucketed as "Unmapped" instead of silently
            # dropped, so total_count matches full_universe like every
            # other axis. "__unmapped__" deliberately can't collide with a
            # real LOWER(TRIM(...)) category key.
            leftover = full_universe - sum(count_map.values())
            if leftover > 0:
                count_map["__unmapped__"] = leftover
                label_map["__unmapped__"] = "Unmapped"
            # sector/asset_class are exclusive (1 category per ticker,
            # including the Unmapped catch-all above), so summing every
            # category's count now IS the total universe size, and equals
            # full_universe exactly.
            total_universe = sum(count_map.values())
        else:  # style
            # latest_mstance_d resolved once, shared above (2026-08-09
            # BUGFIX note: latest-at-or-before-:d, not an exact match --
            # `d` is this endpoint's own "real today", not the trading
            # anchor, so an exact match returned zero rows on a weekend/
            # holiday with no derive run for that date).
            # 2026-08-10 -- also intersected with ref_sector (has a real
            # classification) -- same universe-unification reasoning as
            # the sector/asset_class branch above.
            for r in s.execute(text("""
                SELECT e->>'label' AS k, COUNT(DISTINCT tos_symbol) AS n
                FROM drv_macro_score, jsonb_array_elements(COALESCE(style_stances,'[]'::jsonb)) e
                WHERE as_of_date = :ld
                  AND tos_symbol IN (SELECT ticker FROM ref_sector)
                GROUP BY e->>'label'
            """), {"ld": latest_mstance_d}).mappings().all():
                count_map[r["k"]] = r["n"]
            # style tags overlap (1 ticker can carry several), so summing
            # category counts would double-count -- total is the distinct
            # (ToS-tracked ∩ ref_sector-classified) universe size instead,
            # same full_universe already computed above for every axis.
            total_universe = full_universe

    outlook_map = {(category, r["sub_category"]): [r["quad1"], r["quad2"], r["quad3"], r["quad4"]]
                   for r in outlook_rows}
    # 2026-08-07 -- per-window-month carets ("i need to see carets for all of
    # these periods"): the blended score collapses the whole window to one
    # number, but the user wants each period (Aug/Sep/Oct in the example) to
    # show its own directional read. Each month's OWN stance uses that
    # month's own quad distribution unweighted (not multiplied by the
    # month's window weight `w`) -- the weighting only matters for blending
    # into the single score, not for reading one month in isolation.
    def _month_stances(texts):
        out = []
        for ym, w in win["weighted"]:
            pcts = win["pcts_by_month"][ym]
            stance_val = sum(pcts[i] * _to_stance_num(texts[i]) for i in range(4))
            out.append({
                "m": f"{ym[0]:04d}-{ym[1]:02d}",
                "quad": next((mo["quad"] for mo in win["months_out"] if mo["m"] == f"{ym[0]:04d}-{ym[1]:02d}"), None),
                "w": round(w, 4),
                "stance": round(stance_val, 4),
            })
        return out

    rows_out = []
    for r in outlook_rows:
        sub = r["sub_category"]
        texts = [r["quad1"], r["quad2"], r["quad3"], r["quad4"]]
        score = _window_stance_for(category, sub, outlook_map, win["weighted"], win["pcts_by_month"])
        stance = "Bullish" if (score or 0) > 0 else "Bearish" if (score or 0) < 0 else "Neutral"
        qtr_stance = (round(sum(qtr_now_pcts[i] * _to_stance_num(texts[i]) for i in range(4)), 4)
                      if qtr_now_pcts else None)
        # 2026-08-09 -- next quarter's own stance, same shape as `qtr`
        # above. Frontend cross-fades between qtr/next_qtr's caret colors
        # based on the top-level days_to_qtr_end below.
        next_qtr_stance = (round(sum(qtr_next_pcts[i] * _to_stance_num(texts[i]) for i in range(4)), 4)
                            if qtr_next_pcts else None)
        count_key = sub.strip().lower() if axis in ("sector", "asset_class") else sub
        rows_out.append({
            "category": sub,
            "score": score,
            "stance": stance,
            "count": count_map.get(count_key, 0),
            "quad1": r["quad1"], "quad2": r["quad2"], "quad3": r["quad3"], "quad4": r["quad4"],
            "months": _month_stances(texts),
            "qtr": {"quad": qtr_now, "stance": qtr_stance} if qtr_now else None,
            "next_qtr": {"quad": qtr_next, "stance": next_qtr_stance} if qtr_next else None,
        })

    # 2026-08-10 -- synthetic rows for categories that exist in the real
    # universe (count_map) but have no Hedgeye quad-outlook entry to attach
    # a forecast to (e.g. "Country ETF" -- Hedgeye's own published sub-
    # category list only covers the 11 GICS sectors + a few extras;
    # country/region ETFs were never one of them, see
    # db/seeds_country_etf_sector.sql). Without this they silently vanished
    # from this view's rows even though total_count already includes them
    # (it sums count_map directly, not the rows) -- shown here with a count
    # but no forecast data (months=[]/qtr=None/next_qtr=None, same "No
    # quarterly data" shape the frontend popover already renders for a
    # genuine gap), not hidden. User: "for those, quads don't apply, you
    # know that right?" -> "yes, go ahead."
    covered = {r["sub_category"].strip().lower() for r in outlook_rows} if axis in ("sector", "asset_class") \
        else {r["sub_category"] for r in outlook_rows}
    for key, n in count_map.items():
        if n <= 0 or key in covered:
            continue
        rows_out.append({
            "category": label_map.get(key, key), "score": None, "stance": "Neutral", "count": n,
            "quad1": None, "quad2": None, "quad3": None, "quad4": None,
            "months": [], "qtr": None, "next_qtr": None,
        })

    return {
        "as_of_date": d.isoformat(),
        "axis": axis,
        "h": win["h"],
        "months": win["months_out"],
        "eff": win["eff"],
        "dominant_quad": win["dominant"],
        "days_to_qtr_end": win["days_to_qtr_end"],
        "count_universe": f"ref_sector ∩ ToS-tracked (drv_macro_score) -- {total_universe} tickers "
            f"with both a real classification and live data",
        "total_count": total_universe,
        "rows": rows_out,
    }


# 2026-08-10 -- Market View stock-details popup ("i need to see the stock
# details in the popups. depending on the source. relevant information in
# the grid what ever we have based on the source (SSS, PS etc)"). Per-source
# raw fields since each source's own hist_* table has genuinely different
# columns (SSS: pct_delta/analyst rank/days_on; PS: rank/wk_ago/mn_ago/
# sizing; RR: buy/sell trade levels; CALL: modifier; ETF: brr/trr) -- a
# uniform column set would lose exactly the detail the user asked for.
_SOURCE_DETAIL_COLS = {
    "RR":   ("hist_rr",   ["outlook", "buy_trade", "sell_trade", "last_price"]),
    "CALL": ("hist_call", ["outlook", "outlook_modifier"]),
    "ETF":  ("hist_etf",  ["outlook", "brr", "trr", "recent_price"]),
    "II":   ("hist_ii",   ["outlook"]),
    "SSS":  ("hist_sss",  ["pct_delta", "anlst_best_idea_rank", "days_on"]),
    "PS":   ("hist_ps",   ["rank", "wk_ago", "mn_ago", "position_sizing"]),
    "GOANY": ("hist_goany", ["status", "entry_price", "total_return", "date_added"]),
}


@router.get("/api/quad/factor-stance/source-detail")
def get_quad_factor_stance_source_detail(
    axis: str = Query(..., description="sector | asset_class | style"),
    category: str = Query(...),
    source: str = Query(..., description="RR|CALL|ETF|II|SSS|PS|GOANY"),
    date: Optional[str] = Query(None),
):
    """Per-symbol raw detail for ONE category from ONE source's own list --
    powers the Market View row-click popup. Joins each symbol to its OWN
    snapshot_date from drv_source_standing (not one shared date) since CALL
    is a documented window-based exception where symbols carry different
    effective snapshot dates within the same as_of_date; every other source
    happens to share one snapshot date, so the per-row join is correct
    either way. Same category classification (_build_category_map/
    _categories_for) as _quad_factor_stance_by_source, so a symbol's
    category here never disagrees with the grid it was clicked from."""
    if source not in _SOURCE_DETAIL_COLS:
        raise HTTPException(status_code=400, detail=f"source must be one of {list(_SOURCE_DETAIL_COLS)}")
    from etl.derive_category_perf import _build_category_map, _categories_for

    d = _resolve_date(date)
    table, extra_cols = _SOURCE_DETAIL_COLS[source]

    with session_scope() as s:
        latest_d = s.execute(text(
            "SELECT MAX(as_of_date) FROM drv_source_standing WHERE source_code = :src AND as_of_date <= :d"
        ), {"src": source, "d": d}).scalar()
        if not latest_d:
            return {"axis": axis, "category": category, "source": source, "as_of_date": d.isoformat(), "rows": []}

        symbols = {sym for sym in s.execute(text(
            "SELECT tos_symbol FROM drv_source_standing"
            " WHERE source_code = :src AND as_of_date = :ld AND on_list = TRUE"
        ), {"src": source, "ld": latest_d}).scalars().all() if sym}
        cat_map = _build_category_map(s, latest_d, symbols)
        cat_symbols = [sym for sym in symbols if category in _categories_for(sym, cat_map, axis)]
        if not cat_symbols:
            return {"axis": axis, "category": category, "source": source,
                    "as_of_date": latest_d.isoformat(), "rows": []}

        select_cols = ", ".join(f"h.{c}" for c in extra_cols)
        rows = s.execute(text(
            f"SELECT ds.tos_symbol AS tos_symbol, {select_cols} "
            f"FROM drv_source_standing ds "
            f"JOIN {table} h ON h.tos_symbol = ds.tos_symbol AND h.snapshot_date = ds.snapshot_date "
            f"WHERE ds.source_code = :src AND ds.as_of_date = :ld AND ds.tos_symbol = ANY(:syms)"
        ), {"src": source, "ld": latest_d, "syms": cat_symbols}).mappings().all()

        def _clean(v):
            return float(v) if isinstance(v, Decimal) else v
        rows_out = [{k: _clean(v) for k, v in dict(r).items()} for r in rows]
        rows_out.sort(key=lambda r: r["tos_symbol"])
        return {"axis": axis, "category": category, "source": source,
                "as_of_date": latest_d.isoformat(), "columns": extra_cols, "rows": rows_out}


@router.get("/api/actionable/source-data")
def get_actionable_source_data(
    symbol: str = Query(...),
    date: Optional[str] = Query(None),
):
    """Raw source-feed fields for the Actionable-screen hover popover.
    Returns the latest hist_* row (snapshot_date <= date) per source for the
    symbol, limited to the few columns the popover displays."""
    d = _resolve_date(date)
    sym = symbol.strip().upper()

    def _f(v):
        try:
            return float(v) if v is not None else None
        except (TypeError, ValueError):
            return None

    out: dict = {}
    with session_scope() as s:
        # newest file of each periodic Hedgeye list on the latest day (api/_helpers.py::periodic_cap); RR below stays <= d
        cap = periodic_cap(s, d)
        rr = s.execute(text("""
            SELECT lrr AS buy_trade, trr AS sell_trade, as_of_date AS snapshot_date
            FROM drv_rr WHERE tos_symbol=:sym AND as_of_date<=:d
            ORDER BY as_of_date DESC LIMIT 1
        """), {"sym": sym, "d": d, "cap": cap}).first()
        if rr:
            out["RR"] = {"buy_trade": _f(rr[0]), "sell_trade": _f(rr[1]),
                         "snapshot_date": rr[2].isoformat() if rr[2] else None}

        etf = s.execute(text("""
            SELECT brr, trr, snapshot_date FROM hist_etf
            WHERE tos_symbol = :sym AND snapshot_date <= :cap
            ORDER BY snapshot_date DESC LIMIT 1
        """), {"sym": sym, "d": d, "cap": cap}).first()
        if etf:
            out["ETF"] = {"brr": _f(etf[0]), "trr": _f(etf[1]),
                          "snapshot_date": etf[2].isoformat() if etf[2] else None}

        ps = s.execute(text("""
            SELECT rank, snapshot_date FROM hist_ps
            WHERE ticker = :sym AND snapshot_date <= :cap
            ORDER BY snapshot_date DESC LIMIT 1
        """), {"sym": sym, "d": d, "cap": cap}).first()
        if ps:
            out["PS"] = {"rank": _f(ps[0]),
                         "snapshot_date": ps[1].isoformat() if ps[1] else None}

        goany = s.execute(text("""
            SELECT status, entry_price, total_return, date_added, snapshot_date
            FROM hist_goany
            WHERE tos_symbol = :sym AND snapshot_date <= :cap
            ORDER BY snapshot_date DESC, (status = 'open') DESC LIMIT 1
        """), {"sym": sym, "d": d, "cap": cap}).first()
        if goany:
            out["GOANY"] = {"status": goany[0], "entry_price": _f(goany[1]),
                            "total_return": _f(goany[2]),
                            "date_added": goany[3].isoformat() if goany[3] else None,
                            "snapshot_date": goany[4].isoformat() if goany[4] else None}

        sss = s.execute(text("""
            SELECT pct_delta, anlst_best_idea_rank, snapshot_date FROM hist_sss
            WHERE tos_symbol = :sym AND snapshot_date <= :cap
            ORDER BY snapshot_date DESC LIMIT 1
        """), {"sym": sym, "d": d, "cap": cap}).first()
        if sss:
            out["SSS"] = {"pct_delta": _f(sss[0]), "anlst_best_idea_rank": sss[1],
                          "snapshot_date": sss[2].isoformat() if sss[2] else None}

        call = s.execute(text("""
            SELECT snapshot_date FROM hist_call
            WHERE tos_symbol = :sym AND snapshot_date <= :cap
            ORDER BY snapshot_date DESC LIMIT 1
        """), {"sym": sym, "d": d, "cap": cap}).first()
        if call:
            out["CALL"] = {"snapshot_date": call[0].isoformat() if call[0] else None}

        ii = s.execute(text("""
            SELECT snapshot_date FROM hist_ii
            WHERE symbol = :sym AND snapshot_date <= :cap
            ORDER BY snapshot_date DESC LIMIT 1
        """), {"sym": sym, "d": d, "cap": cap}).first()
        if ii:
            out["II"] = {"snapshot_date": ii[0].isoformat() if ii[0] else None}
    return out


@router.get("/api/actionable/freshness")
def get_actionable_freshness(date: Optional[str] = Query(None)):
    """Report whether drv_actionable for a date is stale — i.e. newer
    outlook-source data was loaded after the date was last derived."""
    d = _resolve_date(date)
    with session_scope() as s:
        from etl.derive_freshness import find_stale_actionable_dates
        stale_dates = find_stale_actionable_dates(s)
    return {
        "date": d.isoformat(),
        "stale": d in stale_dates,
        "stale_count": len(stale_dates),
    }


@router.get("/api/data-status")
def get_data_status():
    """Latest processed_at across ALL source files (any file_type in
    meta_file_processed). `busy` is true while a derive still holds writes on a
    drv_* table (a file is marked processed before its derive finishes), so
    web/auto_reload.js does not reload the page halfway.
    Polled by Actionable/Dashboard/Portfolio/Universe to
    auto-refresh once when any file finishes loading (and its derive cascade
    runs), instead of only refreshing on a manual Refresh click or date
    change. Was `/api/actionable/data-status`, scoped to TOSL/YFiles only
    (quote feeds) and Actionable-only; renamed + widened 2026-09-09 so any
    processed file — RR, CALL, positions, etc. — triggers the refresh, and
    other screens can share the same signal."""
    with session_scope() as s:
        # 2026-10-01: also the latest finished derive run, so a Yahoo price
        # pull (scheduler, tab auto-refresh, button) reloads the screens too.
        # A pull writes cache_yahoo_quote and THEN re-derives, so watching the
        # derive finish (not the pull time) avoids reloading on stale numbers.
        last_at = s.execute(text("""
            SELECT GREATEST(
                (SELECT MAX(processed_at) FROM meta_file_processed),
                (SELECT MAX(finished_at) FROM meta_derived_run WHERE status = 'success'))
        """)).scalar()
        busy = s.execute(text("""
            SELECT EXISTS (
                SELECT 1 FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
                 WHERE l.mode = 'RowExclusiveLock' AND c.relkind = 'r'
                   AND LEFT(c.relname, 4) = 'drv_'
                   AND l.database = (SELECT oid FROM pg_database
                                      WHERE datname = current_database()))
        """)).scalar()
    return {"last_at": last_at.isoformat() if last_at else None, "busy": bool(busy)}


@router.get("/api/actionable/quad-rotation")
def get_quad_rotation(date: Optional[str] = Query(None)):
    """Sector + asset_class + style rotation view for the Quad Rotation
    panel: per category, the quad-regime direction and live breadth -- how
    many tracked symbols in the category are trading above BOTH their Trade
    line and Trend line right now (same two lines the Rule Flow crossover
    formulas use). A bullish quad with low breadth means the regime call
    hasn't been confirmed by price yet.

    No target/verdict fields -- both sector's equal-weight (100/11 GICS +/-
    3pp) and asset_class's ref_asset_allocation-based target were dropped as
    invalid (2026-08-31, see etl/derive_category_perf.py); style never had
    one. quad_stance/breadth are the only category-level signals left, so
    that's all this endpoint returns now. Per-symbol drill-down (used by an
    earlier version of the panel) was dropped too -- the panel now links
    each category box straight to Actionable instead (?filter_sector=/
    ?filter_asset_class=/?filter_style=).

    Style membership isn't a plain drv_ma column (a symbol can carry several
    style tags at once, see drv_macro_score.style_stances JSONB array) --
    its breadth query unnests that instead of the simple column-equality
    join sector/asset_class use."""
    d = _resolve_date(date)
    with session_scope() as s:
        cp_rows = s.execute(text("""
            SELECT axis, category, quad_stance
            FROM drv_category_perf
            WHERE as_of_date = :d AND axis IN ('sector','asset_class','style')
              AND category NOT IN ('Unmapped','Non-Equity (excluded)','Cash','USD')
            ORDER BY axis, category
        """), {"d": d}).mappings().all()

        out = []
        for r in cp_rows:
            row = dict(r)
            axis = row["axis"]

            if axis == "style":
                from_where = """
                    FROM drv_macro_score ms
                    JOIN drv_technicals t
                      ON t.tos_symbol = ms.tos_symbol AND t.as_of_date = ms.as_of_date
                    CROSS JOIN LATERAL jsonb_array_elements(
                        COALESCE(ms.style_stances, '[]'::jsonb)) elem
                    WHERE ms.as_of_date = :d AND elem->>'label' = :cat
                """
            else:
                col = "sector" if axis == "sector" else "asset_class"
                from_where = f"""
                    FROM drv_ma m
                    JOIN drv_technicals t
                      ON t.tos_symbol = m.tos_symbol AND t.as_of_date = m.as_of_date
                    WHERE m.as_of_date = :d AND m.{col} = :cat
                """

            b = s.execute(text(f"""
                SELECT COUNT(*) AS n_tracked,
                       COUNT(*) FILTER (WHERE t.last_price > t.a_trade_value
                                          AND t.last_price > t.a_trend_value) AS n_above
                {from_where}
            """), {"d": d, "cat": row["category"]}).mappings().first()
            row["n_tracked"] = int(b["n_tracked"] or 0)
            row["n_above"] = int(b["n_above"] or 0)
            out.append(row)

    return {"date": d.isoformat(), "rows": out}


@router.get("/api/actionable/comparison")
def get_actionable_comparison(
    symbol: str = Query(...),
    date: Optional[str] = Query(None),
):
    """The two source records a rule compared to produce each action: the
    current snapshot record and the previous one it was measured against
    (e.g. this week's PS record vs. last week's). Drives the drilldown
    modal's per-source inline comparison.

    Source-agnostic: the columns returned are introspected from each source
    table via information_schema, so a new source added to ref_outlook_source
    is compared in full with no code change. Housekeeping columns (audit
    trail, keys) are excluded; every remaining column is returned for both
    the current and previous record."""
    d = _resolve_date(date)
    sym = symbol.strip().upper()
    HK_COLS = {"loaded_at", "source_file", "source_run_id", "computed_at",
               "symbol", "ticker", "sequence", "account", "account_number"}
    col_cache: dict = {}
    # Per-method decision-driving field(s): the column(s) the classifier
    # actually evaluates. Only these are highlighted as "what drove the
    # action" - other columns change every snapshot but are informational.
    DRIVER_FIELDS = {
        "outlook_modifier": ["outlook", "outlook_modifier"],
        "rank":             ["rank"],
        "rank_pct_delta":   ["pct_delta"],
        "rta_alert":        ["side", "signal_kind"],
    }

    def _jsonable(v):
        if v is None or isinstance(v, (bool, int, float, str)):
            return v
        if hasattr(v, "isoformat"):
            return v.isoformat()
        try:
            return float(v)
        except (TypeError, ValueError):
            return str(v)

    out = []
    with session_scope() as s:

        def _value_columns(tbl, dcol):
            """Non-housekeeping value columns of tbl, in definition order."""
            cols = col_cache.get(tbl)
            if cols is None:
                meta = s.execute(text("""
                    SELECT column_name FROM information_schema.columns
                    WHERE table_name = :t AND table_schema = 'public'
                    ORDER BY ordinal_position
                """), {"t": tbl}).fetchall()
                cols = [r[0] for r in meta
                        if r[0] not in HK_COLS and r[0] != dcol]
                col_cache[tbl] = cols
            return cols

        rows = s.execute(text("""
            WITH eff AS (
                SELECT ros.source_code AS sc, ros.source_table AS tbl,
                       ros.base_weight_method AS bwm,
                       CASE WHEN ros.source_code IN ('ETF','II','SSS','PS','RR','GOANY')
                            THEN (SELECT MAX(as_of_date)
                                  FROM drv_outlook_action o
                                  WHERE o.source_code = ros.source_code
                                    AND o.as_of_date <= :d)
                            ELSE :d END AS ed
                FROM ref_outlook_source ros
            )
            SELECT doa.source_code, eff.tbl, eff.bwm,
                   COALESCE(doa.source_snapshot_date, doa.as_of_date) AS cur_d,
                   doa.prev_date,
                   doa.base_weight, doa.prev_weight, doa.action
            FROM drv_outlook_action doa
            JOIN eff ON eff.sc = doa.source_code AND doa.as_of_date = eff.ed
            WHERE doa.tos_symbol = :sym
            ORDER BY doa.source_code
        """), {"sym": sym, "d": d}).all()

        def _hist_rec(tbl, snap):
            if tbl is None or snap is None:
                return None
            key = "ticker" if tbl == "hist_ps" else "symbol"
            dcol = "event_date" if tbl in ("hist_etfchg", "hist_iichg") else "snapshot_date"
            cols = _value_columns(tbl, dcol)
            sel = ", ".join(cols + [dcol]) if cols else dcol
            try:
                r = s.execute(text(
                    f"SELECT {sel} FROM {tbl} "
                    f"WHERE {key} = :sym AND {dcol} <= :snap "
                    f"ORDER BY {dcol} DESC LIMIT 1"
                ), {"sym": sym, "snap": snap}).first()
            except Exception:
                return None
            if r is None:
                return None
            fields = {c: _jsonable(r[i]) for i, c in enumerate(cols)}
            actual = r[len(cols)]
            return {"date": actual.isoformat() if actual else None,
                    "fields": fields}

        def _side(rec, weight, snap_d, dropped):
            # `dropped` = the symbol had no effective state for this source at
            # this end of the comparison (base_weight / prev_weight is NULL in
            # drv_outlook_action - e.g. dropped from the current bundle). Show
            # it blank rather than reaching back to a stale pre-drop record.
            if dropped:
                return {"snapshot_date": None, "weight": None,
                        "fields": {}, "dropped": True}
            return {
                "snapshot_date": (rec["date"] if rec
                                  else (snap_d.isoformat() if snap_d else None)),
                "weight": float(weight) if weight is not None else None,
                "fields": rec["fields"] if rec else {},
                "dropped": False,
            }

        for src, tbl, bwm, cur_d, prev_d, base_w, prev_w, action in rows:
            cur_dropped = base_w is None
            prev_dropped = prev_w is None
            cur = None if cur_dropped else _hist_rec(tbl, cur_d)
            prv = None if prev_dropped else _hist_rec(tbl, prev_d)
            out.append({
                "source": src,
                "action": action,
                "table": tbl,
                "driver_fields": DRIVER_FIELDS.get((bwm or "").strip(), []),
                "current": _side(cur, base_w, cur_d, cur_dropped),
                "previous": _side(prv, prev_w, prev_d, prev_dropped),
            })
    return out


@router.get("/api/actionable/call-note")
def get_call_note(
    symbol: str = Query(...),
    date: str = Query(...),
    source: str = Query("CALL"),
):
    """source=II (2026-12-14): the Investing Ideas newsletter's write-up for the
    symbol (note_repo source_type investing_ideas) -- the latest one on or before
    `date`, since the newsletter is weekly and an II record can be dated by an
    Add/Remove email in between.

    source=CALL: all analyst commentary paragraphs for one symbol from a CALL
    (the_call) email: note_repo rows tagged the_call_top5/the_call_commentary,
    matched by note_date == the CALL record's snapshot_date (both derive from
    the same email's date) and this symbol. A symbol can legitimately have
    both a Top-5 blurb AND a separate fuller commentary paragraph in the same
    email - return every match, not just one.

    hist_call.message_id is NOT usable for this join - it's always NULL,
    since hist_call is populated via the file-loader round-trip
    (render_the_call -> plain CSV with no message_id column), unlike
    hist_call_top5 which is inserted directly. Drives the drilldown modal's
    per-source expand panel for the CALL source."""
    sym = symbol.strip().upper()
    if source.strip().upper() == "II":
        sql = """
            SELECT note_date, source_type, subject, note_text, signal_kind, gmail_link
            FROM note_repo
            WHERE source_type = 'investing_ideas' AND :sym = ANY(tickers) AND note_date <= :d
            ORDER BY note_date DESC
            LIMIT 1
        """
    else:
        sql = """
            SELECT note_date, source_type, subject, note_text, signal_kind, gmail_link
            FROM note_repo
            WHERE note_date = :d
              AND source_type IN ('the_call_top5', 'the_call_commentary')
              AND :sym = ANY(tickers)
            ORDER BY (source_type = 'the_call_top5') DESC, note_date
        """
    with session_scope() as s:
        rows = s.execute(text(sql), {"d": date, "sym": sym}).mappings().all()
    notes = []
    for r in rows:
        n = dict(r)
        if n.get("note_date"):
            n["note_date"] = n["note_date"].isoformat()
        notes.append(n)
    return {"notes": notes}


_CONVICTION_STATUSES = ("ACTIVE", "CLOSED_WIN", "CLOSED_LOSS", "EXPIRED")
_CONVICTION_DIRECTIONS = ("HOLD", "AVOID", "PIPELINE")   # PIPELINE (2026-12-09): plan to buy later; display only


@router.get("/api/actionable/conviction-holds")
def get_conviction_holds(
    symbol: Optional[str] = Query(None),
    status: Optional[str] = Query(None, description="Filter to one status; omit for all"),
):
    """2026-08-14: long-term conviction holds (ref_conviction_hold). With
    `symbol`, returns full history (any status) for that symbol — backs the
    drilldown modal's Long-Term Hold section. Without it, returns everything
    matching `status` (default: all) — a future watchlist panel."""
    where = []
    params: dict = {}
    if symbol:
        where.append("tos_symbol = :sym")
        params["sym"] = symbol.upper().strip()
    if status:
        status_u = status.upper().strip()
        if status_u not in _CONVICTION_STATUSES:
            raise HTTPException(400, "invalid status")
        where.append("status = :status")
        params["status"] = status_u
    sql = """
        SELECT id, tos_symbol, thesis_note, target_date, added_at,
               status, closed_at, closed_note, direction
        FROM ref_conviction_hold
    """
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY added_at DESC"
    with session_scope() as s:
        rows = s.execute(text(sql), params).mappings().all()
    out = []
    for r in rows:
        d = dict(r)
        for k in ("target_date", "added_at", "closed_at"):
            if d.get(k) is not None:
                d[k] = d[k].isoformat()
        out.append(d)
    return out


@router.post("/api/actionable/conviction-holds")
def post_conviction_hold(payload: dict):
    """Add a new long-term conviction note. Manual entry only (no note_repo
    auto-suggest yet). At most one ACTIVE note per symbol — the partial
    unique index (ux_ref_conviction_hold_one_active) enforces it; close the
    existing one first via PATCH. `direction` (2026-08-15): 'HOLD' (default)
    = don't sell on short-term noise, badges SELL/REDUCE rows; 'AVOID' =
    don't chase a BUY signal on this symbol, badges BUY/ADD/INCREASE rows."""
    sym = str(payload.get("tos_symbol") or "").upper().strip()
    thesis = str(payload.get("thesis_note") or "").strip()
    if not sym or not thesis:
        raise HTTPException(400, "tos_symbol and thesis_note are required")
    target_date = payload.get("target_date") or None
    direction = str(payload.get("direction") or "HOLD").upper().strip()
    if direction not in _CONVICTION_DIRECTIONS:
        raise HTTPException(400, "invalid direction")
    with session_scope() as s:
        try:
            row = s.execute(text("""
                INSERT INTO ref_conviction_hold (tos_symbol, thesis_note, target_date, direction)
                VALUES (:sym, :thesis, :tgt, :dir)
                RETURNING id
            """), {"sym": sym, "thesis": thesis, "tgt": target_date, "dir": direction}).first()
        except IntegrityError:
            raise HTTPException(409, f"{sym} already has an active conviction note — close it first")
    return {"ok": True, "id": row[0]}


@router.post("/api/actionable/conviction-holds/bulk")
def post_conviction_holds_bulk(payload: dict):
    """2026-12-09: add the SAME long-term note to many symbols at once (the
    Actionable toolbar's "Add many"). Symbols that already have an ACTIVE note,
    or are not on the Actionable grid, are skipped and reported -- never
    overwritten. Same table / rules as post_conviction_hold above."""
    import re as _re
    raw = payload.get("symbols") or ""
    if isinstance(raw, list):
        raw = " ".join(str(x) for x in raw)
    syms = list(dict.fromkeys(x for x in _re.split(r"[\s,;]+", str(raw).upper()) if x))
    thesis = str(payload.get("thesis_note") or "").strip()
    if not syms or not thesis:
        raise HTTPException(400, "symbols and thesis_note are required")
    direction = str(payload.get("direction") or "HOLD").upper().strip()
    if direction not in _CONVICTION_DIRECTIONS:
        raise HTTPException(400, "invalid direction")
    target_date = payload.get("target_date") or None
    with session_scope() as s:
        known = {r[0] for r in s.execute(text(
            "SELECT DISTINCT tos_symbol FROM drv_actionable WHERE tos_symbol = ANY(:s) "
            "AND as_of_date = (SELECT MAX(as_of_date) FROM drv_actionable)"), {"s": syms})}
        active = {r[0] for r in s.execute(text(
            "SELECT tos_symbol FROM ref_conviction_hold WHERE status = 'ACTIVE' AND tos_symbol = ANY(:s)"),
            {"s": syms})}
        added, has_note, not_found = [], [], []
        for sym in syms:
            if sym not in known:
                not_found.append(sym)
            elif sym in active:
                has_note.append(sym)
            else:
                s.execute(text("""
                    INSERT INTO ref_conviction_hold (tos_symbol, thesis_note, target_date, direction)
                    VALUES (:sym, :thesis, :tgt, :dir)"""),
                    {"sym": sym, "thesis": thesis, "tgt": target_date, "dir": direction})
                added.append(sym)
    return {"ok": True, "added": added, "already_has_note": has_note, "not_found": not_found}


@router.patch("/api/actionable/conviction-holds/{hold_id}")
def patch_conviction_hold(hold_id: int, payload: dict):
    """Edit an active note's thesis/target_date/direction, and/or close it
    out (status -> CLOSED_WIN/CLOSED_LOSS/EXPIRED, stamping closed_at).
    Reopening to ACTIVE is allowed but will 409 if another ACTIVE note
    already exists for the symbol."""
    fields = []
    params: dict = {"id": hold_id}
    if "thesis_note" in payload:
        fields.append("thesis_note = :thesis")
        params["thesis"] = str(payload["thesis_note"]).strip()
    if "target_date" in payload:
        fields.append("target_date = :tgt")
        params["tgt"] = payload["target_date"] or None
    if "direction" in payload:
        direction_u = str(payload["direction"]).upper().strip()
        if direction_u not in _CONVICTION_DIRECTIONS:
            raise HTTPException(400, "invalid direction")
        fields.append("direction = :dir")
        params["dir"] = direction_u
    if "status" in payload:
        status_u = str(payload["status"]).upper().strip()
        if status_u not in _CONVICTION_STATUSES:
            raise HTTPException(400, "invalid status")
        fields.append("status = :status")
        params["status"] = status_u
        fields.append("closed_at = " + ("now()" if status_u != "ACTIVE" else "NULL"))
    if "closed_note" in payload:
        fields.append("closed_note = :cnote")
        params["cnote"] = payload["closed_note"] or None
    if not fields:
        raise HTTPException(400, "no fields to update")
    with session_scope() as s:
        try:
            res = s.execute(text(f"""
                UPDATE ref_conviction_hold SET {', '.join(fields)}
                WHERE id = :id
            """), params)
        except IntegrityError:
            raise HTTPException(409, "symbol already has an active conviction hold")
    if not res.rowcount:
        raise HTTPException(404, "conviction hold not found")
    return {"ok": True}


@router.delete("/api/actionable/conviction-holds/{hold_id}")
def delete_conviction_hold(hold_id: int):
    """Hard-delete a conviction hold — for cleaning up a mistaken entry, not
    the normal end-of-thesis workflow (that's PATCH status -> CLOSED_WIN/
    CLOSED_LOSS/EXPIRED, which keeps the row as history). Unlike close, this
    is not reversible."""
    with session_scope() as s:
        res = s.execute(text("DELETE FROM ref_conviction_hold WHERE id = :id"), {"id": hold_id})
    if not res.rowcount:
        raise HTTPException(404, "conviction hold not found")
    return {"ok": True}


# ── Watch (2026-09-02) ──────────────────────────────────────────────────────
# Same shape as conviction holds above (one ACTIVE row per symbol, live
# LATERAL join in get_actionable), but intraday/same-day rather than a
# standing thesis — see ref_watch's own comment in db/baseline.sql for the
# full design, and etl/derive_watch.py for how triggered_at/
# triggered_reason get set (scheduler background check, not this API).
_WATCH_TRIGGER_FIELDS = ("trigger_pct", "trigger_lrr", "trigger_trr", "trigger_trade", "trigger_trend", "trigger_price")


@router.get("/api/actionable/watch")
def get_watches(
    symbol: Optional[str] = Query(None),
    status: Optional[str] = Query(None, description="Filter to one status; omit for all"),
):
    """With `symbol`, full history for that symbol. Without it, everything
    matching `status` (default: all) — backs the "Watching" panel."""
    where = []
    params: dict = {}
    if symbol:
        where.append("w.tos_symbol = :sym")
        params["sym"] = symbol.upper().strip()
    if status:
        status_u = status.upper().strip()
        if status_u not in ("ACTIVE", "CLOSED"):
            raise HTTPException(400, "invalid status")
        where.append("w.status = :status")
        params["status"] = status_u
    sql = """
        SELECT w.id, w.tos_symbol, w.note, w.added_at, w.baseline_price,
               w.trigger_pct, w.trigger_pct_dir, w.trigger_lrr, w.trigger_trr, w.trigger_trade, w.trigger_trend, w.trigger_price, w.trigger_call, w.call_armed, w.action, w.action_amount,
               w.start_mode, w.started_at, w.expires_on, w.account, w.closed_reason, w.down_day,
               w.status, w.triggered_at, w.triggered_reason, w.emailed_at, w.reviewed_at, w.closed_at,
               q.last_price, q.pct_change
        FROM ref_watch w
        LEFT JOIN LATERAL (
            -- Live "right now" price/pct_change for the Hedgeye panel's
            -- Watching tile (2026-09-02) -- this list is only ever "as of
            -- today", unlike the rest of that panel's date-scoped feeds, so
            -- always the latest quote rather than one tied to a date param.
            SELECT last_price, pct_change FROM drv_quote
            WHERE tos_symbol = w.tos_symbol ORDER BY as_of_date DESC LIMIT 1
        ) q ON TRUE
    """
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY w.added_at DESC"
    with session_scope() as s:
        rows = s.execute(text(sql), params).mappings().all()
    out = []
    for r in rows:
        d = dict(r)
        for k in ("added_at", "triggered_at", "emailed_at", "reviewed_at", "closed_at", "started_at", "expires_on"):
            if d.get(k) is not None:
                d[k] = d[k].isoformat()
        out.append(d)
    return out


@router.post("/api/actionable/watch")
def post_watch(payload: dict):
    """Start watching a symbol. Any combination of the 6 trigger_* fields;
    all omitted/falsy = a plain "remind me regardless" (no condition —
    flagged triggered immediately, so it surfaces in today's digest/panel
    with no further checking needed). At most one ACTIVE watch per symbol
    — the partial unique index enforces it; stop watching first via PATCH
    (status=CLOSED) or DELETE to start a new one."""
    sym = str(payload.get("tos_symbol") or "").upper().strip()
    if not sym:
        raise HTTPException(400, "tos_symbol is required")
    note = str(payload.get("note") or "").strip() or None
    triggers = {f: payload.get(f) for f in _WATCH_TRIGGER_FIELDS}
    for f in ("trigger_lrr", "trigger_trr", "trigger_trade", "trigger_trend"):
        triggers[f] = bool(triggers[f])
    # trigger_pct is direction-specific (2026-09-02, user: "% move should be
    # specific direction either up or down") -- required whenever trigger_pct
    # is set, so "notify on a rally" and "notify on a drop" are two distinct
    # watches, never both at once.
    trigger_pct_dir = None
    if triggers["trigger_pct"] not in (None, ""):      # 2026-12-18: 0 is allowed = "any move that way"
        trigger_pct_dir = str(payload.get("trigger_pct_dir") or "").upper().strip()
        if trigger_pct_dir not in ("UP", "DOWN"):
            raise HTTPException(400, "trigger_pct_dir must be 'UP' or 'DOWN' when trigger_pct is set")
    elif any(triggers[f] for f in ("trigger_lrr", "trigger_trr", "trigger_trade", "trigger_trend", "trigger_price")):
        # 2026-12-25, user: line / price crossings follow the Drops / Rises button too (none sent = either way)
        d = str(payload.get("trigger_pct_dir") or "").upper().strip()
        trigger_pct_dir = d if d in ("UP", "DOWN") else None
    # 2026-11-18, user: alert when the Final Call turns Buy or Sell (any buy-side / sell-side call); with other triggers both must hold
    trigger_call = str(payload.get("trigger_call") or "").upper().strip() or None
    if trigger_call not in (None, "BUY", "SELL"):
        raise HTTPException(400, "trigger_call must be 'BUY' or 'SELL'")
    # 2026-12-18, user: what to do when it fires, picked from a list (Buy / Sell) with an optional dollar amount
    action = str(payload.get("action") or "").upper().strip() or None
    if action not in (None, "BUY", "SELL"):
        raise HTTPException(400, "action must be 'BUY' or 'SELL'")
    try:
        action_amount = float(payload.get("action_amount")) if action and payload.get("action_amount") not in (None, "") else None
    except (TypeError, ValueError):
        raise HTTPException(400, "action_amount must be a number")
    if triggers["trigger_pct"] in ("", None):
        triggers["trigger_pct"] = None
    # 2026-12-18, user: count from the current price (ends today by default) or from today's close (no end date by default);
    # the account the watch is about (it closes when that account buys / sells / plans the stock)
    start_mode = str(payload.get("start_mode") or "NOW").upper().strip()
    if start_mode not in ("NOW", "CLOSE"):
        raise HTTPException(400, "start_mode must be 'NOW' or 'CLOSE'")
    if "expires_on" in payload:
        exp_raw = payload.get("expires_on") or None
    else:
        exp_raw = datetime.now().date().isoformat() if start_mode == "NOW" else None
    try:
        expires_on = datetime.strptime(str(exp_raw)[:10], "%Y-%m-%d").date() if exp_raw else None
    except ValueError:
        raise HTTPException(400, "expires_on must be YYYY-MM-DD")
    account = str(payload.get("account") or "").strip() or None
    down_day = bool(payload.get("down_day"))      # 2026-12-23: buy-back note, fires on every down day
    has_condition = bool(
        down_day or triggers["trigger_pct"] is not None or triggers["trigger_lrr"] or triggers["trigger_trr"]
        or triggers["trigger_trade"] or triggers["trigger_trend"] or triggers["trigger_price"] or trigger_call
    )
    with session_scope() as s:
        # Baseline snapshot -- crossing triggers (LRR/TRR/Trade/Trend/$)
        # fire relative to THIS reading (see etl/derive_watch.py::_crossed),
        # not just "already past the level" at watch-creation time.
        base = s.execute(text("""
            SELECT q.last_price, dr.lrr, dr.trr, mt.a_trade_value, mt.a_trend_value
            FROM (SELECT 1) _dummy
            LEFT JOIN LATERAL (
                SELECT last_price FROM drv_quote WHERE tos_symbol = :sym ORDER BY as_of_date DESC LIMIT 1
            ) q ON TRUE
            LEFT JOIN LATERAL (
                SELECT lrr, trr FROM drv_rr WHERE tos_symbol = :sym ORDER BY as_of_date DESC LIMIT 1
            ) dr ON TRUE
            LEFT JOIN LATERAL (
                SELECT a_trade_value, a_trend_value FROM drv_technicals WHERE tos_symbol = :sym ORDER BY as_of_date DESC LIMIT 1
            ) mt ON TRUE
        """), {"sym": sym}).mappings().first() or {}
        # Final Call now: armed only if it is NOT already on the target side (see etl/derive_watch.py::call_state)
        side_now = s.execute(text("SELECT final_side FROM drv_actionable WHERE tos_symbol = :sym ORDER BY as_of_date DESC LIMIT 1"),
                             {"sym": sym}).scalar()
        call_armed = bool(trigger_call) and str(side_now or "").lower() != trigger_call.lower()
        from etl.derive_watch import held_qty
        from api._helpers import expected_market_close_date
        anchor = s.execute(text("SELECT MAX(export_date) FROM hist_td")).scalar()
        # a close-based watch starts now only if today's close is already in; otherwise it waits for the next close
        pending = has_condition and start_mode == "CLOSE" and not (anchor and anchor >= expected_market_close_date())
        if pending:
            base = {}
        qty_now = held_qty(s, sym, account)
        try:
            row = s.execute(text("""
                INSERT INTO ref_watch (
                    tos_symbol, note, baseline_price, baseline_lrr, baseline_trr, baseline_trade, baseline_trend,
                    trigger_pct, trigger_pct_dir, trigger_lrr, trigger_trr, trigger_trade, trigger_trend, trigger_price,
                    trigger_call, call_armed, triggered_at, triggered_reason, action, action_amount,
                    start_mode, start_anchor, started_at, expires_on, account, baseline_qty, down_day
                ) VALUES (
                    :sym, :note, :bp, :blrr, :btrr, :btrade, :btrend,
                    :tpct, :tpctdir, :tlrr, :ttrr, :ttrade, :ttrend, :tprice,
                    :tcall, :tarmed, :trig_at, :trig_reason, :action, :action_amount,
                    :smode, :sanchor, :sstart, :expires, :acct, :bqty, :down
                )
                RETURNING id
            """), {
                "sym": sym, "note": note,
                "bp": base.get("last_price"), "blrr": base.get("lrr"), "btrr": base.get("trr"),
                "btrade": base.get("a_trade_value"), "btrend": base.get("a_trend_value"),
                "tpct": triggers["trigger_pct"], "tpctdir": trigger_pct_dir,
                "tlrr": triggers["trigger_lrr"], "ttrr": triggers["trigger_trr"],
                "ttrade": triggers["trigger_trade"], "ttrend": triggers["trigger_trend"], "tprice": triggers["trigger_price"],
                "tcall": trigger_call, "tarmed": call_armed, "action": action, "action_amount": action_amount,
                "smode": start_mode, "sanchor": anchor if pending else None, "sstart": None if pending else datetime.now(),
                "expires": expires_on, "acct": account, "bqty": qty_now, "down": down_day,
                "trig_at": None if has_condition else datetime.now(),
                "trig_reason": None if has_condition else "Reminder (no condition set)" + (f" -> {action.title()}" + (f" ${action_amount:,.0f}" if action_amount else "") if action else ""),
            }).first()
        except IntegrityError:
            raise HTTPException(409, f"{sym} is already being watched — stop watching it first")
    return {"ok": True, "id": row[0]}


@router.patch("/api/actionable/watch/{watch_id}")
def patch_watch(watch_id: int, payload: dict):
    """Mark reviewed (removes it from the next digest email/panel badge),
    and/or stop watching (status -> CLOSED, stamping closed_at)."""
    fields = []
    params: dict = {"id": watch_id}
    if payload.get("reviewed") is True:
        fields.append("reviewed_at = now()")
    if "note" in payload:
        fields.append("note = :note")
        params["note"] = str(payload["note"]).strip() or None
    if "status" in payload:
        status_u = str(payload["status"]).upper().strip()
        if status_u not in ("ACTIVE", "CLOSED"):
            raise HTTPException(400, "invalid status")
        fields.append("status = :status")
        params["status"] = status_u
        fields.append("closed_at = " + ("now()" if status_u == "CLOSED" else "NULL"))
    if not fields:
        raise HTTPException(400, "no fields to update")
    with session_scope() as s:
        try:
            res = s.execute(text(f"UPDATE ref_watch SET {', '.join(fields)} WHERE id = :id"), params)
        except IntegrityError:
            raise HTTPException(409, "symbol already has an active watch")
    if not res.rowcount:
        raise HTTPException(404, "watch not found")
    return {"ok": True}


@router.delete("/api/actionable/watch/{watch_id}")
def delete_watch(watch_id: int):
    """Hard-delete a watch — for cleaning up a mistaken entry. Unlike PATCH
    status=CLOSED, this is not reversible and leaves no history."""
    with session_scope() as s:
        res = s.execute(text("DELETE FROM ref_watch WHERE id = :id"), {"id": watch_id})
    if not res.rowcount:
        raise HTTPException(404, "watch not found")
    return {"ok": True}


def _log_actionable_action(s, sym_u: str, as_of, user_action: str, payload: dict) -> Optional[int]:
    """Snapshot the drv_actionable row + raw hist_* rows for forensic replay and
    insert one user_action_log row. Runs on the caller's session (caller owns
    the transaction/commit) so it can be looped for bulk actions without
    re-opening a session per symbol. Raises ValueError if no drv_actionable
    row exists for (sym_u, as_of). Shared by post_actionable_action (single
    row) and post_actionable_bulk_action (F1, one transaction for N rows)."""
    # Snapshot drv_actionable row
    act_row = s.execute(text("""
        SELECT * FROM drv_actionable
        WHERE as_of_date = :d AND tos_symbol = :sym
    """), {"d": as_of, "sym": sym_u}).mappings().first()
    if not act_row:
        raise ValueError(f"no drv_actionable row for {sym_u} on {as_of}")
    a = dict(act_row)

    # Snapshot raw hist_* rows from each source for forensic replay
    raw_snapshot: dict = {}
    sources = s.execute(text("""
        SELECT source_code, source_table FROM ref_outlook_source
        WHERE deprecated_at IS NULL
    """)).fetchall()
    for sc, tbl in sources:
        date_col = "event_date" if tbl in ("hist_etfchg", "hist_iichg") else "snapshot_date"
        key_col  = "ticker"    if tbl in ("hist_ps",) else "symbol"
        try:
            r = s.execute(text(f"""
                SELECT * FROM {tbl}
                WHERE {key_col} = :sym AND {date_col} <= :d
                ORDER BY {date_col} DESC LIMIT 1
            """), {"sym": sym_u, "d": as_of}).mappings().first()
            if r:
                safe = {}
                for k, v in dict(r).items():
                    try:
                        json.dumps(v)
                        safe[k] = v
                    except (TypeError, ValueError):
                        safe[k] = str(v) if v is not None else None
                raw_snapshot[sc] = safe
        except Exception:
            continue

    snooze_until = payload.get("snooze_until")
    if snooze_until:
        try:
            snooze_until = datetime.strptime(snooze_until, "%Y-%m-%d").date()
        except ValueError:
            snooze_until = None

    ret = s.execute(text("""
        INSERT INTO user_action_log (
            user_id, as_of_date, tos_symbol,
            action_code, user_action, user_action_target,
            snooze_until, user_notes, call_code, account,
            consolidated_action, winning_source, winning_priority,
            position_category, target_min_dollar, target_max_dollar,
            units_dollar, maintain_min, suggested_target_dollar,
            held_at_action, position_dollar_at_action, in_my_list,
            source_actions, rules_engine_fires, source_raw_snapshot
        ) VALUES (
            :uid, :d, :sym,
            :ac, :ua, :target,
            :snooze, :notes, :cc, :acct,
            :ca, :ws, :wp,
            :cat, :tmin, :tmax,
            :unit, :mm, :stgt,
            :held, :pos, :iml,
            CAST(:srca AS JSONB), CAST(:fires AS JSONB), CAST(:raw AS JSONB)
        ) RETURNING id
    """), {
        "uid":    payload.get("user_id", "default"),
        "d":      as_of, "sym": sym_u,
        "ac":     payload.get("action_code"),
        "ua":     user_action,
        "target": payload.get("user_action_target"),
        "snooze": snooze_until,
        "notes":  payload.get("user_notes"),
        "cc":     a.get("final_code"),
        "acct":   (str(payload.get("account")).strip() or None) if payload.get("account") and user_action != "OVERRIDDEN" else None,
        "ca":     a.get("consolidated_action"),
        "ws":     a.get("winning_source"),
        "wp":     a.get("winning_priority"),
        "cat":    a.get("position_category"),
        "tmin":   a.get("target_min_dollar"),
        "tmax":   a.get("target_max_dollar"),
        "unit":   a.get("units_dollar"),
        "mm":     a.get("maintain_min"),
        "stgt":   a.get("suggested_target_dollar"),
        "held":   a.get("held_today"),
        "pos":    a.get("current_position_dollar"),
        "iml":    a.get("in_my_list"),
        "srca":   json.dumps(a.get("source_actions") or []),
        "fires":  json.dumps(a.get("rules_engine_fires") or []),
        "raw":    json.dumps(raw_snapshot),
    }).first()
    return ret[0] if ret else None


def _parse_action_payload(payload: dict) -> tuple:
    """Validate + parse the common bits of an action payload (as_of_date,
    user_action). Shared by single-row and bulk endpoints."""
    as_of_str = payload.get("as_of_date")
    if not as_of_str:
        raise HTTPException(400, "as_of_date required")
    try:
        as_of = datetime.strptime(as_of_str, "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(400, "as_of_date must be YYYY-MM-DD")
    user_action = (payload.get("user_action") or "").upper()
    if user_action not in ("DONE", "SKIPPED", "SNOOZED", "OVERRIDDEN"):
        raise HTTPException(400, "user_action must be DONE/SKIPPED/SNOOZED/OVERRIDDEN")
    return as_of, user_action


@router.post("/api/actionable/{symbol}/action", response_model=dict)
def post_actionable_action(symbol: str, payload: dict):
    """Capture user decision with full forensic snapshot."""
    sym_u = symbol.upper().strip()
    as_of, user_action = _parse_action_payload(payload)
    with session_scope() as s:
        try:
            log_id = _log_actionable_action(s, sym_u, as_of, user_action, payload)
        except ValueError as e:
            raise HTTPException(404, str(e))
    return {"ok": True, "log_id": log_id}


@router.post("/api/actionable/bulk-action")
def post_actionable_bulk_action(payload: dict):
    """F1: bulk-select action in one round-trip. Loops the same forensic-
    snapshot insert as post_actionable_action, one parametrized INSERT per
    symbol (convention #7 — no giant multi-row statement), all in a single
    transaction (one session_scope)."""
    symbols = payload.get("symbols") or []
    if not isinstance(symbols, list) or not symbols:
        raise HTTPException(400, "symbols (non-empty list) required")
    as_of, user_action = _parse_action_payload(payload)

    results = []
    with session_scope() as s:
        for raw_sym in symbols:
            sym_u = str(raw_sym).upper().strip()
            if not sym_u:
                continue
            try:
                log_id = _log_actionable_action(s, sym_u, as_of, user_action, payload)
                results.append({"symbol": sym_u, "log_id": log_id})
            except ValueError as e:
                results.append({"symbol": sym_u, "log_id": None, "error": str(e)})
    return {"ok": True, "results": results}


@router.delete("/api/actionable/{symbol}/action")
def clear_actionable_action(symbol: str, date: str = Query(...), account: Optional[str] = Query(None)):
    """Un-suppress: remove SKIPPED/SNOOZED user_action_log rows for (date, symbol)
    so the action reappears on the Actionable screen. Backs the grid's
    Suppress/Un-suppress and un-snooze toggles, and (2026-10-01) the click-to-undo
    on a 'Done <date>' tag -- DONE rows are cleared too, including ones clicked during
    the current market session but stored under the (lagging) screen date."""
    sym = symbol.upper().strip()
    try:
        as_of = datetime.strptime(date, "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(400, "date must be YYYY-MM-DD")
    with session_scope() as s:
        res = s.execute(text("""
            DELETE FROM user_action_log
            WHERE tos_symbol = :sym
              AND (CAST(:acct AS TEXT) IS NULL OR account IS NULL OR account = :acct)
              AND ((user_action = 'SNOOZED' AND (snooze_until >= :d OR (snooze_until IS NULL AND as_of_date <= :d))) OR (as_of_date = :d
              AND (user_action IN ('SKIPPED', 'SNOOZED') OR (user_action = 'DONE' AND (CAST(:acct AS TEXT) IS NULL
                   OR account IS NULL OR account = :acct)))))
        """), {"d": as_of, "sym": sym, "acct": account or None})
        cleared = res.rowcount or 0
        # DONE clicked this market session but stored under an earlier screen date.
        try:
            from api._recent_buys import current_session_day
            from etl.market_date import market_date_for
            _sd, _hol = current_session_day(s)
            ids = [r_[0] for r_ in s.execute(text(
                "SELECT id, acted_at FROM user_action_log WHERE tos_symbol = :sym "
                "AND user_action = 'DONE' AND acted_at >= :lo "
                "AND (CAST(:acct AS TEXT) IS NULL OR account IS NULL OR account = :acct)"),
                {"sym": sym, "lo": _sd - timedelta(days=4), "acct": account or None}).all()
                if market_date_for(r_[1], _hol) == _sd]
            if ids:
                cleared += s.execute(text(
                    "DELETE FROM user_action_log WHERE id = ANY(:ids)"), {"ids": ids}).rowcount or 0
        except Exception:
            pass
    return {"cleared": cleared}


@router.get("/api/actionable/rr-analysis")
def get_rr_analysis(symbol: str = Query(...), date: str = Query(...)):
    """Risk Range Analysis — all data needed for the RR chart in the drilldown."""
    sym = symbol.upper().strip()
    try:
        from datetime import date as date_type
        d = date_type.fromisoformat(date)
    except ValueError:
        raise HTTPException(400, "date must be YYYY-MM-DD")
    def _f(v): return float(v) if v is not None else None
    def _sd(n, dn):
        n, dn = _f(n), _f(dn)
        return round(n / dn, 4) if (n is not None and dn and dn != 0) else None
    with session_scope() as s:
        dq = s.execute(text("""
            SELECT last_price, high_price, low_price FROM drv_quote
            WHERE tos_symbol=:sym AND as_of_date<=:d ORDER BY as_of_date DESC LIMIT 1
        """), {"sym": sym, "d": d}).fetchone()
        td = s.execute(text("""
            SELECT a_trend_value, a_trade_value FROM hist_td
            WHERE tos_symbol=:sym AND snapshot_date<=:d ORDER BY snapshot_date DESC, sequence DESC LIMIT 1
        """), {"sym": sym, "d": d}).fetchone()
        tw = s.execute(text("""
            SELECT standard_dev FROM hist_tw
            WHERE tos_symbol=:sym AND snapshot_date<=:d ORDER BY snapshot_date DESC, sequence DESC LIMIT 1
        """), {"sym": sym, "d": d}).scalar()
        med = s.execute(text("""
            SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY standard_dev)
            FROM hist_tw WHERE tos_symbol=:sym AND snapshot_date<=:d AND standard_dev IS NOT NULL
        """), {"sym": sym, "d": d}).scalar()
        rr = s.execute(text("""
            SELECT lrr AS buy_trade, trr AS sell_trade, outlook FROM drv_rr
            WHERE tos_symbol=:sym AND as_of_date=:d
        """), {"sym": sym, "d": d}).fetchone()
        cat = s.execute(text("""
            SELECT a.trr_idx, a.mrr_idx, a.lrr_idx,
                   a.trade_trend_sd_rule, r.bb_rng_strk_rule, r.bull_rr_action, r.not_bull_rr_action,
                   r.tn_td_rule_action, r.tn_td_rule_desc, r.bb_rng_strk_action, r.bb_rng_strk_desc,
                   r.risk_rng_longs_action, r.td_tn_bb_rr_action, r.td_tn_bb_action_desc,
                   r.td_tn_bb_action_seq, r.rr_bull_bear, r.rr_desc,
                   ltn.short_name AS tn_td_short,
                   lbb.short_name AS bb_short,
                   CASE WHEN r.rr_bull_bear = 'B'  THEN lbull.short_name
                        WHEN r.rr_bull_bear = '!B' THEN lnbull.short_name
                   END AS rr_short
            FROM drv_cat_atomic_input a
            LEFT JOIN drv_tn_td_bb_rr r
              ON r.tos_symbol = a.tos_symbol AND r.as_of_date = a.as_of_date
            LEFT JOIN ref_param_lookup ltn
              ON ltn.table_name='tn_td_rule' AND ltn.code=(r.trend_trade_rule)::INTEGER::TEXT
            LEFT JOIN ref_param_lookup lbb
              ON lbb.table_name='bb_range' AND lbb.code=(r.bb_rng_strk_rule)::INTEGER::TEXT
            LEFT JOIN ref_param_lookup lbull
              ON lbull.table_name='bull_rr_rule' AND lbull.code=(r.bull_rr_action)::INTEGER::TEXT
            LEFT JOIN ref_param_lookup lnbull
              ON lnbull.table_name='nbull_rr_rule' AND lnbull.code=(r.not_bull_rr_action)::INTEGER::TEXT
            WHERE a.tos_symbol=:sym AND a.as_of_date=:d
        """), {"sym": sym, "d": d}).fetchone()

        ac = _f(tw) if (_f(tw) or 0) <= (_f(med) or float('inf')) else _f(med)
        if _f(tw) is not None and _f(med) is not None:
            ac = min(_f(tw), _f(med))
        else:
            ac = _f(tw) or _f(med)

        dx = _f(rr[0]) if rr else None
        dy = _f(rr[1]) if rr else None
        rr_outlook = rr[2] if rr else None
        ae = _f(td[0]) if td else None
        af = _f(td[1]) if td else None
        ec = dx if dx else None   # LRR
        ed = dy if dy else None   # TRR
        mrr = ((ec or 0) + (ed or 0)) / 2 if ec and ed else None
        cur = _f(dq[0]) if dq else None
        prev_close = _f(dq[0]) if dq else None  # drv_quote last_price (no raw hist_td price)
        high = _f(dq[1]) if dq else None
        low  = _f(dq[2]) if dq else None

        return {
            "symbol":     sym,
            "date":       date,
            "rr_outlook": rr_outlook,
            "price": {
                "current":    cur,
                "prev_close": prev_close,
                "high":       high,
                "low":        low,
            },
            "levels": {
                "trend": ae,
                "trade": af,
                "lrr":   ec,
                "mrr":   mrr,
                "trr":   ed,
            },
            "sd": {
                "value":    round(ac, 4) if ac else None,
                "trend_sd": _sd(cur - ae if cur and ae else None, ac),
                "trade_sd": _sd(cur - af if cur and af else None, ac),
                "trr_sd":   _sd((high or cur) - ed if ed and (high or cur) else None, ac),
                "mrr_sd":   _sd(cur - mrr if cur and mrr else None, ac),
                "lrr_sd":   _sd((low or cur) - ec if ec and (low or cur) else None, ac),
            },
            "idx": {
                "trr": int(cat[0]) if cat and cat[0] is not None else None,
                "mrr": int(cat[1]) if cat and cat[1] is not None else None,
                "lrr": int(cat[2]) if cat and cat[2] is not None else None,
            },
            "rules": {
                "trend_trade":    int(cat[3])  if cat and cat[3]  is not None else None,
                "bb_streak":      int(cat[4])  if cat and cat[4]  is not None else None,
                "bull_rr":        int(cat[5])  if cat and cat[5]  is not None else None,
                "not_bull_rr":    int(cat[6])  if cat and cat[6]  is not None else None,
                "tn_td_action":   int(cat[7])  if cat and cat[7]  is not None else None,
                "tn_td_desc":     cat[8]       if cat else None,
                "bb_action":      int(cat[9])  if cat and cat[9]  is not None else None,
                "bb_desc":        cat[10]      if cat else None,
                "rr_action":      int(cat[11]) if cat and cat[11] is not None else None,
                "final_score":    int(cat[12]) if cat and cat[12] is not None else None,
                "action":         cat[13]      if cat else None,
                "priority":       int(cat[14]) if cat and cat[14] is not None else None,
                "rr_bull_bear":   cat[15]      if cat else None,
                "rr_desc":        cat[16]      if cat else None,
                "tn_td_short":    cat[17]      if cat else None,
                "bb_short":       cat[18]      if cat else None,
                "rr_short":       cat[19]      if cat else None,
            },
        }


@router.get("/api/actionable/rr-detail")
def get_rr_detail(symbol: str = Query(...), date: str = Query(...)):
    """Hover detail for TrTnBBRskRng column — QS + all supporting values."""
    sym = symbol.upper().strip()
    try:
        from datetime import date as date_type
        d = date_type.fromisoformat(date)
    except ValueError:
        raise HTTPException(400, "date must be YYYY-MM-DD")
    def _f(v): return float(v) if v is not None else None
    with session_scope() as s:
        row = s.execute(text("""
            SELECT
                r.td_tn_bb_action_desc,
                r.tn_td_rule_desc,       ltn.short_name AS tn_td_short,
                r.bb_rng_strk_desc,      lbb.short_name AS bb_short,
                r.rr_desc,               r.rr_bull_bear,
                CASE WHEN r.rr_bull_bear='B'  THEN lbull.short_name
                     WHEN r.rr_bull_bear='!B' THEN lnbull.short_name
                END AS rr_short,
                a.trr_idx, a.mrr_idx, a.lrr_idx,
                m.a_trade_value, m.a_trend_value,
                rr_tbl.trr, rr_tbl.lrr,
                r.tn_td_rule_action, r.bb_rng_strk_action,
                r.risk_rng_longs_action, r.td_tn_bb_rr_action,
                a.trade_trend_sd_rule, r.bb_rng_strk_rule
            FROM drv_cat_atomic_input a
            LEFT JOIN drv_tn_td_bb_rr r
              ON r.tos_symbol = a.tos_symbol AND r.as_of_date = a.as_of_date
            LEFT JOIN drv_ma m ON m.tos_symbol=a.tos_symbol AND m.as_of_date=a.as_of_date
            LEFT JOIN drv_rr rr_tbl ON rr_tbl.tos_symbol=a.tos_symbol AND rr_tbl.as_of_date=a.as_of_date
            LEFT JOIN ref_param_lookup ltn
              ON ltn.table_name='tn_td_rule' AND ltn.code=(r.trend_trade_rule)::INTEGER::TEXT
            LEFT JOIN ref_param_lookup lbb
              ON lbb.table_name='bb_range' AND lbb.code=(r.bb_rng_strk_rule)::INTEGER::TEXT
            LEFT JOIN ref_param_lookup lbull
              ON lbull.table_name='bull_rr_rule' AND lbull.code=(r.bull_rr_action)::INTEGER::TEXT
            LEFT JOIN ref_param_lookup lnbull
              ON lnbull.table_name='nbull_rr_rule' AND lnbull.code=(r.not_bull_rr_action)::INTEGER::TEXT
            WHERE a.tos_symbol=:sym AND a.as_of_date=:d
        """), {"sym": sym, "d": d}).fetchone()

        if not row:
            return {}
        return {
            "action":        row[0],
            "tn_td_short":   row[2],  "tn_td_desc":  row[1],
            "bb_short":      row[4],  "bb_desc":     row[3],
            "rr_bull_bear":  row[6],  "rr_short":    row[7],  "rr_desc": row[5],
            "trr_idx":       int(row[8])  if row[8]  is not None else None,
            "mrr_idx":       int(row[9])  if row[9]  is not None else None,
            "lrr_idx":       int(row[10]) if row[10] is not None else None,
            "trade":         _f(row[11]),
            "trend":         _f(row[12]),
            "trr":           _f(row[13]),
            "lrr":           _f(row[14]),
            "tn_td_action":  int(row[15]) if row[15] is not None else None,
            "bb_action":     int(row[16]) if row[16] is not None else None,
            "rr_action":     int(row[17]) if row[17] is not None else None,
            "final_score":   int(row[18]) if row[18] is not None else None,
            "trend_trade":   int(row[19]) if row[19] is not None else None,
            "bb_streak":     int(row[20]) if row[20] is not None else None,
        }


def _ema(vals, n):
    """EMA seeded with the first value (None-safe: a None carries the previous EMA forward)."""
    k, out, prev = 2.0 / (n + 1), [], None
    for v in vals:
        if v is None:
            out.append(prev)
            continue
        prev = v if prev is None else v * k + prev * (1 - k)
        out.append(prev)
    return out


def _sma_gaps(vals, n, min_frac=0.7):
    """Simple average of the last n values, ignoring gaps; None unless at least min_frac of the window has a value."""
    out = []
    for i in range(len(vals)):
        w = [x for x in vals[max(0, i - n + 1):i + 1] if x is not None]
        out.append(sum(w) / len(w) if len(w) >= n * min_frac and i >= n - 1 else None)
    return out


def _studies_series(rows, days):
    """rows: [(date, close, volume, rsi, iv, iv_ratio, hv)] ascending, with warm-up rows in front. Returns the last `days`
    points with MACD(12,26,9) and volume rate of change (14) calculated from the closes / volumes."""
    closes = [r[1] for r in rows]
    e12, e26 = _ema(closes, 12), _ema(closes, 26)
    macd = [(a - b) if a is not None and b is not None else None for a, b in zip(e12, e26)]
    sig = _ema(macd, 9)
    hv_in = _carry_forward([r[6] if len(r) > 6 else None for r in rows])     # a day missing from the TOS export carries the previous value forward
    iv_in = _carry_forward([r[4] for r in rows])
    iv_sm, iv_avg, iv_thr, iv_rt, iv_mk = _spike_study(iv_in, 63, 1.15, 1.0, 4, 5)       # A_IV_Spikes(63, 1.15, 1, 4, 5)
    hv_sm, hv_avg, hv_thr, hv_rt, hv_mk = _spike_study(hv_in, 63, 1.15, 0.95, 3, 5)                       # A_HV_Spike(63, 1.15, 0.95, 3, 5)
    # Volume averages: TOS's own (hist_tw volume_avg_10d / volume_avg_3m) when we have them, else calculated from the volumes.
    calc10, calc63 = _sma_gaps([r[2] for r in rows], 10), _sma_gaps([r[2] for r in rows], 63)
    vol_avg10 = [r[7] if len(r) > 7 and r[7] is not None else calc10[i] for i, r in enumerate(rows)]
    vol_avg63 = [r[8] if len(r) > 8 and r[8] is not None else calc63[i] for i, r in enumerate(rows)]
    vs = _vs_build_rows([r[0] for r in rows], closes, iv_in, hv_in)      # per-day state (spiked / stress / normalized), same as drv_vol_spike
    def _iv_state(x):
        return 'stress' if x['stress'] else 'spiked' if x['iv_spiked'] else 'normalized' if (x['iv_norm_days_ago'] is not None and x['iv_norm_days_ago'] <= 5) else None
    out = []
    for i, r in enumerate(rows):
        v, v14 = r[2], (rows[i - 14][2] if i >= 14 else None)
        out.append({
            "date": r[0].isoformat(), "close": r[1], "volume": v, "vol_avg10": vol_avg10[i], "vol_avg63": vol_avg63[i], "rsi": r[3], "iv": iv_in[i], "iv_ratio": iv_rt[i],
            "macd": macd[i], "signal": sig[i],
            "hist": (macd[i] - sig[i]) if macd[i] is not None and sig[i] is not None else None,
            "vroc": ((v - v14) / v14 * 100.0) if v is not None and v14 else None,
            "iv_sm": iv_sm[i], "iv_avg": iv_avg[i], "iv_thr": iv_thr[i], "iv_spike": iv_mk[i],
            "hv": hv_in[i], "hv_sm": hv_sm[i], "hv_avg": hv_avg[i], "hv_thr": hv_thr[i], "hv_spike": hv_mk[i],
            "hv_ratio": hv_rt[i],
            "iv_state": _iv_state(vs[i]), "hv_state": "spiked" if vs[i]["hv_spiked"] else None,
        })
    return out[-days:]


from etl.vol_spike import spike_study as _spike_study, _carry_forward, build_rows as _vs_build_rows   # the user's TOS spike detector (shared with etl/vol_spike.py)


@router.get("/api/actionable/studies")
def get_studies(symbol: str = Query(...), days: int = Query(130, ge=20, le=400)):
    """Daily Volume / RSI / MACD / Volume ROC / IV series for one symbol (Action popup 'studies' panels).
    Source: drv_technicals daily rows; MACD and Volume ROC are calculated here (the stored a_macd_* are custom direction studies)."""
    sym = symbol.upper().strip()
    def _f(v): return float(v) if v is not None else None
    with session_scope() as s:
        # Day spine, price, IV and HV come from hist_td exactly like etl/vol_spike.py (drv_vol_spike), so this chart and the grid chip agree.
        td = s.execute(text("""
            SELECT export_date, last_price, imp_volatility, historical_vol
              FROM (SELECT DISTINCT ON (export_date) export_date, last_price, imp_volatility, historical_vol
                      FROM hist_td WHERE tos_symbol = :sym ORDER BY export_date DESC, sequence DESC LIMIT :n) t
             ORDER BY export_date
        """), {"sym": sym, "n": days + 110}).fetchall()    # warm-up rows: MACD settling + 63-day averages (+ smoothing and the 5 excluded days)
        tech = {r[0]: (_f(r[1]), _f(r[2])) for r in s.execute(text(
            "SELECT as_of_date, volume, rsi FROM drv_technicals WHERE tos_symbol = :sym"), {"sym": sym}).fetchall()}
        tw = {r[0]: (_f(r[1]), _f(r[2])) for r in s.execute(text("""
            SELECT DISTINCT ON (export_date) export_date, volume_avg_10d, volume_avg_3m FROM hist_tw
             WHERE tos_symbol = :sym ORDER BY export_date, sequence DESC
        """), {"sym": sym}).fetchall()}      # TOS's own 10-day and 3-month volume averages
        rows = [(r[0], r[1], (tech.get(r[0]) or (None, None))[0], (tech.get(r[0]) or (None, None))[1], r[2], None, r[3], (tw.get(r[0]) or (None, None))[0], (tw.get(r[0]) or (None, None))[1]) for r in td]
        # Stored daily volume can be an early-day capture (e.g. 17 shares). Volume only grows during a day, so the largest
        # capture per date across the TOS files is the closest to the real total.
        vmax = {r[0]: _f(r[1]) for r in s.execute(text("""
            SELECT d, MAX(v) FROM (
                SELECT export_date AS d, volume AS v FROM hist_tl WHERE tos_symbol = :sym
                UNION ALL SELECT export_date, volume FROM hist_tw WHERE tos_symbol = :sym
                UNION ALL SELECT as_of_date, volume FROM drv_technicals WHERE tos_symbol = :sym
            ) u GROUP BY d
        """), {"sym": sym}).fetchall()}
    vols = sorted(v for v in (vmax.get(r[0], _f(r[2])) for r in rows) if v)
    floor = vols[len(vols) // 2] * 0.1 if vols else 0
    def _vol(d, v0):
        v = vmax.get(d) or v0
        return v if v and v >= floor else None      # still implausibly low -> a gap, not a spike
    data = [(r[0], _f(r[1]), _vol(r[0], r[2]), r[3], _f(r[4]), _f(r[5]), _f(r[6]), r[7], r[8]) for r in rows]
    return {"symbol": sym, "points": _studies_series(data, days)}


@router.get("/api/actionable/rr-history")
def get_rr_history(symbol: str = Query(...), date: str = Query(...), days: int = Query(60, ge=10, le=180)):
    """Time-series driven by drv_rr dates; price from drv_quote, trend/trade from latest hist_td."""
    sym = symbol.upper().strip()
    try:
        from datetime import date as date_type, timedelta
        d_end = date_type.fromisoformat(date)
        d_start = d_end - timedelta(days=days)
    except ValueError:
        raise HTTPException(400, "date must be YYYY-MM-DD")
    def _f(v): return float(v) if v is not None else None
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT r.as_of_date,
                   dq.last_price AS close,
                   dq.open_price AS open,
                   dq.high_price AS high,
                   dq.low_price  AS low,
                   r.lrr, r.trr
            FROM drv_rr r
            LEFT JOIN LATERAL (
                SELECT last_price, open_price, high_price, low_price
                FROM drv_quote
                WHERE tos_symbol=:sym AND as_of_date=r.as_of_date
                LIMIT 1
            ) dq ON TRUE
            WHERE r.tos_symbol=:sym
              AND r.as_of_date >= :s AND r.as_of_date <= :e
            ORDER BY r.as_of_date
        """), {"sym": sym, "s": d_start, "e": d_end}).fetchall()

    dates, closes, opens, highs, lows, lrrs, trrs = [], [], [], [], [], [], []
    for as_of, close, open_, high, low, lrr, trr in rows:
        dates.append(str(as_of))
        closes.append(_f(close))
        opens.append(_f(open_))
        highs.append(_f(high))
        lows.append(_f(low))
        lrrs.append(_f(lrr))
        trrs.append(_f(trr))

    return {"symbol": sym, "dates": dates, "price": closes,
            "open": opens, "high": highs, "low": lows,
            "lrr": lrrs, "trr": trrs}


@router.get("/api/actionable/call-history")
def get_call_history(symbol: str = Query(...), account: Optional[str] = Query(None), date: Optional[str] = Query(None)):
    """2026-12-31, user: the card's one-row history of Final Calls, newest first (display only)."""
    from api.call_history import call_runs
    p = {"s": symbol.upper().strip(), "d": _resolve_date(date), "a": account or None}
    with session_scope() as s:
        days = s.execute(text("""
            SELECT a.as_of_date, a.final_code, q.last_price FROM drv_actionable a
            LEFT JOIN drv_quote q ON q.tos_symbol = a.tos_symbol AND q.as_of_date = a.as_of_date
            WHERE a.tos_symbol = :s AND a.as_of_date <= :d AND a.as_of_date > CAST(:d AS date) - 400
            ORDER BY a.as_of_date"""), p).all()
        acted = set(s.execute(text("""
            SELECT as_of_date FROM user_action_log WHERE tos_symbol = :s AND user_action = 'DONE'
              AND (CAST(:a AS TEXT) IS NULL OR account IS NULL OR account = :a)
            UNION SELECT as_of_date FROM user_plan_done WHERE tos_symbol = :s
              AND (CAST(:a AS TEXT) IS NULL OR account_short = :a)"""), p).scalars())
    return call_runs(days, acted)


@router.get("/api/actionable/history")
def get_actionable_history(symbol: str = Query(...), limit: int = Query(50, ge=1, le=500)):
    sym_u = symbol.upper().strip()
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT * FROM user_action_log
            WHERE tos_symbol = :sym
            ORDER BY acted_at DESC
            LIMIT :lim
        """), {"sym": sym_u, "lim": limit}).mappings().all()
    return [dict(r) for r in rows]


# -----------------------------------------------------------------------------
# Database Statistics
# -----------------------------------------------------------------------------

@router.get("/api/stats/tables")
def get_table_stats(date: Optional[str] = Query(None)):
    """Table statistics for a given snapshot date."""
    d = _resolve_date(date)

    with session_scope() as s:
        # Get all tables with info about whether they have date columns
        rows = s.execute(text("""
            SELECT
                t.table_name,
                CASE
                    WHEN t.table_name LIKE 'hist_%' THEN 'hist'
                    WHEN t.table_name LIKE 'drv_cat_%' THEN 'drv_cat'
                    WHEN t.table_name LIKE 'drv_%' THEN 'drv'
                    WHEN t.table_name LIKE 'ref_%' THEN 'ref'
                    WHEN t.table_name LIKE 'meta_%' THEN 'meta'
                    WHEN t.table_name LIKE 'cache_%' THEN 'cache'
                    ELSE 'other'
                END as category,
                EXISTS(SELECT 1 FROM information_schema.columns
                       WHERE table_schema='public' AND table_name=t.table_name
                       AND column_name='as_of_date') as has_date_col
            FROM information_schema.tables t
            WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
            ORDER BY category, table_name
        """)).fetchall()

    results = []
    for table_name, category, has_date_col in rows:
        with session_scope() as s:
            if has_date_col:
                # Table has as_of_date, get full stats
                row = s.execute(text(f"""
                    SELECT
                        COUNT(*) as total_rows,
                        COUNT(*) FILTER (WHERE as_of_date = :d) as rows_on_date,
                        COUNT(DISTINCT as_of_date) as distinct_dates,
                        MIN(as_of_date)::text as min_date,
                        MAX(as_of_date)::text as max_date
                    FROM {table_name}
                """), {"d": d}).mappings().first()

                results.append({
                    "name": table_name,
                    "category": category,
                    "rows_on_date": row['rows_on_date'] or 0,
                    "total_rows": row['total_rows'] or 0,
                    "distinct_dates": row['distinct_dates'] or 0,
                    "date_col": "as_of_date",
                    "min_date": row['min_date'],
                    "max_date": row['max_date'],
                })
            else:
                # No date column, just count rows
                row = s.execute(text(f"SELECT COUNT(*) FROM {table_name}")).scalar()
                results.append({
                    "name": table_name,
                    "category": category,
                    "rows_on_date": None,
                    "total_rows": row or 0,
                    "distinct_dates": None,
                    "date_col": None,
                    "min_date": None,
                    "max_date": None,
                })

    return results


# -----------------------------------------------------------------------------
# Portfolio
# -----------------------------------------------------------------------------

# 2026-10-19, user-directed (F parity with CS): realized gain on Fidelity shares SOLD on the latest F snapshot date, per
# (account, symbol). Real FIFO rows from CST/FT (drv_realized_gain) first; the provisional estimate
# (drv_realized_gain_estimate) only where no real row covers the same account/symbol/date. Same role as drv_cs_realized_gain
# plays for CS in /api/portfolio: added to the held row's Today's gain, and fully-sold positions get their own row.
_F_SOLD_SQL = """(
    SELECT account AS account_number, tos_symbol, SUM(realized_gain) AS realized_gain,
           SUM(shares_sold) AS shares_sold,
           CASE WHEN SUM(shares_sold) > 0 THEN SUM(cost_basis) / SUM(shares_sold) END AS avg_cost
      FROM drv_realized_gain
     WHERE source = 'F' AND sell_date = (SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d)
     GROUP BY account, tos_symbol
    UNION ALL
    SELECT e.account, e.tos_symbol, e.realized_gain_est, e.shares_sold_est, e.cost_per_share_prev
      FROM drv_realized_gain_estimate e
     WHERE e.source = 'F' AND e.snapshot_date = (SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d)
       AND NOT EXISTS (SELECT 1 FROM drv_realized_gain g
                        WHERE g.source = 'F' AND g.account = e.account AND g.tos_symbol = e.tos_symbol
                          AND g.sell_date = e.snapshot_date)
)"""


_SHORT_PERIODS = ("today", "yesterday", "week", "lastweek")


def _short_period_window(period: str, ref):
    """(start, end) dates for Today / Yesterday / This week / Last week,
    anchored on the dashboard date `ref` (never the system clock).
    Weeks run Monday to Friday."""
    from datetime import timedelta as _td
    if period == "today":
        return ref, ref
    if period == "yesterday":
        y = ref - _td(days=1)
        while y.weekday() > 4:                  # weekend -> back to Friday
            y -= _td(days=1)
        return y, y
    mon = ref - _td(days=ref.weekday())         # Monday of the anchor's week
    if period == "week":
        return mon, ref
    return mon - _td(days=7), mon - _td(days=3)  # lastweek: prior Mon..Fri


@router.get("/api/portfolio")
def get_portfolio(
    date: Optional[str] = Query(None),
    consolidated: bool = Query(False, description="If true, sum across accounts per symbol"),
    account: Optional[str] = Query(None, description="Filter to one account (number or name)"),
    source: Optional[str] = Query(None, description="F | CS | (none = both)"),
    latest_prices: bool = Query(False, description="Re-price held positions using drv_quote.last_price"),
    period: Optional[str] = Query(None, description="today | yesterday | week | lastweek -> adds period_gain_dollar/pct per row"),
):
    """
    Unified portfolio across hist_f (Fidelity) and hist_cs (Charles Schwab) on
    the latest snapshot on or before `date`. One row per (symbol, account) by
    default; consolidated=true sums across accounts per symbol.
    """
    d = _resolve_date(date)
    src_f = (source or "").upper() != "CS"
    src_cs = (source or "").upper() != "F"

    parts = []
    params: dict = {"d": d}
    if src_f:
        parts.append(f"""
          (
          -- Real positions (one row per symbol, as exported)
          SELECT
            'F'                                       AS source,
            COALESCE(hist_f.account_name, hist_f.account_number)
              || COALESCE(' (' || ra.short_name || ')', ' (' || hist_f.account_number || ')')
                                                        AS account,
            hist_f.account_number                     AS account_id,
            ra.short_name                              AS account_tag,
            hist_f.tos_symbol                         AS symbol,
            description,
            type                                      AS security_type,
            qty,
            avg_cost_basis                            AS avg_cost,
            last_price,
            current_value                             AS market_value,
            today_gl_dollar + COALESCE(frg.realized_gain, 0) AS today_gain_dollar,
            today_gl_pct                              AS today_gain_pct,
            {F_TOTAL_GAIN_DOLLAR}                     AS total_gain_dollar,
            {F_TOTAL_GAIN_PCT}                        AS total_gain_pct,
            cost_basis_total                          AS cost_basis,
            pct_of_account,
            snapshot_date,
            FALSE                                     AS is_cash
          FROM hist_f
          LEFT JOIN ref_accounts ra ON ra.account_number = hist_f.account_number
          LEFT JOIN {_F_SOLD_SQL} frg
                 ON frg.account_number = hist_f.account_number AND frg.tos_symbol = hist_f.tos_symbol
          WHERE TRUE
            AND snapshot_date = (SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d)
            AND NOT is_cash(hist_f.tos_symbol, type, description)
            AND COALESCE(ra.is_active, TRUE) = TRUE
          )
          UNION ALL
          (
          -- Cash rows (SPAXX + Pending activity) merged into one CASH line per
          -- account. Fidelity exports these as separate rows whose own
          -- "Percent of account" only covers that one row (e.g. SPAXX alone);
          -- pct_of_account here is recomputed on the combined cash amount so
          -- it (and the downstream % of TP) reflects total cash, not just SPAXX.
          SELECT
            'F'                                       AS source,
            COALESCE(hist_f.account_name, hist_f.account_number)
              || COALESCE(' (' || ra.short_name || ')', ' (' || hist_f.account_number || ')')
                                                        AS account,
            hist_f.account_number                     AS account_id,
            ra.short_name                              AS account_tag,
            'CASH'                                    AS symbol,
            'SPAXX + Pending Activity (combined)'     AS description,
            'Cash'                                    AS security_type,
            NULL::NUMERIC                             AS qty,
            NULL::NUMERIC                             AS avg_cost,
            NULL::NUMERIC                             AS last_price,
            SUM(current_value)                        AS market_value,
            NULL::NUMERIC                             AS today_gain_dollar,
            NULL::NUMERIC                             AS today_gain_pct,
            NULL::NUMERIC                             AS total_gain_dollar,
            NULL::NUMERIC                             AS total_gain_pct,
            NULL::NUMERIC                             AS cost_basis,
            (SUM(current_value) / NULLIF((
                SELECT SUM(h2.current_value) FROM hist_f h2
                WHERE h2.account_number = hist_f.account_number
                  AND h2.snapshot_date = (SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d)
            ), 0) * 100)                               AS pct_of_account,
            MAX(snapshot_date)                        AS snapshot_date,
            TRUE                                      AS is_cash
          FROM hist_f
          LEFT JOIN ref_accounts ra ON ra.account_number = hist_f.account_number
          WHERE TRUE
            AND snapshot_date = (SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d)
            AND is_cash(tos_symbol, type, description)
            AND COALESCE(ra.is_active, TRUE) = TRUE
          GROUP BY hist_f.account_number, hist_f.account_name, ra.short_name
          )
          UNION ALL
          (
          -- Sold positions: Fidelity shares sold on this snapshot date that are no longer held (CS parity)
          SELECT
            'F'                                       AS source,
            COALESCE(fa.account_name, rg.account_number)
              || COALESCE(' (' || ra.short_name || ')', ' (' || rg.account_number || ')')
                                                        AS account,
            rg.account_number                         AS account_id,
            ra.short_name                              AS account_tag,
            rg.tos_symbol                              AS symbol,
            NULL::TEXT                                AS description,
            NULL::TEXT                                AS security_type,
            rg.shares_sold                             AS qty,
            rg.avg_cost                                AS avg_cost,
            NULL::NUMERIC                             AS last_price,
            NULL::NUMERIC                             AS market_value,
            rg.realized_gain                           AS today_gain_dollar,
            NULL::NUMERIC                             AS today_gain_pct,
            NULL::NUMERIC                             AS total_gain_dollar,
            NULL::NUMERIC                             AS total_gain_pct,
            NULL::NUMERIC                             AS cost_basis,
            NULL::NUMERIC                             AS pct_of_account,
            (SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d) AS snapshot_date,
            FALSE                                     AS is_cash
          FROM {_F_SOLD_SQL} rg
          LEFT JOIN ref_accounts ra ON ra.account_number = rg.account_number
          LEFT JOIN LATERAL (SELECT h.account_name FROM hist_f h
                              WHERE h.account_number = rg.account_number
                              ORDER BY h.snapshot_date DESC LIMIT 1) fa ON TRUE
          WHERE COALESCE(ra.is_active, TRUE) = TRUE
            AND NOT EXISTS (
              SELECT 1 FROM hist_f h2
              WHERE h2.account_number = rg.account_number
                AND h2.tos_symbol = rg.tos_symbol
                AND h2.snapshot_date = (SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d)
            )
          )
        """)
    if src_cs:
        parts.append("""
          (
          -- Held positions with unrealized gain + any realized gain from sales on this date
          SELECT
            'CS'                                      AS source,
            c.account                                   AS account,
            c.account                                   AS account_id,
            ra.short_name                               AS account_tag,
            c.tos_symbol                                AS symbol,
            c.description,
            c.security_type,
            c.qty,
            CASE WHEN c.qty > 0 THEN c.cost_basis / c.qty ELSE NULL END AS avg_cost,
            c.price                                     AS last_price,
            c.market_value,
            COALESCE(c.day_chng_dollar, 0) + COALESCE(rg.realized_gain, 0)  AS today_gain_dollar,
            c.day_chng_pct                              AS today_gain_pct,
            c.gain_dollar                               AS total_gain_dollar,
            c.gain_pct                                  AS total_gain_pct,
            c.cost_basis,
            NULL::NUMERIC                             AS pct_of_account,
            c.snapshot_date,
            is_cash(c.tos_symbol, c.security_type, c.description) AS is_cash
          FROM hist_cs c
          LEFT JOIN ref_accounts ra ON ra.account_number = c.account
          LEFT JOIN drv_cs_realized_gain rg
               ON rg.account = c.account
              AND rg.tos_symbol = c.tos_symbol
              AND rg.as_of_date = (SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date <= :d)
          WHERE TRUE
            AND c.snapshot_date = (SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date <= :d)
            AND COALESCE(ra.is_active, TRUE) = TRUE
          )
          UNION ALL
          (
          -- Sold positions: realized gains for positions not in today's hist_cs
          SELECT
            'CS'                                      AS source,
            rg.account                                  AS account,
            rg.account                                  AS account_id,
            ra.short_name                               AS account_tag,
            rg.tos_symbol                              AS symbol,
            NULL::TEXT                                AS description,
            NULL::TEXT                                AS security_type,
            rg.shares_sold                              AS qty,
            rg.avg_cost_per_share                       AS avg_cost,
            NULL::NUMERIC                             AS last_price,
            NULL::NUMERIC                             AS market_value,
            rg.realized_gain                            AS today_gain_dollar,
            NULL::NUMERIC                             AS today_gain_pct,
            NULL::NUMERIC                             AS total_gain_dollar,
            NULL::NUMERIC                             AS total_gain_pct,
            NULL::NUMERIC                             AS cost_basis,
            NULL::NUMERIC                             AS pct_of_account,
            (SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date <= :d)  AS snapshot_date,
            FALSE                                     AS is_cash
          FROM drv_cs_realized_gain rg
          LEFT JOIN ref_accounts ra ON ra.account_number = rg.account
          WHERE rg.as_of_date = (SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date <= :d)
            AND COALESCE(ra.is_active, TRUE) = TRUE
            AND NOT EXISTS (
              SELECT 1 FROM hist_cs c
              WHERE c.account = rg.account
                AND c.tos_symbol = rg.tos_symbol
                AND c.snapshot_date = (SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date <= :d)
            )
          )
        """)
    if not parts:
        return []

    union_sql = " UNION ALL ".join(parts)

    if consolidated:
        sql = f"""
        WITH u AS ({union_sql})
        SELECT
          string_agg(DISTINCT source, '+' ORDER BY source) AS source,
          'ALL'                              AS account,
          'ALL'                              AS account_id,
          symbol,
          MAX(description)                   AS description,
          MAX(security_type)                 AS security_type,
          SUM(qty)                           AS qty,
          CASE WHEN SUM(qty) > 0
               THEN SUM(qty * COALESCE(avg_cost,0)) / NULLIF(SUM(qty),0)
               ELSE NULL END                 AS avg_cost,
          MAX(last_price)                    AS last_price,
          SUM(market_value)                  AS market_value,
          SUM(today_gain_dollar)             AS today_gain_dollar,
          CASE WHEN SUM(market_value - COALESCE(today_gain_dollar,0)) <> 0
               THEN SUM(today_gain_dollar) /
                    NULLIF(SUM(market_value - COALESCE(today_gain_dollar,0)), 0) * 100
               ELSE NULL END                 AS today_gain_pct,
          SUM(total_gain_dollar)             AS total_gain_dollar,
          CASE WHEN SUM(cost_basis) <> 0
               THEN SUM(total_gain_dollar) / NULLIF(SUM(cost_basis),0) * 100
               ELSE NULL END                 AS total_gain_pct,
          SUM(cost_basis)                    AS cost_basis,
          SUM(pct_of_account)                AS pct_of_account,
          MAX(snapshot_date)                 AS snapshot_date,
          BOOL_OR(is_cash)                   AS is_cash
        FROM u
        GROUP BY symbol
        ORDER BY SUM(market_value) DESC NULLS LAST, symbol
        """
    else:
        sql = f"""
        WITH u AS ({union_sql})
        SELECT * FROM u
        {"WHERE account = :acct" if account else ""}
        ORDER BY market_value DESC NULLS LAST, symbol
        """
        if account:
            params["acct"] = account

    with session_scope() as s:
        rows = s.execute(text(sql), params).mappings().all()
        out = [dict(r) for r in rows]

        # ── Optional: re-price using drv_quote.last_price ────────────────────
        # When latest_prices=True, override last_price, market_value, and the
        # "today's gain" pair for each held position with:
        #   - last_price    = drv_quote.last_price at MAX(as_of_date)
        #   - market_value  = qty * latest_price
        #   - day_change_$  = (latest_price - prev_close) * qty
        #   - day_change_%  = (latest_price - prev_close) / prev_close * 100
        # prev_close = hist_cs.price / hist_f.last_price at the snapshot
        # immediately preceding the latest drv_quote.as_of_date. (A2.)
        if latest_prices and out:
            # 2026-10-19 rewrite, user-directed: a row is re-priced only when its
            # snapshot is OLDER than its symbol's latest quote date, and the
            # baseline is the snapshot's own close (the row's last_price as
            # exported), not drv_quote's previous date row. Today = qty x
            # (live - snapshot close). Sold-position rows (no market value) and
            # rows whose snapshot is already as new as the quote are left alone.
            syms_held = list({r["symbol"] for r in out
                              if r.get("symbol") and r.get("qty") and r.get("market_value") is not None
                              and r.get("last_price") is not None})
            if syms_held:
                # Capped at the real anchor -- see api/routers/marketbar.py's
                # identical fix (a stray non-trading-day row can shadow it).
                latest_dq_date = s.execute(text(
                    "SELECT MAX(as_of_date) FROM drv_quote "
                    "WHERE as_of_date <= (SELECT MAX(export_date) FROM hist_td)"
                )).scalar()
                qmap = {}
                if latest_dq_date and d >= latest_dq_date:
                    for r in s.execute(text("""
                        SELECT tos_symbol, last_price, export_date FROM drv_quote
                         WHERE as_of_date = :d AND tos_symbol = ANY(:syms)
                           AND last_price IS NOT NULL AND export_date IS NOT NULL
                    """), {"d": latest_dq_date, "syms": syms_held}).all():
                        qmap[r[0]] = (float(r[1]), r[2])
                for r in out:
                    sym = r.get("symbol")
                    q = qmap.get(sym)
                    if not q or not r.get("qty") or r.get("market_value") is None or r.get("last_price") is None:
                        continue
                    snap = r.get("snapshot_date")
                    if snap is not None and q[1] <= snap:
                        continue
                    lp, pc, qty = q[0], float(r["last_price"]), float(r["qty"])
                    r["last_price"]    = lp
                    r["market_value"]  = qty * lp
                    r["live_date"]     = q[1].isoformat()
                    if pc:
                        r["today_gain_dollar"] = (lp - pc) * qty
                        r["today_gain_pct"]    = (lp - pc) / pc * 100.0
                    # Total Gain re-derives from the new market value. Cost
                    # basis is the purchase cost and doesn't move with price.
                    cb = r.get("cost_basis")
                    if cb is not None:
                        cb_f = float(cb)
                        r["total_gain_dollar"] = r["market_value"] - cb_f
                        if cb_f != 0:
                            r["total_gain_pct"] = (r["market_value"] - cb_f) / cb_f * 100.0
                # Live mode shows the live day only: a row with no newer quote has no known move
                # today, so it must not keep the snapshot day's figure (sold-position rows included).
                if any(r.get("live_date") for r in out):
                    for r in out:
                        if not r.get("live_date") and not r.get("is_cash") and r.get("today_gain_dollar") is not None:
                            r["today_gain_dollar"] = 0.0
                            r["today_gain_pct"] = 0.0

        # Decorate with sector + current actionable + in_my_list
        if out:
            syms = list({r["symbol"] for r in out if r.get("symbol")})
            sector_map = {
                row[0]: row[1] for row in s.execute(text("""
                    SELECT DISTINCT ON (tos_symbol) tos_symbol, sector
                    FROM drv_dash
                    WHERE tos_symbol = ANY(:syms) AND as_of_date <= :d
                    ORDER BY tos_symbol, as_of_date DESC
                """), {"syms": syms, "d": d}).all()
            }
            act_map: dict = {}
            try:
                for row in s.execute(text("""
                    SELECT tos_symbol, consolidated_action, winning_source, winning_priority,
                           suggested_target_dollar, in_my_list
                    FROM drv_actionable
                    WHERE as_of_date = (SELECT MAX(as_of_date) FROM drv_actionable WHERE as_of_date <= :d)
                      AND tos_symbol = ANY(:syms)
                """), {"syms": syms, "d": d}).all():
                    act_map[row[0]] = {
                        "consolidated_action":    row[1],
                        "winning_source":         row[2],
                        "winning_priority":       row[3],
                        "suggested_target_dollar": float(row[4]) if row[4] is not None else None,
                        "in_my_list":             row[5],
                    }
            except Exception:
                pass
            in_my = set()
            try:
                for row in s.execute(text("SELECT tos_symbol FROM ref_my_stocks WHERE active = 'Y'")).all():
                    in_my.add(row[0])
            except Exception:
                pass
            for r in out:
                sym = r.get("symbol")
                r["sector"] = sector_map.get(sym)
                a = act_map.get(sym) or {}
                r["consolidated_action"]    = a.get("consolidated_action")
                r["winning_source"]         = a.get("winning_source")
                r["winning_priority"]       = a.get("winning_priority")
                r["suggested_target_dollar"] = a.get("suggested_target_dollar")
                r["in_my_list"]             = sym in in_my or bool(a.get("in_my_list"))

            # YTD / MTD gain per row
            ytd_start = d.replace(month=1, day=1)
            mtd_start = d.replace(day=1)

            def _snap_before(tbl, date_col, cutoff):
                return s.execute(text(
                    f"SELECT MAX({date_col}) FROM {tbl} WHERE {date_col} < :c"
                ), {"c": cutoff}).scalar()

            ytd_f  = _snap_before("hist_f",  "snapshot_date", ytd_start)
            ytd_cs = _snap_before("hist_cs", "snapshot_date", ytd_start)
            mtd_f  = _snap_before("hist_f",  "snapshot_date", mtd_start)
            mtd_cs = _snap_before("hist_cs", "snapshot_date", mtd_start)

            def _build_gain_map(tbl, date_col, snap, sym_col, acct_col, gain_col, src_label):
                if not snap:
                    return {}
                rows2 = s.execute(text(
                    f"SELECT {sym_col}, {acct_col}, COALESCE({gain_col},0) FROM {tbl} "
                    f"WHERE TRUE AND {date_col} = :s "
                    f"AND {acct_col} NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)"
                ), {"s": snap}).all()
                return {(src_label, str(r[1]), r[0]): float(r[2]) for r in rows2}

            ytd_map = {
                **_build_gain_map("hist_f",  "snapshot_date", ytd_f,  "symbol", "account_number", "total_gl_dollar", "F"),
                **_build_gain_map("hist_cs", "snapshot_date", ytd_cs, "symbol", "account",         "gain_dollar",     "CS"),
            }
            mtd_map = {
                **_build_gain_map("hist_f",  "snapshot_date", mtd_f,  "symbol", "account_number", "total_gl_dollar", "F"),
                **_build_gain_map("hist_cs", "snapshot_date", mtd_cs, "symbol", "account",         "gain_dollar",     "CS"),
            }

            # Period gain (Today / Yesterday / This week / Last week): total gain at
            # the period end minus total gain at the last snapshot before the period
            # start (same snapshot-difference method as YTD/MTD above, so deposits
            # and withdrawals never count). Only when the caller asks for it.
            per_key = period if isinstance(period, str) and period in _SHORT_PERIODS else None
            per_base = per_end = None
            per_end_is_now = False
            if per_key:
                p_start, p_end = _short_period_window(per_key, d)
                per_end_is_now = p_end >= d
                per_base = {
                    **_build_gain_map("hist_f",  "snapshot_date", _snap_before("hist_f",  "snapshot_date", p_start), "symbol", "account_number", "total_gl_dollar", "F"),
                    **_build_gain_map("hist_cs", "snapshot_date", _snap_before("hist_cs", "snapshot_date", p_start), "symbol", "account",         "gain_dollar",     "CS"),
                }
                if not per_end_is_now:
                    def _snap_upto(tbl):
                        return s.execute(text(
                            f"SELECT MAX(snapshot_date) FROM {tbl} WHERE snapshot_date <= :c"
                        ), {"c": p_end}).scalar()
                    per_end = {
                        **_build_gain_map("hist_f",  "snapshot_date", _snap_upto("hist_f"),  "symbol", "account_number", "total_gl_dollar", "F"),
                        **_build_gain_map("hist_cs", "snapshot_date", _snap_upto("hist_cs"), "symbol", "account",         "gain_dollar",     "CS"),
                    }

            # Tot Amt for % of TP: live total of everything actually imported
            # (hist_f + hist_cs, including cash rows) as of date d, rather than
            # a hand-maintained ref_param that drifts from the real portfolio size.
            tot_amt_row = s.execute(text("""
                WITH excl AS (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
                SELECT
                    COALESCE((SELECT SUM(current_value) FROM hist_f
                               WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d)
                               AND account_number NOT IN (SELECT account_number FROM excl)), 0)
                  + COALESCE((SELECT SUM(market_value) FROM hist_cs
                               WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date <= :d)
                               AND account NOT IN (SELECT account_number FROM excl)), 0)
            """), {"d": d}).scalar()
            tot_amt = float(tot_amt_row) if tot_amt_row else None

            for r in out:
                tg   = float(r.get("total_gain_dollar") or 0)
                src  = r.get("source", "")
                acct = r.get("account_id") or r.get("account") or ""
                sym  = r.get("symbol", "")
                if consolidated:
                    # sum ytd/mtd across all accounts for this symbol
                    ytd_b = sum(v for (s2, _a, sy), v in ytd_map.items() if sy == sym)
                    mtd_b = sum(v for (s2, _a, sy), v in mtd_map.items() if sy == sym)
                else:
                    key = (src, str(acct), sym)
                    ytd_b = ytd_map.get(key)
                    mtd_b = mtd_map.get(key)
                r["ytd_gain_dollar"] = tg - ytd_b if ytd_b is not None else tg
                r["mtd_gain_dollar"] = tg - mtd_b if mtd_b is not None else tg
                if per_key:
                    if consolidated:
                        pb = sum(v for (_s, _a, sy), v in per_base.items() if sy == sym)
                        pe = tg if per_end_is_now else sum(v for (_s, _a, sy), v in per_end.items() if sy == sym)
                        has_b = any(sy == sym for (_s, _a, sy) in per_base)
                    else:
                        pb = per_base.get(key)
                        pe = tg if per_end_is_now else per_end.get(key)
                        has_b = pb is not None
                    pg = None if pe is None else (pe - pb if has_b else pe)
                    r["period_gain_dollar"] = pg
                    cbv = float(r.get("cost_basis") or 0)
                    r["period_gain_pct"] = (pg / cbv * 100) if (pg is not None and cbv) else None

                # Calculate % of TP (total portfolio target amount)
                mv = float(r.get("market_value") or 0)
                r["pct_of_tp"] = (mv / tot_amt * 100) if tot_amt and tot_amt > 0 else None

            # ─── Position-limit decoration ──────────────────────────────────
            # Resolve each symbol's lookup category (PS/ETF use asset_class)
            # and attach min/max/units + limit_status (BELOW_MIN/WITHIN/ABOVE_MAX/AT_FLOOR/NO_LIMIT).
            asset_class_ps = {}
            try:
                for row in s.execute(text("""
                    SELECT DISTINCT ON (ticker) ticker, asset_class
                    FROM hist_ps
                    WHERE asset_class IS NOT NULL AND asset_class <> ''
                      AND snapshot_date <= :d
                    ORDER BY ticker, snapshot_date DESC
                """), {"d": d}).fetchall():
                    asset_class_ps[row[0]] = row[1]
            except Exception:
                pass
            asset_class_etf = {}
            try:
                for row in s.execute(text("""
                    SELECT DISTINCT ON (symbol) symbol, asset_class
                    FROM hist_etf
                    WHERE asset_class IS NOT NULL AND asset_class <> ''
                      AND snapshot_date <= :d
                    ORDER BY symbol, snapshot_date DESC
                """), {"d": d}).fetchall():
                    asset_class_etf[row[0]] = row[1]
            except Exception:
                pass

            src_cat_map = {}
            try:
                for row in s.execute(text("""
                    SELECT source_code, position_category FROM ref_outlook_source
                """)).fetchall():
                    src_cat_map[row[0]] = row[1]
            except Exception:
                pass

            rule_map = {}
            try:
                for row in s.execute(text("""
                    SELECT category, min_dollar, max_dollar, units, maintain_min_position
                    FROM ref_asset_allocation
                """)).fetchall():
                    rule_map[row[0]] = {
                        "min_dollar": float(row[1]) if row[1] is not None else None,
                        "max_dollar": float(row[2]) if row[2] is not None else None,
                        "units":      float(row[3]) if row[3] is not None else None,
                        "maintain":   bool(row[4]),
                    }
            except Exception:
                pass

            # 2026-11-19: the sizing row is now chosen by asset class (etl/size_class.py) and stored in
            # drv_actionable.position_category, so read it from there; the old source rules below are the fallback.
            actionable_cat = {}
            try:
                for row in s.execute(text(
                        "SELECT tos_symbol, position_category FROM drv_actionable "
                        "WHERE as_of_date = :d AND position_category IS NOT NULL"), {"d": d}).fetchall():
                    actionable_cat[row[0]] = row[1]
            except Exception:
                pass

            for r in out:
                sym = r.get("symbol")
                win_src = r.get("winning_source")
                cat = None
                if actionable_cat.get(sym):
                    cat = actionable_cat[sym]
                elif win_src == "PS":
                    cat = asset_class_ps.get(sym) or src_cat_map.get(win_src)
                elif win_src == "ETF":
                    cat = asset_class_etf.get(sym) or src_cat_map.get(win_src)
                elif win_src == "ETFCHG":
                    # 1) explicit 'ETFCHG' row → 2) hist_etf.asset_class → 3) 'ETF' row → 4) source default
                    if "ETFCHG" in rule_map:
                        cat = "ETFCHG"
                    elif asset_class_etf.get(sym):
                        cat = asset_class_etf[sym]
                    elif "ETF" in rule_map:
                        cat = "ETF"
                    else:
                        cat = src_cat_map.get(win_src)
                elif win_src:
                    cat = src_cat_map.get(win_src)
                else:
                    # No actionable row — try asset_class lookups directly
                    cat = asset_class_ps.get(sym) or asset_class_etf.get(sym)

                rule = rule_map.get(cat) if cat else None
                r["applied_category"] = cat
                if rule:
                    r["limit_min"]   = rule["min_dollar"]
                    r["limit_max"]   = rule["max_dollar"]
                    r["limit_units"] = rule["units"]
                    r["limit_maintain_min"] = rule["maintain"]
                    mv = float(r.get("market_value") or 0)
                    if rule["min_dollar"] is not None and mv < rule["min_dollar"]:
                        r["limit_status"] = "BELOW_MIN"
                    elif rule["max_dollar"] is not None and mv > rule["max_dollar"]:
                        r["limit_status"] = "ABOVE_MAX"
                    elif (rule["min_dollar"] is not None and rule["maintain"]
                          and abs(mv - rule["min_dollar"]) < 1.0):
                        r["limit_status"] = "AT_FLOOR"
                    else:
                        r["limit_status"] = "WITHIN"
                else:
                    r["limit_min"] = None
                    r["limit_max"] = None
                    r["limit_units"] = None
                    r["limit_maintain_min"] = None
                    r["limit_status"] = "NO_LIMIT"

    return out


@router.get("/api/portfolio/activity")
def get_portfolio_activity(
    days: int = Query(180, ge=1, le=3650,
                      description="How far back to look (ignored if from/to set)"),
    from_date: Optional[str] = Query(None, alias="from"),
    to_date:   Optional[str] = Query(None, alias="to"),
    symbol:    Optional[str] = Query(None),
    account:   Optional[str] = Query(None,
                description="Substring match on account name/number"),
    source:    Optional[str] = Query(None, description="CS | F | (none = both)"),
    kind:      Optional[str] = Query(None,
                description="BUY | SELL | DIV | INT | CASH | OTHER (F only); "
                            "for CS we infer from the action text"),
    limit:     int = Query(500, ge=1, le=5000),
    offset:    int = Query(0, ge=0),
    with_positions: bool = Query(False, description="With symbol: also the share changes only the positions files show"),
):
    """Unified activity feed across hist_cst + hist_ft.

    Output is one row per transaction, normalized to a common shape:
      { source, account, symbol, trade_date, action_kind, action,
        quantity, price, amount, fees, description }

    Ordered by trade_date DESC. Use ?source=CS or ?source=F to restrict.
    """
    from datetime import datetime, timedelta

    src = (source or "").upper()
    src_cs = src in ("", "CS")
    src_f  = src in ("", "F")

    # Date window resolution
    today = datetime.now().date()
    fd = None
    td = None
    if from_date:
        try:
            fd = datetime.strptime(from_date, "%Y-%m-%d").date()
        except ValueError:
            raise HTTPException(400, "from must be YYYY-MM-DD")
    if to_date:
        try:
            td = datetime.strptime(to_date, "%Y-%m-%d").date()
        except ValueError:
            raise HTTPException(400, "to must be YYYY-MM-DD")
    if fd is None:
        fd = today - timedelta(days=days)
    if td is None:
        td = today

    params: dict = {"fd": fd, "td": td, "lim": limit, "off": offset}
    parts: list[str] = []

    # CS branch — derive kind from the short Schwab action text.
    cs_kind_expr = (
        "CASE UPPER(action) "
        "WHEN 'BUY'  THEN 'BUY'  "
        "WHEN 'SELL' THEN 'SELL' "
        "WHEN 'DIVIDEND' THEN 'DIV' "
        "WHEN 'INTEREST' THEN 'INT' "
        "WHEN 'REINVEST SHARES' THEN 'BUY' "
        "WHEN 'REINVEST DIVIDEND' THEN 'BUY' "
        "ELSE 'OTHER' END"
    )
    if src_cs:
        cs_sql = f"""
          SELECT 'CS' AS source,
                 account, account AS account_number, symbol, trade_date,
                 {cs_kind_expr} AS action_kind,
                 action,
                 quantity, price, amount, fees,
                 description
          FROM hist_cst
          WHERE trade_date BETWEEN :fd AND :td
        """
        if symbol:
            cs_sql += " AND UPPER(symbol) = :sym"; params["sym"] = symbol.upper()
        if account:
            cs_sql += " AND account ILIKE :acc"; params["acc"] = f"%{account}%"
        if kind:
            cs_sql += f" AND {cs_kind_expr} = :kind"; params["kind"] = kind.upper()
        parts.append(cs_sql)

    if src_f:
        f_sql = """
          SELECT 'F' AS source,
                 account, account_number, symbol, trade_date,
                 action_kind,
                 action,
                 quantity, price, amount, fees,
                 description
          FROM hist_ft
          WHERE trade_date BETWEEN :fd AND :td
        """
        if symbol:
            f_sql += " AND UPPER(symbol) = :sym"; params["sym"] = symbol.upper()
        if account:
            f_sql += " AND (account ILIKE :acc OR account_number ILIKE :acc)"
            params["acc"] = f"%{account}%"
        if kind:
            f_sql += " AND action_kind = :kind"; params["kind"] = kind.upper()
        parts.append(f_sql)

    if not parts:
        return []

    union = " UNION ALL ".join(f"({p})" for p in parts)
    sql = f"""
        SELECT * FROM ({union}) u
        ORDER BY trade_date DESC, source, symbol, account, account_number, action, quantity, price, amount
        LIMIT :lim OFFSET :off
    """
    with session_scope() as s:
        rows = s.execute(text(sql), params).mappings().all()
        short = dict(s.execute(text("SELECT account_number, short_name FROM ref_accounts")).all())
        rows = [dict(r, account_short=short.get(r["account_number"])) for r in rows]
        if with_positions is True and symbol:      # 2026-12-23: the trade files run behind the positions files
            from etl.position_gaps import done_rows, position_rows
            found = [dict(r, account_short=short.get(r["account_number"])) for r in position_rows(s, symbol.upper())]
            # a Done goes on top of its day: it is newer than anything the files show
            rows = sorted(done_rows(s, symbol.upper()) + rows + found, key=lambda r: r["trade_date"], reverse=True)
    return rows


@router.get("/api/portfolio/stock-pl")
def get_stock_pl(symbol: str = Query(...)):
    """2026-12-23: one stock's gain on past sales (first in, first out: drv_realized_gain) and what is still held
    (shares and cost basis from the latest positions files), per account. For the Done card's trade history."""
    from etl.position_gaps import holding
    sym = symbol.upper().strip()
    with session_scope() as s:
        short = dict(s.execute(text("SELECT account_number, short_name FROM ref_accounts")).all())
        sales = s.execute(text("SELECT account, sell_date, shares_sold, realized_gain FROM drv_realized_gain "
                               "WHERE tos_symbol = :s"), {"s": sym}).mappings().all()
        held = holding(s, sym)
    return {"sales": [{"account_short": short.get(r["account"]), "d": r["sell_date"].isoformat(),
                       "shares": float(r["shares_sold"] or 0), "gain": float(r["realized_gain"] or 0)} for r in sales],
            "held": [dict(h, account_short=short.get(h["account_number"])) for h in held]}


@router.get("/api/portfolio/accounts")
def get_portfolio_accounts(
    has_realized: bool = Query(True,
        description="Only return accounts that have at least one realized-gain row"),
    has_dividends: bool = Query(False,
        description="Only return accounts that have at least one dividend-income row "
                     "(drv_dividend_income) — for the Dividends tab's filter dropdown. "
                     "Takes precedence over has_realized when both would otherwise apply, "
                     "since the two tables use the same account-value convention "
                     "(account_number for F, account for CS) but the has_realized=False "
                     "fallback below returns a friendly display label instead, which "
                     "wouldn't match either table's own account column."),
):
    """List distinct accounts for the Realized/Dividends tabs' filter dropdowns.

    When has_realized=True (default), returns only accounts with at least one
    sell event in drv_realized_gain — so the dropdown stays useful. When
    has_dividends=True, same idea against drv_dividend_income instead.
    """
    if has_dividends:
        sql = """
            SELECT DISTINCT account, source
            FROM drv_dividend_income
            WHERE account IS NOT NULL
            ORDER BY source, account
        """
    elif has_realized:
        sql = """
            SELECT DISTINCT account, source
            FROM drv_realized_gain
            WHERE account IS NOT NULL
            ORDER BY source, account
        """
    else:
        # Union of every account known anywhere
        sql = """
            SELECT DISTINCT account, source FROM (
              SELECT COALESCE(hf.account_name, hf.account_number)
                       || COALESCE(' (' || ra.short_name || ')', ' (' || hf.account_number || ')')
                                                      AS account,
                     'F'                              AS source
                FROM hist_f hf
                LEFT JOIN ref_accounts ra ON ra.account_number = hf.account_number
                WHERE COALESCE(ra.is_active, TRUE) = TRUE
              UNION  SELECT account, 'CS'    FROM hist_cs
                     WHERE account NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
              UNION  SELECT COALESCE(account, account_number) AS account, 'F'     FROM hist_ft
                     WHERE account_number NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
              UNION  SELECT account, 'CS'    FROM hist_cst
                     WHERE account NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
            ) u
            WHERE account IS NOT NULL
            ORDER BY source, account
        """
    with session_scope() as s:
        rows = s.execute(text(sql)).all()
        # Friendly label for dropdowns (2026-12-01): "Rollover IRA (F-A)" -- the broker's account name + the app's short name.
        # `account` stays the raw value the other endpoints filter on; callers that don't know `label` ignore it.
        short = {r[0]: r[1] for r in s.execute(text("SELECT account_number, short_name FROM ref_accounts")).all()}
        fname = {r[0]: r[1] for r in s.execute(text(
            "SELECT DISTINCT ON (account_number) account_number, account_name FROM hist_f "
            "WHERE account_name IS NOT NULL ORDER BY account_number, snapshot_date DESC")).all()}
    out = []
    for r in rows:
        acct, src = r[0], r[1]
        base = fname.get(acct) or str(acct).replace("_", " ")
        tag = short.get(acct)
        label = f"{base} ({tag})" if tag and tag != base else base
        out.append({"account": acct, "source": src, "label": label})
    return out


@router.get("/api/portfolio/realized")
def get_portfolio_realized(
    date: Optional[str] = Query(None,
        description="Anchor date for YTD/MTD comparison columns (default = today)"),
    symbol:  Optional[str] = Query(None),
    account: Optional[str] = Query(None,
        description="Substring match on account name (ILIKE %account%)"),
    source:  Optional[str] = Query(None),
    group_by: str = Query("symbol", description="symbol | account | none (= raw sells)"),
    from_date: Optional[str] = Query(None, alias="from",
        description="Filter result rows to sell_date >= this (YYYY-MM-DD)"),
    to_date: Optional[str]   = Query(None, alias="to",
        description="Filter result rows to sell_date <= this (YYYY-MM-DD)"),
):
    """Realized-gain rollup from drv_realized_gain (FIFO matched).

    Three response shapes depending on `group_by`:
      symbol  → one row per symbol with totals + YTD + MTD
      account → one row per account with totals + YTD + MTD
      none    → raw sell-event rows ordered by sell_date DESC
                (use this view to drill into per-sale detail + lots_consumed)

    Date filters:
      • date         — anchor for the YTD / MTD comparison columns
      • from / to    — restrict the underlying sell events. Used by the
                       MTD / YTD / Custom presets in the Realized tab.
    """
    from datetime import datetime

    d = _resolve_date(date)
    ytd_start = d.replace(month=1, day=1)
    mtd_start = d.replace(day=1)

    # Parse from / to YYYY-MM-DD
    fd = None
    td = None
    if from_date:
        try:
            fd = datetime.strptime(from_date, "%Y-%m-%d").date()
        except ValueError:
            raise HTTPException(400, "from must be YYYY-MM-DD")
    if to_date:
        try:
            td = datetime.strptime(to_date, "%Y-%m-%d").date()
        except ValueError:
            raise HTTPException(400, "to must be YYYY-MM-DD")

    where_extra = []
    params: dict = {"d": d, "ytd": ytd_start, "mtd": mtd_start}
    if symbol:
        where_extra.append("tos_symbol = :sym"); params["sym"] = symbol.upper()
    if account:
        where_extra.append("account ILIKE :acc"); params["acc"] = f"%{account}%"
    if source:
        where_extra.append("source = :src"); params["src"] = source.upper()
    if fd:
        where_extra.append("sell_date >= :fd"); params["fd"] = fd
    if td:
        where_extra.append("sell_date <= :td"); params["td"] = td
    wclause = (" AND " + " AND ".join(where_extra)) if where_extra else ""

    if group_by == "none":
        sql = f"""
            SELECT source, account, tos_symbol AS symbol, sell_date, shares_sold,
                   sell_proceeds, cost_basis, realized_gain, realized_gain_pct,
                   holding_days_avg, is_long_term, lots_consumed,
                   FALSE AS is_estimate
            FROM drv_realized_gain
            WHERE sell_date <= :d {wclause}
            ORDER BY sell_date DESC, tos_symbol
            LIMIT 1000
        """
        # Provisional partial-sale estimates (etl/mark_sales.py) — snapshot-diff
        # rows still pending the real CST/FT transaction. Same filters, applied
        # to their own columns (tos_symbol/account/source/snapshot_date). These
        # are dropped from drv_realized_gain_estimate automatically once the
        # real FIFO row lands (etl/derive_realized.py), so anything still here
        # is genuinely unconfirmed — flagged is_estimate:true for the UI.
        est_where = []
        if symbol:
            est_where.append("tos_symbol = :sym")
        if account:
            est_where.append("account ILIKE :acc")
        if source:
            est_where.append("source = :src")
        if fd:
            est_where.append("snapshot_date >= :fd")
        if td:
            est_where.append("snapshot_date <= :td")
        est_wclause = (" AND " + " AND ".join(est_where)) if est_where else ""
        est_sql = f"""
            SELECT source, account, tos_symbol AS symbol, snapshot_date AS sell_date,
                   shares_sold_est AS shares_sold, proceeds_est AS sell_proceeds,
                   cost_basis_est AS cost_basis, realized_gain_est AS realized_gain,
                   realized_gain_pct_est AS realized_gain_pct,
                   NULL::numeric AS holding_days_avg, NULL::boolean AS is_long_term,
                   NULL::jsonb AS lots_consumed, TRUE AS is_estimate
            FROM drv_realized_gain_estimate
            WHERE snapshot_date <= :d {est_wclause}
            ORDER BY snapshot_date DESC, tos_symbol
            LIMIT 1000
        """
        with session_scope() as s:
            rows = [dict(r) for r in s.execute(text(sql), params).mappings().all()]
            est_rows = [dict(r) for r in s.execute(text(est_sql), params).mappings().all()]
        return sorted(rows + est_rows, key=lambda r: (r["sell_date"] or d), reverse=True)

    key = "symbol" if group_by == "symbol" else "account"
    if key not in ("symbol", "account"):
        key = "symbol"
    # drv_realized_gain's symbol column is tos_symbol (renamed 2026-07-18, see
    # its own ix_drv_realized_gain_tos_sym/ux_drv_realized_gain_natural_key
    # comments) -- group_col is the real SQL column name, `key`/`bucket` stay
    # "symbol" as the JSON-facing name group_by="symbol" callers expect.
    group_col = "tos_symbol" if key == "symbol" else "account"
    sql = f"""
        SELECT {group_col} AS bucket,
               COUNT(*) AS n_sells,
               SUM(shares_sold)                                   AS total_shares,
               SUM(sell_proceeds)                                 AS total_proceeds,
               SUM(cost_basis)                                    AS total_cost,
               SUM(realized_gain)                                 AS total_realized,
               SUM(CASE WHEN sell_date >= :ytd
                        THEN realized_gain ELSE 0 END)            AS ytd_realized,
               SUM(CASE WHEN sell_date >= :mtd
                        THEN realized_gain ELSE 0 END)            AS mtd_realized,
               SUM(CASE WHEN is_long_term THEN realized_gain
                        ELSE 0 END)                               AS long_term_gain,
               SUM(CASE WHEN NOT is_long_term THEN realized_gain
                        ELSE 0 END)                               AS short_term_gain,
               MIN(sell_date)                                     AS first_sell,
               MAX(sell_date)                                     AS last_sell
        FROM drv_realized_gain
        WHERE sell_date <= :d {wclause}
        GROUP BY {group_col}
        ORDER BY total_realized DESC NULLS LAST
    """
    with session_scope() as s:
        rows = s.execute(text(sql), params).mappings().all()
    return [dict(r) for r in rows]


@router.get("/api/portfolio/dividends")
def get_portfolio_dividends(
    date: Optional[str] = Query(None,
        description="Anchor date for YTD/MTD comparison columns (default = today)"),
    symbol:  Optional[str] = Query(None),
    account: Optional[str] = Query(None,
        description="Substring match on account name (ILIKE %account%)"),
    source:  Optional[str] = Query(None),
    group_by: str = Query("symbol", description="symbol | account | none (= raw payments)"),
    from_date: Optional[str] = Query(None, alias="from",
        description="Filter result rows to pay_date >= this (YYYY-MM-DD)"),
    to_date: Optional[str]   = Query(None, alias="to",
        description="Filter result rows to pay_date <= this (YYYY-MM-DD)"),
):
    """Dividend-income rollup from drv_dividend_income (gross -- cash-received
    + reinvested/DRIP legs, see etl/derive_dividend_income.py for why both
    count). Same shape as /api/portfolio/realized (its sibling endpoint) on
    purpose, so the two screens/params behave identically:

    Three response shapes depending on `group_by`:
      symbol  → one row per symbol with totals + YTD + MTD
      account → one row per account with totals + YTD + MTD
      none    → raw dividend-payment rows ordered by pay_date DESC

    Date filters:
      • date         — anchor for the YTD / MTD comparison columns
      • from / to    — restrict the underlying payment rows
    """
    from datetime import datetime

    d = _resolve_date(date)
    ytd_start = d.replace(month=1, day=1)
    mtd_start = d.replace(day=1)

    fd = None
    td = None
    if from_date:
        try:
            fd = datetime.strptime(from_date, "%Y-%m-%d").date()
        except ValueError:
            raise HTTPException(400, "from must be YYYY-MM-DD")
    if to_date:
        try:
            td = datetime.strptime(to_date, "%Y-%m-%d").date()
        except ValueError:
            raise HTTPException(400, "to must be YYYY-MM-DD")

    where_extra = []
    params: dict = {"d": d, "ytd": ytd_start, "mtd": mtd_start}
    if symbol:
        where_extra.append("tos_symbol = :sym"); params["sym"] = symbol.upper()
    if account:
        where_extra.append("account ILIKE :acc"); params["acc"] = f"%{account}%"
    if source:
        where_extra.append("source = :src"); params["src"] = source.upper()
    if fd:
        where_extra.append("pay_date >= :fd"); params["fd"] = fd
    if td:
        where_extra.append("pay_date <= :td"); params["td"] = td
    wclause = (" AND " + " AND ".join(where_extra)) if where_extra else ""

    # Point-in-time cost basis per payment: what was actually HELD (per
    # hist_f/hist_cs -- append-only position snapshots, not just the
    # latest) on the closest available snapshot -- prefers on-or-before
    # that specific pay_date, falls back to the nearest snapshot within 30
    # days AFTER it (flagged cost_basis_is_approx) for a position that was
    # only just opened right around payment time and has no earlier
    # snapshot yet. 2026-09-05, replaces an earlier "sum every historical
    # BUY transaction" attempt: confirmed live that approach produces
    # nonsensical numbers for any actively-traded symbol -- GOOGL alone
    # showed $431k "invested" against a $34.85 dividend, because the
    # account trades it in small lots dozens of times a year; gross-summing
    # every buy (never netting the sells) compounds every round-trip into
    # one inflated total. A symbol/account's true "investment" varies
    # payment to payment as the position is traded, so this looks up the
    # REAL position size at each individual payment instead of one
    # lifetime aggregate. User: "numbers doesn't make sense. Check and
    # properly display the values" -- 2026-09-05.
    pit_cte = f"""
        WITH pit_raw AS (
            SELECT d.source, d.account, d.tos_symbol AS symbol, d.pay_date,
                   d.amount, d.is_reinvested,
                   pit_f.cost_basis_total AS f_cb, pit_f.is_approx AS f_approx,
                   pit_cs.cost_basis AS cs_cb, pit_cs.is_approx AS cs_approx
            FROM drv_dividend_income d
            LEFT JOIN LATERAL (
                SELECT hf.cost_basis_total, (hf.snapshot_date > d.pay_date) AS is_approx
                FROM hist_f hf
                WHERE d.source = 'F' AND hf.account_number = d.account AND hf.tos_symbol = d.tos_symbol
                  AND ABS(hf.snapshot_date - d.pay_date) <= 30
                ORDER BY (hf.snapshot_date > d.pay_date), ABS(hf.snapshot_date - d.pay_date)
                LIMIT 1
            ) pit_f ON d.source = 'F'
            LEFT JOIN LATERAL (
                SELECT hc.cost_basis, (hc.snapshot_date > d.pay_date) AS is_approx
                FROM hist_cs hc
                WHERE d.source = 'CS' AND hc.account = d.account AND hc.tos_symbol = d.tos_symbol
                  AND ABS(hc.snapshot_date - d.pay_date) <= 30
                ORDER BY (hc.snapshot_date > d.pay_date), ABS(hc.snapshot_date - d.pay_date)
                LIMIT 1
            ) pit_cs ON d.source = 'CS'
            WHERE d.pay_date <= :d {wclause}
        ),
        pit AS (
            SELECT source, account, symbol, pay_date, amount, is_reinvested,
                   COALESCE(f_cb, cs_cb) AS cost_basis_at_payment,
                   COALESCE(f_approx, cs_approx, FALSE) AS cost_basis_is_approx
            FROM pit_raw
        )
    """

    if group_by == "none":
        sql = f"{pit_cte} SELECT * FROM pit ORDER BY pay_date DESC, symbol LIMIT 1000"
        with session_scope() as s:
            rows = [dict(r) for r in s.execute(text(sql), params).mappings().all()]
        for r in rows:
            cb = r.get("cost_basis_at_payment")
            r["yield_on_cost_pct"] = (float(r["amount"]) / float(cb) * 100.0) if cb else None
        return rows

    key = "symbol" if group_by == "symbol" else "account"
    if key not in ("symbol", "account"):
        key = "symbol"
    group_col = "symbol" if key == "symbol" else "account"
    sql = f"""
        {pit_cte},
        agg AS (
            SELECT {group_col} AS bucket,
                   COUNT(*)                                            AS n_payments,
                   SUM(amount)                                         AS total_amount,
                   SUM(CASE WHEN NOT is_reinvested THEN amount
                            ELSE 0 END)                                 AS cash_amount,
                   SUM(CASE WHEN is_reinvested THEN amount
                            ELSE 0 END)                                 AS reinvested_amount,
                   SUM(CASE WHEN pay_date >= :ytd
                            THEN amount ELSE 0 END)                     AS ytd_amount,
                   SUM(CASE WHEN pay_date >= :mtd
                            THEN amount ELSE 0 END)                     AS mtd_amount,
                   MIN(pay_date)                                        AS first_payment,
                   MAX(pay_date)                                        AS last_payment,
                   -- Average of each individual payment's OWN yield
                   -- (amount ÷ what was actually held right then), not
                   -- total ÷ one snapshot -- correct for a position whose
                   -- size varies payment to payment (see this block's own
                   -- comment above).
                   AVG(CASE WHEN cost_basis_at_payment > 0
                            THEN amount / cost_basis_at_payment * 100.0 END) AS avg_yield_pct
            FROM pit
            GROUP BY {group_col}
        ),
        last_by_pair AS (
            -- One row per (account, symbol) -- that PAIR's own point-in-time
            -- cost basis as of ITS most recent payment. A symbol grouping
            -- can span several accounts (and an account grouping several
            -- symbols); computing "last payment" straight off the bucket
            -- column alone (a single DISTINCT ON) would silently keep only
            -- whichever ONE pair happened to pay most recently and drop
            -- every other contributing account/symbol entirely -- confirmed
            -- live this undercounts a symbol like GOOGL that pays in more
            -- than one account. Summing each pair's own latest snapshot
            -- (below) is the fix.
            SELECT DISTINCT ON (account, symbol) account, symbol,
                   cost_basis_at_payment, cost_basis_is_approx
            FROM pit
            ORDER BY account, symbol, pay_date DESC
        ),
        last_cb AS (
            -- Position size as of each contributing pair's own most recent
            -- payment, summed onto this bucket -- a concrete, understandable
            -- "what you had invested last time this paid" figure for the
            -- Investment column, not a lifetime sum.
            SELECT {group_col} AS bucket,
                   SUM(cost_basis_at_payment) AS investment,
                   BOOL_OR(cost_basis_is_approx) AS investment_is_approx
            FROM last_by_pair
            GROUP BY {group_col}
        )
        SELECT agg.*, last_cb.investment, last_cb.investment_is_approx
        FROM agg JOIN last_cb ON agg.bucket = last_cb.bucket
        ORDER BY agg.total_amount DESC NULLS LAST
    """
    with session_scope() as s:
        rows = [dict(r) for r in s.execute(text(sql), params).mappings().all()]
    for r in rows:
        inv = r.pop("investment", None)
        is_approx = r.pop("investment_is_approx", False)
        r["cost_basis"] = float(inv) if inv else None
        r["investment_basis"] = ("point_in_time_approx" if is_approx else "point_in_time") if inv else None
        avg_y = r.pop("avg_yield_pct", None)
        r["yield_on_cost_pct"] = float(avg_y) if avg_y is not None else None

    if key == "account":
        # An account persists (never "closes" the way an individual symbol
        # position can), so its CURRENT total cost basis is a coherent,
        # single point-in-time figure -- unlike summing each contributing
        # symbol's own last-payment snapshot (what the SQL above computes,
        # correct for symbol grouping), which adds together snapshots from
        # DIFFERENT calendar dates per symbol and can badly overstate the
        # account's real size once capital has rotated between symbols --
        # confirmed live: summed to $577k for an account whose real current
        # total was $242k. Overrides `cost_basis`/`investment_basis` for
        # this grouping only; `yield_on_cost_pct` (an average of RATES, not
        # summed dollars) doesn't have this problem and is kept as-is.
        try:
            portfolio_rows = get_portfolio(date=date, consolidated=False, account=None, source=None, latest_prices=False)
        except Exception:
            portfolio_rows = []
        cost_by_account: dict = {}
        for pr in portfolio_rows:
            if source and (pr.get("source") or "").upper() != source.upper():
                continue
            acct_id = pr.get("account_id")
            if not acct_id:
                continue
            cost_by_account[acct_id] = cost_by_account.get(acct_id, 0.0) + float(pr.get("cost_basis") or 0)
        for r in rows:
            cb = cost_by_account.get(r["bucket"])
            r["cost_basis"] = cb
            r["investment_basis"] = "current_account_total" if cb else None

    return rows


@router.get("/api/portfolio/lifetime")
def get_portfolio_lifetime(
    symbol:  Optional[str] = Query(None),
    account: Optional[str] = Query(None, description="Substring match on account (same as Realized)"),
    source:  Optional[str] = Query(None),
    from_date: Optional[str] = Query(None, alias="from"),
    to_date:   Optional[str] = Query(None, alias="to"),
):
    """Lifetime profit/loss per stock = realized (FIFO sells) + unrealized (still held)
    + dividends. 2026-12-01, user-directed ("Lifetime P/L" tab on the Portfolio screen).

    Realized and dividends honor from/to exactly. Unrealized is a today-only number
    (no price history per day is stored), so it is counted only when the period is
    All time (no from/to); otherwise `unrealized_included` is false and each stock's
    unrealized is null. "Bought" = cost of what was sold (FIFO) + cost of what is
    still held; "Sold for" = sale proceeds; "Held now" = current market value.
    Display only; reads drv_realized_gain, drv_dividend_income and the positions.
    """
    from datetime import datetime, date as _date

    def _d(v, name):
        if not v:
            return None
        try:
            return datetime.strptime(v, "%Y-%m-%d").date()
        except ValueError:
            raise HTTPException(400, f"{name} must be YYYY-MM-DD")

    fd, td = _d(from_date, "from"), _d(to_date, "to")
    include_unr = fd is None and td is None
    sym = symbol.upper() if symbol else None

    def _where(dcol, sym_col):
        w, pr = [], {}
        if sym:
            w.append(f"{sym_col} = :sym"); pr["sym"] = sym
        if account:
            w.append("account ILIKE :acc"); pr["acc"] = f"%{account}%"
        if source:
            w.append("source = :src"); pr["src"] = source.upper()
        if fd:
            w.append(f"{dcol} >= :fd"); pr["fd"] = fd
        if td:
            w.append(f"{dcol} <= :td"); pr["td"] = td
        return (" WHERE " + " AND ".join(w)) if w else "", pr

    rw, rp = _where("sell_date", "tos_symbol")
    dw, dp = _where("pay_date", "tos_symbol")
    with session_scope() as sx:
        real = [dict(r) for r in sx.execute(text(
            "SELECT tos_symbol AS symbol, account, sell_date AS d, sell_proceeds AS proceeds, "
            "cost_basis AS cost, realized_gain AS gain FROM drv_realized_gain" + rw), rp).mappings().all()]
        divs = [dict(r) for r in sx.execute(text(
            "SELECT tos_symbol AS symbol, account, pay_date AS d, amount FROM drv_dividend_income" + dw), dp).mappings().all()]

    stocks: dict = {}

    def _st(sy):
        return stocks.setdefault(sy, {"symbol": sy, "bought": 0.0, "sold": 0.0, "held": 0.0, "held_cost": 0.0,
                                      "realized": 0.0, "unrealized": 0.0, "dividends": 0.0,
                                      "unmatched_sold": 0.0, "first_date": None, "accounts": {}})

    def _ac(st, a):
        return st["accounts"].setdefault(a or "?", {"account": a or "?", "realized": 0.0, "unrealized": 0.0, "dividends": 0.0})

    series: dict = {}
    import re as _re
    _mm = _re.compile(r"^[A-Z]{3,4}XX\*{0,2}$")   # money-market sweep funds (SPAXX, SWVXX...) are cash, not stocks
    real = [r for r in real if not _mm.match(r["symbol"] or "")]
    divs = [r for r in divs if not _mm.match(r["symbol"] or "")]
    for r in real:
        st = _st(r["symbol"]); a = _ac(st, r["account"])
        if float(r["cost"] or 0) <= 0 and float(r["proceeds"] or 0) > 0:
            # a sale with no purchase on record (bought before the files start): its "gain" would be the whole
            # sale amount, which is wrong, so it is left out of the P/L and reported separately.
            st["unmatched_sold"] += float(r["proceeds"] or 0)
            continue
        g = float(r["gain"] or 0)
        st["realized"] += g; a["realized"] += g
        st["sold"] += float(r["proceeds"] or 0); st["bought"] += float(r["cost"] or 0)
        if r["d"] and (st["first_date"] is None or r["d"] < st["first_date"]):
            st["first_date"] = r["d"]
        series.setdefault(r["d"], {"realized": 0.0, "dividends": 0.0})["realized"] += g
    for r in divs:
        st = _st(r["symbol"]); a = _ac(st, r["account"])
        v = float(r["amount"] or 0)
        st["dividends"] += v; a["dividends"] += v
        if r["d"] and (st["first_date"] is None or r["d"] < st["first_date"]):
            st["first_date"] = r["d"]
        series.setdefault(r["d"], {"realized": 0.0, "dividends": 0.0})["dividends"] += v

    # Held positions (latest prices); unrealized = market value - cost basis.
    held_syms = set()
    try:
        pos = get_portfolio(date=None, consolidated=False, account=None, source=source, latest_prices=True)
    except Exception:
        pos = []
    acc_l = (account or "").lower()
    for p in pos:
        if p.get("is_cash") or p.get("symbol") in (None, "CASH"):
            continue
        if sym and p["symbol"] != sym:
            continue
        if acc_l and acc_l not in str(p.get("account_id") or "").lower() and acc_l not in str(p.get("account") or "").lower():
            continue
        mv, cb = float(p.get("market_value") or 0), float(p.get("cost_basis") or 0)
        if mv <= 0 and cb <= 0:
            continue
        held_syms.add(p["symbol"])
        st = _st(p["symbol"]); a = _ac(st, p.get("account_id"))
        st["held"] += mv; st["held_cost"] += cb; st["bought"] += cb
        if include_unr:
            st["unrealized"] += mv - cb; a["unrealized"] += mv - cb

    out = []
    for sy, st in stocks.items():
        st["held_now"] = st.pop("held")
        st["status"] = "Held" if sy in held_syms else "Sold out"
        st["unrealized"] = st["unrealized"] if include_unr else None
        st["total"] = st["realized"] + (st["unrealized"] or 0.0) + st["dividends"]
        st["return_pct"] = (st["total"] / st["bought"] * 100.0) if st["bought"] > 0 else None
        st["unmatched_sold"] = st["unmatched_sold"] or None
        st["first_date"] = st["first_date"].isoformat() if st["first_date"] else None
        st["accounts"] = sorted(st["accounts"].values(), key=lambda x: x["account"])
        out.append(st)
    out = [r for r in out if r["bought"] > 0 or r["held_now"] > 0 or r["dividends"] or r["unmatched_sold"]]
    out.sort(key=lambda r: r["total"], reverse=True)

    ser = [{"date": d.isoformat(), "realized": v["realized"], "dividends": v["dividends"]}
           for d, v in sorted(series.items()) if d]
    return {"stocks": out, "series": ser, "unrealized_included": include_unr,
            "unrealized_now": sum((r["unrealized"] or 0.0) for r in out) if include_unr else None,
            "history_start": min((r["first_date"] for r in out if r["first_date"]), default=None)}


@router.get("/api/portfolio/groups")
def get_portfolio_groups():
    """Account grouping (ref_accounts.group_name) for the Portfolio screen's
    Group filter — which accounts (by short_name/tag) belong to each group,
    each group's display description (group_desc), and which group loads by
    default (ref_settings.default_portfolio_group).
    """
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT group_name, group_desc, short_name
            FROM ref_accounts
            WHERE group_name IS NOT NULL AND short_name IS NOT NULL AND is_active = TRUE
            ORDER BY group_name, short_name
        """)).mappings().all()
        default = s.execute(text(
            "SELECT setting_value FROM ref_settings WHERE setting_name = 'default_portfolio_group'"
        )).scalar()
    groups: dict = {}
    descriptions: dict = {}
    for r in rows:
        groups.setdefault(r["group_name"], []).append(r["short_name"])
        if r["group_desc"]:
            descriptions[r["group_name"]] = r["group_desc"]
    return {"groups": groups, "descriptions": descriptions, "default": default}


@router.get("/api/portfolio/snapshot-status")
def get_portfolio_snapshot_status():
    """One row per account telling you how stale that account's last snapshot
    is. Used by the Portfolio screen to flag stale data ("CS Rollover_IRA
    hasn't been refreshed in 4 days — current value may be off")."""
    sql = """
        WITH cs AS (
          -- Grouped by ref_accounts.short_name, not raw hist_cs.account:
          -- a broker can rename an account's export label mid-history
          -- (e.g. Schwab's HSA_Brokerage ...311 -> HSA ...311, 2026-08-24)
          -- and hist_cs.account is never rewritten, so without this the
          -- retired label would show up as its own permanently-stale row
          -- forever even though the account itself is current.
          SELECT 'CS' AS source, COALESCE(ra.short_name, c.account) AS account,
                 MAX(c.snapshot_date) AS last_snapshot
          FROM hist_cs c
          LEFT JOIN ref_accounts ra ON ra.account_number = c.account
          WHERE COALESCE(ra.is_active, TRUE) = TRUE
          GROUP BY COALESCE(ra.short_name, c.account)
        ),
        f AS (
          SELECT 'F' AS source,
                 COALESCE(hist_f.account_name, hist_f.account_number)
                   || COALESCE(' (' || ra.short_name || ')', ' (' || hist_f.account_number || ')')
                                                        AS account,
                 MAX(snapshot_date) AS last_snapshot
          FROM hist_f
          LEFT JOIN ref_accounts ra ON ra.account_number = hist_f.account_number
          WHERE COALESCE(ra.is_active, TRUE) = TRUE
          GROUP BY hist_f.account_number, hist_f.account_name, ra.short_name
        )
        SELECT source, account, last_snapshot,
               (CURRENT_DATE - last_snapshot) AS days_stale
        FROM (SELECT * FROM cs UNION ALL SELECT * FROM f) u
        ORDER BY days_stale DESC, source, account
    """
    with session_scope() as s:
        rows = s.execute(text(sql)).mappings().all()
        # Per-tab "latest data" so the Portfolio screen can pick a sensible
        # default period for Activity (hist_cst) and Realized (drv_cs_realized_gain).
        # When today has no rows we want the UI to land on Custom + last
        # available date for that specific tab.
        meta = s.execute(text("""
            SELECT
              (SELECT MAX(trade_date) FROM hist_cst)             AS last_activity_date,
              (SELECT EXISTS(SELECT 1 FROM hist_cst
                              WHERE trade_date = CURRENT_DATE))  AS activity_today,
              (SELECT MAX(as_of_date) FROM drv_cs_realized_gain) AS last_realized_date,
              (SELECT EXISTS(SELECT 1 FROM drv_cs_realized_gain
                              WHERE as_of_date = CURRENT_DATE))  AS realized_today
        """)).mappings().first() or {}
    return {
        "rows": [dict(r) for r in rows],
        "last_activity_date": meta.get("last_activity_date").isoformat()
            if meta.get("last_activity_date") else None,
        "activity_today":     bool(meta.get("activity_today")),
        "last_realized_date": meta.get("last_realized_date").isoformat()
            if meta.get("last_realized_date") else None,
        "realized_today":     bool(meta.get("realized_today")),
    }


@router.get("/api/portfolio/trends")
def get_portfolio_trends(
    period:  str           = Query("mtd", description="mtd | ytd | 1y | 5y"),
    account: Optional[str] = Query(None),
    source:  Optional[str] = Query(None, description="CS | F | (none = both)"),
    group:   Optional[str] = Query(None, description="Group name (ref_accounts.group_name) — ignored if account is set"),
    accounts: Optional[str] = Query(None, description="Comma-separated account_number list "
                                     "(Dashboard's multi-select Accounts filter) -- takes "
                                     "precedence over group, ignored if account is set"),
    symbols: Optional[str] = Query(None, description="TASK_139: comma-separated tos_symbol list "
                                    "(Portfolio screen's Category filter) -- restricts every series "
                                    "to just those symbols' positions."),
):
    """Portfolio trend data for the Trends panel on the Positions tab.

    Returns time-series arrays suitable for Chart.js:
      - dates[]            -- one entry per snapshot date in window
      - account_value[]    -- Total (market value + cash) per date, matching
                               the "Total" figure in the Account Value card header
      - day_change[]       -- daily P&L per date (held positions only, excludes cash)
      - cumulative_pl[]    -- running sum of day_change
      - per_account[acct]  -- per-account Total (market value + cash) series for sparklines

    When `symbols` is set, cash contributes nothing (a cash balance doesn't
    belong to any sector/asset-class/style) and the cashflow-derived
    pre-tracking-window injection below is skipped entirely -- a deposit/
    withdrawal is an account-level event, not attributable to one category,
    so folding it into a category-filtered series would misstate it.

    Period maps to a start-date relative to today:
      mtd = 1st of current month, ytd = Jan 1, 1y = 365 days back, 5y = 5*365 back
    """
    from datetime import datetime as _dt, timedelta as _td
    today = _dt.now().date()
    # Cap the query's upper date bound at the derive anchor (D = MAX(export_date)
    # FROM hist_td), not literal calendar "today". Sources carry-forward to the
    # anchor at different times (e.g. Schwab may have an intraday snapshot for a
    # date Fidelity hasn't loaded yet) — including a date beyond the anchor lets
    # in a partial, single-source snapshot that reads as a bogus one-day plunge
    # in the chart. See docs/derive_date_logic.md.
    with session_scope() as s:
        anchor = s.execute(text("SELECT MAX(as_of_date) FROM v_available_dates")).scalar()
    end = min(today, anchor) if anchor else today
    if period == "ytd":
        start = today.replace(month=1, day=1)
    elif period == "1y":
        start = today - _td(days=365)
    elif period == "5y":
        start = today - _td(days=365 * 5)
    elif period == "30d":
        start = today - _td(days=30)
    elif period == "90d":
        start = today - _td(days=90)
    elif period == "180d":
        start = today - _td(days=180)
    elif period in _SHORT_PERIODS:
        start, end = _short_period_window(period, anchor or today)
    else:  # default mtd
        start = today.replace(day=1)

    src_u = (source or "").upper()
    inc_cs = src_u in ("", "CS")
    inc_f  = src_u in ("", "F")

    params: dict = {"start": start, "end": end}
    if account:
        params["acct"] = account

    # 2026-08-25: canonical key for the ?account= filter, resolved the same
    # way the CS series/catchup/cashflow output below is now keyed (short_
    # name when ref_accounts has one, else the raw/disambiguated label
    # unchanged) -- needed so filtering by one specific account still
    # matches its own series after the consolidation fix below (a broker
    # can rename a CS account's export label mid-history; see the
    # ytd_total_acct comment in get_portfolio_summary for the concrete
    # HSA_Brokerage -> HSA case). Does NOT change the SQL WHERE-clause
    # matching itself (cs_acct_clause/f_acct_clause below still filter on
    # the raw text the caller passed, unchanged) -- only the Python-side
    # comparisons against the now-consolidated acct_series/cf_schedule keys.
    account_key = None
    if account:
        with session_scope() as s0:
            account_key = s0.execute(text(
                "SELECT short_name FROM ref_accounts WHERE account_number = :a"
            ), {"a": account}).scalar() or account

    symbol_list = [x.strip() for x in symbols.split(",") if x.strip()] if symbols else None
    if symbol_list:
        params["symbols"] = symbol_list
    cs_sym_clause = " AND tos_symbol = ANY(:symbols)" if symbol_list else ""
    f_sym_clause  = " AND hist_f.tos_symbol = ANY(:symbols)" if symbol_list else ""

    # 2026-08-11 -- explicit accounts= list (Dashboard's multi-select
    # Accounts filter, state.catAccounts on the Today snapshot row) -- same
    # raw-account_number OR-match mechanism as the group filter below
    # (group_accts), just fed directly from the query param instead of
    # resolved from group_name. Takes precedence over group (a multi-select
    # pick is more specific than a named group), both deferred to a single
    # `account` if that's set. User: "apply the filter to four graphs" (the
    # Cumulative P&L widget was whole-portfolio/unfiltered until now).
    accounts_list = [a.strip() for a in accounts.split(",") if a.strip()] if accounts else []

    # Group filter (ref_accounts.group_name) — resolves to a list of raw
    # account identifiers (account_number, which for CS IS hist_cs.account
    # directly and for F is hist_f.account_number) and filters both sources
    # against that list. Ignored when a specific account is already selected
    # (account takes precedence, same as the client-side Group+Account
    # filter interaction on the Portfolio screen).
    group_accts: list = []
    if accounts_list and not account:
        group_accts = accounts_list
    elif group and not account:
        with session_scope() as s:
            group_accts = [r[0] for r in s.execute(text(
                "SELECT account_number FROM ref_accounts WHERE group_name = :g"
            ), {"g": group}).fetchall()]
        if not group_accts:
            return {"dates": [], "account_value": [], "day_change": [],
                    "cumulative_pl": [], "per_account": {}}
    if group_accts:
        params["group_accts"] = group_accts

    # F account labels are disambiguated with a " (F2)"/" (F3)" suffix (see
    # /api/portfolio) because account_name alone collides across Fidelity
    # accounts. The filter/grouping expression here must match that exact
    # string, otherwise selecting a disambiguated account from the dropdown
    # returns zero rows.
    f_acct_expr = (
        "COALESCE(hist_f.account_name, hist_f.account_number) "
        "|| COALESCE(' (' || ra.short_name || ')', ' (' || hist_f.account_number || ')')"
    )
    if account:
        cs_acct_clause = " AND account = :acct"
        f_acct_clause  = f" AND ({f_acct_expr}) = :acct"
    elif group_accts:
        cs_acct_clause = " AND account = ANY(:group_accts)"
        f_acct_clause  = " AND hist_f.account_number = ANY(:group_accts)"
    else:
        # No explicit account/group selected — apply the default account
        # exclusion (ref_accounts.is_active = FALSE, e.g. the 401k). An
        # explicit account or group pick (e.g. group A2, the 401k's own
        # isolated group) is a deliberate ask to view it and is left alone.
        cs_acct_clause = " AND account NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)"
        f_acct_clause  = " AND hist_f.account_number NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)"

    unions = []
    if inc_cs:
        # acct is COALESCE(ra.short_name, account), not raw account, so a
        # broker-renamed CS account label (e.g. Schwab's HSA_Brokerage
        # ...311 -> HSA ...311, 2026-08-24) still produces ONE continuous
        # per-account series instead of splitting into two at the rename
        # date -- see the ytd_total_acct comment in get_portfolio_summary
        # for the same root cause. cs_acct_clause/cs_sym_clause still filter
        # on raw hist_cs.account (unchanged) -- only the output key changes.
        unions.append(f"""
            SELECT hist_cs.snapshot_date AS d,
                   COALESCE(ra.short_name, hist_cs.account) AS acct,
                   SUM(CASE WHEN {CS_IS_NOT_CASH} THEN market_value ELSE 0 END)        AS mv,
                   SUM(CASE WHEN {CS_IS_CASH}     THEN market_value ELSE 0 END)        AS cash,
                   SUM(CASE WHEN {CS_IS_NOT_CASH} THEN COALESCE(day_chng_dollar,0) ELSE 0 END) AS dc
              FROM hist_cs
              LEFT JOIN ref_accounts ra ON ra.account_number = hist_cs.account
             WHERE hist_cs.snapshot_date BETWEEN :start AND :end {cs_acct_clause} {cs_sym_clause}
             GROUP BY hist_cs.snapshot_date, COALESCE(ra.short_name, hist_cs.account)
        """)
    if inc_f:
        unions.append(f"""
            SELECT snapshot_date AS d,
                   {f_acct_expr} AS acct,
                   SUM(CASE WHEN {F_IS_NOT_CASH} THEN current_value ELSE 0 END)    AS mv,
                   SUM(CASE WHEN {F_IS_CASH}     THEN current_value ELSE 0 END)    AS cash,
                   SUM(CASE WHEN {F_IS_NOT_CASH} THEN today_gl_dollar  ELSE 0 END) AS dc
              FROM hist_f
              LEFT JOIN ref_accounts ra ON ra.account_number = hist_f.account_number
             WHERE snapshot_date BETWEEN :start AND :end {f_acct_clause} {f_sym_clause}
             GROUP BY snapshot_date, hist_f.account_number, hist_f.account_name, ra.short_name
        """)
    if not unions:
        return {"dates": [], "account_value": [], "day_change": [],
                "cumulative_pl": [], "per_account": {}}

    sql = "SELECT d, acct, mv, cash, dc FROM (" + " UNION ALL ".join(unions) + \
          ") u ORDER BY d, acct"

    # Catch-up adjustment for day_change/cumulative_pl: day_chng_dollar/
    # today_gl_dollar only capture INCREMENTAL price movement while a
    # position is held. Two gaps that leaves:
    #   1. A position's gain/loss embedded BEFORE its first tracked date
    #      (e.g. bought before :start, or before we started tracking at
    #      all) is invisible — there's no "yesterday" to diff against.
    #   2. When a position is later sold and disappears from the snapshots,
    #      whatever unrealized gain/loss it was carrying vanishes from the
    #      running sum entirely — never "realized" in this calculation.
    # Fix: on each (account, symbol)'s FIRST tracked date within the window,
    # add catchup = (market_value - cost_basis) - day_chng_dollar_that_day.
    # Brokers already report day_chng_dollar = market_value - cost_basis on a
    # position's TRUE purchase date (confirmed empirically: no prior-day
    # baseline to diff against, so it shows the full gain-since-purchase as
    # "today's change") — for those, this formula correctly adds $0, since
    # day_chng already got it right. It's only nonzero when the position
    # PREDATES our tracking window (day_chng that day is a normal price
    # tick, not a purchase event) — exactly the gap that's otherwise
    # invisible. This makes the running sum telescope correctly to
    # market_value - cost_basis at ANY later date, without ever double-
    # counting a broker-reported purchase-day gain.
    catchup_unions = []
    if inc_cs:
        # Same short_name consolidation as the main CS union above -- the
        # "first tracked date" join below is keyed by RAW hist_cs.account
        # (fs.account = hist_cs.account, unchanged) so a renamed account's
        # catchup still anchors off its own actual first-tracked-date per
        # label; only the OUTPUT acct key is consolidated, so the catchup
        # dollar amount lands on the same continuous series as the main
        # union instead of a separate, permanently-orphaned one.
        catchup_unions.append(f"""
            SELECT hist_cs.snapshot_date AS d,
                   COALESCE(ra.short_name, hist_cs.account) AS acct,
                   SUM((COALESCE(hist_cs.market_value,0) - COALESCE(hist_cs.cost_basis,0))
                       - COALESCE(hist_cs.day_chng_dollar,0)) AS catchup
              FROM hist_cs
              LEFT JOIN ref_accounts ra ON ra.account_number = hist_cs.account
              JOIN (
                SELECT account, symbol, MIN(snapshot_date) AS first_date
                  FROM hist_cs
                 WHERE snapshot_date BETWEEN :start AND :end AND {CS_IS_NOT_CASH} {cs_acct_clause} {cs_sym_clause}
                 GROUP BY account, symbol
              ) fs ON fs.account = hist_cs.account AND fs.symbol = hist_cs.symbol
                  AND fs.first_date = hist_cs.snapshot_date
             GROUP BY hist_cs.snapshot_date, COALESCE(ra.short_name, hist_cs.account)
        """)
    if inc_f:
        catchup_unions.append(f"""
            SELECT hist_f.snapshot_date AS d, {f_acct_expr} AS acct,
                   SUM((COALESCE(hist_f.current_value,0) - COALESCE(hist_f.cost_basis_total,0))
                       - COALESCE(hist_f.today_gl_dollar,0)) AS catchup
              FROM hist_f
              LEFT JOIN ref_accounts ra ON ra.account_number = hist_f.account_number
              JOIN (
                SELECT hist_f.account_number, hist_f.symbol, MIN(hist_f.snapshot_date) AS first_date
                  FROM hist_f
                  LEFT JOIN ref_accounts ra ON ra.account_number = hist_f.account_number
                 WHERE hist_f.snapshot_date BETWEEN :start AND :end AND {F_IS_NOT_CASH} {f_acct_clause} {f_sym_clause}
                 GROUP BY hist_f.account_number, hist_f.symbol
              ) fs ON fs.account_number = hist_f.account_number AND fs.symbol = hist_f.symbol
                  AND fs.first_date = hist_f.snapshot_date
             GROUP BY hist_f.snapshot_date, hist_f.account_number, hist_f.account_name, ra.short_name
        """)

    with session_scope() as s:
        rows = s.execute(text(sql), params).all()
        catchup_rows = []
        if catchup_unions:
            catchup_sql = "SELECT d, acct, catchup FROM (" + " UNION ALL ".join(catchup_unions) + ") u"
            catchup_rows = s.execute(text(catchup_sql), params).all()
        # Skipped entirely when symbol_list is set -- see the docstring note:
        # a deposit/withdrawal is account-level, not attributable to one
        # category, so injecting it into a category-filtered series would
        # misstate it. No flows also means full_cashflow_coverage below is
        # False, so the simpler day_change-based cumulative_pl path is used.
        flows = None if symbol_list else load_flows(s)

    # Aggregate by date for the headline series, and build per-account series.
    # account_value/per_account represent Total (market value + cash), matching
    # the "Total" figure in the Account Value card header — not market value alone.
    from collections import defaultdict
    by_date: dict = defaultdict(lambda: {"mv": 0.0, "dc": 0.0, "catchup": 0.0})
    acct_dates: dict = defaultdict(set)
    acct_series: dict = defaultdict(dict)   # acct -> {date: total_value}
    for d, acct, mv, cash, dc in rows:
        total_value = float(mv or 0) + float(cash or 0)
        by_date[d]["mv"] += total_value
        by_date[d]["dc"] += float(dc or 0)
        acct_series[acct][d] = total_value
        acct_dates[acct].add(d)
    # Catchups are kept OUT of "dc" (real day-to-day price movement) and only
    # fold into cumulative_pl below — they represent value we're only now
    # gaining visibility into, not an actual single-day market move. Mixing
    # them into "dc" makes the Day Change bar chart show huge fake spikes on
    # whatever day an account/position first appears (e.g. a brand-new
    # account's entire lifetime unrealized gain reading as "today's change").
    for d, acct, catchup in catchup_rows:
        by_date[d]["catchup"] += float(catchup or 0)

    # 2026-10-19, user-directed: the plain broker day change covers only shares STILL HELD at the close. Fold in, per
    # snapshot date, the move on shares sold that day (sell price minus the prior snapshot's close) and dividends/interest
    # from the transaction files (CS: hist_cst, F: hist_ft); where those files do not cover the day yet, the provisional
    # estimate (drv_realized_gain_estimate, purged automatically once the real data lands). Same definitions as
    # /api/portfolio/summary's Today's gain. Dates that are not snapshot dates are ignored.
    _extra_sql = []
    _cs_acct = cs_acct_clause.replace(" account ", " cst.account ")
    _cs_sym = cs_sym_clause.replace("tos_symbol", "cst.tos_symbol")
    _f_acct = f_acct_clause
    _f_sym = f_sym_clause.replace("hist_f.tos_symbol", "ft.tos_symbol")
    if inc_cs:
        _extra_sql.append(f"""
            SELECT cst.trade_date AS d,
                   SUM((cst.price - pc.price) * ABS(COALESCE(cst.quantity, 0))) AS amt
              FROM hist_cst cst
              JOIN LATERAL (SELECT MAX(snapshot_date) AS pd FROM hist_cs
                             WHERE snapshot_date < cst.trade_date) p ON TRUE
              JOIN hist_cs pc ON pc.account = cst.account AND pc.tos_symbol = cst.tos_symbol
                             AND pc.snapshot_date = p.pd
             WHERE cst.trade_date BETWEEN :start AND :end
               AND UPPER(COALESCE(cst.action, '')) LIKE '%SELL%'
               AND cst.quantity IS NOT NULL AND cst.price IS NOT NULL {_cs_acct} {_cs_sym}
             GROUP BY cst.trade_date
            UNION ALL
            SELECT cst.trade_date, SUM(COALESCE(cst.amount, 0))
              FROM hist_cst cst
             WHERE cst.trade_date BETWEEN :start AND :end
               AND (UPPER(COALESCE(cst.action, '')) LIKE '%DIVIDEND%'
                    OR UPPER(COALESCE(cst.action, '')) LIKE '%INTEREST%'
                    OR UPPER(COALESCE(cst.action, '')) LIKE '%REINV%') {_cs_acct} {_cs_sym}
             GROUP BY cst.trade_date
            UNION ALL
            SELECT e.snapshot_date, SUM(COALESCE(e.sold_move_est, 0))
              FROM drv_realized_gain_estimate e
             WHERE e.source = 'CS' AND e.snapshot_date BETWEEN :start AND :end
               {_cs_acct.replace("cst.account", "e.account")} {_cs_sym.replace("cst.tos_symbol", "e.tos_symbol")}
             GROUP BY e.snapshot_date
        """)
    if inc_f:
        _ft_acct = _f_acct.replace("hist_f.account_number", "ft.account_number")
        if account:
            _ft_acct = " AND ft.account_number IN (SELECT account_number FROM hist_f h WHERE (COALESCE(h.account_name, h.account_number) || COALESCE(' (' || (SELECT short_name FROM ref_accounts r WHERE r.account_number = h.account_number) || ')', ' (' || h.account_number || ')')) = :acct)"
        _extra_sql.append(f"""
            SELECT ft.trade_date AS d,
                   SUM((ft.price - pf.lp) * ABS(COALESCE(ft.quantity, 0))) AS amt
              FROM hist_ft ft
              JOIN LATERAL (SELECT MAX(snapshot_date) AS pd FROM hist_f
                             WHERE snapshot_date < ft.trade_date) p ON TRUE
              JOIN (SELECT account_number, tos_symbol, snapshot_date, MAX(last_price) AS lp
                      FROM hist_f GROUP BY 1, 2, 3) pf
                ON pf.account_number = ft.account_number AND pf.tos_symbol = ft.tos_symbol
               AND pf.snapshot_date = p.pd
             WHERE ft.trade_date BETWEEN :start AND :end AND ft.action_kind = 'SELL'
               AND ft.price IS NOT NULL AND ft.quantity IS NOT NULL {_ft_acct} {_f_sym}
             GROUP BY ft.trade_date
            UNION ALL
            SELECT ft.trade_date, SUM(COALESCE(ft.amount, 0))
              FROM hist_ft ft
             WHERE ft.trade_date BETWEEN :start AND :end AND ft.action_kind = 'DIV'
               AND NOT (UPPER(COALESCE(ft.symbol, '')) LIKE 'SPAXX%'
                        OR UPPER(COALESCE(ft.description, '')) LIKE '%MONEY MARKET%') {_ft_acct} {_f_sym}
             GROUP BY ft.trade_date
            UNION ALL
            SELECT e.snapshot_date, SUM(COALESCE(e.sold_move_est, 0))
              FROM drv_realized_gain_estimate e
             WHERE e.source = 'F' AND e.snapshot_date BETWEEN :start AND :end
               {_ft_acct.replace("ft.account_number", "e.account")} {_f_sym.replace("ft.tos_symbol", "e.tos_symbol")}
             GROUP BY e.snapshot_date
        """)
    if _extra_sql:
        try:
            with session_scope() as s3:
                for d, amt in s3.execute(text("SELECT d, SUM(amt) FROM (" + " UNION ALL ".join(_extra_sql) + ") x GROUP BY d"), params).all():
                    if d in by_date and amt is not None:
                        by_date[d]["dc"] += float(amt)
        except Exception as _e:   # never let this enrichment break the trends endpoint
            logging.getLogger("api.portfolio").warning("trends sold-move/dividend enrichment skipped: %s", _e)

    # Extend account_value/per_account with deposit-derived starting points for dates BEFORE any real snapshot
    # exists (e.g. a deposit recorded months before our first tracked snapshot). Only for accounts whose deposit
    # history is complete (etl/cashflows.py); cumulative deposits are then the only knowledge of their value.
    cf_schedule: dict = defaultdict(list)   # acct -> [(date, cumulative_deposits), ...]
    if flows is not None:
        if account_key:
            wanted = [account_key]          # respect the ?account= filter, same as the main query
        elif group_accts:
            with session_scope() as s2:     # respect the ?group= / ?accounts= filter
                wanted = [r[0] for r in s2.execute(text(
                    "SELECT COALESCE(short_name, account_number) FROM ref_accounts "
                    "WHERE account_number = ANY(:accts)"), {"accts": group_accts}).all()]
        else:
            wanted = list(acct_series)      # unfiltered: accounts shown in this window
        done: set = set()
        for name in wanted:
            key = flows.labels.get(name, name)
            if key in done or not flows.covers(key):
                continue
            done.add(key)
            shown = next((a for a in acct_series if flows.labels.get(a, a) == key), name)
            first_real = flows.first_snapshot.get(key)
            running = 0.0
            for flow_date, amount in flows.rows(key):
                running += amount
                cf_schedule[shown].append((flow_date, running))
                if not (start <= flow_date <= end) or (first_real and flow_date >= first_real):
                    continue                 # only fills the pre-tracking gap, never alongside real data
                acct_series[shown][flow_date] = running
                by_date[flow_date]["mv"] += running
                acct_dates[shown].add(flow_date)

    # Carry forward an account's last value across a date where it has no snapshot but other accounts do (a missing
    # export day), so the headline total doesn't dip. Only fills GAPS (account has an earlier AND a later real value);
    # an account that ended or hasn't started yet is left alone. Day change is unaffected (no price move assumed).
    _all_dates = sorted(by_date.keys())
    # Last value just BEFORE the window (up to 14 days back) for accounts whose first row in-window is late, so a gap at
    # the very start of the window (e.g. MTD begins on a day one broker has no file) is also filled.
    _pre: dict = {}
    _carried: dict = {}
    if _all_dates:
        try:
            with session_scope() as _s4:
                for _pd, _pa, _pmv, _pcash, _pdc in _s4.execute(
                        text(sql), {**params, "start": _all_dates[0] - timedelta(days=14),
                                    "end": _all_dates[0] - timedelta(days=1)}).all():
                    if _pa in acct_series and (_pa not in _pre or _pd > _pre[_pa][0]):
                        _pre[_pa] = (_pd, float(_pmv or 0) + float(_pcash or 0))
        except Exception as _e:
            logging.getLogger("api.portfolio").warning("trends pre-window lookup skipped: %s", _e)
    for _acct, _dv in acct_series.items():
        if not _dv:
            continue
        _first, _last_d = min(_dv), max(_dv)
        _prev = None
        if _first > _all_dates[0] and _acct in _pre:
            _prev = _pre[_acct][1]
            _first = _all_dates[0] - timedelta(days=1)
        elif len(_dv) < 2:
            continue
        for _d in _all_dates:
            if _d in _dv:
                _prev = _dv[_d]
            elif _prev is not None and _first < _d < _last_d:
                by_date[_d]["mv"] += _prev
                _dv[_d] = _prev
                _carried.setdefault(_d.isoformat(), []).append(_acct)

    dates_sorted = sorted(by_date.keys())
    account_value = [round(by_date[d]["mv"], 2) for d in dates_sorted]
    day_change    = [round(by_date[d]["dc"], 2) for d in dates_sorted]

    # Cumulative P&L: normally the running sum of day_change (position-level
    # price ticks). But for a single selected account where we have COMPLETE
    # cashflow coverage (the earliest deposit record predates or matches the
    # series' first date — i.e. we know the account's entire deposit
    # history, not just a partial gap-filler), use the simpler and more
    # robust Total(date) - net_deposits(as of date) directly instead.
    # Day-by-day position tracking silently understates true P&L whenever
    # our snapshot exports skip a trading day (a gap Schwab/Fidelity's own
    # day-change field can't retroactively fill) — Total-delta needs only
    # two point values, so it's immune to that gap, and it's guaranteed
    # consistent with the lifetime Total Gain figure shown elsewhere.
    full_cashflow_coverage = (
        account_key and account_key in cf_schedule and dates_sorted
        and cf_schedule[account_key][0][0] <= dates_sorted[0]
    )
    if full_cashflow_coverage:
        schedule = cf_schedule[account_key]  # sorted by flow_date (query ORDER BY)
        cumulative_pl = []
        for d, av in zip(dates_sorted, account_value):
            deposits_as_of = 0.0
            for fd, cum_dep in schedule:
                if fd <= d:
                    deposits_as_of = cum_dep
                else:
                    break
            cumulative_pl.append(round(av - deposits_as_of, 2))
    else:
        cum = 0.0
        cumulative_pl = []
        for d in dates_sorted:
            cum += by_date[d]["dc"] + by_date[d]["catchup"]
            cumulative_pl.append(round(cum, 2))

    # For sparklines: align each account's series to dates_sorted, fill gaps
    # with the previous value (no snapshot that day → carry forward).
    per_account = {}
    for acct, dvals in acct_series.items():
        last = None
        arr = []
        for d in dates_sorted:
            if d in dvals:
                last = dvals[d]
            arr.append(round(last, 2) if last is not None else None)
        per_account[acct] = arr

    return {
        "period":        period,
        "start":         start.isoformat(),
        "end":           end.isoformat(),
        "dates":         [d.isoformat() for d in dates_sorted],
        "account_value": account_value,
        "day_change":    day_change,
        "cumulative_pl": cumulative_pl,
        "per_account":   per_account,
        "carried_forward": _carried,
    }


@router.get("/api/portfolio/summary")
def get_portfolio_summary(date: Optional[str] = Query(None),
                          latest_prices: bool = Query(False,
                              description="Overlay a live intraday delta from drv_quote on top of "
                                          "the last-loaded CS/F snapshot. Response carries "
                                          "pricing='live'|'eod' so callers can show which kind of "
                                          "Today figure they're looking at.")):
    """KPI strip: totals + per-account breakdown + YTD/MTD on the resolved date."""
    d = _resolve_date(date)
    ytd_start = d.replace(month=1, day=1)
    mtd_start = d.replace(day=1)

    with session_scope() as s:
        # Overall totals (MV includes all cash, gains/cost/legs exclude cash)
        row = s.execute(text(f"""
            WITH excl AS (SELECT account_number FROM ref_accounts WHERE is_active = FALSE),
            latest_cs AS (
                SELECT MAX(snapshot_date) AS d FROM hist_cs WHERE snapshot_date <= :d
            ),
            prev_cs_snap AS (
                SELECT MAX(snapshot_date) AS d FROM hist_cs
                 WHERE snapshot_date < (SELECT d FROM latest_cs)
            ),
            prev_close_cs AS (
                -- yesterday's close per (account, symbol)
                SELECT account, tos_symbol, price
                  FROM hist_cs
                 WHERE snapshot_date = (SELECT d FROM prev_cs_snap)
                   AND account NOT IN (SELECT account_number FROM excl)
            ),
            cs_sold_move AS (
                -- For each sell today: (sell_price - yesterday_close) * abs(qty)
                SELECT cst.account,
                       SUM((cst.price - pc.price) * ABS(COALESCE(cst.quantity, 0))) AS amt
                  FROM hist_cst cst
                  JOIN prev_close_cs pc
                    ON pc.account = cst.account AND pc.tos_symbol = cst.tos_symbol
                 WHERE cst.trade_date = (SELECT d FROM latest_cs)
                   AND UPPER(COALESCE(cst.action, '')) LIKE '%SELL%'
                   AND cst.quantity IS NOT NULL
                   AND cst.price    IS NOT NULL
                   AND cst.account NOT IN (SELECT account_number FROM excl)
                 GROUP BY cst.account
            ),
            cs_div_int AS (
                -- Dividends, interest, reinvested income today (settled in cash)
                SELECT account, SUM(COALESCE(amount, 0)) AS amt
                  FROM hist_cst
                 WHERE trade_date = (SELECT d FROM latest_cs)
                   AND (UPPER(COALESCE(action, '')) LIKE '%DIVIDEND%'
                        OR UPPER(COALESCE(action, '')) LIKE '%INTEREST%'
                        OR UPPER(COALESCE(action, '')) LIKE '%REINV%')
                   AND account NOT IN (SELECT account_number FROM excl)
                 GROUP BY account
            ),
            -- Provisional fallback (etl/mark_sales.py) for the gap before
            -- CST/FT loads — auto-purged once real transaction data covers
            -- the same account/symbol/date (etl/derive_realized.py), so
            -- this only ever contributes on days that genuinely have no
            -- real number yet. F gets sold-move/realized-today for the
            -- first time here (no real computation exists for it above).
            est_today AS (
                SELECT source,
                       SUM(COALESCE(sold_move_est, 0))     AS sold_move_est,
                       SUM(COALESCE(realized_gain_est, 0)) AS realized_est
                  FROM drv_realized_gain_estimate
                 WHERE snapshot_date = (SELECT d FROM latest_cs)
                 GROUP BY source
            ),
            u AS (
              SELECT CASE WHEN {F_IS_NOT_CASH} THEN current_value ELSE 0 END AS mv,
                     CASE WHEN {F_IS_NOT_CASH} THEN today_gl_dollar ELSE 0 END AS tg,
                     CASE WHEN {F_IS_NOT_CASH} THEN today_gl_dollar ELSE 0 END AS dc,
                     0::NUMERIC AS rt,
                     CASE WHEN {F_IS_NOT_CASH} THEN {F_TOTAL_GAIN_DOLLAR} ELSE 0 END AS sg,
                     CASE WHEN {F_IS_NOT_CASH} THEN cost_basis_total ELSE 0 END AS cb,
                     CASE WHEN {F_IS_NOT_CASH} THEN 1 ELSE 0 END AS leg_count,
                     CASE WHEN {F_IS_CASH} THEN current_value ELSE 0 END AS cash_mv
              FROM hist_f
              WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d)
                AND account_number NOT IN (SELECT account_number FROM excl)
              UNION ALL
              SELECT CASE WHEN {CS_IS_NOT_CASH_C} THEN c.market_value ELSE 0 END,
                     -- CS today_gain row contribution: just day_chng. Per-account intraday-on-sold + DIV/INT added below.
                     CASE WHEN {CS_IS_NOT_CASH_C}
                          THEN COALESCE(c.day_chng_dollar, 0) ELSE 0 END,
                     CASE WHEN {CS_IS_NOT_CASH_C}
                          THEN COALESCE(c.day_chng_dollar, 0) ELSE 0 END,
                     CASE WHEN {CS_IS_NOT_CASH_C}
                          THEN COALESCE(rg.realized_gain, 0) ELSE 0 END,
                     CASE WHEN {CS_IS_NOT_CASH_C} THEN c.gain_dollar ELSE 0 END,
                     CASE WHEN {CS_IS_NOT_CASH_C} THEN c.cost_basis ELSE 0 END,
                     CASE WHEN {CS_IS_NOT_CASH_C} THEN 1 ELSE 0 END,
                     CASE WHEN {CS_IS_CASH_C} THEN c.market_value ELSE 0 END
              FROM hist_cs c
              LEFT JOIN drv_cs_realized_gain rg
                   ON rg.account = c.account
                  AND rg.tos_symbol = c.tos_symbol
                  AND rg.as_of_date = (SELECT d FROM latest_cs)
              WHERE c.snapshot_date = (SELECT d FROM latest_cs)
                AND c.account NOT IN (SELECT account_number FROM excl)
            )
            SELECT COALESCE(SUM(mv),0) AS market_value,
                   -- Schwab-style Today's Gain:
                   --   per-position day_chng (held)
                   -- + intraday move on sold shares (sell_price - yesterday_close) * qty
                   -- + estimated intraday move on sold shares not yet in a real
                   --   transaction file (CS + F, provisional — see est_today)
                   -- + dividends/interest today (settled to cash)
                   COALESCE(SUM(tg),0)
                     + COALESCE((SELECT SUM(amt) FROM cs_sold_move), 0)
                     + COALESCE((SELECT SUM(sold_move_est) FROM est_today), 0)
                     + COALESCE((SELECT SUM(amt) FROM cs_div_int),   0)
                     AS today_gain_dollar,
                   COALESCE(SUM(dc),0) AS day_change_dollar,
                   -- Pull realized_today directly from drv_cs_realized_gain so
                   -- fully-sold-out positions (no hist_cs row today) are counted,
                   -- plus the provisional estimate (CS + F) for any account/
                   -- symbol/date gap the real number doesn't cover yet.
                   COALESCE((SELECT SUM(realized_gain) FROM drv_cs_realized_gain
                              WHERE as_of_date = (SELECT d FROM latest_cs)), 0)
                     + COALESCE((SELECT SUM(realized_est) FROM est_today), 0)
                       AS realized_today_dollar,
                   -- Estimate-only components, so callers can flag "includes
                   -- a provisional number" without re-deriving it themselves.
                   COALESCE((SELECT SUM(sold_move_est) FROM est_today), 0)
                       AS today_gain_estimate_dollar,
                   COALESCE((SELECT SUM(realized_est) FROM est_today), 0)
                       AS realized_today_estimate_dollar,
                   COALESCE(SUM(sg),0) AS total_gain_dollar,
                   COALESCE(SUM(cb),0) AS cost_basis,
                   COALESCE(SUM(leg_count),0)::INTEGER AS legs,
                   COALESCE(SUM(cash_mv),0) AS cash_value
            FROM u
        """), {"d": d}).mappings().first()

        # Per-account breakdown (exclude cash positions from totals, but include cash value separately)
        acct_rows = list(s.execute(text(f"""
            WITH excl AS (SELECT account_number FROM ref_accounts WHERE is_active = FALSE),
            latest_cs AS (
              SELECT MAX(snapshot_date) AS d FROM hist_cs WHERE snapshot_date <= :d
            ),
            prev_cs_snap AS (
              SELECT MAX(snapshot_date) AS d FROM hist_cs
               WHERE snapshot_date < (SELECT d FROM latest_cs)
            ),
            prev_close_cs AS (
              SELECT account, tos_symbol, price FROM hist_cs
               WHERE snapshot_date = (SELECT d FROM prev_cs_snap)
                 AND account NOT IN (SELECT account_number FROM excl)
            ),
            -- Provisional fallback (etl/mark_sales.py), same rule as the
            -- overall-totals query above: auto-purged once real transaction
            -- data covers the same account/symbol/date gap
            -- (etl/derive_realized.py). F gets a sold-move/realized-today
            -- number for the first time here (no real computation exists
            -- for it below).
            f_est_by_acct AS (
              SELECT account AS account_number,
                     SUM(COALESCE(sold_move_est, 0))     AS sold_move_est,
                     SUM(COALESCE(realized_gain_est, 0)) AS realized_est
                FROM drv_realized_gain_estimate
               WHERE source = 'F' AND snapshot_date = (SELECT d FROM latest_cs)
               GROUP BY account
            ),
            cs_est_by_acct AS (
              SELECT account,
                     SUM(COALESCE(sold_move_est, 0))     AS sold_move_est,
                     SUM(COALESCE(realized_gain_est, 0)) AS realized_est
                FROM drv_realized_gain_estimate
               WHERE source = 'CS' AND snapshot_date = (SELECT d FROM latest_cs)
               GROUP BY account
            ),
            f_accts AS (
              SELECT 'F' AS source,
                     COALESCE(hist_f.account_name, hist_f.account_number)
                       || COALESCE(' (' || ra.short_name || ')', ' (' || hist_f.account_number || ')')
                                                                          AS account,
                     ra.short_name AS account_tag,
                     SUM(CASE WHEN {F_IS_NOT_CASH} THEN current_value ELSE 0 END) AS market_value,
                     SUM(CASE WHEN {F_IS_NOT_CASH} THEN today_gl_dollar ELSE 0 END)
                       + COALESCE(MAX(fest.sold_move_est), 0) AS today_gain_dollar,
                     SUM(CASE WHEN {F_IS_NOT_CASH} THEN today_gl_dollar ELSE 0 END) AS day_change_dollar,
                     COALESCE(MAX(fest.realized_est), 0) AS realized_today_dollar,
                     SUM(CASE WHEN {F_IS_NOT_CASH} THEN {F_TOTAL_GAIN_DOLLAR} ELSE 0 END) AS total_gain_dollar,
                     SUM(CASE WHEN {F_IS_NOT_CASH} THEN cost_basis_total ELSE 0 END) AS cost_basis,
                     COUNT(DISTINCT CASE WHEN {F_IS_NOT_CASH} THEN symbol END) AS positions,
                     SUM(CASE WHEN {F_IS_CASH} THEN current_value ELSE 0 END) AS cash_value,
                     COALESCE(MAX(fest.sold_move_est), 0) AS today_gain_estimate_dollar,
                     COALESCE(MAX(fest.realized_est), 0)  AS realized_today_estimate_dollar,
                     0::NUMERIC AS sold_move_real_dollar,
                     0::NUMERIC AS div_int_dollar
              FROM hist_f
              LEFT JOIN ref_accounts ra ON ra.account_number = hist_f.account_number
              LEFT JOIN f_est_by_acct fest ON fest.account_number = hist_f.account_number
              WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d)
                AND COALESCE(ra.is_active, TRUE) = TRUE
              GROUP BY hist_f.account_number, hist_f.account_name, ra.short_name
            ),
            cs_sold_move AS (
              SELECT cst.account,
                     SUM((cst.price - pc.price) * ABS(COALESCE(cst.quantity, 0))) AS amt
                FROM hist_cst cst
                JOIN prev_close_cs pc
                  ON pc.account = cst.account AND pc.tos_symbol = cst.tos_symbol
               WHERE cst.trade_date = (SELECT d FROM latest_cs)
                 AND UPPER(COALESCE(cst.action, '')) LIKE '%SELL%'
                 AND cst.quantity IS NOT NULL
                 AND cst.price    IS NOT NULL
                 AND cst.account NOT IN (SELECT account_number FROM excl)
               GROUP BY cst.account
            ),
            cs_div_int AS (
              SELECT account, SUM(COALESCE(amount, 0)) AS amt
                FROM hist_cst
               WHERE trade_date = (SELECT d FROM latest_cs)
                 AND (UPPER(COALESCE(action, '')) LIKE '%DIVIDEND%'
                      OR UPPER(COALESCE(action, '')) LIKE '%INTEREST%'
                      OR UPPER(COALESCE(action, '')) LIKE '%REINV%')
                 AND account NOT IN (SELECT account_number FROM excl)
               GROUP BY account
            ),
            -- Realized P&L per account, directly from drv_cs_realized_gain.
            -- Strictly today's snapshot (no fall-back). Captures sold-out
            -- positions that no longer appear in hist_cs.
            cs_realized_by_acct AS (
              SELECT account, SUM(realized_gain) AS realized_today_dollar
                FROM drv_cs_realized_gain
               WHERE as_of_date = (SELECT d FROM latest_cs)
               GROUP BY account
            ),
            cs_accts AS (
              SELECT 'CS' AS source,
                     c.account,
                     ra.short_name AS account_tag,
                     SUM(CASE WHEN {CS_IS_NOT_CASH_C} THEN c.market_value ELSE 0 END) AS market_value,
                     -- Schwab-style Today's Gain per account (day_chng + sold-intraday
                     -- [real, then provisional fallback] + DIV/INT)
                     SUM(CASE WHEN {CS_IS_NOT_CASH_C}
                              THEN COALESCE(c.day_chng_dollar, 0) ELSE 0 END)
                       + COALESCE(MAX(sm.amt), 0)
                       + COALESCE(MAX(cest.sold_move_est), 0)
                       + COALESCE(MAX(di.amt), 0)
                       AS today_gain_dollar,
                     SUM(CASE WHEN {CS_IS_NOT_CASH_C}
                              THEN COALESCE(c.day_chng_dollar, 0) ELSE 0 END) AS day_change_dollar,
                     -- Direct from drv_cs_realized_gain via the per-account
                     -- pre-aggregate CTE so fully-sold-out positions are
                     -- counted (LEFT JOIN above only sees still-held rows),
                     -- plus the provisional estimate for any gap it doesn't
                     -- cover yet.
                     COALESCE(MAX(rt2.realized_today_dollar), 0)
                       + COALESCE(MAX(cest.realized_est), 0) AS realized_today_dollar,
                     SUM(CASE WHEN {CS_IS_NOT_CASH_C} THEN c.gain_dollar ELSE 0 END) AS total_gain_dollar,
                     SUM(CASE WHEN {CS_IS_NOT_CASH_C} THEN c.cost_basis ELSE 0 END) AS cost_basis,
                     COUNT(DISTINCT CASE WHEN {CS_IS_NOT_CASH_C} THEN c.symbol END) AS positions,
                     SUM(CASE WHEN {CS_IS_CASH_C} THEN c.market_value ELSE 0 END) AS cash_value,
                     COALESCE(MAX(cest.sold_move_est), 0) AS today_gain_estimate_dollar,
                     COALESCE(MAX(cest.realized_est), 0)  AS realized_today_estimate_dollar,
                     COALESCE(MAX(sm.amt), 0) AS sold_move_real_dollar,
                     COALESCE(MAX(di.amt), 0) AS div_int_dollar
              FROM hist_cs c
              LEFT JOIN ref_accounts ra ON ra.account_number = c.account
              LEFT JOIN drv_cs_realized_gain rg
                   ON rg.account = c.account
                  AND rg.tos_symbol = c.tos_symbol
                  AND rg.as_of_date = (SELECT d FROM latest_cs)
              LEFT JOIN cs_sold_move sm ON sm.account = c.account
              LEFT JOIN cs_div_int   di ON di.account = c.account
              LEFT JOIN cs_realized_by_acct rt2 ON rt2.account = c.account
              LEFT JOIN cs_est_by_acct cest ON cest.account = c.account
              WHERE c.snapshot_date = (SELECT d FROM latest_cs)
                AND COALESCE(ra.is_active, TRUE) = TRUE
              GROUP BY c.account, ra.short_name
            )
            SELECT * FROM f_accts
            UNION ALL
            SELECT * FROM cs_accts
            ORDER BY source, account
        """), {"d": d}).mappings().all())

        # YTD/MTD per-account baselines: Total (market value + cash), ALL rows
        # at the baseline snapshot — NOT a gain$ delta. Comparing Total(today)
        # to Total(baseline) captures the true change in account value,
        # including any trading activity in between, without needing FIFO
        # transaction matching (buys/sells net to zero in Total; only the
        # ending mark-to-market matters). See discussion 2026-07-18: the old
        # gain$-delta approach silently missed realized P&L from positions
        # fully turned over within the period (bought AND sold, never
        # appearing in either snapshot); FIFO realized-gain matching fixes
        # that but requires trusting hist_ft/hist_cst transaction-history
        # completeness, which has proven unreliable (found + fixed 3 separate
        # data-integrity bugs there this session) — Total-delta needs neither.
        # CAVEAT: this assumes no deposits/withdrawals during the period. A
        # deposit will read as a gain, a withdrawal as a loss. We have no
        # reliable way to detect external cash flows in the current data
        # (hist_ft/hist_cst don't distinguish deposits/transfers from trades
        # for this dataset), so it's left as a known limitation.
        ytd_total_acct = {}
        mtd_total_acct = {}
        ytd_base_date = {}      # date of each account's YTD/MTD starting file, so deposits after it can be removed
        mtd_base_date = {}
        # 2026-08-25: the dicts below (ytd/mtd_total_acct, ytd/mtd_base_date, manual_
        # baseline_only_labels) are
        # keyed by ref_accounts.short_name (COALESCE'd to the pre-existing
        # label when no short_name exists) rather than raw account text —
        # same canonical key as acct_rows' own "account_tag" column, used at
        # lookup time below. Raw hist_cs.account is NOT stable: a broker can
        # rename an account's export label mid-history (Schwab's
        # HSA_Brokerage ...311 -> HSA ...311, 2026-08-24) and hist_cs.account
        # is never rewritten, so a YTD/MTD baseline snapshot taken under the
        # old label would silently fail to match today's row under the new
        # label (confirmed: this was actively producing blank YTD/MTD for
        # the renamed HSA account before this fix). short_name is stable
        # across a rename since ref_accounts maps every label a broker has
        # ever used for that account to the same short_name (see
        # db/baseline.sql's HSA consolidation row).

        # Get YTD baseline (last snapshot before Jan 1)
        ytd_snap = s.execute(text(
            "SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date < :s"
        ), {"s": ytd_start}).scalar()
        if ytd_snap:
            ytd_rows = s.execute(text("""
                SELECT COALESCE(ra.short_name, hist_cs.account) AS account,
                       COALESCE(SUM(hist_cs.market_value),0) AS total_value
                FROM hist_cs
                LEFT JOIN ref_accounts ra ON ra.account_number = hist_cs.account
                WHERE hist_cs.snapshot_date = :s
                  AND COALESCE(ra.is_active, TRUE) = TRUE
                GROUP BY COALESCE(ra.short_name, hist_cs.account)
            """), {"s": ytd_snap}).mappings().all()
            for r in ytd_rows:
                ytd_total_acct[r["account"]] = float(r["total_value"] or 0)
                ytd_base_date[r["account"]] = ytd_snap

        # Get MTD baseline (last snapshot before 1st of this month)
        mtd_snap = s.execute(text(
            "SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date < :s"
        ), {"s": mtd_start}).scalar()
        if mtd_snap:
            mtd_rows = s.execute(text("""
                SELECT COALESCE(ra.short_name, hist_cs.account) AS account,
                       COALESCE(SUM(hist_cs.market_value),0) AS total_value
                FROM hist_cs
                LEFT JOIN ref_accounts ra ON ra.account_number = hist_cs.account
                WHERE hist_cs.snapshot_date = :s
                  AND COALESCE(ra.is_active, TRUE) = TRUE
                GROUP BY COALESCE(ra.short_name, hist_cs.account)
            """), {"s": mtd_snap}).mappings().all()
            for r in mtd_rows:
                mtd_total_acct[r["account"]] = float(r["total_value"] or 0)
                mtd_base_date[r["account"]] = mtd_snap

        # Fidelity per-account YTD/MTD baselines. Keyed into the SAME dicts as
        # CS above -- short_name when set (matches acct_rows' account_tag),
        # else the disambiguated "Name (F2)" label (F accounts haven't hit
        # the rename problem, but the fallback keeps behavior identical for
        # any F account without a ref_accounts row).
        ytd_snap_f = s.execute(text(
            "SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date < :s"
        ), {"s": ytd_start}).scalar()
        if ytd_snap_f:
            ytd_rows_f = s.execute(text("""
                SELECT COALESCE(ra.short_name,
                         COALESCE(hist_f.account_name, hist_f.account_number)
                           || COALESCE(' (' || ra.short_name || ')', ' (' || hist_f.account_number || ')')
                       ) AS account,
                       COALESCE(SUM(current_value),0) AS total_value
                FROM hist_f
                LEFT JOIN ref_accounts ra ON ra.account_number = hist_f.account_number
                WHERE snapshot_date = :s
                  AND COALESCE(ra.is_active, TRUE) = TRUE
                GROUP BY hist_f.account_number, hist_f.account_name, ra.short_name
            """), {"s": ytd_snap_f}).mappings().all()
            for r in ytd_rows_f:
                ytd_total_acct[r["account"]] = float(r["total_value"] or 0)
                ytd_base_date[r["account"]] = ytd_snap_f

        mtd_snap_f = s.execute(text(
            "SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date < :s"
        ), {"s": mtd_start}).scalar()
        if mtd_snap_f:
            mtd_rows_f = s.execute(text("""
                SELECT COALESCE(ra.short_name,
                         COALESCE(hist_f.account_name, hist_f.account_number)
                           || COALESCE(' (' || ra.short_name || ')', ' (' || hist_f.account_number || ')')
                       ) AS account,
                       COALESCE(SUM(current_value),0) AS total_value
                FROM hist_f
                LEFT JOIN ref_accounts ra ON ra.account_number = hist_f.account_number
                WHERE snapshot_date = :s
                  AND COALESCE(ra.is_active, TRUE) = TRUE
                GROUP BY hist_f.account_number, hist_f.account_name, ra.short_name
            """), {"s": mtd_snap_f}).mappings().all()
            for r in mtd_rows_f:
                mtd_total_acct[r["account"]] = float(r["total_value"] or 0)
                mtd_base_date[r["account"]] = mtd_snap_f

        # ── 2026-10-09, user-directed: "Today's change" = account VALUE change
        # (Stage 1) with a breakdown once that day's transactions are loaded
        # (Stage 2). The broker's day change only covers shares still held at
        # the close, so it misses the day's move on shares sold during the day
        # (and anything else that changed the account's value). Deposits and
        # withdrawals are removed (etl/cashflows.py); whatever the pieces below
        # still don't explain is reported as flow_diff_dollar. today_gain_dollar keeps its old
        # meaning (profit: held + sold-move + dividends) and is what the P&L
        # trend chart still uses.
        latest_cs_d = s.execute(text(
            "SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date <= :d"), {"d": d}).scalar()
        latest_f_d = s.execute(text(
            "SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d"), {"d": d}).scalar()
        prev_cs_d = s.execute(text(
            "SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date < :x"), {"x": latest_cs_d}).scalar() if latest_cs_d else None
        prev_f_d = s.execute(text(
            "SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date < :x"), {"x": latest_f_d}).scalar() if latest_f_d else None
        prev_total_acct = {}
        if prev_cs_d:
            for r_ in s.execute(text("""
                SELECT COALESCE(ra.short_name, c.account) AS k, COALESCE(SUM(c.market_value),0) AS tv
                  FROM hist_cs c LEFT JOIN ref_accounts ra ON ra.account_number = c.account
                 WHERE c.snapshot_date = :s AND COALESCE(ra.is_active, TRUE) = TRUE
                 GROUP BY COALESCE(ra.short_name, c.account)
            """), {"s": prev_cs_d}).mappings().all():
                prev_total_acct[r_["k"]] = float(r_["tv"] or 0)
        f_key_by_num = {}
        if latest_f_d:
            for r_ in s.execute(text("""
                SELECT DISTINCT f.account_number,
                       COALESCE(ra.short_name,
                         COALESCE(f.account_name, f.account_number)
                           || COALESCE(' (' || ra.short_name || ')', ' (' || f.account_number || ')')) AS k
                  FROM hist_f f LEFT JOIN ref_accounts ra ON ra.account_number = f.account_number
                 WHERE f.snapshot_date = :s
            """), {"s": latest_f_d}).mappings().all():
                f_key_by_num[r_["account_number"]] = r_["k"]
        if prev_f_d:
            for r_ in s.execute(text("""
                SELECT COALESCE(ra.short_name,
                         COALESCE(f.account_name, f.account_number)
                           || COALESCE(' (' || ra.short_name || ')', ' (' || f.account_number || ')')) AS k,
                       COALESCE(SUM(f.current_value),0) AS tv
                  FROM hist_f f LEFT JOIN ref_accounts ra ON ra.account_number = f.account_number
                 WHERE f.snapshot_date = :s AND COALESCE(ra.is_active, TRUE) = TRUE
                 GROUP BY f.account_number, f.account_name, ra.short_name
            """), {"s": prev_f_d}).mappings().all():
                prev_total_acct[r_["k"]] = float(r_["tv"] or 0)
        txn_thru_cs = s.execute(text("SELECT MAX(trade_date) FROM hist_cst")).scalar()
        txn_thru_f  = s.execute(text("SELECT MAX(trade_date) FROM hist_ft")).scalar()
        txn_loaded_cs = bool(txn_thru_cs and latest_cs_d and txn_thru_cs >= latest_cs_d)
        txn_loaded_f  = bool(txn_thru_f and latest_f_d and txn_thru_f >= latest_f_d)
        # Fidelity real sold-move + dividends from hist_ft (the CS equivalents
        # already exist above as cs_sold_move / cs_div_int). Only once the F
        # transaction file covers the snapshot date.
        f_real_sold, f_real_div = {}, {}
        if txn_loaded_f and prev_f_d:
            for r_ in s.execute(text("""
                SELECT ft.account_number,
                       SUM((ft.price - pf.lp) * ABS(COALESCE(ft.quantity, 0))) AS amt
                  FROM hist_ft ft
                  JOIN (SELECT account_number, tos_symbol, MAX(last_price) AS lp
                          FROM hist_f WHERE snapshot_date = :pd GROUP BY 1, 2) pf
                    ON pf.account_number = ft.account_number AND pf.tos_symbol = ft.tos_symbol
                 WHERE ft.trade_date = :ld AND ft.action_kind = 'SELL'
                   AND ft.price IS NOT NULL AND ft.quantity IS NOT NULL AND pf.lp IS NOT NULL
                 GROUP BY ft.account_number
            """), {"pd": prev_f_d, "ld": latest_f_d}).mappings().all():
                k_ = f_key_by_num.get(r_["account_number"])
                if k_: f_real_sold[k_] = float(r_["amt"] or 0)
        if txn_loaded_f:
            # Money-market (sweep fund, e.g. SPAXX) interest is booked in the
            # transaction file one day BEFORE the account's cash balance rises
            # (verified 9/30->10/1: -454.26 then +452.51 unexplained), so it is
            # counted on the next snapshot; ordinary dividends on their own day.
            for r_ in s.execute(text("""
                SELECT account_number, SUM(COALESCE(amount, 0)) AS amt
                  FROM hist_ft
                 WHERE action_kind = 'DIV'
                   AND ( (NOT (UPPER(COALESCE(symbol,'')) LIKE 'SPAXX%'
                               OR UPPER(COALESCE(description,'')) LIKE '%MONEY MARKET%')
                          AND trade_date = :ld)
                      OR ((UPPER(COALESCE(symbol,'')) LIKE 'SPAXX%'
                               OR UPPER(COALESCE(description,'')) LIKE '%MONEY MARKET%')
                          AND trade_date = :pd) )
                 GROUP BY account_number
            """), {"ld": latest_f_d, "pd": prev_f_d}).mappings().all():
                k_ = f_key_by_num.get(r_["account_number"])
                if k_: f_real_div[k_] = float(r_["amt"] or 0)

        # Manual baseline overrides (ref_account_baseline) — fallback ONLY
        # for accounts with no real snapshot before the period start (e.g. a
        # newly-tracked 401(k) with no Jan-1 position export). Never
        # overrides a real hist_f/hist_cs-derived baseline above.
        baseline_overrides = s.execute(text(
            "SELECT account_number, as_of_date, total_value FROM ref_account_baseline"
        )).mappings().all()
        # Labels whose ONLY YTD baseline is the manual override (no real
        # hist_f/hist_cs snapshot before ytd_start at all). For these, we have
        # zero verified visibility before the baseline date — Fidelity's own
        # cost_basis_total reflects the true account-lifetime cost basis
        # (years of contributions we've never seen), but showing a separate
        # "lifetime Total Gain" next to YTD would compare a number we can't
        # verify against one we can. Collapse Total Gain to equal YTD for
        # these accounts (see per-account loop below).
        manual_baseline_only_labels: set = set()
        for r in baseline_overrides:
            label_row = s.execute(text("""
                SELECT COALESCE(hist_f.account_name, hist_f.account_number)
                         || COALESCE(' (' || ra.short_name || ')', ' (' || hist_f.account_number || ')')
                                                                     AS label,
                       ra.short_name AS short_name
                FROM hist_f
                LEFT JOIN ref_accounts ra ON ra.account_number = hist_f.account_number
                WHERE hist_f.account_number = :an
                ORDER BY hist_f.snapshot_date DESC LIMIT 1
            """), {"an": r["account_number"]}).mappings().first()
            if not label_row or not label_row["label"]:
                continue
            key = label_row["short_name"] or label_row["label"]
            # YTD only — a manually-estimated baseline this stale (typically
            # a prior year-end value) isn't a meaningful MTD anchor even when
            # it technically predates the 1st of this month; using it there
            # would show a "MTD" figure actually spanning many months.
            if r["as_of_date"] < ytd_start and key not in ytd_total_acct:
                ytd_total_acct[key] = float(r["total_value"])
                ytd_base_date[key] = r["as_of_date"]
                manual_baseline_only_labels.add(key)

        # Deposits and withdrawals per account (transaction files + hand-saved
        # rows), removed from every value-based gain below. Where an account's
        # deposit history is complete, Total Gain (lifetime) = Total - net
        # deposits instead of the cost-basis figure. See docs/cashflow_logic.md.
        flows = load_flows(s)

        # NOTE: no separate global YTD/MTD baseline query here — the global
        # figure is summed from the per-account values below (each of which
        # already has correct per-account fallback for accounts with no
        # baseline snapshot, e.g. Boeing 401(k)). A naive global
        # Total(today)-Total(baseline) double-counts any account that wasn't
        # yet tracked at the baseline date as if its ENTIRE current value
        # were "gained" during the period — found this exact bug while
        # implementing (global YTD came out to $890k on a $1.47M portfolio).

        pos_count = s.execute(text(f"""
            WITH excl AS (SELECT account_number FROM ref_accounts WHERE is_active = FALSE),
            u AS (
              SELECT DISTINCT symbol FROM hist_f WHERE TRUE
                AND snapshot_date = (SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d)
                AND {F_IS_NOT_CASH}
                AND account_number NOT IN (SELECT account_number FROM excl)
              UNION
              SELECT DISTINCT symbol FROM hist_cs WHERE TRUE
                AND snapshot_date = (SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date <= :d)
                AND {CS_IS_NOT_CASH}
                AND account NOT IN (SELECT account_number FROM excl)
            ) SELECT COUNT(*) FROM u
        """), {"d": d}).scalar() or 0

        # ─── Position-limit counts: above_max / below_min / at_floor ───────
        # NOTE: this MUST be inside the session block; the prior version
        # used `s` after the with-block had closed, and the bare
        # try/except silently swallowed "session is closed" errors so the
        # counts always returned 0.
        cnt = None
        try:
            cnt = s.execute(text(f"""
          WITH excl AS (SELECT account_number FROM ref_accounts WHERE is_active = FALSE),
          pos AS (
            SELECT symbol, SUM(mv) AS mv FROM (
              SELECT symbol, COALESCE(current_value,0) AS mv FROM hist_f
                WHERE TRUE
                  AND snapshot_date = (SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d)
                  AND {F_IS_NOT_CASH}
                  AND account_number NOT IN (SELECT account_number FROM excl)
              UNION ALL
              SELECT symbol, COALESCE(market_value,0) FROM hist_cs
                WHERE TRUE
                  AND snapshot_date = (SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date <= :d)
                  AND {CS_IS_NOT_CASH}
                  AND account NOT IN (SELECT account_number FROM excl)
            ) u GROUP BY symbol
          ),
          ac_ps AS (
            SELECT DISTINCT ON (ticker) ticker AS symbol, asset_class FROM hist_ps
            WHERE asset_class IS NOT NULL AND asset_class <> '' AND snapshot_date <= :d
            ORDER BY ticker, snapshot_date DESC
          ),
          ac_etf AS (
            SELECT DISTINCT ON (symbol) symbol, asset_class FROM hist_etf
            WHERE asset_class IS NOT NULL AND asset_class <> '' AND snapshot_date <= :d
            ORDER BY symbol, snapshot_date DESC
          ),
          joined AS (
            SELECT p.symbol, p.mv,
                   COALESCE(ac_ps.asset_class, ac_etf.asset_class) AS category,
                   raa.min_dollar, raa.max_dollar, raa.maintain_min_position
            FROM pos p
            LEFT JOIN ac_ps ON ac_ps.symbol = p.symbol
            LEFT JOIN ac_etf  ON ac_etf.symbol  = p.symbol
            LEFT JOIN ref_asset_allocation raa
              ON raa.category = COALESCE(ac_ps.asset_class, ac_etf.asset_class)
          )
          SELECT
            COUNT(*) FILTER (WHERE max_dollar IS NOT NULL AND mv > max_dollar)              AS above_max,
            COUNT(*) FILTER (WHERE min_dollar IS NOT NULL AND mv < min_dollar)              AS below_min,
            COUNT(*) FILTER (WHERE min_dollar IS NOT NULL AND maintain_min_position
                                   AND abs(mv - min_dollar) < 1.0)                          AS at_floor
          FROM joined
            """), {"d": d}).mappings().first()
        except Exception:
            cnt = None

    # ── outside the session: assemble the response dict ────────────────────
    d2 = dict(row) if row else {}
    cb = float(d2.get("cost_basis") or 0)
    sg = float(d2.get("total_gain_dollar") or 0)
    mv = float(d2.get("market_value") or 0)
    tg = float(d2.get("today_gain_dollar") or 0)
    d2["total_gain_pct"]  = (sg / cb * 100) if cb else None
    d2["today_gain_pct"]  = (tg / (mv - tg) * 100) if (mv - tg) else None
    d2["accounts"]        = sum(1 for _ in acct_rows)
    d2["positions"]       = int(pos_count)
    d2["as_of_date"]      = d.isoformat()
    d2["above_max"] = int(cnt["above_max"] or 0) if cnt else 0
    d2["below_min"] = int(cnt["below_min"] or 0) if cnt else 0
    d2["at_floor"]  = int(cnt["at_floor"]  or 0) if cnt else 0
    d2["by_account"]       = []
    for r in acct_rows:
        mv = float(r["market_value"] or 0)
        tgd = float(r["today_gain_dollar"] or 0)
        _k0 = r["account_tag"] or r["account"]
        sold_real = float(r["sold_move_real_dollar"] or 0)
        div_int = float(r["div_int_dollar"] or 0)
        if r["source"] == "F":
            # Fidelity: add the real sold-move + dividends once hist_ft covers the day
            sold_real = f_real_sold.get(_k0, 0.0)
            div_int = f_real_div.get(_k0, 0.0)
            tgd += sold_real + div_int
        tgp_denom = mv - tgd
        sgd = float(r["total_gain_dollar"] or 0)
        cb = float(r["cost_basis"] or 0)
        # Total-delta (see comment above ytd_total_acct). Falls back to the
        # gain$ delta (sgd, vs. an implicit 0 baseline) when this account has
        # no snapshot before the baseline date — e.g. a newly-tracked account
        # like Boeing 401(k) here, where "Total(baseline)" doesn't exist yet
        # and defaulting to it would read as a 100% loss instead of no data.
        tot = float(r["market_value"] or 0) + float(r["cash_value"] or 0)
        # None (not a fallback to lifetime gain) when this account has no
        # snapshot before the baseline date — e.g. a newly-tracked account
        # like Boeing 401(k), which has exactly one snapshot ever and no
        # earlier data to compute a real period-over-period change from.
        # gain$/cost_basis for a account with ongoing contributions (401k
        # payroll deductions) isn't a real return anyway — showing it as
        # "YTD" was actively misleading, not just approximate.
        # Money added or withdrawn since the baseline is removed -- Total-delta
        # alone would count it as gain/loss.
        # Lookup key: account_tag (ref_accounts.short_name) when set, else
        # the raw/disambiguated account label — matches how every baseline
        # dict above is keyed, and stays correct across a broker-renamed CS
        # account label (see the ytd_total_acct comment above).
        key = r["account_tag"] or r["account"]
        latest_d = latest_f_d if r["source"] == "F" else latest_cs_d
        prev_d = prev_f_d if r["source"] == "F" else prev_cs_d
        ytd_gain = (tot - ytd_total_acct[key] - flows.between(key, ytd_base_date[key], latest_d)) \
            if key in ytd_total_acct else None
        mtd_gain = (tot - mtd_total_acct[key] - flows.between(key, mtd_base_date[key], latest_d)) \
            if key in mtd_total_acct else None

        # For accounts with NO real snapshot before ytd_start (only a manual
        # ref_account_baseline estimate), we have zero verified visibility
        # before that date. Fidelity's own cost_basis_total reflects the true
        # account-lifetime cost basis (years of contributions we've never
        # seen) — showing a separate "lifetime Total Gain" next to YTD would
        # compare a number we can't verify against one we can. Collapse
        # Total Gain to equal YTD for these accounts.
        if latest_d and flows.covers(key):
            display_gain = tot - flows.upto(key, latest_d)
        elif key in manual_baseline_only_labels:
            display_gain = ytd_gain
        else:
            display_gain = sgd

        dcd = float(r["day_change_dollar"] or 0)
        rtd = float(r["realized_today_dollar"] or 0)
        prev_tot_a = prev_total_acct.get(key)
        deposit = flows.between(key, prev_d, latest_d) if prev_tot_a is not None else 0.0
        vchg = (tot - prev_tot_a - deposit) if prev_tot_a is not None else None
        vbase = (prev_tot_a + max(deposit, 0.0)) if prev_tot_a is not None else None
        txn_ok = txn_loaded_f if r["source"] == "F" else txn_loaded_cs
        txn_thru = txn_thru_f if r["source"] == "F" else txn_thru_cs
        d2["by_account"].append({
            "source":              r["source"],
            "account":             r["account"],
            "account_tag":         r["account_tag"],
            "market_value":        mv,
            "today_gain_dollar":   tgd,
            "today_gain_pct":      (tgd / tgp_denom * 100) if tgp_denom else None,
            "day_change_dollar":   dcd,
            "realized_today_dollar": rtd,
            "total_gain_dollar":   display_gain,
            # gain$ / current cost basis — same simplified convention as the
            # global "Total Gain %" tile above (not a money-weighted return;
            # cost basis can shift within a period from buys/sells).
            "total_gain_pct":      (display_gain / cb * 100) if (cb and display_gain is not None) else None,
            "ytd_gain_dollar":     ytd_gain,
            "ytd_gain_pct":        (ytd_gain / cb * 100) if (cb and ytd_gain is not None) else None,
            "mtd_gain_dollar":     mtd_gain,
            "mtd_gain_pct":        (mtd_gain / cb * 100) if (cb and mtd_gain is not None) else None,
            "cost_basis":          cb,
            "cash_value":          float(r["cash_value"] or 0),
            "positions":           int(r["positions"] or 0),
            # Provisional portion of today_gain_dollar/realized_today_dollar
            # above (etl/mark_sales.py estimate — see drv_realized_gain_estimate).
            # Zero once the real CST/FT-derived number covers the gap.
            "today_gain_estimate_dollar":    float(r["today_gain_estimate_dollar"] or 0),
            "realized_today_estimate_dollar": float(r["realized_today_estimate_dollar"] or 0),
            # Today's CHANGE (account value change) + breakdown -- see the
            # 2026-10-09 comment where prev_total_acct is built.
            "prev_total_value":    prev_tot_a,
            "value_change_dollar": vchg,
            "value_change_pct":    (vchg / vbase * 100) if (vchg is not None and vbase) else None,
            "deposit_dollar":      deposit,     # money in(+)/out(-) left out of value_change_dollar
            "held_gain_dollar":    dcd,
            "sold_move_dollar":    sold_real + float(r["today_gain_estimate_dollar"] or 0),
            "div_int_dollar":      div_int,
            "flow_diff_dollar":    (vchg - tgd) if vchg is not None else None,
            "txn_loaded":          txn_ok,
            "txn_through":         txn_thru.isoformat() if txn_thru else None,
        })
    # Global Today's-change totals = sum of the per-account figures (accounts
    # with no previous snapshot are skipped, like YTD/MTD below). The global
    # today_gain_dollar from the first query lacks Fidelity's real
    # sold-move/dividends, so add them here to stay consistent.
    f_adj = sum((a["sold_move_dollar"] - a["today_gain_estimate_dollar"]) + a["div_int_dollar"]
                for a in d2["by_account"] if a["source"] == "F")
    if f_adj:
        d2["today_gain_dollar"] = float(d2.get("today_gain_dollar") or 0) + f_adj
        _den = float(d2.get("market_value") or 0) - d2["today_gain_dollar"]
        d2["today_gain_pct"] = (d2["today_gain_dollar"] / _den * 100) if _den else None
    _vc = [a for a in d2["by_account"] if a["value_change_dollar"] is not None]
    d2["value_change_dollar"] = sum(a["value_change_dollar"] for a in _vc) if _vc else None
    d2["prev_total_value"]    = sum(a["prev_total_value"] for a in _vc) if _vc else None
    d2["value_change_pct"]    = (d2["value_change_dollar"] / d2["prev_total_value"] * 100) \
        if (_vc and d2["prev_total_value"]) else None
    d2["held_gain_dollar"]    = sum(a["held_gain_dollar"] for a in _vc) if _vc else None
    d2["sold_move_dollar"]    = sum(a["sold_move_dollar"] for a in _vc) if _vc else None
    d2["div_int_dollar"]      = sum(a["div_int_dollar"] for a in _vc) if _vc else None
    d2["flow_diff_dollar"]    = sum(a["flow_diff_dollar"] for a in _vc) if _vc else None
    d2["deposit_dollar"]      = sum(a["deposit_dollar"] for a in _vc) if _vc else None
    d2["txn_loaded"]          = all(a["txn_loaded"] for a in d2["by_account"]) if d2["by_account"] else False
    _thr = sorted(a["txn_through"] for a in d2["by_account"] if a["txn_through"])
    d2["txn_through"]         = _thr[0] if _thr else None   # oldest source = the limiting one
    # Global YTD/MTD = sum of the per-account figures above (skipping accounts
    # with no baseline — None, not 0 — so a newly-tracked account doesn't
    # silently contribute nothing while also not being flagged as excluded).
    # NOT a separate Total(today)-Total(baseline) computed globally, which
    # would double-count any account not yet tracked at the baseline date as
    # if its entire current value were gained this period.
    d2["ytd_gain_dollar"] = sum(a["ytd_gain_dollar"] for a in d2["by_account"] if a["ytd_gain_dollar"] is not None)
    d2["mtd_gain_dollar"] = sum(a["mtd_gain_dollar"] for a in d2["by_account"] if a["mtd_gain_dollar"] is not None)
    # Global Total Gain = sum of the (possibly YTD-collapsed) per-account
    # figures above, for consistency with accounts like Boeing 401(k) where
    # the raw lifetime figure isn't something we can verify (see
    # manual_baseline_only_labels above). global_cb is recomputed from d2's
    # original value rather than reusing the loop-local `cb` (shadowed by the
    # per-account variable of the same name above).
    global_cb = float(d2.get("cost_basis") or 0)
    d2["total_gain_dollar"] = sum(a["total_gain_dollar"] for a in d2["by_account"])
    d2["total_gain_pct"] = (d2["total_gain_dollar"] / global_cb * 100) if global_cb else None

    # ── Live layer (2026-10-19 rewrite, user-directed) ─────────────────────
    # Positions come from the last CS/F snapshot; quotes (TOSL / Yahoo / TOSD)
    # can be NEWER. For every held row whose snapshot is older than its
    # symbol's latest quote date:  Today = qty x (live price - snapshot close).
    # That REPLACES the account's snapshot-day figure (kept below as
    # snapshot_today_gain_dollar so the chart can leave that day's bar alone
    # and add a separate provisional bar for the live day). The baseline is the
    # snapshot's own close (hist_cs.price / hist_f.last_price), not drv_quote's
    # previous date row. Sold-move and dividends for the live day are unknown
    # until the transaction files load, so they count as 0 here. Stops applying
    # per account as soon as that account's CS/F snapshot catches up.
    d2["pricing"] = "eod"
    d2["pricing_as_of"] = None
    d2["live_date"] = None
    _snaps = [x for x in (latest_cs_d, latest_f_d) if x]
    d2["snapshot_date"] = max(_snaps).isoformat() if _snaps else None
    d2["snapshot_today_gain_dollar"] = float(d2.get("today_gain_dollar") or 0)
    for a in d2["by_account"]:
        a["snapshot_today_gain_dollar"] = float(a["today_gain_dollar"] or 0)
    if latest_prices:
        with session_scope() as s2:
            held = s2.execute(text(f"""
                SELECT ra.short_name AS account_tag, c.tos_symbol AS symbol, c.qty,
                       COALESCE(c.market_value, 0) AS old_mv, c.price AS pc,
                       c.snapshot_date AS snap, c.cost_basis AS cost_total
                  FROM hist_cs c
                  LEFT JOIN ref_accounts ra ON ra.account_number = c.account
                 WHERE c.snapshot_date = :csd
                   AND {CS_IS_NOT_CASH_C}
                   AND COALESCE(ra.is_active, TRUE) = TRUE
                UNION ALL
                SELECT ra.short_name, tos_symbol, qty,
                       COALESCE(current_value, 0), last_price, snapshot_date, cost_basis_total
                  FROM hist_f
                  LEFT JOIN ref_accounts ra ON ra.account_number = hist_f.account_number
                 WHERE snapshot_date = :fsd
                   AND {F_IS_NOT_CASH}
                   AND COALESCE(ra.is_active, TRUE) = TRUE
            """), {"csd": latest_cs_d, "fsd": latest_f_d}).mappings().all()
            syms_held = list({h["symbol"] for h in held if h["symbol"] and h["qty"] is not None})
            live_by_tag: dict = {}
            live_dates, live_ts = [], []
            if syms_held:
                # Capped at the real anchor -- see api/routers/marketbar.py's
                # identical fix (a stray non-trading-day row can shadow it).
                latest_dq_date = s2.execute(text(
                    "SELECT MAX(as_of_date) FROM drv_quote "
                    "WHERE as_of_date <= (SELECT MAX(export_date) FROM hist_td)"
                )).scalar()
                if latest_dq_date and d >= latest_dq_date:
                    qmap = {r[0]: (float(r[1]), r[2], r[3]) for r in s2.execute(text("""
                        SELECT tos_symbol, last_price, export_date, derived_at FROM drv_quote
                         WHERE as_of_date = :qd AND tos_symbol = ANY(:syms)
                           AND last_price IS NOT NULL
                    """), {"qd": latest_dq_date, "syms": syms_held}).all()}
                    for h in held:
                        q = qmap.get(h["symbol"])
                        if not q or h["qty"] is None or h["pc"] is None or q[1] is None:
                            continue
                        if q[1] <= h["snap"]:
                            continue            # this row's snapshot is already as new as the quote
                        qty_f = float(h["qty"])
                        b = live_by_tag.setdefault(h["account_tag"], {"mv": 0.0, "gain": 0.0})
                        b["mv"]   += qty_f * q[0] - float(h["old_mv"] or 0)
                        b["gain"] += qty_f * (q[0] - float(h["pc"]))
                        live_dates.append(q[1])
                        if q[2]:
                            live_ts.append(q[2])
                    # 2026-12-15, user: trades marked Done that the positions file does not show yet (etl/done_overlay.py)
                    if live_dates:
                        try:
                            from api._recent_buys import current_session_day
                            from etl.done_overlay import compute as _done_compute
                            _sd, _hol = current_session_day(s2)
                            for _tag, _v in _done_compute(s2, _sd, _hol, held, qmap).items():
                                _b = live_by_tag.setdefault(_tag, {"mv": 0.0, "gain": 0.0})
                                _b["done"] = _v
                        except Exception as _e:        # never let the estimate break the real figures
                            logging.getLogger("dash").warning("done overlay skipped: %s", _e)
            if live_by_tag:
                d_today = d_day = d_mv = d_real = 0.0
                d_cash = d_done_real = d_done_cost = 0.0
                d_done_n = 0
                live_day = max(live_dates)
                for a in d2["by_account"]:
                    b = live_by_tag.get(a["account_tag"])
                    if not b:
                        snap = latest_f_d if a["source"] == "F" else latest_cs_d
                        if not snap or snap >= live_day:
                            continue
                        # 2026-12-01, user-directed: nothing to price today (e.g. all cash since the snapshot) ->
                        # the live day is 0; the snapshot day's change must not be shown as today's.
                        b = {"mv": 0.0, "gain": 0.0}
                    old_total = a["market_value"] + a["cash_value"]
                    # Done trades the file does not show yet (provisional; zeros when there are none)
                    dn = b.get("done") or {}
                    dg, dr, dh, dc = dn.get("gain", 0.0), dn.get("realized", 0.0), dn.get("hold", 0.0), dn.get("cash", 0.0)
                    gain_t = b["gain"] + dg                      # held shares' move + the Done trades' effect
                    d_today += gain_t - a["today_gain_dollar"]
                    d_day   += gain_t - a["day_change_dollar"]
                    d_mv    += b["mv"] + dh
                    d_cash  += dc
                    d_real  += a["realized_today_dollar"]
                    d_done_real += dr
                    d_done_cost += dn.get("cost", 0.0)
                    d_done_n += dn.get("n", 0)
                    a["market_value"]       += b["mv"] + dh
                    a["cash_value"]         += dc
                    a["today_gain_dollar"]   = gain_t
                    a["day_change_dollar"]   = gain_t
                    a["held_gain_dollar"]    = b["gain"]
                    a["sold_move_dollar"]    = dg
                    a["div_int_dollar"]      = 0.0
                    a["today_gain_estimate_dollar"]  = dg
                    a["realized_today_dollar"]       = dr
                    a["realized_today_estimate_dollar"] = dr
                    a["done_trades"]         = dn.get("n", 0)
                    den = a["market_value"] - gain_t
                    a["today_gain_pct"]      = (gain_t / den * 100) if den else None
                    a["prev_total_value"]    = old_total
                    a["value_change_dollar"] = b["mv"] + dh + dc
                    a["value_change_pct"]    = ((b["mv"] + dh + dc) / old_total * 100) if old_total else None
                    a["flow_diff_dollar"]    = (b["mv"] + dh + dc) - gain_t
                    a["deposit_dollar"]      = 0.0           # the live day compares prices only
                    a["txn_loaded"]          = False
                    if a.get("total_gain_dollar") is not None:
                        a["total_gain_dollar"] += b["mv"] + dn.get("unreal", 0.0)       # cost basis does not move with price
                        if dn.get("cost"):
                            a["cost_basis"] = float(a.get("cost_basis") or 0) + dn["cost"]
                        a["total_gain_pct"] = (a["total_gain_dollar"] / a["cost_basis"] * 100) if a["cost_basis"] else None
                d2["market_value"]        = float(d2.get("market_value") or 0) + d_mv
                d2["cash_value"]          = float(d2.get("cash_value") or 0) + d_cash
                d2["cost_basis"]          = float(d2.get("cost_basis") or 0) + d_done_cost
                d2["done_trades_pending"] = d_done_n
                d2["today_gain_dollar"]   = float(d2.get("today_gain_dollar") or 0) + d_today
                d2["day_change_dollar"]   = float(d2.get("day_change_dollar") or 0) + d_day
                d2["realized_today_dollar"] = float(d2.get("realized_today_dollar") or 0) - d_real + d_done_real
                d2["today_gain_estimate_dollar"] = sum(a["today_gain_estimate_dollar"] for a in d2["by_account"])
                d2["realized_today_estimate_dollar"] = sum(a["realized_today_estimate_dollar"] for a in d2["by_account"])
                den = d2["market_value"] - d2["today_gain_dollar"]
                d2["today_gain_pct"] = (d2["today_gain_dollar"] / den * 100) if den else None
                d2["total_gain_dollar"] = sum(a["total_gain_dollar"] for a in d2["by_account"])
                _gcb = float(d2.get("cost_basis") or 0)
                d2["total_gain_pct"] = (d2["total_gain_dollar"] / _gcb * 100) if _gcb else None
                _vc = [a for a in d2["by_account"] if a["value_change_dollar"] is not None]
                d2["value_change_dollar"] = sum(a["value_change_dollar"] for a in _vc) if _vc else None
                d2["prev_total_value"]    = sum(a["prev_total_value"] for a in _vc) if _vc else None
                d2["value_change_pct"]    = (d2["value_change_dollar"] / d2["prev_total_value"] * 100) \
                    if (_vc and d2["prev_total_value"]) else None
                d2["held_gain_dollar"]    = sum(a["held_gain_dollar"] for a in _vc) if _vc else None
                d2["sold_move_dollar"]    = sum(a["sold_move_dollar"] for a in _vc) if _vc else None
                d2["div_int_dollar"]      = sum(a["div_int_dollar"] for a in _vc) if _vc else None
                d2["flow_diff_dollar"]    = sum(a["flow_diff_dollar"] for a in _vc) if _vc else None
                d2["deposit_dollar"]      = sum(a["deposit_dollar"] for a in _vc) if _vc else None
                d2["txn_loaded"]          = False
                d2["pricing"] = "live"
                d2["live_date"] = max(live_dates).isoformat()
                d2["pricing_as_of"] = max(live_ts).isoformat() if live_ts else None

    return d2


@router.get("/api/portfolio/{symbol}")
def get_portfolio_symbol(
    symbol: str,
    from_date: Optional[str] = Query(None, alias="from"),
    to_date: Optional[str] = Query(None, alias="to"),
    limit_days: int = Query(180, ge=1, le=2000),
):
    """Per-symbol detail bundle: snapshot timeseries + legs + user_actions + actionable history."""
    sym = symbol.upper().strip()
    params: dict = {"sym": sym, "lim": limit_days}
    where_t = []
    if from_date:
        try:
            params["fd"] = datetime.strptime(from_date, "%Y-%m-%d").date()
            where_t.append("snapshot_date >= :fd")
        except ValueError:
            pass
    if to_date:
        try:
            params["td"] = datetime.strptime(to_date, "%Y-%m-%d").date()
            where_t.append("snapshot_date <= :td")
        except ValueError:
            pass
    where_extra = (" AND " + " AND ".join(where_t)) if where_t else ""

    with session_scope() as s:
        # Snapshot time series (consolidated across sources & accounts)
        ts = s.execute(text(f"""
          WITH excl AS (SELECT account_number FROM ref_accounts WHERE is_active = FALSE),
          u AS (
            SELECT snapshot_date, qty, current_value AS mv, {F_TOTAL_GAIN_DOLLAR} AS tg
            FROM hist_f
            WHERE symbol = :sym {where_extra}
              AND account_number NOT IN (SELECT account_number FROM excl)
            UNION ALL
            SELECT snapshot_date, qty, market_value AS mv, gain_dollar AS tg
            FROM hist_cs
            WHERE symbol = :sym {where_extra}
              AND account NOT IN (SELECT account_number FROM excl)
          )
          SELECT snapshot_date,
                 SUM(qty) AS qty,
                 SUM(mv)  AS market_value,
                 SUM(tg)  AS total_gain_dollar
          FROM u
          GROUP BY snapshot_date
          ORDER BY snapshot_date DESC
          LIMIT :lim
        """), params).mappings().all()

        # Leg events RETIRED 2026-05-12 — hist_f / hist_cs leg_* + ignore_flag + qty_diff cols dropped.
        # Per-event history is no longer reconstructable; the drilldown shows only the snapshot timeline.
        legs = []

        # User actions
        # User actions
        actions = s.execute(text("""
          SELECT acted_at, user_id, as_of_date, user_action, user_action_target,
                 snooze_until, user_notes, consolidated_action, winning_source,
                 winning_priority, position_category, suggested_target_dollar,
                 position_dollar_at_action
          FROM user_action_log
          WHERE tos_symbol = :sym
          ORDER BY acted_at DESC
          LIMIT 100
        """), {"sym": sym}).mappings().all()

        # Actionable recommendation history
        rec_hist = []
        try:
            rec_hist = s.execute(text("""
              SELECT as_of_date, consolidated_action, winning_source, winning_priority,
                     suggested_target_dollar, suppressed_reason, in_my_list
              FROM drv_actionable
              WHERE tos_symbol = :sym
              ORDER BY as_of_date DESC
              LIMIT :lim
            """), {"sym": sym, "lim": limit_days}).mappings().all()
        except Exception:
            rec_hist = []

        # Snapshot symbol description / sector
        meta = s.execute(text("""
          SELECT DISTINCT ON (tos_symbol) tos_symbol, description, sector
          FROM drv_dash
          WHERE tos_symbol = :sym
          ORDER BY tos_symbol, as_of_date DESC
        """), {"sym": sym}).mappings().first()

    return {
        "tos_symbol":  sym,
        "description": (dict(meta).get("description") if meta else None),
        "sector":      (dict(meta).get("sector")      if meta else None),
        "timeseries":  [dict(r) for r in ts][::-1],
        "legs":        [dict(r) for r in legs],
        "user_actions": [dict(r) for r in actions],
        "recommendation_history": [dict(r) for r in rec_hist],
    }


@router.get("/api/portfolio/{symbol}/detail")
def get_portfolio_detail(symbol: str, date: Optional[str] = Query(None)):
    """Enhanced portfolio detail view with daily changes, account breakdown, and key metrics."""
    d = _resolve_date(date)
    sym = symbol.upper().strip()

    with session_scope() as s:
        # Get latest prices and descriptions
        latest_f = s.execute(text("""
            SELECT MAX(snapshot_date) FROM hist_f WHERE symbol = :sym AND snapshot_date <= :d
        """), {"sym": sym, "d": d}).scalar()

        latest_cs = s.execute(text("""
            SELECT MAX(snapshot_date) FROM hist_cs WHERE symbol = :sym AND snapshot_date <= :d
        """), {"sym": sym, "d": d}).scalar()

        if not latest_f and not latest_cs:
            raise HTTPException(status_code=404, detail=f"No data for {sym}")

        # Get absolute latest snapshots (for any symbol, to check current position)
        abs_latest_f = s.execute(text("SELECT MAX(snapshot_date) FROM hist_f")).scalar()
        abs_latest_cs = s.execute(text("SELECT MAX(snapshot_date) FROM hist_cs")).scalar()

        # 2-year timeseries anchored to latest available data for this symbol
        anchor = max(x for x in [latest_f, latest_cs] if x is not None)
        cutoff = anchor - timedelta(days=730)
        ts_sql = f"""
            WITH excl AS (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
            SELECT snapshot_date, SUM(qty) as qty, SUM(mv) as market_value,
                   SUM(tg) as total_gain_dollar
            FROM (
                SELECT snapshot_date, qty, current_value as mv, {F_TOTAL_GAIN_DOLLAR} as tg
                FROM hist_f WHERE symbol = :sym AND snapshot_date <= :anchor
                  AND account_number NOT IN (SELECT account_number FROM excl)
                UNION ALL
                SELECT snapshot_date, qty, market_value as mv, gain_dollar as tg
                FROM hist_cs WHERE symbol = :sym AND snapshot_date <= :anchor
                  AND account NOT IN (SELECT account_number FROM excl)
            ) t
            WHERE snapshot_date >= :cutoff
            GROUP BY snapshot_date ORDER BY snapshot_date
        """
        ts = s.execute(text(ts_sql), {"sym": sym, "anchor": anchor, "cutoff": cutoff}).fetchall()

        # Add daily changes via post-processing
        ts_with_changes = []
        for i, row in enumerate(ts):
            daily_change = 0.0
            if i > 0:
                prev_mv = ts[i-1][2]
                curr_mv = row[2]
                if prev_mv:
                    daily_change = round(float(curr_mv or 0) - float(prev_mv), 2)
            ts_with_changes.append({
                "date": row[0].isoformat() if row[0] else "",
                "qty": float(row[1]) if row[1] else 0,
                "market_value": float(row[2]) if row[2] else 0,
                "total_gain": float(row[3]) if row[3] else 0,
                "daily_change": daily_change
            })

        # Get account breakdown from absolute latest snapshots
        accounts_sql = """
            WITH excl AS (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
            SELECT account, SUM(mv) as total_value, SUM(qty) as total_qty
            FROM (
                SELECT account_number as account, current_value as mv, qty FROM hist_f
                WHERE symbol = :sym AND snapshot_date = :abs_latest_f
                  AND account_number NOT IN (SELECT account_number FROM excl)
                UNION ALL
                SELECT account, market_value as mv, qty FROM hist_cs
                WHERE symbol = :sym AND snapshot_date = :abs_latest_cs
                  AND account NOT IN (SELECT account_number FROM excl)
            ) t
            GROUP BY account ORDER BY total_value DESC
        """
        accounts = s.execute(text(accounts_sql), {"sym": sym, "abs_latest_f": abs_latest_f, "abs_latest_cs": abs_latest_cs}).fetchall()

        # Check if symbol was sold (marked by sold_date when it disappeared from latest snapshot)
        f_sold_date = s.execute(text("""
            SELECT MAX(sold_date) FROM hist_f
            WHERE symbol = :sym
        """), {"sym": sym}).scalar()

        cs_sold_date = s.execute(text("""
            SELECT MAX(sold_date) FROM hist_cs
            WHERE symbol = :sym
        """), {"sym": sym}).scalar()

        is_sold = f_sold_date is not None or cs_sold_date is not None

        # Get current position from absolute latest snapshots (not latest for this symbol)
        # If symbol is missing from latest snapshot, qty = 0 (it was sold)
        current_sql = f"""
            WITH excl AS (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
            SELECT COALESCE(f.desc, c.desc)               AS description,
                   COALESCE(f.qty,  0) + COALESCE(c.qty,  0) AS qty,
                   COALESCE(f.mv,   0) + COALESCE(c.mv,   0) AS market_value,
                   COALESCE(f.gain, 0) + COALESCE(c.gain, 0) AS total_gain,
                   COALESCE(f.gain_pct, 0)                AS gain_pct,
                   COALESCE(f.price, c.price)              AS last_price
            FROM (
                SELECT MAX(description) AS desc, SUM(qty) AS qty,
                       SUM(current_value) AS mv, SUM({F_TOTAL_GAIN_DOLLAR}) AS gain,
                       AVG({F_TOTAL_GAIN_PCT}) AS gain_pct, MAX(last_price) AS price
                FROM hist_f WHERE symbol = :sym AND snapshot_date = :abs_latest_f
                  AND account_number NOT IN (SELECT account_number FROM excl)
            ) f
            FULL OUTER JOIN (
                SELECT MAX(description) AS desc, SUM(qty) AS qty,
                       SUM(market_value) AS mv, SUM(gain_dollar) AS gain,
                       AVG(gain_pct) AS gain_pct, MAX(price) AS price
                FROM hist_cs WHERE symbol = :sym AND snapshot_date = :abs_latest_cs
                  AND account NOT IN (SELECT account_number FROM excl)
            ) c ON TRUE
        """
        current = s.execute(text(current_sql), {"sym": sym, "abs_latest_f": abs_latest_f, "abs_latest_cs": abs_latest_cs}).first()

        if not current:
            raise HTTPException(status_code=404, detail=f"Could not load details for {sym}")

        # Get realized gains from sales
        f_realized = s.execute(text("""
            SELECT COALESCE(SUM(realized_gain_dollar), 0) FROM hist_f
            WHERE symbol = :sym AND realized_gain_dollar IS NOT NULL
              AND account_number NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
        """), {"sym": sym}).scalar() or 0.0

        cs_realized = s.execute(text("""
            SELECT COALESCE(SUM(realized_gain_dollar), 0) FROM hist_cs
            WHERE symbol = :sym AND realized_gain_dollar IS NOT NULL
              AND account NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
        """), {"sym": sym}).scalar() or 0.0

        realized_gains = float(f_realized) + float(cs_realized)

        # Calculate YTD and MTD realized gains (from sales)
        ytd_start = d.replace(month=1, day=1)
        mtd_start = d.replace(day=1)

        # Sum realized gains from sales in YTD
        ytd_f_realized = s.execute(text("""
            SELECT COALESCE(SUM(realized_gain_dollar), 0) FROM hist_f
            WHERE symbol = :sym AND sold_date >= :ytd_start AND sold_date <= :d
              AND account_number NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
        """), {"sym": sym, "ytd_start": ytd_start, "d": d}).scalar() or 0.0

        ytd_cs_realized = s.execute(text("""
            SELECT COALESCE(SUM(realized_gain_dollar), 0) FROM hist_cs
            WHERE symbol = :sym AND sold_date >= :ytd_start AND sold_date <= :d
              AND account NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
        """), {"sym": sym, "ytd_start": ytd_start, "d": d}).scalar() or 0.0

        ytd_dollar = float(ytd_f_realized) + float(ytd_cs_realized)

        # Sum realized gains from sales in MTD
        mtd_f_realized = s.execute(text("""
            SELECT COALESCE(SUM(realized_gain_dollar), 0) FROM hist_f
            WHERE symbol = :sym AND sold_date >= :mtd_start AND sold_date <= :d
              AND account_number NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
        """), {"sym": sym, "mtd_start": mtd_start, "d": d}).scalar() or 0.0

        mtd_cs_realized = s.execute(text("""
            SELECT COALESCE(SUM(realized_gain_dollar), 0) FROM hist_cs
            WHERE symbol = :sym AND sold_date >= :mtd_start AND sold_date <= :d
              AND account NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
        """), {"sym": sym, "mtd_start": mtd_start, "d": d}).scalar() or 0.0

        mtd_dollar = float(mtd_f_realized) + float(mtd_cs_realized)

        ytd_pct = 0.0
        mtd_pct = 0.0
        if current[2] and current[2] > 0:
            ytd_pct = (ytd_dollar / float(current[2])) * 100 if current[2] else 0.0
            mtd_pct = (mtd_dollar / float(current[2])) * 100 if current[2] else 0.0

        return {
            "tos_symbol": sym,
            "as_of_date": d.isoformat(),
            "accounts": [
                {
                    "name": row[0] or "Unknown",
                    "total_value": float(row[1]) if row[1] else 0,
                    "total_qty": float(row[2]) if row[2] else 0
                }
                for row in accounts
            ],
            "current": {
                "description": current[0] or "Position",
                "qty": float(current[1]) if current[1] else 0,
                "market_value": float(current[2]) if current[2] else 0,
                "total_gain_dollar": float(current[3]) if current[3] else 0,
                "avg_gain_pct": float(current[4]) if current[4] else 0,
                "last_price": float(current[5]) if current[5] else 0
            },
            "periods": {
                "ytd_dollar": float(ytd_dollar),
                "ytd_pct": float(ytd_pct),
                "mtd_dollar": float(mtd_dollar),
                "mtd_pct": float(mtd_pct)
            },
            "is_sold": is_sold,
            "realized_gains_total": float(realized_gains)
        }


@router.get("/api/symbol/{sym}/history", response_model=list[SymbolHistoryRow])
def get_symbol_history(
    sym: str,
    from_date: Optional[str] = Query(None, alias="from"),
    to_date:   Optional[str] = Query(None, alias="to"),
):
    """Return per-snapshot history for a single symbol, ordered newest first.

    Pulls from drv_ma. Optional from/to dates filter the range.
    """
    from datetime import date as _date

    def _parse(s_):
        if not s_:
            return None
        try:
            return _date.fromisoformat(s_)
        except Exception:
            return None

    d_from = _parse(from_date)
    d_to   = _parse(to_date)

    params: dict = {"sym": (sym or "").upper()}
    where = ["symbol = :sym"]
    if d_from:
        where.append("as_of_date >= :d_from"); params["d_from"] = d_from
    if d_to:
        where.append("as_of_date <= :d_to");   params["d_to"]   = d_to
    where_sql = " AND ".join(where)

    with session_scope() as s:
        rows = s.execute(text(f"""
            SELECT as_of_date,
                   last_price,
                   rr_brr,
                   pct_brr,
                   rr_outlook,
                   sector
              FROM drv_ma
             WHERE {where_sql}
             ORDER BY as_of_date DESC
        """), params).mappings().all()

    return [SymbolHistoryRow(**r) for r in rows]


# ---------------------------------------------------------------------------
# Market quotes — served from cache_yahoo_quote (lazy TTL fetch via yahoo_fetch)
# ---------------------------------------------------------------------------

@router.get("/api/market-quotes")
def market_quotes():
    """Return Yahoo Finance quotes from cache; lazy-fetches from Yahoo if stale."""
    from etl.yahoo_fetch import fetch_rrt_quotes
    fetch_rrt_quotes()  # no-op if cache is fresh

    with session_scope() as s:
        rows = s.execute(text("""
            SELECT tos_symbol, y_ticker, open_price, high_price, low_price,
                   last_price, prev_close, volume, fetched_at, fetch_status
            FROM cache_yahoo_quote
            ORDER BY tos_symbol
        """)).fetchall()

    results = []
    for r in rows:
        last = float(r.last_price) if r.last_price is not None else None
        prev = float(r.prev_close) if r.prev_close is not None else None
        chg  = round(last - prev, 4)      if last and prev else None
        pct  = round(chg / prev * 100, 2) if chg and prev  else None
        results.append({
            "tos_symbol":  r.tos_symbol,
            "y_ticker":    r.y_ticker,
            "open_price":  float(r.open_price)  if r.open_price  is not None else None,
            "high_price":  float(r.high_price)  if r.high_price  is not None else None,
            "low_price":   float(r.low_price)   if r.low_price   is not None else None,
            "last_price":  last,
            "prev_close":  prev,
            "change":      chg,
            "pct_change":  pct,
            "volume":      r.volume,
            "fetched_at":  r.fetched_at.isoformat() if r.fetched_at else None,
            "fetch_status": r.fetch_status,
        })
    return results


@router.post("/api/yahoo-fetch/y-load")
def yahoo_fetch_y_load():
    """Unified Y fetch: OHLCV batch before 4 PM ET, full detail after 4 PM (once/day)."""
    try:
        from etl.yahoo_fetch import fetch_y_smart
        return fetch_y_smart()
    except Exception as exc:
        import traceback
        import logging
        logging.getLogger(__name__).error("yahoo_fetch_y_load error: %s", traceback.format_exc())
        return {"error": str(exc)}


@router.get("/api/yahoo-fetch/status")
def yahoo_fetch_status():
    """Return cache_yahoo_quote row count and last fetch timestamps."""
    with session_scope() as s:
        row = s.execute(text("""
            SELECT COUNT(*) as cnt,
                   MAX(fetched_at) as last_fetched,
                   MAX(detail_fetched_at) as last_detail
            FROM cache_yahoo_quote
        """)).fetchone()
        # 2026-10-01: a TOSL (TL) load carries the same intraday prices as a
        # Yahoo pull, so the Dashboard's "last quotes" time counts it too.
        # processed_at is a naive local timestamp; the browser parses it as local.
        tosl = s.execute(text(
            "SELECT MAX(processed_at) FROM meta_file_processed WHERE file_type = 'TOSL'"
        )).scalar()
    return {
        "last_tosl_loaded": tosl.isoformat() if tosl else None,
        "count": row.cnt,
        "last_fetched": row.last_fetched.isoformat() if row.last_fetched else None,
        "last_detail_fetched": row.last_detail.isoformat() if row.last_detail else None,
    }


@router.get("/api/yahoo-fetch/auto-status")
def yahoo_auto_status():
    """Return auto-fetch loop state (running, last date, next trigger)."""
    from etl.yahoo_fetch import get_auto_fetch_status
    return get_auto_fetch_status()


@router.post("/api/yahoo-fetch/quotes-now")
def yahoo_fetch_quotes_now(auto: bool = Query(False)):
    """On-demand trigger for the same lightweight price-only refresh the
    scheduler now only runs automatically at 10 AM/3 PM ET (2026-09-19, see
    etl/scheduler.py::maybe_run_hourly_quote_refresh) -- covers checking a
    price in between those two fixed times without waiting.

    `auto=true` (2026-09-21) marks this as the dashboard's own auto-refresh-
    when-stale trigger (web/market_bar.js), not a manual button click. That
    path is gated to at most once per 30 minutes, enforced here via
    ref_settings so it holds across every browser tab and API reload --
    manual clicks (auto omitted/false) are never subject to this gate.
    2026-09-23: also gated to weekday 9:30 AM-4 PM ET (is_auto_refresh_window,
    narrowed from an initial 8 PM cutoff to the actual market session on
    2026-09-24) so a tab left open overnight/after-hours can't fire real
    Yahoo pulls at 1 AM."""
    try:
        from etl.yahoo_fetch import (fetch_hourly_quotes, auto_trigger_on_cooldown,
                                      mark_auto_trigger_now, is_auto_refresh_window)
        if auto:
            if not is_auto_refresh_window():
                return {"skipped": True, "reason": "outside_hours"}
            if auto_trigger_on_cooldown():
                return {"skipped": True, "reason": "auto_cooldown"}
            # 2026-10-28, user: a TOSL load must hold off the auto refresh. The tab decides
            # "stale" from a status it fetched earlier (can predate the TOSL load), so
            # re-check here against the newest Yahoo pull or TOSL load (same as the scheduler).
            with session_scope() as s:
                age_s = s.execute(text(
                    "SELECT EXTRACT(EPOCH FROM (now() - GREATEST("
                    " (SELECT MAX(fetched_at) FROM cache_yahoo_quote),"
                    " (SELECT MAX(processed_at) FROM meta_file_processed"
                    "   WHERE file_type = 'TOSL'))))"
                )).scalar()
            if age_s is not None and float(age_s) < 30 * 60:
                return {"skipped": True, "reason": "quotes_fresh"}
            mark_auto_trigger_now()
        return fetch_hourly_quotes()
    except Exception as exc:
        import traceback
        import logging
        logging.getLogger(__name__).error("yahoo_fetch_quotes_now error: %s", traceback.format_exc())
        return {"error": str(exc)}


# ---------------------------------------------------------------------------
# Dashboard Notes -- 2026-08-10, user: "i need to be able to add notes with
# effective date and expiration dates. a panel to display and edit the
# entries." Freeform sticky notes with an optional effective/expiration
# date window, rendered below the Mkt Situation panel (web/dashboard_notes.js
# -> #dashNotesPanel). See db/baseline.sql::user_dashboard_note for the
# "active" window semantics (either bound open-ended). Expired rows are
# filtered out by default, not deleted -- ?active_only=false surfaces them
# again for review/cleanup.
#
# 2026-08-10 follow-up -- importance (high/medium/low, drives the panel's
# color stripe) + sort_order (manual drag-and-drop position) added. Ordering
# is now purely manual (sort_order ASC) -- once the user can drag notes into
# their own priority order, that's a stronger signal than an automatic
# expiration/created_at sort. sort_order is a float so a drag only ever
# updates the ONE moved row (new value = midpoint of its new neighbors'
# sort_order) via the dedicated reorder endpoint below, instead of
# renumbering the whole list on every drag.
# ---------------------------------------------------------------------------

_NOTE_IMPORTANCE_VALUES = ("high", "medium", "low")


def _parse_note_date(payload: dict, key: str):
    """None/absent -> None (open-ended bound). Present -> must parse as
    YYYY-MM-DD or raise 400."""
    raw = payload.get(key)
    if raw in (None, ""):
        return None
    try:
        return datetime.strptime(str(raw), "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(400, f"{key} must be YYYY-MM-DD")


def _parse_note_importance(payload: dict):
    """Absent -> 'medium' default. Present -> must be high/medium/low."""
    raw = payload.get("importance")
    if raw in (None, ""):
        return "medium"
    raw = str(raw).lower()
    if raw not in _NOTE_IMPORTANCE_VALUES:
        raise HTTPException(400, "importance must be one of: " + ", ".join(_NOTE_IMPORTANCE_VALUES))
    return raw


def _note_row_dict(row):
    return {
        "id": row.id,
        "note_text": row.note_text,
        "effective_date": row.effective_date.isoformat() if row.effective_date else None,
        "expiration_date": row.expiration_date.isoformat() if row.expiration_date else None,
        "importance": row.importance,
        "sort_order": row.sort_order,
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }


_NOTE_COLS = "id, note_text, effective_date, expiration_date, importance, sort_order, created_at, updated_at"


@router.get("/api/dashboard-notes")
def list_dashboard_notes(active_only: bool = Query(True), date: Optional[str] = Query(None)):
    """Default view: only notes whose [effective_date, expiration_date]
    window (either bound open-ended) includes "today". active_only=false
    returns everything, including upcoming/expired notes, for the editor's
    "show all" mode.

    "Today" here is the dashboard's selected as_of date (via _resolve_date,
    defaulting to the anchor), NOT the system clock -- this is a historical
    snapshot viewer, same convention as every other "today"-dependent
    computation on this dashboard (YTD/MTD/age calcs): the selected date IS
    "today" for all of them, so browsing back to a past date shows notes
    exactly as they stood on that date."""
    where = ""
    params = {}
    if active_only:
        as_of = _resolve_date(date)
        where = ("WHERE (effective_date IS NULL OR effective_date <= :d) "
                  "AND (expiration_date IS NULL OR expiration_date >= :d)")
        params = {"d": as_of}
    with session_scope() as s:
        rows = s.execute(text(f"""
            SELECT {_NOTE_COLS}
            FROM user_dashboard_note
            {where}
            ORDER BY sort_order ASC
        """), params).fetchall()
    return {"notes": [_note_row_dict(r) for r in rows]}


@router.post("/api/dashboard-notes")
def create_dashboard_note(payload: dict):
    note_text = (payload.get("note_text") or "").strip()
    if not note_text:
        raise HTTPException(400, "note_text is required")
    eff = _parse_note_date(payload, "effective_date")
    exp = _parse_note_date(payload, "expiration_date")
    if eff and exp and eff > exp:
        raise HTTPException(400, "effective_date must be on or before expiration_date")
    importance = _parse_note_importance(payload)
    with session_scope() as s:
        # New notes land at the top -- one below the current minimum
        # sort_order (COALESCE handles the empty-table case).
        top = s.execute(text(
            "SELECT COALESCE(MIN(sort_order), 1) - 1 FROM user_dashboard_note"
        )).scalar()
        row = s.execute(text(f"""
            INSERT INTO user_dashboard_note (note_text, effective_date, expiration_date, importance, sort_order)
            VALUES (:t, :e, :x, :imp, :so)
            RETURNING {_NOTE_COLS}
        """), {"t": note_text, "e": eff, "x": exp, "imp": importance, "so": top}).fetchone()
        s.commit()
    return _note_row_dict(row)


@router.put("/api/dashboard-notes/{note_id}")
def update_dashboard_note(note_id: int, payload: dict):
    note_text = (payload.get("note_text") or "").strip()
    if not note_text:
        raise HTTPException(400, "note_text is required")
    eff = _parse_note_date(payload, "effective_date")
    exp = _parse_note_date(payload, "expiration_date")
    if eff and exp and eff > exp:
        raise HTTPException(400, "effective_date must be on or before expiration_date")
    importance = _parse_note_importance(payload)
    with session_scope() as s:
        row = s.execute(text(f"""
            UPDATE user_dashboard_note
            SET note_text=:t, effective_date=:e, expiration_date=:x, importance=:imp, updated_at=now()
            WHERE id=:id
            RETURNING {_NOTE_COLS}
        """), {"t": note_text, "e": eff, "x": exp, "imp": importance, "id": note_id}).fetchone()
        s.commit()
    if not row:
        raise HTTPException(404, f"note {note_id} not found")
    return _note_row_dict(row)


@router.put("/api/dashboard-notes/{note_id}/sort-order")
def reorder_dashboard_note(note_id: int, payload: dict):
    """Drag-and-drop reorder: client computes the new sort_order as the
    midpoint between the dropped note's new neighbors (from the full note
    list it already has in memory) and sends just that one float -- only
    the moved row is touched, nothing else is renumbered."""
    raw = payload.get("sort_order")
    if raw is None:
        raise HTTPException(400, "sort_order is required")
    try:
        sort_order = float(raw)
    except (TypeError, ValueError):
        raise HTTPException(400, "sort_order must be a number")
    with session_scope() as s:
        row = s.execute(text(f"""
            UPDATE user_dashboard_note
            SET sort_order=:so, updated_at=now()
            WHERE id=:id
            RETURNING {_NOTE_COLS}
        """), {"so": sort_order, "id": note_id}).fetchone()
        s.commit()
    if not row:
        raise HTTPException(404, f"note {note_id} not found")
    return _note_row_dict(row)


@router.delete("/api/dashboard-notes/{note_id}")
def delete_dashboard_note(note_id: int):
    with session_scope() as s:
        result = s.execute(text("DELETE FROM user_dashboard_note WHERE id=:id"), {"id": note_id})
        s.commit()
    if not result.rowcount:
        raise HTTPException(404, f"note {note_id} not found")
    return {"ok": True, "id": note_id}
