"""
api/routers/cockpit.py -- TASK_133 Phase 6: dashboard cockpit API.

Thin reads over drv_market_stat / drv_market_event / drv_category_perf /
ref_gauge_transmission / drv_actionable. No heavy computation at request
time -- the real work happens in the derivers (etl/derive_risk_dial.py,
etl/derive_market_stat.py, etl/derive_market_event.py,
etl/derive_category_perf.py). All endpoints take optional ?date=D and
default via _resolve_date (the anchor).
"""
from __future__ import annotations

import math

import calendar
import json
from datetime import timedelta
import re
from typing import Optional

import logging

from fastapi import APIRouter, Body, HTTPException, Query
from sqlalchemy import text

from api._helpers import _resolve_date, _get_ref_setting, quad_switch_period
from api._symbol_names import short_name
from etl.db import session_scope

log = logging.getLogger(__name__)

router = APIRouter()

# TASK_134 B.2 -- imperative-with-a-target phrasing, one per risk_label band.
# Single source of truth: risk_label itself is computed in
# etl/derive_risk_dial.py::_risk_label from the exact same budget boundaries
# (>=80/>=55/>=30/else) that drive suggested_size_multiplier (risk_budget/100)
# below, so looking the phrase up by risk_label can never disagree with the
# multiplier -- they're both keyed off the one banding function.
_RISK_SIZE_PHRASE = {
    "CLEAR": "Full size.",
    "CAUTION": "Three-quarter size.",
    "DEFENSIVE": "Half size.",
    "NOT INVESTABLE": "No new risk.",
}


def _lc(xs):
    """Lowercase a list of category names for case-insensitive SQL matching.

    drv_ma.sector carries real case variants for the same GICS sector (e.g.
    'Health care' vs 'Health Care' -- confirmed live, TASK_139) that
    etl/derive_category_perf.py::_canon_sector folds together before
    aggregating into drv_category_perf. The exposure queries below read
    drv_ma directly (they need per-position rows, not the pre-aggregated
    table), so they must fold case themselves or silently miss real
    positions -- LOWER(TRIM(...)) on both sides of every sector/asset_class
    comparison, everywhere in this file that joins drv_ma."""
    return [x.lower() for x in xs]


def _jsonb(v):
    """jsonb columns sometimes come back as str depending on driver config."""
    if isinstance(v, str):
        try:
            return json.loads(v)
        except Exception:
            return None
    return v


# 2026-08-08 -- shared LATERAL-join fragment for classifying a CLOSED
# position's sector/asset_class/style: drv_ma/drv_macro_score are scoped to
# the CURRENT day's holdings universe (drv_symbols = symbols in hist_td
# WHERE export_date=D), so a sold-out symbol has no row at exactly `:d` --
# unlike an open position, a closed one needs its latest available
# classification AT OR BEFORE the anchor instead of an exact-date match.
# User: "is there a way i can see closed/sold positions also in these
# dashboard graphs".
_CLOSED_CLASSIFY_JOIN = """
    LEFT JOIN LATERAL (
        SELECT tos_symbol, sector, asset_class FROM drv_ma
        WHERE tos_symbol = c.tos_symbol AND as_of_date <= :d
        ORDER BY as_of_date DESC LIMIT 1
    ) m ON TRUE
    LEFT JOIN ref_sector rs ON rs.ticker = c.tos_symbol
    LEFT JOIN LATERAL (
        SELECT style_stances FROM drv_macro_score
        WHERE tos_symbol = c.tos_symbol AND as_of_date <= :d
        ORDER BY as_of_date DESC LIMIT 1
    ) ms ON TRUE
"""
# 2026-08-09 BUGFIX -- `m` now selects tos_symbol too (not just sector/
# asset_class): get_factor_exposure_detail's `where_clause` is built for
# and reused verbatim against BOTH the open-position query (whose own `m`
# is `LEFT JOIN drv_ma m ON m.tos_symbol = a.tos_symbol`, so m.tos_symbol
# always exists) and this LATERAL join -- the Unmapped branch's
# `m.tos_symbol IS NULL` check (its way of detecting "no drv_ma row
# matched") crashed with "column m.tos_symbol does not exist" the moment
# anyone opened Sector/Asset Class's Unmapped popup with a closed position
# in the trailing 30 days, since the LATERAL subquery hadn't selected that
# column at all. User: "sector grid -> unmapped -> check and tell me
# which ones are unmapped" surfaced it live.
# 2026-08-09 -- added a plain `ref_sector rs` join alongside `m` (drv_ma)
# so callers can COALESCE(m.sector, rs.equity_sector) the same fallback
# etl/derive_category_perf.py::_build_category_map already uses -- a
# symbol ToS never exports (no hist_td row ever, e.g. GSL: held, but not
# ToS-tracked) never gets a drv_ma row at all, so the popup was one symbol
# short of the aggregate grid card without this. Purely additive; once a
# symbol gets a real drv_ma row that value wins automatically (COALESCE
# order). User: "fix it. Keep in mind i will be adding the new stock
# symbols to tos exports. Not sure if your fix is going to affect that."


def _closed_positions_base(d, accounts: Optional[list] = None) -> str:
    """CTE selecting realized sells in the trailing 30 days before/at the
    anchor (drv_realized_gain already excludes inactive accounts --
    etl/derive_realized.py's own is_active filter -- so no re-filtering
    needed here). 2026-08-08 -- was originally scoped to the anchor's
    fiscal year, but a gauge popup's OR-union across several sector/
    asset_class/style tags matched 300-700+ closed trades that way (most
    trades carry SOME broad style tag like High Beta/Secular/Cyclical) --
    unusable in a popup. Narrowed to a 30-day trailing window (anchor-date
    based, never the real system clock, per the app's standing anchor-date
    rule), matching the Daily gain/loss chart's own lookback. User: "popup
    include stocks traded in last 30 days".
    2026-08-09 -- optional accounts filter (rg.account stores the same
    account_number domain as ref_accounts.account_number directly, same
    join used everywhere else) so closed positions also respect the
    Cockpit Accounts filter, matching the open-position query alongside
    it. User: "popups on the my accounts not considering the filters
    (ex: one account)"."""
    acct_clause = " AND rg.account = ANY(:accounts)" if accounts else ""
    return f"""
        closed AS (
          SELECT rg.tos_symbol, COALESCE(ra.short_name, rg.account) AS account,
                 rg.sell_date, rg.realized_gain AS gl, rg.realized_gain_pct AS glpct,
                 rg.shares_sold
          FROM drv_realized_gain rg
          LEFT JOIN ref_accounts ra ON ra.account_number = rg.account
          WHERE rg.sell_date BETWEEN :d - INTERVAL '30 days' AND :d
          {acct_clause}
        )
    """


def _yesterday_by_symbol_account(session, d) -> dict:
    """Per-(tos_symbol, account) broker day-change for the exposure-detail
    popups (day_chng_dollar/pct for Schwab, today_gl_dollar/pct for
    Fidelity), read from the LATEST available snapshot at or before `d`.
    2026-08-08 -- this used to always step back one snapshot further than
    that (assuming `d`'s own CS/F row could never be a finalized capture),
    but that's wrong: CS/F loads land in the evening, well after market
    close (confirmed via hist_cs.loaded_at ~18:xx on the snapshot's own
    date), so a `d`-dated row IS already the real, finalized close figure
    once it exists -- stepping past it just showed stale D-1 data on a
    day D's data was sitting right there. If `d`'s own CS/F hasn't loaded
    yet (still mid-day, before the evening file lands), `snapshot_date <=
    :d` naturally already resolves to the prior completed day -- no
    special-casing needed. User: "shouldn't I see that data in the grid
    instead of 8/6 data... I need to see market close data and
    corresponding bar." Returns {(tos_symbol, account): (dollar, pct)};
    a symbol with no snapshot at or before `d` (e.g. bought today, no
    prior data at all) is simply absent. account strings must match
    _lc()-style expressions used by the callers' own `pos` CTEs exactly,
    so they join up in Python."""
    out: dict = {}
    for r in session.execute(text("""
        SELECT hist_cs.tos_symbol, COALESCE(ra.short_name, hist_cs.account) AS account,
               day_chng_dollar AS yd, day_chng_pct AS ypct
        FROM hist_cs
        LEFT JOIN ref_accounts ra ON ra.account_number = hist_cs.account
        WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date <= :d)
          AND account NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
    """), {"d": d}).mappings().all():
        out[(r["tos_symbol"], r["account"])] = (r["yd"], r["ypct"])
    for r in session.execute(text("""
        SELECT hist_f.tos_symbol,
               COALESCE(ra.short_name, hist_f.account_name, hist_f.account_number) AS account,
               hist_f.today_gl_dollar AS yd, hist_f.today_gl_pct AS ypct
        FROM hist_f
        LEFT JOIN ref_accounts ra ON ra.account_number = hist_f.account_number
        WHERE hist_f.snapshot_date = (SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d)
          AND COALESCE(ra.is_active, TRUE) = TRUE
    """), {"d": d}).mappings().all():
        out[(r["tos_symbol"], r["account"])] = (r["yd"], r["ypct"])
    return out


# ---------------------------------------------------------------------------
# 6.1 GET /api/cockpit/risk-dial
# ---------------------------------------------------------------------------

def _top_holdings(session, d, axis: str, categories: list, limit: int = 3) -> list:
    """Top N holdings by dollar market value within the given sector/
    asset_class categories, latest position snapshot on or before d.
    style-axis categories are skipped (style tags aren't a stored per-symbol
    column anywhere queryable -- they're computed on the fly by
    etl/derive_macro.py::_classify_style -- so style exposure still counts
    in the dollar total but contributes no top_holdings; documented in
    DEV_HANDOFF.md)."""
    if not categories or axis not in ("sector", "asset_class"):
        return []
    col = "sector" if axis == "sector" else "asset_class"
    rows = session.execute(text(f"""
        WITH pos AS (
          SELECT tos_symbol, SUM(market_value) AS mv FROM hist_cs
          WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date <= :d)
            AND account NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
          GROUP BY tos_symbol
          UNION ALL
          SELECT tos_symbol, SUM(current_value) FROM hist_f
          WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d)
            AND account_number NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
          GROUP BY tos_symbol
        ), agg AS (SELECT tos_symbol, SUM(mv) AS dollar FROM pos GROUP BY tos_symbol)
        SELECT a.tos_symbol, a.dollar FROM agg a
        JOIN drv_ma m ON m.tos_symbol = a.tos_symbol AND m.as_of_date = :d
        WHERE m.{col} = ANY(:cats)
        ORDER BY a.dollar DESC LIMIT :lim
    """), {"d": d, "cats": categories, "lim": limit}).all()
    return [{"symbol": r[0], "dollar": float(r[1])} for r in rows if r[1]]


def _gauge_exposure(session, d, gauge_key: str, total_value: Optional[float]) -> Optional[dict]:
    trans = session.execute(text(
        "SELECT axis, category FROM ref_gauge_transmission WHERE gauge_key = :k"
    ), {"k": gauge_key}).all()
    if not trans:
        return None
    # TASK_136-followup: dollar exposure must count each position at most
    # once even when a gauge transmits into several categories/axes that the
    # same holding matches (e.g. a stock tagged both 'High Beta' and
    # 'Momentum' style, or matching a sector AND an asset_class category).
    # Summing drv_category_perf's per-category totals (the old approach)
    # double/triple-counted such positions -- this instead resolves the
    # qualifying position set once (OR across axes, not a per-category sum)
    # and sums each symbol's market value a single time.
    sector_cats = [c for a, c in trans if a == "sector"]
    asset_cats = [c for a, c in trans if a == "asset_class"]
    style_cats = [c for a, c in trans if a == "style"]
    dollar_row = session.execute(text("""
        WITH pos AS (
          SELECT tos_symbol, market_value AS mv FROM hist_cs
          WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date <= :d)
            AND account NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
          UNION ALL
          SELECT tos_symbol, current_value AS mv FROM hist_f
          WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d)
            AND account_number NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
        ), agg AS (SELECT tos_symbol, SUM(mv) AS mv FROM pos GROUP BY tos_symbol)
        SELECT SUM(a.mv) FROM agg a
        LEFT JOIN drv_ma m ON m.tos_symbol = a.tos_symbol AND m.as_of_date = :d
        LEFT JOIN drv_macro_score ms ON ms.tos_symbol = a.tos_symbol AND ms.as_of_date = :d
        WHERE LOWER(TRIM(m.sector)) = ANY(:sector_cats)
           OR LOWER(TRIM(m.asset_class)) = ANY(:asset_cats)
           OR EXISTS (
                SELECT 1 FROM jsonb_array_elements(COALESCE(ms.style_stances, '[]'::jsonb)) e
                WHERE e->>'label' = ANY(:style_cats)
              )
    """), {"d": d, "sector_cats": _lc(sector_cats), "asset_cats": _lc(asset_cats),
           "style_cats": style_cats}).scalar()
    dollar = float(dollar_row) if dollar_row is not None else 0.0
    categories = sorted({c for _, c in trans})
    top = []
    for axis, cats in (("sector", [c for a, c in trans if a == "sector"]),
                       ("asset_class", [c for a, c in trans if a == "asset_class"])):
        top.extend(_top_holdings(session, d, axis, cats))
    top.sort(key=lambda h: h["dollar"], reverse=True)
    return {
        "dollar": round(dollar, 2),
        "pct": round(dollar / total_value * 100.0, 2) if total_value else None,
        "categories": categories,
        "top_holdings": top[:3],
    }


def _spx_trend_note(session, d) -> Optional[str]:
    """2026-12-04, user: one line under the Risk Dial when the S&P is below its 50-day average. Display only -- never
    changes the dial's number."""
    from etl.derive_risk_dial import spx_vs_average
    v = spx_vs_average(session, d, 50)
    if v is None or v[0] >= v[1]:
        return None
    return f"S&P is {(1 - v[0] / v[1]) * 100:.1f}% below its 50-day average ({v[1]:,.0f})."


def _spx_cap_note(gauges: list, risk_label: Optional[str]) -> tuple:
    """(title, text, gauge keys) of the holds that are on (20-day, market down, Be very careful day). The card shows
    them as one row at the top of the gauge list: the title names the fact, the text says what it does to the dial."""
    import re
    from etl.derive_risk_dial import CAUTION_CAP_GAUGES
    on = {x.get("key"): str(x.get("detail")) for x in gauges
          if x.get("key") in CAUTION_CAP_GAUGES and x.get("fired") is True}
    if not on:
        return None, None, []
    holds = "Dial stays at Caution" if str(risk_label).upper() == "CAUTION" else "Dial can't rise above Caution"
    # 2026-12-05, user: the chips on top already show the market numbers, so don't repeat them here. The market rule
    # is only named (in words) when it is the sole reason.
    parts = []
    if "gamma_flow_danger" in on:
        top = "Dial stays at Defensive" if str(risk_label).upper() == "DEFENSIVE" else "Dial can't rise above Defensive"
        parts.append(("Negative gamma + Bearish fund flows", f"Fast drops, the most dangerous mix. {top}."))
    if "spx_below_20d" in on:
        m = re.search(r"S&P ([\d,]+) is .*\(([\d,]+)\)", on["spx_below_20d"])
        nums = f"{m[1]} vs {m[2]}. " if m else ""
        parts.append(("S&P below its 20-day average", f"{nums}{holds} until it's back above."))
    if "nowhere_to_hide" in on:
        parts.insert(0, ("All sectors down, defensives too", f"Wait and watch, don't buy. {holds} while it lasts."))
    if "very_careful_day" in on:
        parts.append(("Be very careful day", f"{holds} today."))
    # 2026-12-28: the morning fall and a missing morning reading are always named, ahead of the milder holds
    down = on.get("futures_down", "")
    if down.startswith("futures were down"):
        parts.insert(0, ("Futures were down this morning", f"{down.split(': ', 1)[1]}. {holds} today."))
    if "futures_missing" in on:
        parts.insert(0, ("No futures reading this morning", f"The morning can't be checked. {holds}."))
    if not parts:
        name = f"{down.split()[0].capitalize()} sharply down"
        parts.append((name, f"{holds} while they are." if name.startswith("Futures") else f"{holds} while it is."))
    title, note = parts[0]
    if len(parts) > 1:
        note += f" Also: {parts[1][0]}."
    return title, note, sorted(on, key=["futures_missing", "nowhere_to_hide", "gamma_flow_danger", "spx_below_20d", "very_careful_day", "futures_down"].index)


def _live_window_gauge(s, d, gauges: list) -> Optional[dict]:
    """On the latest data date the "Be very careful", gamma x fund-flow and VIX-today gauges follow TODAY, even before the
    next load re-derives the dial. Updates them in `gauges` and returns the recomputed budget; None on older dates."""
    from etl.derive import get_anchor_date
    from etl.derive_risk_dial import (_g_futures_down, _g_futures_missing, futures_state,
                                      _g_gamma_flow_danger, _g_nowhere_to_hide, _g_vix_falling_fast,
                                      _g_vix_rising_today, compute_budget, load_sectors_live, load_vix_live,
                                      load_window_view, window_gauge)
    if d < (get_anchor_date(s) or d):
        return None
    view = load_window_view(s, d)
    ctx = {"window_view": view, "vix_live": load_vix_live(s, d), "sectors_live": load_sectors_live(s, d), "futures": futures_state(s, d)}
    live = {"futures_down": lambda: _g_futures_down(ctx), "futures_missing": lambda: _g_futures_missing(ctx),
            "very_careful_day": lambda: window_gauge(view), "gamma_flow_danger": lambda: _g_gamma_flow_danger(ctx),
            "nowhere_to_hide": lambda: _g_nowhere_to_hide(ctx),
            "vix_falling_fast": lambda: _g_vix_falling_fast(ctx),
            "vix_rising_today": lambda: _g_vix_rising_today(ctx)}
    regs = s.execute(text("SELECT gauge_key, label, weight, is_active FROM ref_risk_gauge WHERE gauge_key = ANY(:k)"),
                     {"k": list(live)}).all()
    done = False
    for key, label, weight, active in regs:
        if not active:
            continue
        fired, value, detail = live[key]()
        gauges[:] = [g for g in gauges if g.get("key") != key]
        gauges.append({"key": key, "label": label, "fired": fired, "weight": float(weight), "value": value,
                       "detail": detail})
        done = True
    return compute_budget(gauges) if done else None


@router.get("/api/cockpit/risk-dial")
def get_risk_dial(date: Optional[str] = Query(None)):
    d = _resolve_date(date)
    with session_scope() as s:
        row = s.execute(text(
            "SELECT risk_budget, risk_label, gauges_fired FROM drv_market_stat "
            "WHERE as_of_date = :d"
        ), {"d": d}).mappings().first()
        if not row:
            return {"as_of": d.isoformat(), "risk_budget": None, "risk_label": None,
                    "headline": "No risk-dial data for this date.",
                    "fired": [], "quiet": [], "evaluable_weight": 0, "fired_weight": 0,
                    "suggested_size_multiplier": None, "spx_avg_daily_pct_10d": None}

        gauges = _jsonb(row["gauges_fired"]) or []
        live_budget = _live_window_gauge(s, d, gauges)
        fired = [g for g in gauges if g.get("fired") is True]
        amber = [g for g in gauges if g.get("fired") is not True and g.get("amber")]
        quiet = [g for g in gauges if g.get("fired") is not True and not g.get("amber")]
        fired.sort(key=lambda g: g.get("weight") or 0, reverse=True)

        total_value = s.execute(text(
            "SELECT SUM(market_value) FROM drv_category_perf "
            "WHERE axis = 'asset_class' AND as_of_date = :d"
        ), {"d": d}).scalar()
        total_value = float(total_value) if total_value else None

        # 2026-10-20: plain-English hover help per gauge (ref_risk_gauge.help) for the rank chip + quiet list.
        help_by_key = {r[0]: (r[1], r[2]) for r in s.execute(text("SELECT gauge_key, help, how_helps FROM ref_risk_gauge")).all()}
        for g in fired + amber + quiet:
            g["help"], g["how_helps"] = help_by_key.get(g["key"], (None, None))
            g["label"] = _name_month_quad(s, d, g["key"], _name_quad(g.get("label"), g.get("detail")))
            g["detail"] = _name_month_quad(s, d, g["key"], g.get("detail"))

        for g in fired:
            g["exposure"] = _gauge_exposure(s, d, g["key"], total_value)

        risk_budget = live_budget["risk_budget"] if live_budget else row["risk_budget"]
        risk_label = live_budget["risk_label"] if live_budget else row["risk_label"]
        evaluable_weight = sum(g.get("max_weight", g.get("weight")) or 0 for g in gauges if g.get("fired") is not None)
        fired_weight = sum(g.get("weight") or 0 for g in fired)

        # 2026-08-23 -- SPX's trailing-10-day average |daily % change|, for
        # the dashboard's "% TRR" label: red when the remaining distance to
        # TRR is less than a typical day's move (could tag TRR within ~1
        # average day), green otherwise. Read-only/ad-hoc here -- not
        # persisted, doesn't touch etl/derive_risk_dial.py or
        # drv_market_stat, so it can't affect that table's idempotency.
        spx_avg_daily_pct_10d = s.execute(text("""
            SELECT AVG(ABS(pct_change)) FROM (
                SELECT pct_change FROM drv_quote
                WHERE tos_symbol = 'SPX' AND pct_change IS NOT NULL AND as_of_date <= :d
                ORDER BY as_of_date DESC LIMIT 10
            ) t
        """), {"d": d}).scalar()
        spx_avg_daily_pct_10d = float(spx_avg_daily_pct_10d) if spx_avg_daily_pct_10d is not None else None

        # TASK_146 -- freshness CAP, not a gauge: when the positioning data
        # behind the 6 lists_*/exposed_bear_themes gauges (drv_source_
        # breadth/drv_theme_stance/drv_sss_breadth) is stale per its own
        # ref_freshness_contract row, risk_budget/risk_label are UNCHANGED
        # (staleness is uncertainty about the reading, not a market risk,
        # Addendum H rule 4) -- only stale_as_of is added, and web/
        # risk_dial*.js suffixes the label with it.
        from etl.analytics_freshness import get_freshness
        stale_as_of = None
        for tbl in ("drv_source_breadth", "drv_theme_stance", "drv_sss_breadth"):
            fresh = get_freshness(s, tbl, anchor=d)
            if fresh and fresh["stale"]:
                stale_as_of = fresh["as_of"]
                break

        trend_note = _spx_trend_note(s, d)
        cap_title, cap_note, cap_keys = _spx_cap_note(gauges, risk_label)

        # 2026-12-30, user: amber line when most (not all) sectors are down. Display only.
        sector_warn = None
        try:
            from etl.derive_risk_dial import load_sectors_live
            from etl.sector_warning import warning
            sector_warn = warning(load_sectors_live(s, d))
        except Exception:
            log.exception("sector warning failed (non-fatal)")

        # 2026-12-25, user: missing / old input warnings show on the dial (they were in the "How careful" box).
        data_gaps = []
        try:
            import datetime as _dt
            from etl.market_window import import_warnings, load_inputs, target_day, waiting_note
            with s.begin_nested():
                day = target_day(s, d)
                inp = load_inputs(s, day)
                waiting = waiting_note(day, inp["report_date"], _dt.date.today())
                data_gaps = ([waiting] if waiting else []) + inp["gaps"] + import_warnings(s, day)
        except Exception:
            log.exception("data gap check failed (non-fatal)")

        size_phrase = _RISK_SIZE_PHRASE.get(risk_label, "")
        if fired:
            top2 = fired[:2]
            detail_bits = "; ".join(g.get("detail") or g["label"] for g in top2)
            headline = f"{size_phrase} {detail_bits}".strip()
        else:
            # 2026-08-14 -- dropped the trailing "No risk gauges fired." --
            # the card's own gauge-list already renders that exact message
            # (app.js's `|| '<div class="ev-quiet">No gauges fired.</div>'`
            # fallback) right below this headline, so both were showing on
            # screen at once. User: "There is a redundance text here in risk
            # dial panel... Full size. No risk gauges fired. / No gauges
            # fired". Headline now stays just the size phrase.
            headline = size_phrase

        return {
            "as_of": d.isoformat(),
            "risk_budget": risk_budget,
            "risk_label": risk_label,
            "headline": headline,
            "fired": fired,
            "amber": amber,
            "quiet": quiet,
            "evaluable_weight": evaluable_weight,
            "fired_weight": fired_weight,
            "suggested_size_multiplier": round(risk_budget / 100.0, 2) if risk_budget is not None else None,
            "spx_avg_daily_pct_10d": spx_avg_daily_pct_10d,
            "stale_as_of": stale_as_of,
            "data_gaps": data_gaps,
            "trend_note": trend_note,
            "cap_title": cap_title,
            "cap_note": cap_note,
            "cap_keys": cap_keys,
            "sector_warn": sector_warn,
        }


# ---------------------------------------------------------------------------
# 6.1b GET /api/cockpit/risk-dial/{gauge_key}/exposure-detail
# GET /api/cockpit/risk-dial/all-exposure
# GET /api/cockpit/risk-dial/history
#
# Risk Detail screen support (drill-down modal + structural/historical
# charts). All three reuse the same dedup-by-position logic fixed in
# _gauge_exposure above -- exposure-detail just returns the uncapped row
# list instead of a top-3 summary, all-exposure runs it for every active
# gauge (not only fired ones), history reads drv_market_stat's own trailing
# rows. No new derive logic -- pure reads over what already exists daily.
# ---------------------------------------------------------------------------

def _name_quad(label: str, detail) -> str:
    """'... the Quad' -> '... the 60-day Quad 3', taking the number from the gauge's own detail line."""
    m = re.search(r"\bQuad ([1-4])\b", detail or "")
    return label.replace("the Quad", "the 60-day Quad " + m.group(1)) if m and label else label


def _name_month_quad(s, d, key: str, txt):
    """The lists-vs-playbook gauge uses one month's Quad (quad_switch_period), not the 60-day one -- say which."""
    q = _mr_current_quad_label(s, d) if key == "lists_quad_conflict" and txt else None
    if not q:
        return txt
    name = f"{calendar.month_name[quad_switch_period(s, d, 'monthly')['num']]}'s {q} playbook"
    return txt.replace("with Quad playbook", "with " + name).replace("with the Quad playbook", "with " + name)


def _gauge_info(s, d, gauge_key: str) -> dict:
    """2026-11-09: what the gauge popup shows at the top -- Fired / Not fired (that day), the plain description, the
    'Fires when' / 'Why it matters' bullets and the 'How it helps you' line. Works for every gauge, fired or quiet."""
    row = s.execute(text(
        "SELECT label, weight, help, how_helps FROM ref_risk_gauge WHERE gauge_key = :k"), {"k": gauge_key}).mappings().first()
    gauges = _jsonb(s.execute(text(
        "SELECT gauges_fired FROM drv_market_stat WHERE as_of_date = :d"), {"d": d}).scalar()) or []
    cur = next((g for g in gauges if g.get("key") == gauge_key), None)
    lines = [ln for ln in str(row["help"] or "").split("\n") if ln.strip()]
    return {
        "label": _name_month_quad(s, d, gauge_key, _name_quad(row["label"], (cur or {}).get("detail"))),
        "weight": float(row["weight"]) if row["weight"] is not None else None,
        "fired": (cur or {}).get("fired"),          # True / False / None (not evaluated that day)
        "detail": _name_month_quad(s, d, gauge_key, (cur or {}).get("detail")),
        "amber": (cur or {}).get("amber"),            # 2026-11-21: the "elevated, not worsening" note, when that state applies
        "description": next((ln for ln in lines if not ln.startswith("- ")), None),
        "bullets": [ln[2:] for ln in lines if ln.startswith("- ")],
        "how_helps": row["how_helps"],
    }


@router.get("/api/cockpit/risk-dial/{gauge_key}/exposure-detail")
def get_gauge_exposure_detail(gauge_key: str, date: Optional[str] = Query(None)):
    d = _resolve_date(date)
    with session_scope() as s:
        gauge_row = s.execute(text(
            "SELECT label FROM ref_risk_gauge WHERE gauge_key = :k"
        ), {"k": gauge_key}).mappings().first()
        if not gauge_row:
            raise HTTPException(status_code=404, detail=f"unknown gauge_key {gauge_key!r}")
        info = _gauge_info(s, d, gauge_key)

        trans = s.execute(text(
            "SELECT axis, category FROM ref_gauge_transmission WHERE gauge_key = :k"
        ), {"k": gauge_key}).all()
        if not trans:
            return {"as_of": d.isoformat(), "gauge_key": gauge_key, "label": info["label"], "gauge": info,
                    "dollar": None, "pct": None, "categories": [], "positions": []}

        sector_cats = [c for a, c in trans if a == "sector"]
        asset_cats = [c for a, c in trans if a == "asset_class"]
        style_cats = [c for a, c in trans if a == "style"]

        total_value = s.execute(text(
            "SELECT SUM(market_value) FROM drv_category_perf "
            "WHERE axis = 'asset_class' AND as_of_date = :d"
        ), {"d": d}).scalar()
        total_value = float(total_value) if total_value else None

        # 2026-08-08 -- cost_basis/gain_dollar carried through for the
        # popup's %gain/loss column, same as get_factor_exposure_detail.
        # 2026-08-08 -- Account column uses ref_accounts.short_name only
        # (e.g. "IRA", "HSA", "F-M") instead of the raw hist_cs.account
        # string / composite Fidelity name -- user: "popup -> left column
        # grid (stock listing) -> use account desc". Falls back to the raw
        # value when an account has no short_name mapped.
        # 2026-08-09 BUGFIX -- sector/asset_class now COALESCE(drv_ma,
        # ref_sector) instead of drv_ma alone, matching etl/derive_
        # category_perf.py::_build_category_map's own precedence (drv_ma
        # first, ref_sector fallback). drv_ma only has rows for symbols in
        # the CURRENT day's hist_td/TOSD universe (drv_symbols) -- a symbol
        # ToS never exports at all (e.g. GSL, held but not ToS-tracked)
        # never gets a drv_ma row no matter what, so this popup was one
        # symbol short of the aggregate grid card (which already reads
        # ref_sector via _build_category_map) whenever that happened.
        # Purely additive/fallback -- once a symbol DOES get a real drv_ma
        # row (e.g. after being added to a ToS export), that value wins
        # automatically, no behavior change. User: "fix it. Keep in mind i
        # will be adding the new stock symbols to tos exports. Not sure if
        # your fix is going to affect that" -- it doesn't.
        rows = s.execute(text("""
            WITH pos AS (
              SELECT hist_cs.tos_symbol, COALESCE(ra.short_name, hist_cs.account) AS account,
                     market_value AS mv, cost_basis AS cb, gain_dollar AS gl, qty
              FROM hist_cs
              LEFT JOIN ref_accounts ra ON ra.account_number = hist_cs.account
              WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date <= :d)
                AND account NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
              UNION ALL
              SELECT hist_f.tos_symbol,
                     COALESCE(ra.short_name, hist_f.account_name, hist_f.account_number) AS account,
                     hist_f.current_value AS mv,
                     hist_f.cost_basis_total AS cb, hist_f.total_gl_dollar AS gl, hist_f.qty
              FROM hist_f
              LEFT JOIN ref_accounts ra ON ra.account_number = hist_f.account_number
              WHERE hist_f.snapshot_date = (SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d)
                AND COALESCE(ra.is_active, TRUE) = TRUE
            ), agg AS (SELECT tos_symbol, account, SUM(mv) AS mv, SUM(cb) AS cb, SUM(gl) AS gl, SUM(qty) AS qty
                       FROM pos GROUP BY tos_symbol, account)
            SELECT a.tos_symbol, a.account, a.mv, a.cb, a.gl, a.qty,
                   COALESCE(m.sector, rs.equity_sector) AS sector,
                   COALESCE(m.asset_class, rs.asset_class) AS asset_class,
                   ms.style_stances
            FROM agg a
            LEFT JOIN drv_ma m ON m.tos_symbol = a.tos_symbol AND m.as_of_date = :d
            LEFT JOIN drv_macro_score ms ON ms.tos_symbol = a.tos_symbol AND ms.as_of_date = :d
            LEFT JOIN ref_sector rs ON rs.ticker = a.tos_symbol
            WHERE LOWER(TRIM(COALESCE(m.sector, rs.equity_sector))) = ANY(:sector_cats)
               OR LOWER(TRIM(COALESCE(m.asset_class, rs.asset_class))) = ANY(:asset_cats)
               OR EXISTS (
                    SELECT 1 FROM jsonb_array_elements(COALESCE(ms.style_stances, '[]'::jsonb)) e
                    WHERE e->>'label' = ANY(:style_cats)
                  )
            ORDER BY a.mv DESC
        """), {"d": d, "sector_cats": _lc(sector_cats), "asset_cats": _lc(asset_cats),
               "style_cats": style_cats}).mappings().all()
        yesterday_map = _yesterday_by_symbol_account(s, d)

        sector_cats_lc, asset_cats_lc = _lc(sector_cats), _lc(asset_cats)
        positions, dollar = [], 0.0
        for r in rows:
            mv = float(r["mv"] or 0)
            dollar += mv
            if (r["sector"] or "").strip().lower() in sector_cats_lc:
                tag = r["sector"]
            elif (r["asset_class"] or "").strip().lower() in asset_cats_lc:
                tag = r["asset_class"]
            else:
                stances = _jsonb(r["style_stances"]) or []
                tag = ", ".join(sorted({e["label"] for e in stances if e.get("label") in style_cats}))
            cb, gl = r["cb"], r["gl"]
            gain_dollar = round(float(gl), 2) if gl is not None else None
            gain_pct = round(float(gl) / float(cb) * 100.0, 2) if (cb and gl is not None) else None
            # 2026-08-08 -- broker's own daily gain/loss, from YESTERDAY's
            # snapshot (_yesterday_by_symbol_account), not this row's own --
            # same distinction etl/derive_category_perf.py::
            # _eod_actual_change draws for the category-level
            # "Yesterday" column. User request: "Can the popups include
            # these numbers for each stock?"
            yd, ypct = yesterday_map.get((r["tos_symbol"], r["account"]), (None, None))
            yesterday_dollar = round(float(yd), 2) if yd is not None else None
            yesterday_pct = round(float(ypct), 2) if ypct is not None else None
            positions.append({"symbol": r["tos_symbol"], "account": r["account"],
                               "dollar": round(mv, 2), "tag": tag,
                               "qty": round(float(r["qty"]), 2) if r["qty"] is not None else None,
                               "gain_dollar": gain_dollar, "gain_pct": gain_pct,
                               "yesterday_dollar": yesterday_dollar, "yesterday_pct": yesterday_pct})

        # 2026-08-08 -- closed/sold positions (this fiscal year), same
        # sector/asset_class/style OR-union as the open-position query
        # above, tagged closed:true with $0 current exposure (excluded from
        # `dollar`/`pct` totals -- they're realized, not live) and
        # realized_gain_dollar/pct + sell_date instead of gain_dollar/pct.
        # Still clickable in the UI for the Daily gain/loss chart, which
        # already has history up through the sell date regardless.
        # User: "is there a way i can see closed/sold positions also in
        # these dashboard graphs".
        closed_rows = s.execute(text(f"""
            WITH {_closed_positions_base(d)}
            SELECT c.tos_symbol, c.account, c.sell_date, c.gl, c.glpct, c.shares_sold,
                   COALESCE(m.sector, rs.equity_sector) AS sector,
                   COALESCE(m.asset_class, rs.asset_class) AS asset_class,
                   ms.style_stances
            FROM closed c
            {_CLOSED_CLASSIFY_JOIN}
            WHERE LOWER(TRIM(COALESCE(m.sector, rs.equity_sector))) = ANY(:sector_cats)
               OR LOWER(TRIM(COALESCE(m.asset_class, rs.asset_class))) = ANY(:asset_cats)
               OR EXISTS (
                    SELECT 1 FROM jsonb_array_elements(COALESCE(ms.style_stances, '[]'::jsonb)) e
                    WHERE e->>'label' = ANY(:style_cats)
                  )
            ORDER BY c.sell_date DESC
        """), {"d": d, "sector_cats": sector_cats_lc, "asset_cats": asset_cats_lc,
               "style_cats": style_cats}).mappings().all()
        for r in closed_rows:
            if (r["sector"] or "").strip().lower() in sector_cats_lc:
                tag = r["sector"]
            elif (r["asset_class"] or "").strip().lower() in asset_cats_lc:
                tag = r["asset_class"]
            else:
                stances = _jsonb(r["style_stances"]) or []
                tag = ", ".join(sorted({e["label"] for e in stances if e.get("label") in style_cats}))
            gl = r["gl"]
            positions.append({
                "symbol": r["tos_symbol"], "account": r["account"], "tag": tag,
                "closed": True, "sell_date": r["sell_date"].isoformat(),
                "dollar": 0.0,
                "shares_sold": round(float(r["shares_sold"]), 2) if r["shares_sold"] is not None else None,
                "realized_gain_dollar": round(float(gl), 2) if gl is not None else None,
                "realized_gain_pct": round(float(r["glpct"]), 2) if r["glpct"] is not None else None,
            })

        return {
            "as_of": d.isoformat(),
            "gauge_key": gauge_key,
            "label": info["label"],
            "gauge": info,
            "dollar": round(dollar, 2),
            "pct": round(dollar / total_value * 100.0, 2) if total_value else None,
            "categories": sorted(set(sector_cats + asset_cats + style_cats)),
            "positions": positions,
        }


@router.get("/api/cockpit/risk-dial/all-exposure")
def get_all_gauge_exposure(date: Optional[str] = Query(None)):
    d = _resolve_date(date)
    with session_scope() as s:
        gauges = s.execute(text(
            "SELECT gauge_key, label, weight FROM ref_risk_gauge "
            "WHERE is_active ORDER BY weight DESC, label"
        )).mappings().all()

        row = s.execute(text(
            "SELECT gauges_fired FROM drv_market_stat WHERE as_of_date = :d"
        ), {"d": d}).mappings().first()
        gf = (_jsonb(row["gauges_fired"]) if row else None) or []
        fired_map = {g["key"]: g.get("fired") for g in gf}

        total_value = s.execute(text(
            "SELECT SUM(market_value) FROM drv_category_perf "
            "WHERE axis = 'asset_class' AND as_of_date = :d"
        ), {"d": d}).scalar()
        total_value = float(total_value) if total_value else None

        out = []
        for g in gauges:
            exp = _gauge_exposure(s, d, g["gauge_key"], total_value)
            out.append({
                "gauge_key": g["gauge_key"], "label": g["label"], "weight": float(g["weight"]),
                "fired": fired_map.get(g["gauge_key"]),
                "has_mapping": exp is not None,
                "dollar": exp["dollar"] if exp else None,
                "pct": exp["pct"] if exp else None,
            })
        return {"as_of": d.isoformat(), "gauges": out}


@router.get("/api/cockpit/risk-dial/history")
def get_risk_dial_history(days: int = Query(90, ge=1, le=365), date: Optional[str] = Query(None)):
    d = _resolve_date(date)
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT as_of_date, risk_budget, risk_label, gauges_fired
            FROM drv_market_stat WHERE as_of_date <= :d
            ORDER BY as_of_date DESC LIMIT :n
        """), {"d": d, "n": days}).mappings().all()

    history = []
    for r in reversed(rows):
        gf = _jsonb(r["gauges_fired"]) or []
        fired_keys = [g["key"] for g in gf if g.get("fired") is True]
        history.append({
            "as_of": r["as_of_date"].isoformat(),
            "risk_budget": r["risk_budget"],
            "risk_label": r["risk_label"],
            "fired": fired_keys,
        })
    return {"as_of": d.isoformat(), "days": days, "history": history}


@router.get("/api/cockpit/spx-realized-vol")
def get_spx_realized_vol(days: int = Query(126, ge=20, le=500), date: Optional[str] = Query(None)):
    """1-month / 3-month SPX realized vol + SPX daily % change, last `days` trading days."""
    from etl.derive_market_stat import _load_spx_ohlc, _close_to_close, cross_tomorrow
    d = _resolve_date(date)
    with session_scope() as s:
        px = [(r["as_of_date"], float(r["last_price"])) for r in _load_spx_ohlc(s, d)]
    rets = [math.log(b[1] / a[1]) for a, b in zip(px, px[1:])]
    f = lambda v: None if v is None else round(float(v), 3)
    rows = [[px[i][0].isoformat(), f(_close_to_close(rets[:i], 21)), f(_close_to_close(rets[:i], 63)),
             f((px[i][1] / px[i - 1][1] - 1) * 100)] for i in range(max(1, len(px) - days), len(px))]
    # 2026-12-01, user-directed: can 1M fall below 3M at tomorrow's close? (etl/derive_market_stat.py::cross_tomorrow)
    return {"as_of": d.isoformat(), "days": days, "tomorrow": cross_tomorrow(rets), "rows": rows}


# 2026-12-01, user-directed: Calendar panel (web/calendar_panel.js), below the Themes grid. One call returns everything dated in a range:
# economic releases / expirations (ref_calendar_event), holidays + 1 PM closes, earnings (held first), and the month-end window.
# Display only. "picked" = the types chosen in the E.IND picker (dashboard_calendar_types); the rest are returned unpicked (grey dots).
_CAL_FED = {"Fed Meeting", "FMOC Minutes", "Jackson hole fed speech", "Beige Book"}
_CAL_LABEL = {"NFP": "Jobs report", "Unemp Rate": "Unemployment", "UM Cons": "UMich sentiment", "Fed Meeting": "Fed meeting",
              "FMOC Minutes": "Fed minutes", "Monthly Exp": "Monthly options exp", "Qtly Exp": "Quarterly exp",
              "Vix Expiration": "VIX expiration", "ISM Mfg": "ISM manufacturing", "ISM Svcs": "ISM services",
              "ADP NFP": "ADP jobs", "JOLTS": "Job openings"}


def _month_end_days(start, end, hol):
    """{date: label} for the last 4 trading days of every month touching [start, end] (matches the Risk Dial's month_end_window)."""
    from datetime import date as _d
    from etl.market_date import is_trading_day
    out, y, m = {}, start.year, start.month
    while (y, m) <= (end.year, end.month):
        last = (_d(y + (m == 12), m % 12 + 1, 1) - timedelta(days=1))
        days, d = [], last
        while len(days) < 4 and d.month == m:
            if is_trading_day(d, hol):
                days.append(d)
            d -= timedelta(days=1)
        for i, dd in enumerate(sorted(days)):
            out[dd] = "Quarter end" if (i == len(days) - 1 and m in (3, 6, 9, 12)) else "Month-end window"
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    return out


@router.get("/api/cockpit/calendar")
def get_calendar(start: str = Query(...), end: str = Query(...), date: Optional[str] = Query(None)):
    from datetime import datetime as _dt
    from etl.market_date import market_calendar
    try:
        a, b = _dt.strptime(start, "%Y-%m-%d").date(), _dt.strptime(end, "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(422, "start/end must be YYYY-MM-DD")
    if b < a or (b - a).days > 62:
        raise HTTPException(422, "range must be 0-62 days")
    from etl.market_window import TAGS, date_tags, is_major, playbook
    d = _resolve_date(date)
    hol, early = market_calendar()
    with session_scope() as s:
        rows = s.execute(text("SELECT event_date, category FROM ref_calendar_event WHERE event_date BETWEEN :a AND :b "
                              "ORDER BY event_date, category"), {"a": a, "b": b}).all()
        raw = s.execute(text("SELECT setting_value FROM ref_settings WHERE setting_name = 'dashboard_calendar_types'")).scalar()
    picked = {c.strip() for c in raw.split(",") if c.strip()} if raw else {"CPI YOY", "CPI MoM", "Fed Meeting", "FMOC Minutes", "PCE", "NFP"}
    days: dict = {}

    def day(k):
        return days.setdefault(k.isoformat(), {"events": [], "holiday": None, "early": None, "heavy": False})
    cpi: dict = {}
    for ed, cat in rows:
        if cat.upper().startswith("CPI"):
            cpi.setdefault(ed, []).append(cat)
            continue
        day(ed)["events"].append({
            "kind": "fed" if cat in _CAL_FED else ("exp" if "exp" in cat.lower() else "econ"),
            "label": cat, "alias": _CAL_LABEL.get(cat), "cat": cat, "picked": cat in picked})
    for ed, cats in cpi.items():       # the four CPI lines are one release
        day(ed)["events"].append({"kind": "econ", "label": "CPI", "cat": "CPI", "picked": any(c in picked for c in cats),
                                  "alias": "Consumer prices (inflation)", "detail": sorted(cats)})
    for k, v in list(days.items()):
        cats = {e["cat"] for e in v["events"]}
        v["heavy"] = is_major(cats)
    # 2026-12-01, user-directed: the holiday's own name ("Christmas Day: closed", "Christmas Eve: closes 1 PM")
    with session_scope() as s3:
        hnames = {r[0]: r[1] for r in s3.execute(text("SELECT holiday_date, description FROM ref_holiday WHERE holiday_date BETWEEN :a AND :b"), {"a": a, "b": b}).all()}
        enames = {r[0]: r[1] for r in s3.execute(text("SELECT close_date, description FROM ref_early_close WHERE close_date BETWEEN :a AND :b"), {"a": a, "b": b}).all()}
    nm = lambda t: (t or "").replace("�", "'").strip()
    for hd in hol:
        if a <= hd <= b:
            day(hd)["holiday"] = (nm(hnames.get(hd)) + ": closed") if nm(hnames.get(hd)) else "Market closed"
    for ed, ct in early.items():
        if a <= ed <= b:
            try:
                t = "closes " + ct.strftime("%I:%M %p").lstrip("0").replace(":00", "")
            except Exception:
                t = "early close"
            day(ed)["early"] = (nm(enames.get(ed)) + ": " + t) if nm(enames.get(ed)) else t.capitalize()
    # 2026-12-05 -- window labels (etl/market_window.py). Monthly / VIX / quarter-end expiry already show as expiration chips.
    try:
        with session_scope() as s5:
            book = playbook(s5)
        is_open = lambda x: x.weekday() < 5 and x not in hol
        shown = ("TRIPLE_WITCHING", "PRE_EXPIRY_SUPPORT", "WINDOW_OF_WEAKNESS", "SANTA_RALLY", "NEW_YEAR_MONEY")
        x = a
        while x <= b:
            tags = [t for t in date_tags(x, is_open) if t in shown]
            if tags:
                day(x)["window"] = [{"tag": t, "label": TAGS[t], "note": (book.get(t) or {}).get("note")} for t in tags]
            x += timedelta(days=1)
    except Exception as e:      # tables missing before init_db
        log.warning("calendar windows: %s", e)
    for md, lab in _month_end_days(a, b, hol).items():
        if a <= md <= b:
            day(md)["events"].append({"kind": "cal", "label": lab, "cat": lab, "picked": True})
    # earnings: held names one chip each, everyone else one combined chip (symbols in `detail`)
    from api.routers.health import get_dashboard_symbol_earnings
    try:
        earn = get_dashboard_symbol_earnings(date=d.isoformat(), days_ahead=90, limit=400, symbols=None, universe="signals")
    except Exception:
        earn = []
    others: dict = {}
    for r in earn:
        try:
            ed = _dt.strptime(r["event_date"], "%Y-%m-%d").date()
        except Exception:
            continue
        if not (a <= ed <= b):
            continue
        if r["held"]:
            day(ed)["events"].append({"kind": "own", "label": f"{r['symbol']} earnings", "cat": "Earnings", "picked": True, "symbol": r["symbol"]})
        else:
            others.setdefault(ed, []).append(r["symbol"])
    for ed, syms in others.items():
        day(ed)["events"].append({"kind": "earn", "label": f"{len(syms)} other earnings", "cat": "Earnings", "picked": True, "detail": sorted(syms)})
    try:          # 2026-12-02, user: own notes / events on any day
        with session_scope() as s4:
            for nid, nd, nt in s4.execute(text("SELECT id, note_date, note FROM user_calendar_note WHERE note_date BETWEEN :a AND :b ORDER BY note_date, id"),
                                          {"a": a, "b": b}).all():
                day(nd).setdefault("notes", []).append({"id": nid, "text": nt})
    except Exception as e:      # table missing before init_db
        log.warning("calendar notes: %s", e)
    return {"as_of": d.isoformat(), "start": a.isoformat(), "end": b.isoformat(), "days": days}


@router.post("/api/cockpit/calendar/notes")
def add_calendar_note(body: dict = Body(...)):
    from datetime import datetime as _dt
    txt = str(body.get("text") or "").strip()
    try:
        nd = _dt.strptime(str(body.get("date") or ""), "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(422, "date must be YYYY-MM-DD")
    if not txt:
        raise HTTPException(422, "Type a note.")
    with session_scope() as s:
        nid = s.execute(text("INSERT INTO user_calendar_note (note_date, note) VALUES (:d, :t) RETURNING id"), {"d": nd, "t": txt[:300]}).scalar()
    return {"id": nid}


@router.patch("/api/cockpit/calendar/notes/{nid}")
def edit_calendar_note(nid: int, body: dict = Body(...)):
    txt = str(body.get("text") or "").strip()
    if not txt:
        raise HTTPException(422, "A note cannot be empty. Use Delete to remove it.")
    with session_scope() as s:
        s.execute(text("UPDATE user_calendar_note SET note = :t WHERE id = :i"), {"t": txt[:300], "i": nid})
    return {"ok": True}


@router.delete("/api/cockpit/calendar/notes/{nid}")
def delete_calendar_note(nid: int):
    with session_scope() as s:
        s.execute(text("DELETE FROM user_calendar_note WHERE id = :i"), {"i": nid})
    return {"ok": True}


@router.get("/api/cockpit/yield-curve")
def get_yield_curve(days: int = Query(1100, ge=30, le=4000), date: Optional[str] = Query(None)):
    """2Y / 10Y / 30Y Treasury yields and the 10Y-2Y spread (FRED, hist_macro), last `days` calendar days up to the anchor date.
    rows = [date, dgs2, dgs10, t10y2y, dgs30, live]; a series is null on a day FRED has not published it yet (yields trail the spread).
    2026-11-13, user: FRED's yield closes trail the live quotes by days, so for every day after a series' last FRED close (and for the 30Y, which
    FRED may not hold yet) the value comes from the stored daily quote (drv_quote: DGS2:FRED / TNX:CGI / TYX:CGI, x10 scale lifted to percent).
    `live` = the series keys on that row that came from a quote ('y2', 'y10', 'y30'); the spread is 10Y minus 2Y on a day FRED has no spread."""
    from datetime import timedelta as _td
    d = _resolve_date(date)
    lo = d - _td(days=days)
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT obs_date, series_id, value FROM hist_macro
            WHERE series_id IN ('DGS2', 'DGS10', 'DGS30', 'T10Y2Y') AND value IS NOT NULL
              AND obs_date <= :d AND obs_date >= :lo
            ORDER BY obs_date
        """), {"d": d, "lo": lo}).all()
        qrows = s.execute(text("""
            SELECT as_of_date, tos_symbol, last_price FROM drv_quote
            WHERE tos_symbol IN ('DGS2:FRED', 'TNX:CGI', 'TYX:CGI') AND last_price IS NOT NULL
              AND as_of_date <= :d AND as_of_date >= :lo
            ORDER BY as_of_date
        """), {"d": d, "lo": lo}).all()
    by = {}
    last = {}
    for dt, sid, v in rows:
        by.setdefault(dt.isoformat(), {})[sid] = round(float(v), 3)
        if last.get(sid) is None or dt.isoformat() > last[sid]:
            last[sid] = dt.isoformat()
    qmap = {"DGS2:FRED": ("DGS2", "y2"), "TNX:CGI": ("DGS10", "y10"), "TYX:CGI": ("DGS30", "y30")}
    live = {}
    for dt, sym, px in qrows:
        sid, key = qmap[sym]
        k = dt.isoformat()
        if last.get(sid) is not None and k <= last[sid]:
            continue   # FRED has this day (or a later one): keep the official close
        v = float(px)
        v = v / 10.0 if v >= 15 else v   # the quote is sometimes on the x10 index scale
        by.setdefault(k, {})[sid] = round(v, 3)
        live.setdefault(k, []).append(key)
    for k, v in by.items():
        if "T10Y2Y" not in v and v.get("DGS2") is not None and v.get("DGS10") is not None and (last.get("T10Y2Y") is None or k > last["T10Y2Y"]):
            v["T10Y2Y"] = round(v["DGS10"] - v["DGS2"], 3)
    # 2026-11-13, user: the table's "High" column is the highest level SINCE 2000 (all-time highs from 1981 were too far away to be useful).
    # From hist_macro; the 30Y shows "--" until its FRED history (DGS30) is loaded: python -m etl.fetch_macro --series DGS30 --full
    highs = {}
    with session_scope() as s2:
        for key, sid in (("y2", "DGS2"), ("y10", "DGS10"), ("y30", "DGS30"), ("sp", "T10Y2Y")):
            r = s2.execute(text("SELECT value, obs_date FROM hist_macro WHERE series_id = :s AND value IS NOT NULL AND obs_date >= DATE '2000-01-01' "
                                "ORDER BY value DESC, obs_date DESC LIMIT 1"), {"s": sid}).first()
            if r:
                highs[key] = {"v": round(float(r[0]), 2), "d": r[1].isoformat()}
    return {"as_of": d.isoformat(), "highs": highs,
            "rows": [[k, v.get("DGS2"), v.get("DGS10"), v.get("T10Y2Y"), v.get("DGS30"), live.get(k, [])] for k, v in sorted(by.items())]}


@router.get("/api/cockpit/move-vix")
def get_move_vix(days: int = Query(400, ge=30, le=4000), date: Optional[str] = Query(None)):
    """Volatility panel: MOVE (bond vol), VIX, VXN (Nasdaq), RVX (Russell), GVZ (gold) and OVX (oil) daily closes from hist_td
    (drv_quote repeats the prior day on many days), plus the dashboard's own zone lines from ref_vol_threshold.
    rows = [date, move, vix, vxn, rvx, gvz, ovx]; a value is null on a day that symbol was not exported."""
    from datetime import timedelta as _td
    d = _resolve_date(date)
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT DISTINCT ON (export_date, tos_symbol) export_date, tos_symbol, last_price
            FROM hist_td
            WHERE tos_symbol IN ('MOVE:GIF', 'VIX', 'VXN:CGI', 'RVX', 'GVZ:CGI', 'OVX:CGI') AND last_price IS NOT NULL AND last_price > 0
              AND export_date <= :d AND export_date >= :lo
            ORDER BY export_date, tos_symbol, sequence DESC
        """), {"d": d, "lo": d - _td(days=days)}).all()
        th = s.execute(text(
            "SELECT tos_symbol, low, high FROM ref_vol_threshold "
            "WHERE tos_symbol IN ('MOVE:GIF', 'VIX', 'VXN:CGI', 'RVX', 'GVZ:CGI', 'OVX:CGI')")).all()
    by = {}
    for dt, sym, v in rows:
        by.setdefault(dt.isoformat(), {})[sym] = round(float(v), 3)
    return {"as_of": d.isoformat(),
            "thresholds": {t[0]: {"low": float(t[1]), "high": float(t[2])} for t in th},
            "rows": [[k, v.get("MOVE:GIF"), v.get("VIX"), v.get("VXN:CGI"), v.get("RVX"), v.get("GVZ:CGI"), v.get("OVX:CGI")]
                     for k, v in sorted(by.items())]}


@router.get("/api/cockpit/credit")
def get_credit(days: int = Query(1100, ge=60, le=4000), date: Optional[str] = Query(None)):
    """Credit panel: high-yield spread (ICE BofA HY OAS), the High Yield Total Return Index rebased to 100 on the first day of the
    window, and the BBB spread (ICE BofA BBB effective yield minus the 10-year Treasury yield). All FRED (hist_macro); each trails by a
    day. rows = [date, hy_oas, hy_total_return_rebased, bbb_spread]; a value is null on a day FRED has not published that series."""
    from datetime import timedelta as _td
    d = _resolve_date(date)
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT obs_date, series_id, value FROM hist_macro
            WHERE series_id IN ('BAMLH0A0HYM2', 'BAMLHYH0A0HYM2TRIV', 'BAMLC0A4CBBBEY', 'DGS10')
              AND value IS NOT NULL AND obs_date <= :d AND obs_date >= :lo
            ORDER BY obs_date
        """), {"d": d, "lo": d - _td(days=days)}).all()
    by = {}
    for dt, sid, v in rows:
        by.setdefault(dt.isoformat(), {})[sid] = float(v)
    first_tr = next((v["BAMLHYH0A0HYM2TRIV"] for k, v in sorted(by.items()) if "BAMLHYH0A0HYM2TRIV" in v), None)
    out = []
    for k, v in sorted(by.items()):
        hy = v.get("BAMLH0A0HYM2")
        tr = v.get("BAMLHYH0A0HYM2TRIV")
        bbb = round(v["BAMLC0A4CBBBEY"] - v["DGS10"], 3) if "BAMLC0A4CBBBEY" in v and "DGS10" in v else None
        if hy is None and tr is None and bbb is None:
            continue
        out.append([k, None if hy is None else round(hy, 3),
                    None if (tr is None or not first_tr) else round(tr / first_tr * 100, 3), bbb])
    return {"as_of": d.isoformat(), "rows": out}


_MOMENTUM_SYMS = ["MTUM", "SPX", "RSP", "QQQ", "SMH", "SPHB"]


@router.get("/api/cockpit/momentum")
def get_momentum(days: int = Query(400, ge=30, le=4000), date: Optional[str] = Query(None)):
    """Momentum panel: daily closes (hist_td) of MTUM, SPX, RSP, QQQ, SMH and SPHB for the last `days` calendar days. A symbol is
    returned only if it has a close on at least 80% of the days MTUM does, so SMH / SPHB appear on their own once their daily TOS
    export is healthy (SMH has been missing since Aug 2026; SPHB is not in the export yet). rows = [date, p1, p2, ...] in `syms` order."""
    from datetime import timedelta as _td
    d = _resolve_date(date)
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT DISTINCT ON (export_date, tos_symbol) export_date, tos_symbol, last_price, net_chng
            FROM hist_td
            WHERE tos_symbol = ANY(:syms) AND last_price IS NOT NULL AND last_price > 0
              AND export_date <= :d AND export_date >= :lo
            ORDER BY export_date, tos_symbol, sequence DESC
        """), {"syms": _MOMENTUM_SYMS, "d": d, "lo": d - _td(days=days)}).all()
    by, cnt = {}, {}
    from api._helpers import split_adjust as _split_adjust
    _per = {}
    for dt, sym, v, nc in rows:
        _per.setdefault(sym, []).append((dt, v, nc))
    for sym, pts in _per.items():   # restate pre-split closes (e.g. MTUM 4-for-1 on 2026-11-05)
        for (dt, _v, _nc), av in zip(pts, _split_adjust(pts)):
            by.setdefault(dt.isoformat(), {})[sym] = av
            cnt[sym] = cnt.get(sym, 0) + 1
    ref = cnt.get("MTUM", 0)
    syms = [x for x in _MOMENTUM_SYMS if ref and cnt.get(x, 0) >= 0.8 * ref]
    dates = sorted(k for k, v in by.items() if "MTUM" in v)
    return {"as_of": d.isoformat(), "syms": syms,
            "rows": [[k] + [by[k].get(x) for x in syms] for k in dates]}


_RETAIL_SYMS = ["BUZZ", "MEME", "GVIP"]
_RETAIL_MIN_DAYS = 10


@router.get("/api/cockpit/retail-sentiment")
def get_retail_sentiment(days: int = Query(400, ge=30, le=4000), date: Optional[str] = Query(None)):
    """Retail sentiment panel: daily closes (hist_td; older days from Yahoo in hist_quote_daily) of BUZZ, MEME and GVIP. A symbol is returned once it has at least
    `_RETAIL_MIN_DAYS` closes, so BUZZ and GVIP appear on their own as their daily TOS exports build up history. Rows start at the first
    day every returned symbol has a close, so the lines are comparable. rows = [date, p1, p2, ...] in `syms` order."""
    from datetime import timedelta as _td
    d = _resolve_date(date)
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT DISTINCT ON (export_date, tos_symbol) export_date, tos_symbol, last_price, net_chng
            FROM hist_td
            WHERE tos_symbol = ANY(:syms) AND last_price IS NOT NULL AND last_price > 0
              AND export_date <= :d AND export_date >= :lo
            ORDER BY export_date, tos_symbol, sequence DESC
        """), {"syms": _RETAIL_SYMS, "d": d, "lo": d - _td(days=days)}).all()
        # 2026-12-24, user: older closes downloaded from Yahoo, used only for days before our own exports start.
        older = s.execute(text("""
            SELECT symbol, obs_date, close FROM hist_quote_daily
            WHERE source = 'yfinance' AND symbol = ANY(:syms) AND close > 0 AND obs_date <= :d AND obs_date >= :lo
            ORDER BY symbol, obs_date
        """), {"syms": _RETAIL_SYMS, "d": d, "lo": d - _td(days=days)}).all()
    by, cnt = {}, {}
    from api._helpers import split_adjust as _split_adjust
    _per = {}
    for dt, sym, v, nc in rows:
        _per.setdefault(sym, []).append((dt, v, nc))
    for sym, pts in _per.items():   # restate pre-split closes (e.g. MTUM 4-for-1 on 2026-11-05)
        for (dt, _v, _nc), av in zip(pts, _split_adjust(pts)):
            by.setdefault(dt.isoformat(), {})[sym] = av
            cnt[sym] = cnt.get(sym, 0) + 1
    first = {sym: min(p[0] for p in pts) for sym, pts in _per.items()}
    for sym, dt, v in older:
        if sym not in first or dt < first[sym]:
            by.setdefault(dt.isoformat(), {})[sym] = float(v)
            cnt[sym] = cnt.get(sym, 0) + 1
    syms = [x for x in _RETAIL_SYMS if cnt.get(x, 0) >= _RETAIL_MIN_DAYS]
    dates = sorted(k for k, v in by.items() if syms and all(x in v for x in syms))
    return {"as_of": d.isoformat(), "syms": syms, "pending": [x for x in _RETAIL_SYMS if x not in syms],
            "rows": [[k] + [by[k][x] for x in syms] for k in dates]}


@router.get("/api/cockpit/jobless-claims")
def get_jobless_claims(days: int = Query(800, ge=60, le=4000), date: Optional[str] = Query(None)):
    """Jobless claims panel: weekly initial claims (FRED ICSA, hist_macro, week ending Saturday). rows = [date, claims, avg4]; avg4 is
    the average of that week and the three before it (null until four weeks exist). The 4 weeks of lead-in before the window start
    are used only for the average, so the first returned row already has one."""
    from datetime import timedelta as _td
    d = _resolve_date(date)
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT obs_date, value FROM hist_macro
            WHERE series_id = 'ICSA' AND value IS NOT NULL AND obs_date <= :d AND obs_date >= :lo
            ORDER BY obs_date
        """), {"d": d, "lo": d - _td(days=days + 28)}).all()
    vals = [(dt, float(v)) for dt, v in rows]
    cut = (d - _td(days=days)).isoformat()
    out = []
    for i, (dt, v) in enumerate(vals):
        if dt.isoformat() < cut:
            continue
        avg4 = round(sum(x for _, x in vals[i - 3:i + 1]) / 4, 1) if i >= 3 else None
        out.append([dt.isoformat(), v, avg4])
    return {"as_of": d.isoformat(), "rows": out}


@router.get("/api/cockpit/bbb-spread")
def get_bbb_spread(days: int = Query(1100, ge=60, le=4000), date: Optional[str] = Query(None)):
    """10-Year BBB Corporate Spread: ICE BofA BBB US Corporate effective yield minus the 10-year Treasury yield (both FRED, hist_macro;
    each trails by a day). rows = [date, bbb_spread, hy_spread]: one row per day where both BBB inputs exist; hy_spread is the ICE BofA
    High Yield option-adjusted spread for the same day, or null when that day has none."""
    from datetime import timedelta as _td
    d = _resolve_date(date)
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT obs_date, series_id, value FROM hist_macro
            WHERE series_id IN ('BAMLC0A4CBBBEY', 'DGS10', 'BAMLH0A0HYM2') AND value IS NOT NULL AND obs_date <= :d AND obs_date >= :lo
            ORDER BY obs_date
        """), {"d": d, "lo": d - _td(days=days)}).all()
    by = {}
    for dt, sid, v in rows:
        by.setdefault(dt.isoformat(), {})[sid] = float(v)
    return {"as_of": d.isoformat(),
            "rows": [[k, round(v["BAMLC0A4CBBBEY"] - v["DGS10"], 3), v.get("BAMLH0A0HYM2")] for k, v in sorted(by.items())
                     if "BAMLC0A4CBBBEY" in v and "DGS10" in v]}


_IVRV_GROUPS = [
    ("US equities", [("SPY", "S&P 500"), ("QQQ", "Nasdaq 100"), ("IWM", "Russell 2000"), ("XLB", "Materials"), ("XLC", "Communications"),
                     ("XLE", "Energy"), ("XLF", "Financials"), ("XLI", "Industrials"), ("XLK", "Technology"), ("XLP", "Staples"),
                     ("XLRE", "Real estate"), ("XLU", "Utilities"), ("XLV", "Health care"), ("XLY", "Discretionary"), ("XRT", "Retail")]),
    ("International", [("EEM", "Emerging markets"), ("EWJ", "Japan")]),
    ("Currencies", [("UUP", "US dollar"), ("FXE", "Euro"), ("FXB", "Pound"), ("FXY", "Yen")]),
    ("Commodities", [("GLD", "Gold"), ("UNG", "Natural gas"), ("SOYB", "Soybeans"), ("CPER", "Copper")]),
    ("Fixed income", [("TLT", "Treasury 20Y+"), ("IEF", "Treasury 7-10Y"), ("LQD", "IG corporate"), ("HYG", "High yield")]),
    ("Mega-cap", [("AAPL", "Apple"), ("AMZN", "Amazon"), ("GOOGL", "Alphabet"), ("META", "Meta"), ("MSFT", "Microsoft"),
                  ("NVDA", "Nvidia"), ("TSLA", "Tesla")]),
]


@router.get("/api/cockpit/ext-quotes")
def get_ext_quotes():
    """Pre-market / after-hours prices for the Macro Rail 'Ext' option. Display only (cache_ext_quote, see etl/yahoo_fetch.py::fetch_ext_quotes).
    During regular hours (9:30 ET to the close on trading days) returns no rows: the extended price is then out of date."""
    from datetime import datetime
    from etl.market_date import is_market_open
    try:
        from zoneinfo import ZoneInfo
        tz = ZoneInfo("America/New_York")
        now = datetime.now(tz)
    except Exception:
        tz = None
        now = datetime.utcnow()
    if is_market_open(now if tz else None):
        return {"market_open": True, "rows": {}}
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT tos_symbol, session, ext_price, ref_close, ext_pct, ext_time
            FROM cache_ext_quote WHERE fetched_at > now() - interval '3 days'
        """)).all()
    return {"market_open": False, "rows": {r[0]: {
        "sess": r[1], "px": float(r[2]), "ref": None if r[3] is None else float(r[3]),
        "pct": None if r[4] is None else float(r[4]),
        "t": r[5].astimezone(tz).strftime("%a %H:%M") if tz else None,
        "d": r[5].astimezone(tz).date().isoformat() if tz else None} for r in rows}}


@router.get("/api/cockpit/iv-rv")
def get_iv_rv(date: Optional[str] = Query(None)):
    """IV vs RV table: for each symbol the options-vs-actual-volatility premium (implied vol / TOS historical vol - 1, 5-day average of the
    daily ratio to smooth TOS's two-decimal rounding), the symbol's own median premium since 2026-04-01, the premium a week (5 trading
    days) and a month (21) ago, the IV rank, and whether actual volatility is <= 10% (rounding noise). Banding (Rich / Fair / Cheap
    against the symbol's own normal) is done in the panel. Symbols with fewer than 30 usable days since April are left out."""
    from statistics import median as _median
    d = _resolve_date(date)
    syms = [x for _, lst in _IVRV_GROUPS for x, _n in lst]
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT DISTINCT ON (export_date, tos_symbol) export_date, tos_symbol, imp_volatility, historical_vol, a_iv_percentile
            FROM hist_td
            WHERE tos_symbol = ANY(:syms) AND export_date >= DATE '2026-03-01' AND export_date <= :d
            ORDER BY export_date, tos_symbol, sequence DESC
        """), {"syms": syms, "d": d}).all()
    by = {}
    for dt, sym, iv, hv, ivp in rows:
        by.setdefault(sym, []).append((dt, iv, hv, ivp))
    out = []
    for grp, lst in _IVRV_GROUPS:
        for sym, name in lst:
            pts = [(dt, float(iv), float(hv), ivp) for dt, iv, hv, ivp in by.get(sym, [])
                   if iv is not None and hv is not None and float(iv) > 0 and float(hv) > 0 and dt >= __import__("datetime").date(2026, 4, 1)]
            if len(pts) < 30:
                continue
            ratios = [iv / hv for _dt, iv, hv, _ivp in pts]
            n = len(ratios)

            def avg(end):
                return None if end < 5 else sum(ratios[end - 5:end]) / 5

            last = pts[-1]
            out.append({"g": grp, "s": sym, "name": name, "iv": round(last[1] * 100, 1), "hv": round(last[2] * 100, 1),
                        "prem": round(avg(n), 3), "w1": None if avg(n - 5) is None else round(avg(n - 5), 3),
                        "m1": None if avg(n - 21) is None else round(avg(n - 21), 3), "med": round(_median(ratios), 3),
                        "ivp": None if last[3] is None else int(round(float(last[3]))), "noisy": last[2] <= 0.10,
                        "date": last[0].isoformat()})
    return {"as_of": d.isoformat(), "rows": out}


@router.get("/api/cockpit/peaks")
def get_peaks(date: Optional[str] = Query(None)):
    """2026-12-09, user-directed: 'Hi-Lo' radio on the Macro Rail. For every symbol the highest AND lowest daily price in the last
    6 months (183 days, up to the anchor date), the date of each, and how many trading sessions have passed since each. The panel
    works out '% below the high' and '% above the low' from the row's live price. Display only. Symbols with under 20 days of history
    are left out."""
    from datetime import timedelta
    d = _resolve_date(date)
    with session_scope() as s:
        rows = s.execute(text("""
            WITH x AS (
                SELECT DISTINCT ON (export_date, tos_symbol) export_date AS d, tos_symbol AS s, last_price AS p
                FROM hist_td
                WHERE export_date > :lo AND export_date <= :d AND last_price > 0
                ORDER BY export_date, tos_symbol, sequence DESC
            ), pk AS (
                SELECT DISTINCT ON (s) s, p AS hi, d AS hd FROM x ORDER BY s, p DESC, d DESC
            ), bt AS (
                SELECT DISTINCT ON (s) s, p AS lo, d AS ld FROM x ORDER BY s, p ASC, d DESC
            )
            SELECT pk.s, pk.hi, pk.hd, bt.lo, bt.ld,
                   COUNT(*) FILTER (WHERE x.d > pk.hd) AS hs, COUNT(*) FILTER (WHERE x.d > bt.ld) AS ls, COUNT(*) AS n
            FROM pk JOIN bt ON bt.s = pk.s JOIN x ON x.s = pk.s GROUP BY pk.s, pk.hi, pk.hd, bt.lo, bt.ld
        """), {"d": d, "lo": d - timedelta(days=183)}).all()
    return {"as_of": d.isoformat(), "rows": {r[0]: {"hi": float(r[1]), "date": r[2].isoformat(), "days": int(r[5]),
                                                     "lo": float(r[3]), "lo_date": r[4].isoformat(), "lo_days": int(r[6])}
                                              for r in rows if r[7] >= 20}}


# ---------------------------------------------------------------------------
# 6.2 GET /api/cockpit/events
# ---------------------------------------------------------------------------

@router.get("/api/cockpit/events")
def get_events(date: Optional[str] = Query(None)):
    d = _resolve_date(date)
    with session_scope() as s:
        rows = s.execute(text(
            "SELECT event_seq, event_type, severity, tos_symbol, pattern_key, "
            "title, legs, read_text, exposure FROM drv_market_event "
            "WHERE as_of_date = :d ORDER BY event_seq"
        ), {"d": d}).mappings().all()

    events, quiet_payload = [], None
    for r in rows:
        rd = dict(r)
        rd["legs"] = _jsonb(rd["legs"])
        rd["exposure"] = _jsonb(rd["exposure"])
        if rd["event_type"] == "quiet":
            quiet_payload = rd["exposure"] or {}
            continue
        # 2026-09-30, user-directed: hide (display only -- drv_market_event is
        # unchanged) the "<release> due <date>" calendar rows (already shown by the
        # OPEX/events line and the Economic Indicator panel) and trend flips with
        # no symbol ("None Trend flipped ...").
        if rd["event_type"] == "calendar":
            continue
        if rd["event_type"] == "trend_flip" and not rd.get("tos_symbol"):
            continue
        events.append(rd)

    if not events:
        payload = {"quiet": True, "instruments_checked": 0, "max_abs_z": None,
                   "max_z_symbol": None, "range_breaks": 0}
        if quiet_payload:
            payload.update(quiet_payload)
        payload["as_of"] = d.isoformat()
        return payload
    return {"as_of": d.isoformat(), "quiet": False, "events": events}


# ---------------------------------------------------------------------------
# 6.3 GET /api/cockpit/factor-scorecard
# ---------------------------------------------------------------------------

@router.get("/api/cockpit/factor-scorecard")
def get_factor_scorecard(date: Optional[str] = Query(None),
                         axis: str = Query("sector"),
                         accounts: Optional[str] = Query(
                             None, description="Comma-separated account_number values "
                             "(ref_accounts.account_number) to narrow the grid to. "
                             "Omit for the full portfolio (reads the pre-computed nightly "
                             "drv_category_perf table); when set, recomputes live for just "
                             "those accounts via etl.derive_category_perf._compute_category_rows "
                             "-- same TWR/flow-adjustment math, just filtered input.")):
    if axis not in ("sector", "asset_class", "style"):
        raise HTTPException(status_code=400, detail="axis must be sector|asset_class|style")
    d = _resolve_date(date)
    accounts_list = [a.strip() for a in accounts.split(",") if a.strip()] if accounts else None

    with session_scope() as s:
        if accounts_list:
            # 2026-08-09 -- Cockpit Accounts filter ("why can't you calculate
            # Today/MTD/QTD by account?"): live per-account recompute, same
            # function the nightly full-portfolio derive uses internally,
            # just given a narrower `accounts` list -- not a separate/
            # simplified $-only path. risk_budget/detail/verdict_note
            # handling below stays identical to the drv_category_perf path
            # so the rest of this function doesn't need two branches.
            from etl.derive_category_perf import _compute_category_rows
            computed = _compute_category_rows(s, d, accounts=accounts_list)
            rows = [r for r in computed if r["axis"] == axis]
            rows.sort(key=lambda r: (r["weight_pct"] is None, -(r["weight_pct"] or 0)))
        else:
            rows = s.execute(text(
                "SELECT * FROM drv_category_perf WHERE as_of_date = :d AND axis = :a "
                "ORDER BY weight_pct DESC NULLS LAST"
            ), {"d": d, "a": axis}).mappings().all()
        risk_budget = s.execute(text(
            "SELECT risk_budget FROM drv_market_stat WHERE as_of_date = :d"
        ), {"d": d}).scalar()

    out_rows, unmapped = [], None
    for r in rows:
        rd = dict(r)
        rd["detail"] = _jsonb(rd["detail"]) if accounts_list is None else rd.get("detail")
        note = (rd["detail"] or {}).get("verdict_note") or ""
        rd["risk_budget_cap_applied"] = "capped to HOLD" in note
        for k in ("as_of_date",):
            if k in rd and hasattr(rd[k], "isoformat"):
                rd[k] = rd[k].isoformat()
        if rd["category"] == "Unmapped":
            unmapped = rd
        elif rd["category"] == "Non-Equity (excluded)":
            # 2026-08-08 -- "Non-Equity (excluded)" (bond/gold/commodity/
            # crypto ETFs on the equity-only sector/style axes, see
            # etl/derive_category_perf.py::_categories_for) dropped from the
            # response entirely, so sector/style's row sum only ever totals
            # the equity sleeve, never the whole portfolio.
            # 2026-08-11 -- briefly reversed (included as an ordinary row,
            # so sector/style/asset_class totals would all match the whole
            # portfolio) -- user at the time: "all grids should have the
            # same totals as the stock universe is same" / "Own row, not
            # Unmapped."
            # 2026-08-14 -- re-reverted (back to dropped) -- user: "Sector
            # should include only equities from 'Asset Class', so
            # non-equity (excluded) probably shouldn't exist at all in the
            # sector." Still computed/persisted as its own row in
            # drv_category_perf either way (exhaustive-partition invariant,
            # auditable via SQL) -- this only controls what the API/UI
            # surfaces, same as before 2026-08-11.
            continue
        else:
            out_rows.append(rd)

    return {
        "as_of": d.isoformat(), "axis": axis, "risk_budget": risk_budget,
        "accounts": accounts_list,
        "rows": out_rows, "unmapped": unmapped,
    }


# ---------------------------------------------------------------------------
# 6.3b GET /api/cockpit/factor-scorecard/{axis}/{category}/exposure-detail
#
# TASK_139 -- same drill-down as the Risk Dial's gauge exposure-detail (Screen
# D of the design doc: a Factor Scorecard row click, not a fired gauge). Only
# one (axis, category) pair here instead of a gauge's multi-category OR union,
# so the query is simpler than _gauge_exposure/get_gauge_exposure_detail --
# no need to fold sector/asset_class/style together, just match the one axis.
# Reused as-is by the Portfolio screen's Category filter (Screen E) to build
# both the "Exposure by account" panel and the position-table narrowing --
# see web/portfolio.js -- so this response's positions list is deliberately
# generic (symbol/account/dollar), not Dashboard-specific.
# ---------------------------------------------------------------------------

@router.get("/api/cockpit/factor-scorecard/{axis}/{category}/exposure-detail")
def get_factor_exposure_detail(axis: str, category: str, date: Optional[str] = Query(None),
                               accounts: Optional[str] = Query(
                                   None, description="Comma-separated account_number values -- "
                                   "narrows this popup to match the Cockpit Accounts filter "
                                   "active on the $ grid the row was clicked from.")):
    if axis not in ("sector", "asset_class", "style", "beta"):
        raise HTTPException(status_code=400, detail="axis must be sector|asset_class|style|beta")
    d = _resolve_date(date)
    # 2026-08-09 BUGFIX -- this popup previously always showed ALL
    # accounts regardless of the Cockpit Accounts filter active on the $
    # grid it was opened from -- the filter narrowed the grid's own
    # numbers but the row-click popup ignored it entirely. Reuses the same
    # account_number-list filtering pattern as etl/derive_category_perf.py
    # ::_acct_clause (CS's `account` / F's `account_number` both store the
    # same domain as ref_accounts.account_number directly). User: "top 3
    # graphs -> also popups on the my accounts not considering the
    # filters (ex: one account)".
    accounts_list = [a.strip() for a in accounts.split(",") if a.strip()] if accounts else None
    cs_acct = " AND account = ANY(:accounts)" if accounts_list else ""
    # hist_f.account_number, qualified -- both call sites below LEFT JOIN
    # ref_accounts ra ON ra.account_number = hist_f.account_number, so an
    # unqualified "account_number" is ambiguous between the two tables
    # (caught live: psycopg.errors.AmbiguousColumn).
    f_acct = " AND hist_f.account_number = ANY(:accounts)" if accounts_list else ""
    with session_scope() as s:
        total_value = s.execute(text(
            "SELECT SUM(market_value) FROM drv_category_perf "
            "WHERE axis = 'asset_class' AND as_of_date = :d"
        ), {"d": d}).scalar()
        total_value = float(total_value) if total_value else None

        # 2026-08-09 BUGFIX -- Cash (asset_class axis) is classified via the
        # is_cash() SQL function (symbol/security_type/description text
        # patterns -- SPAXX**, "PENDING ACTIVITY", money-market
        # descriptions, etc; etl/derive_category_perf.py's own cash_keys
        # membership uses the exact same function), NOT via any drv_ma/
        # ref_sector asset_class column value -- no symbol has
        # asset_class='Cash' anywhere. The generic where_clause below
        # (COALESCE(m.asset_class, rs.asset_class) = :category) can
        # therefore never match a single row for category=Cash, even
        # though the aggregate grid card shows a real, large dollar figure
        # for it -- the popup silently returned $0/zero positions. Handled
        # as a dedicated early branch instead of teaching the generic
        # where_clause about is_cash(), since it's a completely different
        # matching mechanism (text patterns, not a column equality).
        # User: "asset class -> cash popup -> doesn't have data/details on
        # which account is holding how much or total cash amount".
        if axis == "asset_class" and category.strip().lower() == "cash":
            cash_rows = s.execute(text(f"""
                WITH pos AS (
                  SELECT hist_cs.tos_symbol, hist_cs.symbol,
                         COALESCE(ra.short_name, hist_cs.account) AS account,
                         market_value AS mv, hist_cs.security_type, hist_cs.description
                  FROM hist_cs
                  LEFT JOIN ref_accounts ra ON ra.account_number = hist_cs.account
                  WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date <= :d)
                    AND account NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
                    AND is_cash(symbol, security_type, description)
                    {cs_acct}
                  UNION ALL
                  SELECT hist_f.tos_symbol, hist_f.symbol,
                         COALESCE(ra.short_name, hist_f.account_name, hist_f.account_number) AS account,
                         hist_f.current_value AS mv, hist_f.type AS security_type, hist_f.description
                  FROM hist_f
                  LEFT JOIN ref_accounts ra ON ra.account_number = hist_f.account_number
                  WHERE hist_f.snapshot_date = (SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d)
                    AND COALESCE(ra.is_active, TRUE) = TRUE
                    AND is_cash(symbol, type, description)
                    {f_acct}
                )
                SELECT COALESCE(tos_symbol, symbol) AS symbol, account, SUM(mv) AS mv
                FROM pos GROUP BY COALESCE(tos_symbol, symbol), account
                ORDER BY mv DESC
            """), {"d": d, "accounts": accounts_list}).mappings().all()
            positions = [{"symbol": r["symbol"] or "CASH", "account": r["account"],
                          "dollar": round(float(r["mv"] or 0), 2),
                          "gain_dollar": None, "gain_pct": None,
                          "yesterday_dollar": None, "yesterday_pct": None}
                         for r in cash_rows]
            dollar = sum(p["dollar"] for p in positions)
            return {
                "as_of": d.isoformat(), "axis": axis, "category": category,
                "dollar": round(dollar, 2),
                "pct": round(dollar / total_value * 100.0, 2) if total_value else None,
                "positions": positions,
                "category_yesterday_pct": None, "sector_yesterday_pct": None,
            }

        # sector/asset_class match case-insensitively against drv_ma (see
        # _lc() docstring -- 'Health care' vs 'Health Care' is a real, live
        # variant); style labels come from a fixed vocabulary in
        # etl/derive_macro.py::_classify_style with no known case drift.
        # 2026-08-08 -- sector/style are equity-only axes (etl/derive_
        # category_perf.py::_categories_for excludes any symbol with a
        # KNOWN non-equity asset_class -- bond/gold/crypto/FX ETFs that
        # still carry a spurious GICS sector tag or beta/PE-derived style
        # tag from the data vendor, e.g. CLOX/CLOZ/BUXX tagging sector=
        # "Financials" despite being Fixed Income). This popup queried
        # hist_cs/hist_f directly and had no such filter, so a Sector/Style
        # row's exposure-detail popup could show non-equity holdings the
        # aggregate card itself had already excluded -- same exclusion
        # applied here (asset_class NULL/unknown still passes -- some real
        # equities have no asset_class tag but a valid sector, see
        # _categories_for's DESK/IPAY/NOBL/VYM docstring note).
        # 2026-08-09 -- COALESCE(m.*, rs.*) throughout below, not m.* alone
        # -- matches etl/derive_category_perf.py::_build_category_map's own
        # drv_ma-first/ref_sector-fallback precedence. drv_ma only has rows
        # for symbols in the CURRENT day's hist_td/TOSD universe
        # (drv_symbols); a symbol ToS never exports at all (e.g. GSL: held,
        # but not ToS-tracked) never gets a drv_ma row no matter what, so
        # this popup was one symbol short of the aggregate grid card
        # whenever that happened. Purely additive -- once a symbol gets a
        # real drv_ma row that value wins automatically (COALESCE order).
        # User: "fix it. Keep in mind i will be adding the new stock
        # symbols to tos exports. Not sure if your fix is going to affect
        # that" -- it doesn't.
        equity_only_clause = " AND (COALESCE(m.asset_class, rs.asset_class) IS NULL OR COALESCE(m.asset_class, rs.asset_class) = 'Equities')" \
            if axis in ("sector", "style") else ""
        category_param = category if axis in ("style", "beta") else category.strip().lower()
        # category.strip().lower(), not category_param -- category_param
        # preserves case for style (real labels like "Low Beta" are
        # case-sensitive), so comparing IT against a lowercase literal
        # would never match "Unmapped" for axis=style. beta's own labels
        # (Low/Mid/High/Unknown, from web/portfolio_mix.js's betaBuckets)
        # are matched via a Python dict below, not a SQL bind param, so
        # case is preserved here too though it's otherwise unused for beta.
        category_is_unmapped = category.strip().lower() == "unmapped"
        category_is_non_equity = category.strip().lower() == "non-equity (excluded)"
        # 2026-08-14 -- beta axis added for the Beta pie's exposure-detail
        # popup ("similar to other graphs"). Unlike sector/asset_class/
        # style, Beta buckets aren't a drv_ma/ref_sector column value --
        # they're a threshold bucket over drv_fundamentals.beta, matching
        # web/portfolio_mix.js::pmRenderCoreMix's OWN bucketing exactly
        # (Low <=0.7, High >=1.5, else Mid; NULL/missing -> Unknown) so this
        # popup's positions always sum to the same $ the pie slice shows.
        # No equity_only_clause -- the Beta pie includes bonds/gold ETFs
        # too, unlike Sector. Cash excluded below (cash_exclude_clause) --
        # the frontend's own beta bucketing never sees cash either (passed
        # to pmRenderCoreMix separately as cashTotal, not part of `held`).
        beta_join = ""
        if axis == "beta":
            beta_join = "LEFT JOIN drv_fundamentals df ON df.tos_symbol = a.tos_symbol AND df.as_of_date = :d"
            beta_where = {
                "Low": "df.beta <= 0.7",
                "Mid": "df.beta > 0.7 AND df.beta < 1.5",
                "High": "df.beta >= 1.5",
                "Unknown": "df.beta IS NULL",
            }
            if category not in beta_where:
                raise HTTPException(status_code=400, detail="beta category must be Low|Mid|High|Unknown")

        # 2026-08-08 -- "Unmapped" is a synthetic bucket, not a real
        # sector/asset_class/style value -- no symbol ever has
        # m.sector='Unmapped' in drv_ma, so a click on the Unmapped row
        # ("how can i see what stocks are unmapped?") previously matched
        # zero rows every time. Mirrors etl/derive_category_perf.py::
        # _categories_for's OWN routing rules for what lands in Unmapped:
        # sector -- no drv_ma row or no sector tag, PROVIDED it isn't a
        # known non-equity asset_class (those route to the separate
        # "Non-Equity (excluded)" category since 2026-08-08 and are never
        # shown in the UI -- this where_clause used to fold them back into
        # Unmapped, which made the popup show 16 mixed positions/$304,680
        # right after the grid label said 7.3%/$74,816.75; fixed to match
        # _categories_for exactly); asset_class -- no drv_ma row or no
        # asset_class tag; style -- no drv_ma row at all (a mapped equity
        # with zero qualifying style tags is NOT Unmapped, see
        # _categories_for's docstring -- that case just naturally matches no
        # style category and never reaches this popup).
        if category_is_unmapped:
            if axis == "sector":
                where_clause = ("COALESCE(m.sector, rs.equity_sector) IS NULL "
                                 "AND (COALESCE(m.asset_class, rs.asset_class) IS NULL OR COALESCE(m.asset_class, rs.asset_class) = 'Equities')")
            elif axis == "asset_class":
                where_clause = "COALESCE(m.asset_class, rs.asset_class) IS NULL"
            else:  # style
                where_clause = "m.tos_symbol IS NULL"
        elif category_is_non_equity and axis == "sector":
            # 2026-08-14 BUGFIX -- "Non-Equity (excluded)" is a synthetic
            # bucket too (etl/derive_category_perf.py::_categories_for:
            # sector routes any symbol with a KNOWN non-equity asset_class
            # -- bond/gold/commodity/crypto ETFs -- here instead of its
            # spurious GICS sector tag), not a real m.sector value -- no
            # symbol ever has m.sector='Non-Equity (excluded)'. The generic
            # where_clause below ALSO appends equity_only_clause (requires
            # asset_class IS NULL OR = 'Equities'), the exact OPPOSITE of
            # what this category means, so a click here always matched zero
            # rows -- silently wrong ever since "Non-Equity (excluded)"
            # started actually being shown/clickable in the grid (2026-08-11,
            # see get_factor_scorecard's own history). Mirrors the Unmapped
            # branch just above: dedicated where_clause instead of falling
            # into the generic column-equality one. User: "bottom sector
            # graph -> non-equity (excluded) -> click -> popup -> no data."
            where_clause = ("COALESCE(m.asset_class, rs.asset_class) IS NOT NULL "
                             "AND COALESCE(m.asset_class, rs.asset_class) != 'Equities'")
        elif axis == "style":
            where_clause = """
                EXISTS (
                    SELECT 1 FROM jsonb_array_elements(COALESCE(ms.style_stances, '[]'::jsonb)) e
                    WHERE e->>'label' = :category
                )""" + equity_only_clause
        elif axis == "beta":
            where_clause = beta_where[category]
        else:
            col = "COALESCE(m.sector, rs.equity_sector)" if axis == "sector" else "COALESCE(m.asset_class, rs.asset_class)"
            where_clause = f"LOWER(TRIM({col})) = :category" + equity_only_clause

        # 2026-08-08 -- cost_basis/gain_dollar carried through for the
        # popup's %gain/loss column (unrealized, current snapshot only --
        # hist_cs.cost_basis/gain_dollar, hist_f.cost_basis_total/
        # total_gl_dollar). gain_pct is derived AFTER aggregation
        # (gain_dollar/cost_basis), not summed/averaged directly, so it's
        # correct even if a symbol+account somehow spans multiple source
        # rows (naively averaging two rows' gain_pct would be wrong).
        # sector/style axes never include cash at all (etl/_build_series
        # excludes cash_keys from those series entirely -- it only ever
        # appears in asset_class's own "Cash" bucket, assigned by cash_keys
        # membership, NOT via drv_ma.asset_class -- cash symbols have no
        # drv_ma row). This popup queries hist_cs/hist_f directly with no
        # such filter, so without this a click on Sector/Style's Unmapped
        # row would list cash lines too, and (since cash's "no drv_ma row"
        # look identical to a genuinely-unmapped symbol) so would
        # asset_class's OWN Unmapped row -- excluded in both cases to match
        # the aggregate's universe; asset_class's real "Cash" category is
        # unaffected (this only touches the Unmapped special-case).
        cash_exclude_clause = " AND NOT is_cash(symbol, security_type, description)" \
            if axis in ("sector", "style", "beta") or (axis == "asset_class" and category_is_unmapped) else ""
        # 2026-08-08 -- Account column uses ref_accounts.short_name only,
        # same as get_gauge_exposure_detail -- user: "popup -> left column
        # grid (stock listing) -> use account desc".
        rows = s.execute(text(f"""
            WITH pos AS (
              SELECT hist_cs.tos_symbol, COALESCE(ra.short_name, hist_cs.account) AS account,
                     market_value AS mv, cost_basis AS cb, gain_dollar AS gl, qty
              FROM hist_cs
              LEFT JOIN ref_accounts ra ON ra.account_number = hist_cs.account
              WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date <= :d)
                AND account NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
                {cash_exclude_clause}
                {cs_acct}
              UNION ALL
              SELECT hist_f.tos_symbol,
                     COALESCE(ra.short_name, hist_f.account_name, hist_f.account_number) AS account,
                     hist_f.current_value AS mv,
                     hist_f.cost_basis_total AS cb, hist_f.total_gl_dollar AS gl, hist_f.qty
              FROM hist_f
              LEFT JOIN ref_accounts ra ON ra.account_number = hist_f.account_number
              WHERE hist_f.snapshot_date = (SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d)
                AND COALESCE(ra.is_active, TRUE) = TRUE
                {cash_exclude_clause.replace('security_type', 'type') if cash_exclude_clause else ''}
                {f_acct}
            ), agg AS (SELECT tos_symbol, account, SUM(mv) AS mv, SUM(cb) AS cb, SUM(gl) AS gl, SUM(qty) AS qty
                       FROM pos GROUP BY tos_symbol, account)
            SELECT a.tos_symbol, a.account, a.mv, a.cb, a.gl, a.qty
            FROM agg a
            LEFT JOIN drv_ma m ON m.tos_symbol = a.tos_symbol AND m.as_of_date = :d
            LEFT JOIN drv_macro_score ms ON ms.tos_symbol = a.tos_symbol AND ms.as_of_date = :d
            LEFT JOIN ref_sector rs ON rs.ticker = a.tos_symbol
            {beta_join}
            WHERE {where_clause}
            ORDER BY a.mv DESC
        """), {"d": d, "category": category_param, "accounts": accounts_list}).mappings().all()
        yesterday_map = _yesterday_by_symbol_account(s, d)

        def _gain_fields(r):
            cb, gl = r["cb"], r["gl"]
            gain_dollar = round(float(gl), 2) if gl is not None else None
            gain_pct = round(float(gl) / float(cb) * 100.0, 2) if (cb and gl is not None) else None
            return gain_dollar, gain_pct

        # 2026-08-08 -- broker's own daily gain/loss, from YESTERDAY's
        # snapshot, not this row's own -- see _yesterday_by_symbol_account's
        # docstring. User request: "Can the popups include these numbers
        # for each stock?"
        def _yesterday_fields(r):
            yd, ypct = yesterday_map.get((r["tos_symbol"], r["account"]), (None, None))
            return (round(float(yd), 2) if yd is not None else None,
                    round(float(ypct), 2) if ypct is not None else None)

        positions = []
        for r in rows:
            gain_dollar, gain_pct = _gain_fields(r)
            yesterday_dollar, yesterday_pct = _yesterday_fields(r)
            positions.append({"symbol": r["tos_symbol"], "account": r["account"],
                               "dollar": round(float(r["mv"] or 0), 2),
                               "qty": round(float(r["qty"]), 2) if r["qty"] is not None else None,
                               "gain_dollar": gain_dollar, "gain_pct": gain_pct,
                               "yesterday_dollar": yesterday_dollar, "yesterday_pct": yesterday_pct})
        dollar = sum(p["dollar"] for p in positions)

        # 2026-08-08 -- closed/sold positions (this fiscal year) for this
        # one axis/category, reusing the exact same `where_clause` (incl.
        # the Unmapped/equity-only special-casing) the open-position query
        # above already computed -- same m./ms. aliases via
        # _CLOSED_CLASSIFY_JOIN. $0 current exposure, excluded from
        # `dollar`/`pct` (computed above, unaffected). User: "is there a
        # way i can see closed/sold positions also in these dashboard
        # graphs".
        # 2026-08-14 -- skipped entirely for axis="beta": _CLOSED_CLASSIFY_JOIN
        # doesn't join drv_fundamentals (beta_where references df.beta, an
        # undefined alias there), and "closed position's beta bucket" has no
        # clean meaning anyway -- beta drifts over time and was never
        # tracked historically, unlike sector/asset_class/style which are
        # comparatively stable classifications. Per user: keep beta's popup
        # to open positions only, no closed-positions section.
        if axis != "beta":
            closed_rows = s.execute(text(f"""
                WITH {_closed_positions_base(d, accounts_list)}
                SELECT c.tos_symbol, c.account, c.sell_date, c.gl, c.glpct, c.shares_sold
                FROM closed c
                {_CLOSED_CLASSIFY_JOIN}
                WHERE {where_clause}
                ORDER BY c.sell_date DESC
            """), {"d": d, "category": category_param, "accounts": accounts_list}).mappings().all()
            for r in closed_rows:
                gl = r["gl"]
                positions.append({
                    "symbol": r["tos_symbol"], "account": r["account"],
                    "closed": True, "sell_date": r["sell_date"].isoformat(),
                    "dollar": 0.0,
                    "shares_sold": round(float(r["shares_sold"]), 2) if r["shares_sold"] is not None else None,
                    "realized_gain_dollar": round(float(gl), 2) if gl is not None else None,
                    "realized_gain_pct": round(float(r["glpct"]), 2) if r["glpct"] is not None else None,
                })

        # 2026-08-08 -- category's own Yesterday % (the whole category,
        # already-computed by etl/derive_category_perf.py::
        # _eod_actual_change) and the benchmark ETF's Yesterday %
        # (the "sector"/market reference) -- for the new "stock vs rest vs
        # sector" comparison chart. User: "show it as a stock's %gain/loss
        # of the category vs rest vs sector" -- "rest" (category minus this
        # stock) is derived client-side from the positions list already
        # returned (each carries its own yesterday_dollar); only "sector"
        # (the benchmark) needs a value not derivable from position data.
        cat_perf_row = s.execute(text(
            "SELECT twr_yesterday, bench_yesterday FROM drv_category_perf"
            " WHERE axis = :axis AND category = :cat AND as_of_date = :d"
        ), {"axis": axis, "cat": category, "d": d}).mappings().first()
        category_yesterday_pct = (round(float(cat_perf_row["twr_yesterday"]) * 100, 2)
                                   if cat_perf_row and cat_perf_row["twr_yesterday"] is not None else None)
        sector_yesterday_pct = (round(float(cat_perf_row["bench_yesterday"]) * 100, 2)
                                 if cat_perf_row and cat_perf_row["bench_yesterday"] is not None else None)

        return {
            "as_of": d.isoformat(),
            "axis": axis,
            "category": category,
            "dollar": round(dollar, 2),
            "pct": round(dollar / total_value * 100.0, 2) if total_value else None,
            "positions": positions,
            "category_yesterday_pct": category_yesterday_pct,
            "sector_yesterday_pct": sector_yesterday_pct,
        }


# ---------------------------------------------------------------------------
# 6.3c GET /api/cockpit/symbol-daily-change -- per-day $/% for one symbol,
# across every snapshot date we have it (broker day_chng_dollar/today_gl_
# dollar, same figures the Yesterday column/popup already use, just one
# symbol's full history instead of a single day). Powers the exposure-
# detail popup's "select a stock, see its daily bars" chart -- user
# request: "i also want to see daily (or imported days) gains/losses as a
# graph when i select a specific stock ... Use one graph and change the
# bars based on the stock selection."
# ---------------------------------------------------------------------------

@router.get("/api/cockpit/symbol-daily-change")
def get_symbol_daily_change(symbol: str = Query(...), days: int = Query(30, ge=1, le=180),
                             date: Optional[str] = Query(None)):
    sym = symbol.strip().upper()
    # 2026-08-08 -- anchor-gated at <= :d (not < :d). A prior version
    # excluded the anchor's own snapshot on the theory it's never a
    # finalized capture -- wrong: CS/F loads land in the evening, well
    # after market close (confirmed via hist_cs.loaded_at ~18:xx on the
    # snapshot's own date), so a `d`-dated row IS the real, finalized
    # close figure once it exists. Matches _yesterday_by_symbol_account's
    # same fix. User: "shouldn't I see that data in the grid instead of
    # 8/6 data... I need to see market close data and corresponding bar."
    d = _resolve_date(date)
    with session_scope() as s:
        by_date: dict = {}
        for r in s.execute(text("""
            SELECT snapshot_date, SUM(day_chng_dollar) AS dc, AVG(day_chng_pct) AS dp
            FROM hist_cs WHERE tos_symbol = :sym AND snapshot_date <= :d
              AND account NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
            GROUP BY snapshot_date
        """), {"sym": sym, "d": d}).mappings().all():
            by_date[r["snapshot_date"]] = (float(r["dc"] or 0), float(r["dp"]) if r["dp"] is not None else None)
        for r in s.execute(text("""
            SELECT snapshot_date, SUM(today_gl_dollar) AS dc, AVG(today_gl_pct) AS dp
            FROM hist_f WHERE tos_symbol = :sym AND snapshot_date <= :d
              AND account_number NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
            GROUP BY snapshot_date
        """), {"sym": sym, "d": d}).mappings().all():
            prev = by_date.get(r["snapshot_date"])
            dc = float(r["dc"] or 0) + (prev[0] if prev else 0)
            dp = float(r["dp"]) if r["dp"] is not None else (prev[1] if prev else None)
            by_date[r["snapshot_date"]] = (dc, dp)

        # 2026-08-08 -- synthetic "Today" bar, marked-to-market (yesterday's
        # held qty x live drv_quote price), ONLY when the anchor's own CS/F
        # snapshot hasn't loaded yet (mid-day, before the evening file
        # lands) -- i.e. `d` has no real entry in by_date above. Once the
        # real snapshot lands, the loop above already supplies the real
        # bar and this is skipped entirely. Same technique
        # etl/derive_category_perf.py::_today_marked_to_market uses at
        # category level -- there too it's an INTRADAY-ONLY fallback
        # (2026-08-23), swapped for the broker-EOD-actual figure
        # (_eod_actual_change) the moment the anchor day's own snapshot
        # lands, so twr_today doesn't stay stuck on a live preview forever.
        today_entry = None
        if d not in by_date:
            d_prev = s.execute(text("""
                SELECT MAX(sd) FROM (
                  SELECT MAX(snapshot_date) AS sd FROM hist_cs WHERE snapshot_date < :d
                  UNION ALL
                  SELECT MAX(snapshot_date) AS sd FROM hist_f WHERE snapshot_date < :d
                ) t
            """), {"d": d}).scalar()
            if d_prev:
                qty = s.execute(text("""
                    SELECT
                      COALESCE((SELECT SUM(qty) FROM hist_cs WHERE tos_symbol=:sym AND snapshot_date=:dp
                                AND account NOT IN (SELECT account_number FROM ref_accounts WHERE is_active=FALSE)),0)
                    + COALESCE((SELECT SUM(qty) FROM hist_f WHERE tos_symbol=:sym AND snapshot_date=:dp
                                AND account_number NOT IN (SELECT account_number FROM ref_accounts WHERE is_active=FALSE)),0)
                      AS qty
                """), {"sym": sym, "dp": d_prev}).scalar()
                qty = float(qty) if qty else 0.0
                if qty:
                    px = {r["as_of_date"]: float(r["last_price"]) for r in s.execute(text(
                        "SELECT as_of_date, last_price FROM drv_quote WHERE tos_symbol=:sym"
                        " AND as_of_date IN (:dp, :d) AND last_price IS NOT NULL"
                    ), {"sym": sym, "dp": d_prev, "d": d}).mappings().all()}
                    p_prev = px.get(d_prev)
                    if p_prev:
                        p_today = px.get(d, p_prev)  # no live tick yet -> flat vs yesterday's close
                        dollar = qty * (p_today - p_prev)
                        pct = (p_today - p_prev) / p_prev * 100
                        today_entry = {"date": d.isoformat(), "dollar": round(dollar, 2), "pct": round(pct, 2)}

        dates = sorted(by_date.keys())[-days:]
        out_days = [{"date": dt.isoformat(), "dollar": round(by_date[dt][0], 2),
                     "pct": round(by_date[dt][1], 2) if by_date[dt][1] is not None else None}
                    for dt in dates]
        if today_entry:
            out_days.append(today_entry)
        return {"symbol": sym, "days": out_days}


# ---------------------------------------------------------------------------
# 2026-08-10 -- symbol-txn-history: full buy/sell transaction ledger for one
# (symbol, account) pair -- exposure popup's 3rd column ("Buy/Sell Gain/Loss
# History"), driven by the row clicked in column 1 (same selection column
# 2's Daily gain/loss chart already uses). User: "column 3 -> i need to the
# history for the selected symbol and account (column 1 grid) -> column 3
# grid should have -> Sell Date/Buy Date Qty Gain/loss (for buy display
# blank)".
#
# SELL rows come from drv_realized_gain (already FIFO-matched, so the
# gain/loss figure is correct even across multiple partial buy lots) --
# reusing it here avoids recomputing FIFO matching a second time and keeps
# this grid's $ figures identical to the "Closed" filter elsewhere in the
# popup. BUY rows have no gain/loss (nothing realized yet) -- pulled
# straight from the raw transaction tables (hist_cst/hist_ft), same
# BUY/SELL classification etl/derive_realized.py::_fetch_events uses (CS's
# `action` text has no action_kind column, so it's derived inline the same
# way here).
#
# account matching mirrors the exposure-detail endpoints' own convention
# throughout this file: COALESCE(ref_accounts.short_name, raw_account) --
# the frontend always passes through the resolved short_name it already
# has from that same response, so no extra lookup is needed here.
# ---------------------------------------------------------------------------

@router.get("/api/cockpit/symbol-txn-history")
def get_symbol_txn_history(symbol: str = Query(...), account: str = Query(...),
                            date: Optional[str] = Query(None)):
    sym = symbol.strip().upper()
    d = _resolve_date(date)
    with session_scope() as s:
        buy_rows = s.execute(text("""
            WITH cs_buys AS (
              SELECT trade_date, ABS(quantity) AS qty
              FROM hist_cst
              LEFT JOIN ref_accounts ra ON ra.account_number = hist_cst.account
              WHERE tos_symbol = :sym AND trade_date <= :d
                AND COALESCE(ra.short_name, hist_cst.account) = :account
                AND UPPER(action) IN ('BUY', 'REINVEST SHARES')
            ), f_buys AS (
              SELECT trade_date, ABS(quantity) AS qty
              FROM hist_ft
              LEFT JOIN ref_accounts ra ON ra.account_number = hist_ft.account_number
              WHERE symbol = :sym AND trade_date <= :d
                AND COALESCE(ra.short_name, hist_ft.account_number) = :account
                AND action_kind = 'BUY'
            )
            SELECT trade_date, SUM(qty) AS qty FROM (
              SELECT * FROM cs_buys UNION ALL SELECT * FROM f_buys
            ) t GROUP BY trade_date
        """), {"sym": sym, "d": d, "account": account}).mappings().all()

        sell_rows = s.execute(text("""
            SELECT rg.sell_date, rg.shares_sold, rg.realized_gain, rg.realized_gain_pct
            FROM drv_realized_gain rg
            LEFT JOIN ref_accounts ra ON ra.account_number = rg.account
            WHERE rg.tos_symbol = :sym AND rg.sell_date <= :d
              AND COALESCE(ra.short_name, rg.account) = :account
        """), {"sym": sym, "d": d, "account": account}).mappings().all()

        rows = []
        for r in buy_rows:
            rows.append({"date": r["trade_date"].isoformat(), "kind": "BUY",
                         "qty": round(float(r["qty"]), 2), "gain_dollar": None, "gain_pct": None})
        for r in sell_rows:
            rows.append({"date": r["sell_date"].isoformat(), "kind": "SELL",
                         "qty": round(float(r["shares_sold"]), 2) if r["shares_sold"] is not None else None,
                         "gain_dollar": round(float(r["realized_gain"]), 2) if r["realized_gain"] is not None else None,
                         "gain_pct": round(float(r["realized_gain_pct"]), 2) if r["realized_gain_pct"] is not None else None})

        # 2026-08-10 -- running "Current Qty" balance, one column to the
        # right of Qty -- user: "add a column that shows the current
        # quantity after QTY column." Walked chronologically oldest-first
        # (BUY adds, SELL subtracts) so each row's balance reflects shares
        # held immediately after that transaction, matching the user's own
        # earlier formula ("starting qty +/- buy/sell qty = current qty");
        # re-sorted newest-first for display afterward, same as before.
        rows.sort(key=lambda r: r["date"])
        running = 0.0
        for r in rows:
            if r["qty"] is not None:
                running += r["qty"] if r["kind"] == "BUY" else -r["qty"]
            r["current_qty"] = round(running, 2)
        rows.sort(key=lambda r: r["date"], reverse=True)
        return {"symbol": sym, "account": account, "rows": rows}


# ---------------------------------------------------------------------------
# 6.3d GET /api/cockpit/benchmark-daily-change -- per-day % change for a bare
# ETF/index symbol (e.g. XLK, SPY) with NO holdings involved -- Market View's
# stock-details popup daily gain/loss chart (user: "right side graphs ->
# daily gain/loss for given sector symbol (ex: XLK for tech etc)").
# symbol-daily-change above only works for symbols you actually hold
# (queries hist_cs/hist_f); this reads drv_quote's own daily net_chng/
# pct_change instead, which exists for any tracked symbol regardless of
# whether it's ever been a position.
# ---------------------------------------------------------------------------

@router.get("/api/cockpit/benchmark-daily-change")
def get_benchmark_daily_change(symbol: str = Query(...), days: int = Query(30, ge=1, le=180),
                                date: Optional[str] = Query(None)):
    # 2026-08-10 -- `symbol` may be a "+"-joined blend (e.g.
    # "BUXX+CLOX+CLOZ", Fixed Income's drv_category_perf.bench_symbol label
    # -- see etl/derive_category_perf.py::_bench_symbol_label/_bench_return)
    # instead of one ticker. Blended day = equal-weighted average of
    # whichever members have a value that day (not requiring all three --
    # same partial-blend tolerance _bench_return uses for the window
    # returns), so the daily chart stays consistent with the MTD/QTD/YTD
    # numbers next to it.
    syms = [s.strip().upper() for s in symbol.split("+") if s.strip()]
    d = _resolve_date(date)
    with session_scope() as s:
        by_date: dict = {}
        for sym in syms:
            rows = s.execute(text(
                "SELECT as_of_date, net_chng, pct_change FROM drv_quote"
                " WHERE tos_symbol = :sym AND as_of_date <= :d"
                " ORDER BY as_of_date DESC LIMIT :n"
            ), {"sym": sym, "d": d, "n": days}).fetchall()
            for r in rows:
                bucket = by_date.setdefault(r[0], {"dollar": [], "pct": []})
                if r[1] is not None:
                    bucket["dollar"].append(float(r[1]))
                if r[2] is not None:
                    bucket["pct"].append(float(r[2]))
        dates = sorted(by_date.keys())[-days:]
        out_days = [{"date": dt.isoformat(),
                     "dollar": (sum(by_date[dt]["dollar"]) / len(by_date[dt]["dollar"])) if by_date[dt]["dollar"] else None,
                     "pct": (sum(by_date[dt]["pct"]) / len(by_date[dt]["pct"])) if by_date[dt]["pct"] else None}
                    for dt in dates]
        return {"symbol": "+".join(syms), "days": out_days}


# ---------------------------------------------------------------------------
# 6.4 GET /api/cockpit/shortlist
# ---------------------------------------------------------------------------

# Round-2 investigation clarified a spec ambiguity (TASK_133 6.4): "Excluded
# always: ... Gate/Mixed confidence" reads as a BUY-side restriction (the buy
# path is narrowly RR/SSS+B only, never gate-based) -- it can't also be an
# absolute exclusion, because the very next line explicitly allows "gate-
# confidence sells", matching docs/actionable_playbook.md's own framing
# ("trust SA/gate sells; distrust SS/high sells"). Implemented as: buys never
# include fc_confidence IN ('gate','mixed'); sells are SA OR fc_confidence=
# 'gate'; 'mixed' is excluded on both sides (unambiguous). See DEV_HANDOFF.md.
# TASK_137: SO ("Sell Overage") is excluded outright, regardless of which OR
# branch would otherwise admit it. SO/OVER_MAX (etl/derive_actionable.py
# _FC_MAP) is a position-sizing action -- it fires because a holding drifted
# above its ref_asset_allocation category ceiling, not because the market
# signaled anything -- so it is not an edge-validated trade and must never
# occupy one of the three Shortlist slots. Do not re-admit it via the sell
# branch below.
_SHORTLIST_SQL = text("""
    SELECT a.tos_symbol, a.description, a.final_code, a.final_side,
           a.winning_source, a.consolidated_action, a.current_position_dollar,
           a.stop_breached, a.fc_confidence, r.rr_bull_bear
    FROM drv_actionable a
    LEFT JOIN drv_tn_td_bb_rr r
      ON r.tos_symbol = a.tos_symbol AND r.as_of_date = a.as_of_date
    WHERE a.as_of_date = :d
      AND COALESCE(a.fc_confidence, '') <> 'mixed'
      AND COALESCE(a.final_code, '') <> 'SO'
      AND (
        (a.final_code IN ('BM', 'BMN') AND a.winning_source IN ('RR', 'SSS')
         AND r.rr_bull_bear = 'B' AND COALESCE(a.stop_breached, FALSE) = FALSE
         AND COALESCE(a.fc_confidence, '') NOT IN ('gate', 'mixed'))
        OR (a.final_code = 'SA')
        OR (a.final_side = 'sell' AND a.fc_confidence = 'gate')
      )
""")


# ---------------------------------------------------------------------------
# 6.5 GET /api/cockpit/housekeeping -- TASK_134 C.1: per-account
# transaction-feed staleness. Positions (hist_cs/hist_f) keep updating daily
# even when the matching transaction feed (hist_cst/hist_ft) has stalled or
# never loaded -- every trade in that account is then invisible to netflow
# detection, degrading flows_confidence/factor-scorecard returns silently.
# This surfaces the gap instead of quietly showing weakened numbers.
# ---------------------------------------------------------------------------

_TXN_GAP_SQL = text("""
    WITH cs_pos AS (
      SELECT account, MAX(snapshot_date) AS pos_date FROM hist_cs GROUP BY account
    ), cs_txn AS (
      SELECT account, MAX(trade_date) AS txn_date FROM hist_cst GROUP BY account
    ), f_pos AS (
      SELECT account_number, MAX(snapshot_date) AS pos_date,
             MAX(account_name) AS account_name FROM hist_f GROUP BY account_number
    ), f_txn AS (
      SELECT account_number, MAX(trade_date) AS txn_date FROM hist_ft GROUP BY account_number
    )
    SELECT 'Schwab' AS broker, p.account AS account, p.account AS account_id,
           p.pos_date, t.txn_date
      FROM cs_pos p LEFT JOIN cs_txn t ON t.account = p.account
     WHERE p.account NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
    UNION ALL
    SELECT 'Fidelity' AS broker, COALESCE(p.account_name, p.account_number) AS account,
           p.account_number AS account_id, p.pos_date, t.txn_date
      FROM f_pos p LEFT JOIN f_txn t ON t.account_number = p.account_number
     WHERE p.account_number NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
""")

_TXN_GAP_TRADING_DAYS = 10  # spec C.1: flag any account more than this apart


def _txn_feed_gaps(session, as_of_date) -> list:
    """[{broker, account, positions_last, transactions_last, gap_trading_days}]
    for every account where hist_cst/hist_ft has fallen more than
    _TXN_GAP_TRADING_DAYS trading days behind hist_cs/hist_f (or never
    loaded a single row). Trading days are approximated by the count of
    distinct hist_td export_date rows in the interval -- the app's own
    definition of "a day the market traded" (docs/derive_date_logic.md)."""
    rows = session.execute(_TXN_GAP_SQL).all()
    out = []
    for broker, account, account_id, pos_date, txn_date in rows:
        if pos_date is None or account is None:
            continue
        if txn_date is None:
            gap_days = None  # zero transaction rows, ever
        else:
            gap_days = session.execute(text(
                "SELECT COUNT(DISTINCT export_date) FROM hist_td "
                "WHERE export_date > :t AND export_date <= :p"
            ), {"t": txn_date, "p": pos_date}).scalar() or 0
        flagged = txn_date is None or gap_days > _TXN_GAP_TRADING_DAYS
        if not flagged:
            continue
        out.append({
            "broker": broker, "account": account, "account_id": account_id,
            "positions_last": pos_date.isoformat(),
            "transactions_last": txn_date.isoformat() if txn_date else None,
            "gap_trading_days": gap_days,
        })
    return out


@router.get("/api/cockpit/housekeeping")
def get_housekeeping(date: Optional[str] = Query(None)):
    d = _resolve_date(date)
    with session_scope() as s:
        gaps = _txn_feed_gaps(s, d)
    return {"as_of": d.isoformat(), "txn_feed_gaps": gaps, "degraded_returns": len(gaps) > 0}


@router.get("/api/cockpit/shortlist")
def get_shortlist(date: Optional[str] = Query(None)):
    d = _resolve_date(date)
    with session_scope() as s:
        rows = s.execute(_SHORTLIST_SQL, {"d": d}).mappings().all()

    # "Existing default sort (dollar-weighted edge, TASK_120)" lives entirely
    # client-side in web/actionable.js (~200 lines of tiered scoring against
    # rules_engine_fires + live scorecard edges) -- reimplementing it here
    # would be new ranking logic, which the spec explicitly forbids. Using
    # current_position_dollar desc as the practical "dollar-weighted" proxy
    # already available server-side; documented in DEV_HANDOFF.md.
    ranked = sorted(rows, key=lambda r: float(r["current_position_dollar"] or 0), reverse=True)
    out = []
    for r in ranked[:3]:
        rd = dict(r)
        out.append(rd)
    return {"as_of": d.isoformat(), "rows": out}


@router.get("/api/cockpit/cross-asset-signals")
def get_cross_asset_signals(date: Optional[str] = Query(None)):
    """Cross-asset rules (2026-09-01, user request) -- multi-symbol RR-
    position conditions the ordinary atomic-rule engine can't express, e.g.
    "Bonds and USD at TRR, Gold at LRR -> buy Gold". Thin read over
    drv_cross_asset_signal (etl/derive_cross_asset_rules.py); a fired row
    already drove its target_symbol's real Final Call via
    derive_actionable.py (triggered_group_ids, tagged cross_asset:true) --
    this endpoint is purely for the dashboard panel display, not a second
    computation of anything."""
    d = _resolve_date(date)
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT rule_code, fired, veto_active, target_symbol, target_action, description, detail
            FROM drv_cross_asset_signal
            WHERE as_of_date = :d AND mode = 'actionable'
            ORDER BY fired DESC, rule_code
        """), {"d": d}).mappings().all()
    out = []
    for r in rows:
        rd = dict(r)
        rd["detail"] = _jsonb(rd.get("detail")) or []
        out.append(rd)
    return {"as_of": d.isoformat(), "rows": out}


def _area_legs(detail) -> list:
    """Flatten one rule's drv_cross_asset_signal.detail into drawer legs:
    [{phrase, passed, missing}] -- passed True/False, missing = input absent."""
    legs = []
    for chk in _jsonb(detail) or []:
        if chk.get("is_veto"):
            continue
        mem = chk.get("members")
        if chk.get("check_type") in ("outlook_dir", "outlook_flip", "delta", "zone",
                                      "gauge", "level", "rule_fired") and mem:
            for m in mem:
                legs.append({"phrase": m.get("phrase") or m.get("label") or m.get("symbol"),
                             "passed": bool(m.get("passed")), "missing": m.get("passed") is None})
        elif chk.get("check_type") == "rr_position":
            thr = f"{'>=' if chk.get('comparison') == '>=' else '<='} {chk.get('threshold_pct'):g}%"
            pct = chk.get("rr_pct")
            legs.append({"phrase": f"{chk.get('symbol')} at {pct:g}% of range (needs {thr})" if pct is not None
                         else f"{chk.get('symbol')} range position unavailable",
                         "passed": bool(chk.get("passed")), "missing": pct is None})
    return legs


# Friendly labels + sub-groups for the Hedgeye RR symbols (/api/cockpit/rr-strip).
_RR_LABEL = {   # fallback labels; short_name() from ref_symbol_short_name wins
    "$COMP": "NDX", "$SSEC": "SSE", "GDAXI:DE": "DAX", "N225:JP": "N225",
    "$DXY": "DXY", "/6B": "GBP", "/6C": "CAD", "/6E": "EUR", "/6J": "JPY",
    "DGS2:FRED": "2Y", "TNX:CGI": "10Y", "TYX:CGI": "30Y",
    "/BTC": "BTC", "/BZ": "Brent", "/CL": "WTI", "/GC": "Gold", "/HG": "Copper",
    "/NG": "NatGas", "/SI": "Silver", "PPLT": "Plat",
}
# (group, sub-group order) -- markets row first, ETFs/stocks row second.
_RR_SUB = {
    "SPX": ("markets", 0), "$COMP": ("markets", 0), "RUT": ("markets", 0), "$SSEC": ("markets", 0),
    "GDAXI:DE": ("markets", 0), "N225:JP": ("markets", 0),
    "$DXY": ("markets", 1), "/6B": ("markets", 1), "/6C": ("markets", 1), "/6E": ("markets", 1), "/6J": ("markets", 1),
    "DGS2:FRED": ("markets", 2), "TNX:CGI": ("markets", 2), "TYX:CGI": ("markets", 2),
    "HYG": ("markets", 2), "LQD": ("markets", 2), "VIX": ("markets", 2),
    "/GC": ("markets", 3), "/SI": ("markets", 3), "/HG": ("markets", 3), "/CL": ("markets", 3),
    "/BZ": ("markets", 3), "/NG": ("markets", 3), "PPLT": ("markets", 3), "/BTC": ("markets", 3),
}
_RR_ON_TOP_BAR = {"$DXY", "DGS2:FRED", "TNX:CGI", "VIX", "/GC", "/CL"}   # Macro Week strip already shows these
_RR_YIELDS = {"DGS2:FRED", "TNX:CGI", "TYX:CGI"}


@router.get("/api/cockpit/rr-strip")
def get_rr_strip(date: Optional[str] = Query(None)):
    """Hedgeye RR symbols for the dashboard strips: outlook (colour), 5-day move and
    risk-range position. Universe = drv_rr rows with a real Hedgeye range
    (source 'RR') plus every symbol on the latest hist_rr snapshot (those with a
    0/0 range are outlook-only). Read only."""
    d = _resolve_date(date)
    hot = float(_get_ref_setting("macro_area_hot_pct", "0.85"))
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT r.tos_symbol, r.lrr, r.trr, r.outlook, r.source,
                   (SELECT h.name FROM hist_rr h WHERE h.tos_symbol = r.tos_symbol
                     AND h.snapshot_date <= :d ORDER BY h.snapshot_date DESC LIMIT 1) AS name
            FROM drv_rr r
            WHERE r.as_of_date = :d AND r.tos_symbol IS NOT NULL
              AND (r.source = 'RR' OR r.tos_symbol IN (
                    SELECT tos_symbol FROM hist_rr WHERE tos_symbol IS NOT NULL
                      AND snapshot_date = (SELECT MAX(snapshot_date) FROM hist_rr WHERE snapshot_date <= :d)))
        """), {"d": d}).mappings().all()
        syms = [r["tos_symbol"] for r in rows]
        px = {}
        for q in s.execute(text("""
            SELECT tos_symbol, last_price, rn FROM (
              SELECT tos_symbol, last_price,
                     ROW_NUMBER() OVER (PARTITION BY tos_symbol ORDER BY as_of_date DESC) rn
              FROM drv_quote WHERE as_of_date <= :d AND as_of_date > :d - 20
                AND tos_symbol = ANY(:s)) x WHERE rn IN (1, 6)"""), {"d": d, "s": syms}).mappings().all():
            px.setdefault(q["tos_symbol"], {})[q["rn"]] = (
                float(q["last_price"]) if q["last_price"] is not None else None)

    def _norm(sym, v, lrr):
        # Yield symbols: drv_quote is x10 on some feeds, plain percent on others; drv_rr is x10.
        if v is not None and sym in _RR_YIELDS and lrr is not None and lrr > 15 and v < 15:
            return v * 10
        return v

    out = []
    for r in rows:
        sym = r["tos_symbol"]
        o = (r["outlook"] or "").lower()
        outlook = "bull" if "bull" in o else "bear" if "bear" in o else "neutral"
        lrr = float(r["lrr"]) if r["lrr"] is not None else None
        trr = float(r["trr"]) if r["trr"] is not None else None
        p = px.get(sym, {})
        last, prev = _norm(sym, p.get(1), lrr), _norm(sym, p.get(6), lrr)
        has_range = r["source"] == "RR" and lrr is not None and trr is not None and trr > lrr
        pos = state = None
        if has_range and last is not None:
            raw = (last - lrr) / (trr - lrr)
            if raw < -0.5 or raw > 1.5:
                state = "na"                       # scale/stale mismatch -- never show a wrong number
            else:
                pos = round(min(max(raw, 0.0), 1.0), 4)
                state = "above" if raw > 1 else "below" if raw < 0 else "in"
        group, sub = _RR_SUB.get(sym, ("etf_stock", 9))
        out.append({
            "symbol": sym, "label": short_name(sym, _RR_LABEL.get(sym, sym)), "name": r["name"],
            "outlook": outlook, "outlook_raw": r["outlook"], "last": last,
            "chg5": None if last is None or prev is None else last - prev,
            "lrr": lrr if has_range else None, "trr": trr if has_range else None,
            "pos": pos, "pos_state": state, "has_range": has_range,
            "group": group, "sub": sub, "on_top_bar": sym in _RR_ON_TOP_BAR,
            "extreme": None if pos is None else ("high" if pos >= hot else "low" if pos <= 1 - hot else None),
        })
    return {"as_of": d.isoformat(), "hot_pct": hot, "items": out}


@router.get("/api/cockpit/area-verdicts")
def get_area_verdicts(date: Optional[str] = Query(None)):
    """TASK_149 -- Area driver rules. One verdict per market area (drv_area_verdict),
    its rules' legs (drv_cross_asset_signal), the linked stocks (drv_driver_exposure),
    parent roll-ups, and where the pills go on the existing macro rails. Thin read;
    nothing is computed here except $ totals. Advisory only."""
    d = _resolve_date(date)
    new_days = int(float(_get_ref_setting("area_verdict_new_days", "3")))
    with session_scope() as s:
        areas = [dict(r) for r in s.execute(text("""
            SELECT a.*, v.verdict, v.since_date, v.read_text, v.gate_detail, v.data_missing,
                   (v.as_of_date IS NOT NULL) AS has_row
            FROM ref_driver_area a
            LEFT JOIN drv_area_verdict v ON v.area_key = a.area_key AND v.as_of_date = :d
            WHERE a.enabled ORDER BY a.sort_order"""), {"d": d}).mappings().all()]
        rules = {}
        for r in s.execute(text("""
            SELECT rule_code, area_key, verdict, fired, data_missing, description, read_text, detail
            FROM drv_cross_asset_signal
            WHERE as_of_date = :d AND mode = 'advisory' AND area_key IS NOT NULL
            ORDER BY rule_code"""), {"d": d}).mappings().all():
            rules.setdefault(r["area_key"], []).append({
                "rule_code": r["rule_code"], "verdict": r["verdict"], "fired": r["fired"],
                "data_missing": r["data_missing"], "description": r["description"],
                "read_text": r["read_text"], "legs": _area_legs(r["detail"])})
        stocks = {}
        for r in s.execute(text("""
            SELECT area_key, tos_symbol, verdict, tier, inverted, held, position_dollar
            FROM drv_driver_exposure WHERE as_of_date = :d
            ORDER BY held DESC, position_dollar DESC NULLS LAST, tos_symbol"""), {"d": d}).mappings().all():
            stocks.setdefault(r["area_key"], []).append({
                "tos_symbol": r["tos_symbol"], "verdict": r["verdict"], "tier": r["tier"],
                "inverted": r["inverted"], "held": r["held"],
                "position_dollar": float(r["position_dollar"] or 0)})

    leaf, parents, by_key = [], [], {}
    headwind_syms = {}
    for a in areas:
        key = a["area_key"]
        verdict = a["verdict"] if a["has_row"] else None
        since = a["since_date"]
        st = stocks.get(key, [])
        held_dollar = sum(x["position_dollar"] for x in st
                          if x["held"] and not x["inverted"] and verdict in ("headwind", "stretched"))
        if verdict == "headwind":
            for x in st:
                if x["held"] and not x["inverted"]:
                    headwind_syms[x["tos_symbol"]] = x["position_dollar"]
        gate = _jsonb(a["gate_detail"])
        row = {"area_key": key, "label": a["label"], "short_label": a["short_label"],
               "group_key": a["group_key"], "parent_key": a["parent_key"],
               "signal_symbol": a["signal_symbol"], "is_leaf": a["is_leaf"],
               "rail_area_key": a["rail_area_key"], "rail_symbol": a["rail_symbol"],
               "verdict": verdict, "read_text": a["read_text"], "data_missing": a["data_missing"],
               "since_date": since.isoformat() if since else None,
               "is_new": bool(since and (d - since).days <= new_days),
               "gate": gate, "held_dollar": round(held_dollar, 2),
               "rules": rules.get(a["rules_from"] or key, []), "stocks": st[:40], "n_stocks": len(st)}
        by_key[key] = row
        (leaf if a["is_leaf"] else parents).append(row)
    for p in parents:
        kids = [r for r in leaf if r["parent_key"] == p["area_key"]]
        counts = {}
        for k in kids:
            if k["verdict"] and k["verdict"] != "quiet":
                counts[k["verdict"]] = counts.get(k["verdict"], 0) + 1
        p["children"] = [k["area_key"] for k in kids]
        p["counts"] = counts
    rails = {}
    for r in leaf + parents:
        if r["rail_area_key"]:
            slot = rails.setdefault(r["rail_area_key"], {"header": None, "rows": {}})
            if r["rail_symbol"]:
                slot["rows"][r["rail_symbol"]] = r["area_key"]
            elif r["is_leaf"] or slot["header"] is None:
                slot["header"] = r["area_key"]
    return {"as_of": d.isoformat(), "areas": leaf, "parents": parents, "rails": rails,
            "headwind_dollar": round(sum(headwind_syms.values()), 2),
            "headwind_count": sum(1 for r in leaf if r["verdict"] == "headwind")}


# ---------------------------------------------------------------------------
# TASK_143/144 -- Market Read: GET /api/market-read (breadth strip + theme
# grid + headline) and GET /api/market-read/sectors (SSS sector cards).
# Thin reads over drv_source_breadth/drv_theme_stance/drv_sss_breadth
# (etl/derive_market_read.py, etl/derive_sss_breadth.py) + drv_category_perf
# for the You $/You % positions columns (Addendum C). Display + measurement
# only -- see docs/market_state_factor_sss_design.md.
# ---------------------------------------------------------------------------

# Macro-group themes for the headline sentence (mirrors the mockup's own
# "Macro" row-group in the theme grid).
_MR_MACRO_THEMES = ["Rates up", "Duration", "Credit", "USD", "Volatility", "Cash/short FI"]

_MR_GROUPS = [
    ("Macro", _MR_MACRO_THEMES),
    ("Equity factors", ["Large caps", "Small caps", "Breadth", "Momentum",
                          "Defensives", "Cyclicals", "Healthcare", "Tech/software", "Semis",
                          "Big tech & hardware", "Quantum & speculative"]),
    ("Commodities & real assets", ["Energy", "Precious metals", "Gold", "Industrial metals",
                                     "Ags", "Crypto"]),
    ("International", ["Developed intl", "Emerging"]),
]


def _mr_current_quad_label(session, d) -> Optional[str]:
    """Effective quad label of the month the checks look at (quad_switch_period; argmax of ref_quad_periods'
    quad1..4_pct), same resolution get_quad_band_factors uses -- for the
    headline's 'Quad model' pill only. quad_says per theme (the column
    that actually drives quad_conflict) comes from
    api/_helpers.py::compute_quad_monthly_stance, never this label alone."""
    per = quad_switch_period(session, d, "monthly")
    row = session.execute(text(
        "SELECT quad1_pct, quad2_pct, quad3_pct, quad4_pct FROM ref_quad_periods "
        "WHERE period_type='monthly' AND year=:y AND period_num=:m"
    ), {"y": per["year"], "m": per["num"]}).mappings().first()
    if not row:
        return None
    pcts = [float(row[f"quad{i+1}_pct"] or 0) for i in range(4)]
    if not any(pcts):
        return None
    idx = pcts.index(max(pcts))
    return f"Quad {idx + 1}"


def _mr_theme_you(session, d, theme: str, total_value: Optional[float]) -> dict:
    from etl.derive_market_read import THEME_CATEGORY_MAP
    axis_categories = THEME_CATEGORY_MAP.get(theme, [])
    you_dollar = 0.0
    for axis, category in axis_categories:
        v = session.execute(text(
            "SELECT market_value FROM drv_category_perf "
            "WHERE as_of_date = :d AND axis = :axis AND category = :cat"
        ), {"d": d, "axis": axis, "cat": category}).scalar()
        you_dollar += float(v) if v else 0.0
    you_pct = round(you_dollar / total_value * 100, 1) if total_value else None
    return {"you_dollar": you_dollar, "you_pct": you_pct, "has_category": bool(axis_categories)}


def _mr_fit(stance: Optional[str], quad_conflict: bool, you_dollar: float, has_category: bool) -> Optional[str]:
    if not has_category:
        return None
    if quad_conflict:
        return "conflict"
    if stance == "M":
        return "split" if you_dollar else None
    if stance == "S":
        return "exposed" if you_dollar else "ok"
    if stance == "B":
        return "ok" if you_dollar else "none"
    return None


@router.get("/api/market-read")
def get_market_read(date: Optional[str] = Query(None)):
    d = _resolve_date(date)
    with session_scope() as s:
        theme_rows = s.execute(text(
            "SELECT * FROM drv_theme_stance WHERE as_of_date = :d ORDER BY theme"
        ), {"d": d}).mappings().all()

        # --- breadth strip: 13-week series per source ---
        # 2026-09-21, user-directed: order SSS/ETF/PS/CALL/RR, CALL added
        # (drv_source_breadth already computes it -- etl/derive_market_read.py
        # treats CALL like ETF, net = n_bull - n_bear -- it just wasn't
        # surfaced here before).
        #
        # 2026-09-21 follow-up, user-directed: CALL's 30-day standing net
        # turned out to be actively unhelpful -- it barely moves day to day
        # since it's dominated by a large unchanged base (see
        # docs/migrations.md this date for the full discussion). SSS/ETF/PS
        # are explicitly "locked" -- untouched. CALL keeps the longs/shorts
        # shape ETF has ("CALL needs to go back to longs vs shorts") but
        # recomputed over the trailing 5 days
        # (etl/derive_market_read.py::call_turnover_counts) instead of the
        # 30-day standing window, so it actually moves day to day.
        #
        # 2026-09-22, user-directed final call on RR ("There should be more
        # bullish (20) and 22 bearish"): after trying a flip-count and then
        # a flip-direction net (both explored to dodge RR's ~52-instrument
        # cancellation problem, e.g. USD bullish + EUR/USD bearish being the
        # same dollar move with opposite raw labels), the user confirmed
        # they actually want the plain STANDING bull/bear snapshot -- same
        # shape as ETF, already computed and stored on drv_source_breadth
        # by _rr_bull_bear_counts (etl/derive_market_read.py), never touched
        # by the flip-metric experiments above. Showing both raw counts
        # (not a collapsed net) means the cancellation is visible, not
        # hidden, so this is an accepted tradeoff.
        # 2026-09-21, user-directed: "i thought you are displaying 13 weeks
        # of data" -- caught a real bug. drv_source_breadth gets a new row
        # per TRADING DAY (every derive), so a bare `ORDER BY as_of_date
        # DESC LIMIT 13` only ever covered ~19 calendar days (2.7 weeks),
        # not 13 -- for every source, not just weekly ones. Also silently
        # mislabeled "3wk ago" (series[-4] was really ~4 trading days back).
        # Fixed by bucketing into calendar weeks and taking the latest row
        # in each of the last 13 weeks ("one bar per week") -- table only
        # goes back to 2026-06-23 (~13 weeks before today), just enough.
        from etl.derive_market_read import call_turnover_counts
        breadth = []
        for source_code in ("SSS", "ETF", "PS", "CALL", "RR"):
            series = s.execute(text("""
                SELECT DISTINCT ON (DATE_TRUNC('week', as_of_date))
                    as_of_date, snapshot_date, n_bull, n_bear, n_total, net, flips_vs_prior
                FROM drv_source_breadth
                WHERE source_code = :sc AND as_of_date <= :d
                ORDER BY DATE_TRUNC('week', as_of_date) DESC, as_of_date DESC
                LIMIT 13
            """), {"sc": source_code, "d": d}).mappings().all()
            series = list(reversed(series))
            latest = series[-1] if series else None
            three_wk_ago = series[-4] if len(series) >= 4 else (series[0] if series else None)
            n_bull = latest["n_bull"] if latest else None
            n_bear = latest["n_bear"] if latest else None

            if source_code == "CALL":
                latest_to = call_turnover_counts(s, latest["as_of_date"]) if latest else None
                prior_to = call_turnover_counts(s, three_wk_ago["as_of_date"]) if three_wk_ago else None
                n_bull = latest_to["n_bull"] if latest_to else None
                n_bear = latest_to["n_bear"] if latest_to else None
                hero = (n_bull - n_bear) if latest_to else None
                prior_hero = (prior_to["n_bull"] - prior_to["n_bear"]) if prior_to else None
                series_vals = []
                for r in series:
                    to = call_turnover_counts(s, r["as_of_date"])
                    series_vals.append(to["n_bull"] - to["n_bear"])
            else:
                net_based = source_code in ("ETF", "RR")
                hero = (latest["net"] if net_based else latest["n_total"]) if latest else None
                prior_hero = (three_wk_ago["net"] if net_based else three_wk_ago["n_total"]) \
                    if three_wk_ago else None
                series_vals = [r["net"] if net_based else r["n_total"] for r in series]

            # 2026-09-21, user-directed: "in addition to 3wk ago, use max
            # numbers that were present for that source" -- max over this
            # same 13-week window (no extra query, already fetched above).
            max_13wk = max((v for v in series_vals if v is not None), default=None)
            breadth.append({
                "source_code": source_code,
                "hero": hero,
                "n_bull": n_bull,
                "n_bear": n_bear,
                "delta_vs_3wk": (hero - prior_hero) if (hero is not None and prior_hero is not None) else None,
                "prior_3wk": prior_hero,
                "max_13wk": max_13wk,
                "series": series_vals,
                # 2026-09-21, user-directed: "bar hover/pop over should show
                # the number" -- dates alongside series so the frontend can
                # label each bar's tooltip, not just show a bare number.
                "series_dates": [r["as_of_date"].isoformat() for r in series],
            })

        flip_rows = s.execute(text(
            "SELECT as_of_date, flips_vs_prior FROM drv_source_breadth "
            "WHERE source_code = 'RR' AND flips_vs_prior >= 9 AND as_of_date <= :d "
            "ORDER BY as_of_date DESC LIMIT 10"
        ), {"d": d}).fetchall()
        flip_days = [{"date": r[0].isoformat(), "flips": r[1]} for r in flip_rows]

        total_value = s.execute(text(
            "SELECT SUM(market_value) FROM drv_category_perf WHERE axis = 'asset_class' AND as_of_date = :d"
        ), {"d": d}).scalar()
        total_value = float(total_value) if total_value else None

        # 2026-09-30: numbers behind the 1W/4W arrows, shown on hover -- net bullish
        # lists (RR/ETF/PS/SSS: +1 bullish, -1 bearish) and the price-confirmation %
        # now vs 5 / 20 trading days earlier (same dates the derive compares).
        _prior_dates = [x[0] for x in s.execute(text(
            "SELECT DISTINCT as_of_date FROM drv_theme_stance WHERE as_of_date < :d "
            "ORDER BY as_of_date DESC LIMIT 20"), {"d": d}).fetchall()]
        _vsc = lambda v: 1 if v == "B" else -1 if v == "S" else 0
        _prior_rows = {}
        for _lab, _back in (("1w", 5), ("4w", 20)):
            _pd = _prior_dates[_back - 1] if len(_prior_dates) >= _back else None
            _prior_rows[_lab] = (_pd, {} if not _pd else {
                x["theme"]: x for x in s.execute(text(
                    "SELECT theme, rr, etf, ps, sss, price_pct FROM drv_theme_stance "
                    "WHERE as_of_date = :d"), {"d": _pd}).mappings().all()})

        themes = []
        for r in theme_rows:
            you = _mr_theme_you(s, d, r["theme"], total_value)
            fit = _mr_fit(r["stance"], bool(r["quad_conflict"]), you["you_dollar"], you["has_category"])
            row = dict(r)
            _now_l = sum(_vsc(r[k]) for k in ("rr", "etf", "ps", "sss"))
            for _lab in ("1w", "4w"):
                _pd, _rows = _prior_rows[_lab]
                _p = _rows.get(r["theme"])
                row["trend_%s_detail" % _lab] = None if not _p else {
                    "prior_date": _pd.isoformat(),
                    "lists_now": _now_l,
                    "lists_prior": sum(_vsc(_p[k]) for k in ("rr", "etf", "ps", "sss")),
                    "price_now": r["price_pct"], "price_prior": _p["price_pct"],
                }
            # 2026-09-30: stocks above the Trade line only (price_n_above = above BOTH
            # Trade and Trend, price_n_tracked = total) for the Themes grid's SRC column.
            from etl.derive_market_read import THEME_CATEGORY_MAP, _theme_price_breadth
            row["price_n_trade"] = _theme_price_breadth(
                s, d, THEME_CATEGORY_MAP.get(r["theme"], []), trade_only=True)[1]
            row["you_dollar"] = you["you_dollar"]
            row["you_pct"] = you["you_pct"]
            row["fit"] = fit
            row["members"] = _jsonb(row.get("members")) or {}
            themes.append(row)

        conflicts = [t["theme"] for t in themes if t["quad_conflict"]]
        bull_macro = [t["theme"] for t in themes if t["theme"] in _MR_MACRO_THEMES and t["stance"] == "B"]
        bear_macro = [t["theme"] for t in themes if t["theme"] in _MR_MACRO_THEMES and t["stance"] == "S"]
        headline_bits = []
        if bull_macro:
            headline_bits.append(", ".join(bull_macro) + " bullish")
        if bear_macro:
            headline_bits.append(", ".join(bear_macro) + " bearish")
        headline = "; ".join(headline_bits) if headline_bits else "No clear macro read from the lists."
        if conflicts:
            headline += f" Lists vs Quad model disagree on: {', '.join(conflicts)}."

        quad_label = _mr_current_quad_label(s, d)

    return {
        "as_of": d.isoformat(),
        "headline": headline,
        "breadth": breadth,
        "flip_days": flip_days,
        "themes": themes,
        "groups": [{"label": g, "themes": ts} for g, ts in _MR_GROUPS],
        "quad": {"label": quad_label, "conflicts": len(conflicts)},
    }


@router.get("/api/market-read/sectors")
def get_market_read_sectors(date: Optional[str] = Query(None)):
    from etl.derive_market_read import SSS_SECTOR_TO_THEME, SSS_SECTOR_TO_SUBCAT, _source_symbol_stance_map
    from etl.derive_sss_breadth import build_sss_symbol_areas, resolve_sss_sector, _parse_rank
    d = _resolve_date(date)
    with session_scope() as s:
        rows = s.execute(text(
            "SELECT * FROM drv_sss_breadth WHERE as_of_date = :d ORDER BY sector"
        ), {"d": d}).mappings().all()
        if not rows:
            return {"as_of": d.isoformat(), "sectors": [], "total": None}

        # 2026-09-22, user-directed: "below the bar chart, display all
        # symbols in SS for that sector sorted by analyst ranked, bench, km
        # signal" -- drv_sss_breadth only stores aggregate counts, so pull
        # the actual hist_sss membership behind them. snapshot_date is the
        # same single date across every sector for a given as_of_date
        # (verified live), so one query covers all sectors instead of one
        # query per sector.
        snap_date = rows[0]["snapshot_date"]
        sss_raw = s.execute(text(
            "SELECT symbol, tos_symbol, sector, anlst_best_idea_rank, pct_delta, last_close "
            "FROM hist_sss WHERE snapshot_date = :snap"
        ), {"snap": snap_date}).mappings().all()
        _KIND_ORDER = {"ranked": 0, "bench": 1, "km": 2, None: 3}
        members_by_sector: dict = {}
        _areas = build_sss_symbol_areas(s)
        for mr in sss_raw:
            sec_name = resolve_sss_sector(
                mr["sector"], mr["tos_symbol"] or mr["symbol"], _areas) or "Unclassified"
            kind, rank, _book = _parse_rank(mr["anlst_best_idea_rank"])
            tsym = mr["tos_symbol"] or mr["symbol"]
            members_by_sector.setdefault(sec_name, []).append({
                "symbol": mr["symbol"] or mr["tos_symbol"], "tos_symbol": tsym, "kind": kind, "rank": rank,
                "pct_delta": float(mr["pct_delta"]) if mr["pct_delta"] is not None else None,
                "last_close": float(mr["last_close"]) if mr["last_close"] is not None else None,
            })

        # 2026-09-22, user-directed: "remove [the meta line] instead just
        # display %change since added [per member] (if you don't have the
        # data just pick the oldest available)" -- hist_sss.pct_delta IS
        # "% Delta Since Initial" (etl/mappings.py), already exactly this.
        # Fallback for rows missing it: the OLDEST hist_sss snapshot we have
        # for that symbol (by raw `symbol`, hist_sss's own key -- not
        # tos_symbol) stands in for "the price when it was added."
        need_fallback_symbols = sorted({m["symbol"] for members in members_by_sector.values()
                                        for m in members if m["pct_delta"] is None and m.get("symbol")})
        oldest_close_by_symbol: dict = {}
        if need_fallback_symbols:
            oldest_rows = s.execute(text(
                "SELECT DISTINCT ON (symbol) symbol, last_close FROM hist_sss "
                "WHERE symbol = ANY(:syms) AND last_close IS NOT NULL "
                "ORDER BY symbol, snapshot_date ASC"
            ), {"syms": need_fallback_symbols}).fetchall()
            oldest_close_by_symbol = {sym: float(lc) for sym, lc in oldest_rows}
        for members in members_by_sector.values():
            for m in members:
                if m["pct_delta"] is not None:
                    # hist_sss.pct_delta is a fraction (-0.028 = -2.8%), same
                    # scaling derive_sss_breadth.py's own avg_strength applies.
                    m["pct_since_added"] = round(m["pct_delta"] * 100, 1)
                else:
                    oldest = oldest_close_by_symbol.get(m["symbol"])
                    m["pct_since_added"] = (
                        round((m["last_close"] - oldest) / oldest * 100, 1)
                        if oldest and m.get("last_close") else None
                    )
                del m["pct_delta"], m["last_close"]

        # 2026-09-22, user-directed: "use $ if position is held ... green if
        # making money otherwise red" / "If actionable color the outline
        # green else gray" -- one bulk lookup per concern across every
        # distinct symbol on the list (not one query per member), joined by
        # tos_symbol per CLAUDE.md convention (raw `symbol` only exists on
        # hist_* tables, never join keys).
        all_tos_symbols = sorted({m["tos_symbol"] for members in members_by_sector.values()
                                   for m in members if m.get("tos_symbol")})
        pos_by_symbol: dict = {}
        action_by_symbol: dict = {}
        if all_tos_symbols:
            max_f_snap = s.execute(text(
                "SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d"
            ), {"d": d}).scalar()
            max_cs_snap = s.execute(text(
                "SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date <= :d"
            ), {"d": d}).scalar()
            # Same "sum both brokers' legs, exclude inactive accounts" shape
            # as get_actionable's own _ha held_accounts join (api/routers/dash.py).
            pos_rows = s.execute(text("""
                SELECT tos_symbol, SUM(gain) AS gain_dollar, SUM(mv) AS market_value FROM (
                    SELECT tos_symbol, gain_dollar AS gain, market_value AS mv
                    FROM hist_cs
                    WHERE snapshot_date = :max_cs_snap AND qty > 0
                      AND tos_symbol = ANY(:syms)
                      AND account NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
                    UNION ALL
                    SELECT tos_symbol, total_gl_dollar, current_value
                    FROM hist_f
                    WHERE snapshot_date = :max_f_snap AND qty > 0
                      AND tos_symbol = ANY(:syms)
                      AND account_number NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)
                ) _pos
                GROUP BY tos_symbol
            """), {"max_cs_snap": max_cs_snap, "max_f_snap": max_f_snap, "syms": all_tos_symbols}).mappings().all()
            for pr in pos_rows:
                gain, mv = pr["gain_dollar"], pr["market_value"]
                pos_by_symbol[pr["tos_symbol"]] = {
                    "gain_dollar": float(gain) if gain is not None else None,
                    "market_value": float(mv) if mv is not None else None,
                }

            act_rows = s.execute(text(
                "SELECT tos_symbol, consolidated_action FROM drv_actionable "
                "WHERE as_of_date = :d AND tos_symbol = ANY(:syms)"
            ), {"d": d, "syms": all_tos_symbols}).mappings().all()
            for ar in act_rows:
                action_by_symbol[ar["tos_symbol"]] = ar["consolidated_action"]

        _NON_ACTIONABLE = {None, "HOLD", "NONE"}
        _BUY_ACTIONS = {"ADD", "INCREASE"}
        _SELL_ACTIONS = {"REMOVE", "REDUCE"}
        _SIDE_ORDER = {"buy": 0, "sell": 1, None: 2}
        for sec_members in members_by_sector.values():
            for m in sec_members:
                tsym = m.get("tos_symbol")
                pos = pos_by_symbol.get(tsym)
                m["held"] = pos is not None
                m["gain_dollar"] = pos["gain_dollar"] if pos else None
                # 2026-09-22, user-directed: "include current amount held in
                # the popover" -- market value, separate from gain_dollar
                # (the unrealized P&L already shown).
                m["market_value"] = pos["market_value"] if pos else None
                action = action_by_symbol.get(tsym)
                m["action"] = action
                m["actionable"] = action not in _NON_ACTIONABLE
                # 2026-09-23, user-directed ("pill border green if
                # actionable add, red if reduce"): same buy/sell grouping as
                # web/market_read.js's own _actionSide, used below to sort
                # green-outlined (buy) pills before red (sell) within each
                # kind group.
                m["_side"] = "buy" if action in _BUY_ACTIONS else "sell" if action in _SELL_ACTIONS else None
            # 2026-09-23, user-directed: "display green first and red next
            # within each category, ranked, bench, KM".
            sec_members.sort(key=lambda m: (_KIND_ORDER.get(m["kind"], 3),
                                             _SIDE_ORDER.get(m["_side"], 2),
                                             m["rank"] if m["rank"] is not None else 999))
            for m in sec_members:
                del m["_side"]

        # 2026-09-23, user-directed ("Energy -> why OIH is green?" -> the
        # whole theme's ONE combined stance was being applied to every chip
        # -> "use the individual bullish/bearish to color"): each chip's
        # own RR/ETF outlook now, not drv_theme_stance's theme-wide read.
        # Computed once for the whole request (not per sector) -- same
        # {symbol: 'B'|'S'|'N'} maps etl/derive_market_read.py's own theme-
        # stance derive uses.
        _, rr_stance_by_symbol = _source_symbol_stance_map(s, "RR", d)
        _, etf_stance_by_symbol = _source_symbol_stance_map(s, "ETF", d)
        _CHIP_STANCE_MAP = {"RR": rr_stance_by_symbol, "ETF": etf_stance_by_symbol}

        out = []
        total_row = None
        for r in rows:
            rd = dict(r)
            rd["top3"] = _jsonb(rd.get("top3")) or []
            if rd["sector"] == "_TOTAL":
                total_row = rd
                continue
            series = s.execute(text(
                "SELECT as_of_date, n_rows FROM drv_sss_breadth WHERE sector = :sec "
                "AND as_of_date <= :d ORDER BY as_of_date DESC LIMIT 13"
            ), {"sec": rd["sector"], "d": d}).fetchall()
            rd["n_rows_series"] = [n for _dt, n in reversed(series)]
            # divergence (TASK_144 #3): rows fell >25% while book_size did
            # NOT fall, vs the closest available snapshot ~4 weeks back.
            wk4 = s.execute(text(
                "SELECT n_rows, book_size FROM drv_sss_breadth WHERE sector = :sec "
                "AND as_of_date <= :d4 ORDER BY as_of_date DESC LIMIT 1"
            ), {"sec": rd["sector"], "d4": d - timedelta(days=28)}).mappings().first()
            rd["divergence"] = bool(
                wk4 and wk4["n_rows"] and rd["n_rows"] is not None
                and (rd["n_rows"] - wk4["n_rows"]) / wk4["n_rows"] <= -0.25
                and (rd["book_size"] or 0) >= (wk4["book_size"] or 0)
            )
            theme = SSS_SECTOR_TO_THEME.get(rd["sector"])
            rd["chips"] = []
            if theme:
                # 2026-09-22, user-directed ("Why do you have duplicates RR
                # XLU and ETF XLU?" -> "No need of source. take one of them
                # ... check the priority if exists somewhere. RR, PS, ETF
                # etc"): the same ETF can be tracked by more than one
                # outlook source (ref_symbol_theme has a row per (theme,
                # source_code, symbol)) -- one chip per DISTINCT symbol now,
                # keeping whichever source ranks highest per
                # ref_source_precedence.static_rank (lower = higher
                # priority; same table/ranking etl/derive_actionable.py's
                # SOURCE_ORDER uses for winner selection elsewhere).
                #
                # 2026-09-23, user-directed ("Why has retail these symbols
                # [XLF/XLI/XLRE/XLY]?" -> explained the Cyclicals theme
                # bundles Consumer Discretionary+Financials+Industrials+Real
                # Estate -> "Shouldn't they [Financials/Industrials] be tied
                # to Cyclical instead of retail then?" -> "is there a better
                # way ... for all sectors in SS?" -> option 3 -> "isn't
                # retail and restaurants tied to XLY?"): when this SSS
                # sector matches one theme member's GICS sub-sector
                # (ref_symbol_theme.quad_sub_category), show ONLY that one
                # ticker instead of the whole multi-sector theme basket --
                # a direct name match for Financials/Industrials, or via
                # SSS_SECTOR_TO_SUBCAT's sub-industry alias for Retail/
                # Restaurants (both genuinely sit inside GICS Consumer
                # Discretionary, i.e. XLY, just under Hedgeye's own finer
                # sub-industry label rather than the GICS sector name).
                match_subcat = SSS_SECTOR_TO_SUBCAT.get(rd["sector"], rd["sector"])
                chip_rows = s.execute(text("""
                    SELECT DISTINCT ON (rst.symbol) rst.symbol, rst.source_code
                    FROM ref_symbol_theme rst
                    LEFT JOIN ref_source_precedence rsp ON rsp.source_code = rst.source_code
                    WHERE rst.theme = :t AND rst.source_code IN ('RR','ETF')
                      AND (
                        NOT EXISTS (
                          SELECT 1 FROM ref_symbol_theme rst2
                          WHERE rst2.theme = :t AND rst2.quad_sub_category = :sec
                        )
                        OR rst.quad_sub_category = :sec
                      )
                    ORDER BY rst.symbol, COALESCE(rsp.static_rank, 99)
                """), {"t": theme, "sec": match_subcat}).fetchall()
                rd["chips"] = [
                    {"symbol": sym, "stance": _CHIP_STANCE_MAP.get(src, {}).get(sym)}
                    for sym, src in chip_rows
                ]
            rd["members"] = members_by_sector.get(rd["sector"], [])
            you_val = s.execute(text(
                "SELECT market_value FROM drv_category_perf WHERE as_of_date = :d AND axis = 'sector' AND category = :cat"
            ), {"d": d, "cat": rd["sector"]}).scalar()
            rd["you_dollar"] = float(you_val) if you_val else 0.0
            out.append(rd)

        # 2026-09-22, user-directed: "display the tile with highest number
        # in the beginning" -- was alphabetical (the SQL's own ORDER BY
        # sector); ranked by current row count, most-populated list first.
        out.sort(key=lambda r: r.get("n_rows") or 0, reverse=True)

    return {"as_of": d.isoformat(), "sectors": out, "total": total_row}


# ---------------------------------------------------------------------------
# TASK_148 -- Macro Week Strip: GET /api/cockpit/macro-week.
# One line of macro chips (Quad M/Q/G, DXY, 10Y, VIX, MOVE, next event) +
# the "Your book vs your signals" checklist, all read live from existing
# tables (no new table). Display only -- never feeds derive_actionable.
# ---------------------------------------------------------------------------

# Events worth a chip; ref_calendar_event has no "flagged" column, and the
# other source (ref_econ_indicator) is stale + carries no numeric expected.
_MW_MAJOR_EVENTS = ("cpi", "ppi", "nfp", "fed meeting", "fomc", "gdp", "pce",
                    "retail sales", "ism", "jolts", "jackson")
_MW_BULL = ("bullish", "long")
_MW_BEAR = ("bearish", "short")


def _mw_quad_chips(session, d) -> dict:
    """Quad M/Q/G labels for date d. Global falls back to the latest global
    row at or before the current quarter (flagged stale) -- the user keeps
    those by hand in /ref and may lag a quarter."""
    qn = (d.month - 1) // 3 + 1
    mp, qp = quad_switch_period(session, d, "monthly"), quad_switch_period(session, d, "quarterly")
    q = session.execute(text(
        "SELECT quad FROM ref_quad_periods WHERE period_type='quarterly' "
        "AND year=:y AND period_num=:n"), {"y": qp["year"], "n": qp["num"]}).scalar()
    g = session.execute(text(
        "SELECT quad, year, period_num FROM ref_quad_periods "
        "WHERE period_type='global' AND quad IS NOT NULL "
        "AND (year < :y OR (year = :y AND period_num <= :n)) "
        "ORDER BY year DESC, period_num DESC LIMIT 1"),
        {"y": d.year, "n": qn}).mappings().first()
    return {
        "monthly": _mr_current_quad_label(session, d),
        "quarterly": q,
        "month_label": f"{calendar.month_abbr[mp['num']]}-{mp['year'] % 100:02d}",
        "qtr_label": f"{qp['num']}Q{qp['year'] % 100:02d}E",
        "month_next_missing": mp["next_missing"], "qtr_next_missing": qp["next_missing"],
        "global": g["quad"] if g else None,
        "global_stale": bool(g and not (g["year"] == d.year and g["period_num"] == qn)),
        "global_label": f"Q{g['period_num']} {g['year']}" if g else None,
    }


_MW_SOURCES = ("RR", "CALL", "ETF", "II", "SSS", "PS", "GOANY")


def _mw_he_state(by_source: dict) -> tuple:
    """(glyphs, n_bull, n_covered, state) from drv_source_standing rows
    ({source_code: (outlook, signal_sign, on_list)}) for one symbol.
    Outlook vocabulary is mixed-case (BULLISH/Bullish/NEUTRAL; II also
    Long/Short). SSS uses its signal sign (+ bullish, - bearish). PS and
    GOANY are list-membership sources: on the list = bullish, absent = no data."""
    glyphs, bull, bear, cov = [], 0, 0, 0
    for src in _MW_SOURCES:
        row = by_source.get(src)
        v = ""
        if row:
            outlook, sign, on_list = row
            if src == "SSS":
                v = "bullish" if (sign or 0) > 0 else "bearish" if (sign or 0) < 0 else ""
            elif src in ("PS", "GOANY"):
                v = "bullish" if on_list else ""
            else:
                v = (outlook or "").strip().lower()
        if not v:
            glyphs.append("")
            continue
        cov += 1
        if v in _MW_BULL:
            bull += 1
            glyphs.append("up")
        elif v in _MW_BEAR:
            bear += 1
            glyphs.append("dn")
        else:
            glyphs.append("flat")
    state = None
    if cov:
        state = "bull" if bull * 2 > cov else "bear" if bear * 2 > cov else "mixed"
    return glyphs, bull, cov, state


# 2026-10-19 -- Quad market check (etl/derive_quad_check.py): what the market data says the Quad is, next to the
# declared Quad chips. Display only.
def _quad_num(label) -> Optional[int]:
    import re as _re
    m = _re.search(r"(\d)", str(label or ""))
    return int(m.group(1)) if m else None


def _quad_check_summary(d, chips: dict) -> Optional[dict]:
    with session_scope() as s:
        r = s.execute(text(
            "SELECT * FROM drv_quad_check WHERE as_of_date = (SELECT MAX(as_of_date) FROM drv_quad_check WHERE as_of_date <= :d)"),
            {"d": d}).mappings().first()
    if not r:
        return None
    mq = list(r["market_quads"] or [])
    agree = {}
    for k in ("monthly", "quarterly", "global"):
        n = _quad_num((chips or {}).get(k))
        agree[k] = (n in mq) if (n and mq) else None
    det = r["detail"] or {}
    return {
        "as_of": r["as_of_date"].isoformat(),
        "label": r["label_shown"] or r["label_raw"], "label_raw": r["label_raw"],
        "risk": float(r["risk"]) if r["risk"] is not None else None,
        "ref_quad": r["ref_quad"], "target_quad": r["target_quad"], "market_quads": mq,
        "growth": float(r["growth_score"]) if r["growth_score"] is not None else None,
        "inflation": float(r["inflation_score"]) if r["inflation_score"] is not None else None,
        "growth_read": r["growth_read"], "inflation_read": r["inflation_read"],
        "fit": r["quad_fit"], "watch_days": r["watch_days"], "lines": det.get("lines") or [],
        "stale": det.get("stale") or [], "agree": agree,
    }


@router.get("/api/cockpit/macro-week")
def get_macro_week(date: Optional[str] = Query(None)):
    from api._helpers import _get_ref_setting, rr_pos
    d = _resolve_date(date)
    hot_pct = float(_get_ref_setting("macro_area_hot_pct", "0.85"))
    with session_scope() as s:
        quad = _mw_quad_chips(s, d)

        # --- market chips: last + 5-session change + RR position -------------
        qrows = s.execute(text(
            "SELECT tos_symbol, last_price, pct_change, rn FROM ("
            " SELECT tos_symbol, last_price, pct_change,"
            "  ROW_NUMBER() OVER (PARTITION BY tos_symbol ORDER BY as_of_date DESC) rn"
            " FROM drv_quote WHERE as_of_date <= :d"
            "  AND as_of_date > :d - 20"
            "  AND tos_symbol IN ('$DXY','TNX:CGI','DGS2:FRED','VIX','MOVE:GIF','/GC','/CL')"
            ") x WHERE rn IN (1, 6)"), {"d": d}).mappings().all()
        px = {}
        day_pct = {}   # today's % change per symbol (latest row)
        for r in qrows:
            px.setdefault(r["tos_symbol"], {})[r["rn"]] = (
                float(r["last_price"]) if r["last_price"] is not None else None)
            if r["rn"] == 1 and r["pct_change"] is not None:
                day_pct[r["tos_symbol"]] = float(r["pct_change"])
        rr = {r["tos_symbol"]: r for r in s.execute(text(
            "SELECT tos_symbol, lrr, trr, outlook FROM drv_rr "
            "WHERE as_of_date = :d AND tos_symbol IN ('$DXY','TNX:CGI','DGS2:FRED','VIX','MOVE:GIF','/GC','/CL')"),
            {"d": d}).mappings().all()}
        he = lambda sym: (rr.get(sym) or {}).get("outlook")
        vol = {r["tos_symbol"]: (float(r["low"]), float(r["high"])) for r in s.execute(text(
            "SELECT tos_symbol, low, high FROM ref_vol_threshold "
            "WHERE tos_symbol IN ('VIX','MOVE:GIF')")).mappings().all()}
        lvl = s.execute(text(
            "SELECT MAX(level_value) FROM ref_level_watch "
            "WHERE tos_symbol='TNX:CGI' AND is_active")).scalar()

        def _chg(sym):
            p = px.get(sym, {})
            a, b = p.get(1), p.get(6)
            return None if a is None or b is None else a - b

        def _x10(v):
            # TNX:CGI is x10 on TL/TD days, plain percent on Y-feed days.
            return None if v is None else (v * 10 if v < 15 else v)

        lvl2 = s.execute(text(
            "SELECT MAX(level_value) FROM ref_level_watch "
            "WHERE tos_symbol='DGS2:FRED' AND is_active")).scalar()
        # DGS2:FRED is plain percent on Y-feed days but x10 on TL/TD days.
        d2 = {k: (None if v is None else (v / 10.0 if v >= 15 else v))
              for k, v in px.get("DGS2:FRED", {}).items()}
        dxy_last = px.get("$DXY", {}).get(1)
        dxy_rr = rr.get("$DXY")
        tnx10 = _x10(px.get("TNX:CGI", {}).get(1))
        tnx_prev10 = _x10(px.get("TNX:CGI", {}).get(6))

        def _cmdty_chip(sym):
            last = px.get(sym, {}).get(1)
            r = rr.get(sym)
            return {"last": last, "chg5": _chg(sym), "outlook": he(sym),
                    "rr_pos": rr_pos(last, r["lrr"], r["trr"]) if r and last is not None else None}

        def _vol_chip(sym):
            last = px.get(sym, {}).get(1)
            lo, hi = vol.get(sym, (None, None))
            bucket = None
            if last is not None and lo is not None:
                bucket = "elevated" if last >= hi else "chop" if last >= lo else "calm"
            return {"last": last, "chg5": _chg(sym), "low": lo, "high": hi, "bucket": bucket,
                    "outlook": he(sym)}

        chips = {
            "dxy": {
                "last": dxy_last, "chg5": _chg("$DXY"), "day_pct": day_pct.get("$DXY"),
                "rr_pos": rr_pos(dxy_last, dxy_rr["lrr"], dxy_rr["trr"]) if dxy_rr else None,
                "outlook": dxy_rr["outlook"] if dxy_rr else None,
            },
            "dgs2": {
                "pct": d2.get(1),
                "chg5": None if d2.get(1) is None or d2.get(6) is None else d2[1] - d2[6],
                "outlook": he("DGS2:FRED"),
                "level": None if lvl2 is None else float(lvl2),
                "above_level": bool(d2.get(1) is not None and lvl2 is not None and d2[1] >= float(lvl2)),
            },
            "tnx": {
                "pct": None if tnx10 is None else tnx10 / 10.0,
                "chg5": None if tnx10 is None or tnx_prev10 is None else (tnx10 - tnx_prev10) / 10.0,
                "outlook": he("TNX:CGI"),
                "level": None if lvl is None else float(lvl) / 10.0,
                "above_level": bool(tnx10 is not None and lvl is not None and tnx10 >= float(lvl)),
            },
            "gold": _cmdty_chip("/GC"),
            "wti": _cmdty_chip("/CL"),
            "vix": _vol_chip("VIX"),
            "move": _vol_chip("MOVE:GIF"),
        }

        # --- events: next 7 days, day-only (no time-of-day in the tables) ----
        # 2026-11-05, user: on the live (latest) data date the list starts from the calendar day today, so yesterday's release
        # (e.g. ADP NFP on 11/4 when today is 11/5) is no longer "next". A past date keeps counting from that date.
        import datetime as _dt
        ev_start = d
        if d == _resolve_date(None) and _dt.date.today() > d:
            ev_start = _dt.date.today()
        ev = s.execute(text(
            "SELECT category, event_date FROM ref_calendar_event "
            "WHERE event_date BETWEEN :d AND :d + 7 "
            "ORDER BY event_date, category"), {"d": ev_start}).mappings().all()
        events = [{"name": e["category"], "date": e["event_date"].isoformat(),
                   "days": (e["event_date"] - ev_start).days,
                   "major": any(k in (e["category"] or "").lower() for k in _MW_MAJOR_EVENTS)}
                  for e in ev]

        # --- checklist: current non-cash holdings -----------------------------
        rows = s.execute(text(
            "SELECT p.tos_symbol, COALESCE(p.held_qty_fid,0)+COALESCE(p.held_qty_cs,0) AS qty,"
            " q.last_price, m.macronet,"
            " r.lrr, r.trr"
            " FROM drv_portfolio p"
            " LEFT JOIN drv_quote q ON q.tos_symbol=p.tos_symbol AND q.as_of_date=p.as_of_date"
            " LEFT JOIN drv_macro_score m ON m.tos_symbol=p.tos_symbol AND m.as_of_date=p.as_of_date"
            " LEFT JOIN drv_rr r ON r.tos_symbol=p.tos_symbol AND r.as_of_date=p.as_of_date"
            " WHERE p.as_of_date=:d AND COALESCE(p.held_qty_fid,0)+COALESCE(p.held_qty_cs,0)>0"
            " AND NOT is_cash(p.tos_symbol, NULL, NULL)"), {"d": d}).mappings().all()
        # One table holds every Hedgeye source per symbol (RR/CALL/ETF/II/SSS/PS/GOANY).
        standing = {}
        for ss in s.execute(text(
                "SELECT tos_symbol, source_code, outlook, signal_sign, on_list "
                "FROM drv_source_standing WHERE as_of_date=:d"), {"d": d}).all():
            standing.setdefault(ss[0], {})[ss[1]] = (ss[2], ss[3], ss[4])

    holdings = []
    for r in rows:
        price = float(r["last_price"]) if r["last_price"] is not None else None
        mn = float(r["macronet"]) if r["macronet"] is not None else None
        glyphs, n_bull, cov, he = _mw_he_state(standing.get(r["tos_symbol"], {}))
        pos = rr_pos(price, r["lrr"], r["trr"])
        hot = pos is not None and pos >= hot_pct
        fit = None if mn is None or mn == 0 else "tailwind" if mn > 0 else "headwind"
        # Quad verdict (independent of range): Aligned/Against need Quad and HE
        # to agree; with no HE outlook at all it is never Aligned/Against (Mixed).
        # Risk-range state is reported separately as `hot`.
        if fit == "tailwind" and he == "bull":
            verdict = "aligned"
        elif fit == "headwind" and he == "bear":
            verdict = "against"
        else:
            verdict = "mixed"
        holdings.append({
            "symbol": r["tos_symbol"], "qty": float(r["qty"]), "price": price,
            "value": None if price is None else round(float(r["qty"]) * price, 2),
            "macronet": mn, "fit": fit, "he": glyphs, "he_bull": n_bull, "he_n": cov,
            "range_pos": pos, "hot": hot, "verdict": verdict,
        })
    order = {"against": 0, "mixed": 1, "aligned": 2}
    # Quad-vs-HE verdict first, then Quad fit (headwind, tailwind, none), then
    # most stretched risk range first (no range data last), then biggest position.
    fit_order = {"headwind": 0, "tailwind": 1, None: 2}
    holdings.sort(key=lambda h: (order[h["verdict"]], fit_order[h["fit"]],
                                 -(h["range_pos"] if h["range_pos"] is not None else -1),
                                 -(h["value"] or 0)))
    return {
        "as_of": d.isoformat(), "quad": quad, "chips": chips, "events": events,
        "quad_check": _quad_check_summary(d, quad),
        "holdings": holdings, "hot_pct": hot_pct,
        "counts": {k: sum(1 for h in holdings if h["verdict"] == k) for k in order},
        "hot_count": sum(1 for h in holdings if h["hot"]),
    }


# ---------------------------------------------------------------------------
# 2026-10-15 -- Outlook changes panel (top of the centre column): Macro Rail symbols whose
# Risk Range outlook (drv_rr.outlook) differs from ~7 days ago. Country ETFs excluded.
# Display only. Label case is ignored ("Bullish" == "BULLISH").
# ---------------------------------------------------------------------------
_OC_PANEL = {"commodities_ag": "Ag", "commodities_industrial": "Industrial", "commodities_metals": "Precious Metals",
             "commodities_energy": "Energy", "sector_etfs": "Sectors", "top9": "Major Markets",
             "usd_currency": "Currency", "rates_duration": "Rates & Duration", "credit": "Credit",
             "crypto": "Crypto", "volatility": "Volatility", "cannabis": "Cannabis & Crypto", "remaining": "Tech", "software": "Software"}


def _oc_bucket(col: str) -> str:
    """SQL: collapse any outlook label (Hedgeye BULLISH/Bullish, our Mild/Light grades) to Bullish/Neutral/Bearish."""
    return (f"(CASE WHEN lower({col}) LIKE '%bull%' THEN 'Bullish' "
            f"WHEN lower({col}) LIKE '%bear%' THEN 'Bearish' WHEN {col} IS NULL THEN NULL ELSE 'Neutral' END)")


@router.get("/api/cockpit/outlook-changes")
def get_outlook_changes(date: Optional[str] = Query(None), days: int = Query(7, ge=1, le=60),
                        all_symbols: bool = Query(False)) -> dict:
    """Day-over-day outlook changes (Bullish/Neutral/Bearish buckets) for Macro Rail symbols over the last `days`
    days, newest first. Each row compares a symbol's reading to its previous reading (days without an outlook, e.g.
    weekends, are skipped). One entry per symbol: its newest change plus the full path through the window. Country ETFs excluded.
    all_symbols=true drops the Macro Rail membership filter (every symbol with an RR outlook, Country ETFs included); it
    feeds the change glyphs on the Accounts / AI Bubble / Country / Sectors rows, not the top bar."""
    d = _resolve_date(date)
    with session_scope() as s:
        cur = s.execute(text("SELECT MAX(as_of_date) FROM drv_rr WHERE as_of_date <= :d"), {"d": d}).scalar()
        if not cur:
            return {"as_of": str(d), "prev": None, "total": 0, "changes": []}
        start = cur - timedelta(days=days)
        if all_symbols:
            sym_filter = ""
            area_join = "LEFT JOIN ref_macro_area m ON m.member_symbol = r.tos_symbol AND m.enabled"
        else:
            sym_filter = """AND tos_symbol IN (SELECT member_symbol FROM ref_macro_area
                                         WHERE enabled AND area_key <> 'country_etfs')"""
            area_join = "JOIN ref_macro_area m ON m.member_symbol = r.tos_symbol AND m.enabled AND m.area_key <> 'country_etfs'"
        rows = s.execute(text(f"""
            WITH r AS (
              SELECT tos_symbol, as_of_date, bkt,
                     LAG(bkt) OVER (PARTITION BY tos_symbol ORDER BY as_of_date) AS pbkt
              FROM (SELECT tos_symbol, as_of_date, {_oc_bucket('outlook')} AS bkt
                    FROM drv_rr
                    WHERE as_of_date <= :c AND as_of_date >= :lb AND outlook IS NOT NULL
                      {sym_filter}) q
            )
            SELECT m.area_key, r.tos_symbol, r.pbkt AS frm, r.bkt AS to_o, r.as_of_date AS changed_on,
                   COALESCE((SELECT rs.description FROM ref_sector rs WHERE rs.ticker = r.tos_symbol), '') AS descr
            FROM r
            {area_join}
            WHERE r.as_of_date > :p AND r.pbkt IS NOT NULL AND r.bkt <> r.pbkt
            ORDER BY r.as_of_date DESC, m.area_key, r.tos_symbol"""),
            {"c": cur, "p": start, "lb": start - timedelta(days=7)}).mappings().all()
        # One entry per symbol: its newest change as from/to/changed_on, plus the whole path through the window
        # (path = states oldest -> newest, path_dates[i] = date the path moved into path[i+1]).
        by_sym = {}
        for r in rows:                                   # rows are newest-first
            e = by_sym.get(r["tos_symbol"])
            if e is None:
                by_sym[r["tos_symbol"]] = e = {"symbol": r["tos_symbol"], "label": short_name(r["tos_symbol"], r["tos_symbol"]),
                    "panel": _OC_PANEL.get(r["area_key"], r["area_key"] or ""),
                    "from": r["frm"], "to": r["to_o"], "changed_on": r["changed_on"].isoformat(),
                    "desc": r["descr"] or "", "_steps": {}}
            e["_steps"].setdefault(r["changed_on"], (r["frm"], r["to_o"]))   # a symbol in two panels counts once
        out = []
        for e in by_sym.values():
            steps = sorted(e.pop("_steps").items())      # oldest -> newest
            e["path"] = [steps[0][1][0]] + [st[1] for _, st in steps]
            e["path_dates"] = [dt.isoformat() for dt, _ in steps]
            out.append(e)
        out.sort(key=lambda e: e["symbol"])
        out.sort(key=lambda e: e["changed_on"], reverse=True)
    return {"as_of": cur.isoformat(), "prev": start.isoformat(), "total": len(out), "changes": out}


# 2026-10-18 -- Market pills under the US Dollar pill (top of the centre column): day % change + Hedgeye outlook for
# SPX / Ndq / Rus / VIX / Oil / Gold / 10Y / BTC. Display only. Symbols are the Macro Rail's own members (ref_macro_area).
_INDEX_PILLS = [("SPX", "SPX"), ("NDQ", "$COMP"), ("RUS", "RUT"), ("VIX", "VIX"), ("OIL", "/CL"), ("GLD", "/GC"), ("BTC", "/BTC"), ("2Y", "DGS2:FRED"), ("10Y", "TNX:CGI"), ("30Y", "TYX:CGI")]   # labels are fallbacks; short_name() wins


@router.get("/api/cockpit/rr-history")
def get_rr_history(symbol: str = Query(...), days: int = Query(90, ge=0, le=3650)) -> dict:
    """Daily risk range (low LRR / high TRR) and price for one symbol, oldest first -- the Macro Rail range-bar click chart.
    days=0 means every stored day. Weekend rows are left out. Loaded only when a bar is clicked."""
    with session_scope() as s:
        rows = s.execute(text(
            "SELECT r.as_of_date, r.lrr, r.trr, q.last_price, t.a_trade_value, t.a_trend_value, "
            "q.open_price, q.high_price, q.low_price FROM drv_rr r "
            "LEFT JOIN drv_quote q ON q.tos_symbol = r.tos_symbol AND q.as_of_date = r.as_of_date "
            "LEFT JOIN drv_technicals t ON t.tos_symbol = r.tos_symbol AND t.as_of_date = r.as_of_date "
            "WHERE r.tos_symbol = :s AND EXTRACT(DOW FROM r.as_of_date) BETWEEN 1 AND 5 "
            "AND (:d = 0 OR r.as_of_date >= (SELECT MAX(as_of_date) FROM drv_rr WHERE tos_symbol = :s) - :d) "
            "ORDER BY r.as_of_date"), {"s": symbol, "d": days}).all()
    f = lambda v: None if v is None else float(v)
    pts, prev = [], None
    for r in rows:
        price = f(r[3])
        # drv_quote repeats the prior day's price when a day's data is missing: an identical value is a stale carry-forward, so leave it out
        # (the chart joins the real points) instead of drawing a flat step.
        stale = price is not None and price == prev
        if price is not None:
            prev = price
        pts.append({"date": r[0].isoformat(), "lrr": f(r[1]), "trr": f(r[2]), "price": None if stale else price,
                    "trade": f(r[4]), "trend": f(r[5]),
                    "open": None if stale else f(r[6]), "high": None if stale else f(r[7]), "low": None if stale else f(r[8])})
    # Source-action changes (a source's action differs from its previous row) for the chart's event lane.
    # Rows before the window start are read only so the first in-window row is compared with what came before it.
    events = []
    if rows:
        start = rows[0][0]
        with session_scope() as s:
            ev_rows = s.execute(text(
                "SELECT as_of_date, source_code, action, action_reason FROM drv_outlook_action "
                "WHERE tos_symbol = :s AND as_of_date >= CAST(:a AS date) - 45 ORDER BY source_code, as_of_date"),
                {"s": symbol, "a": start}).all()
        last_by_src = {}
        for d_, src, act, why in ev_rows:
            if last_by_src.get(src) != act and d_ >= start:
                events.append({"date": d_.isoformat(), "source": src, "action": act, "reason": why})
            last_by_src[src] = act
        events.sort(key=lambda e: e["date"])
    return {"symbol": symbol, "days": days, "points": pts, "events": events}


@router.get("/api/cockpit/index-pills")
def get_index_pills(date: Optional[str] = Query(None)) -> dict:
    d = _resolve_date(date)
    syms = [s for _, s in _INDEX_PILLS]
    with session_scope() as s:
        anchor = s.execute(text("SELECT MAX(as_of_date) FROM drv_quote WHERE as_of_date <= :d"), {"d": d}).scalar()
        if not anchor:
            return {"as_of": str(d), "pills": []}
        rows = s.execute(text(
            "SELECT q.tos_symbol, q.pct_change, q.last_price, q.open_price, q.high_price, q.low_price, r.outlook FROM drv_quote q "
            "LEFT JOIN drv_rr r ON r.tos_symbol = q.tos_symbol AND r.as_of_date = q.as_of_date "
            "WHERE q.as_of_date = :a AND q.tos_symbol = ANY(:syms)"), {"a": anchor, "syms": syms}).mappings().all()
    by = {r["tos_symbol"]: r for r in rows}
    # 2026-10-22: where VIX sits in its own history (share of stored days with a lower reading) -- shown in the VIX pill's hover text.
    vix_pct = None
    with session_scope() as s:
        vr = s.execute(text(
            "SELECT COUNT(*) AS n, MIN(as_of_date) AS since, "
            "COUNT(*) FILTER (WHERE last_price < (SELECT last_price FROM drv_quote WHERE tos_symbol = 'VIX' AND as_of_date = :a)) AS below "
            "FROM drv_quote WHERE tos_symbol = 'VIX' AND last_price IS NOT NULL AND as_of_date <= :a AND EXTRACT(DOW FROM as_of_date) BETWEEN 1 AND 5"), {"a": anchor}).mappings().first()
        prev3 = s.execute(text(
            "SELECT as_of_date, last_price, pct_change FROM drv_quote WHERE tos_symbol = 'VIX' AND last_price IS NOT NULL "
            "AND as_of_date < :a AND EXTRACT(DOW FROM as_of_date) BETWEEN 1 AND 5 ORDER BY as_of_date DESC LIMIT 3"), {"a": anchor}).all()
    if vr and vr["n"] and vr["n"] >= 30:
        vix_pct = {"recent": [{"date": r[0].isoformat(), "last": float(r[1]), "pct": None if r[2] is None else float(r[2])} for r in prev3],
                   "pctile": round(100.0 * vr["below"] / vr["n"], 0), "hist_n": int(vr["n"]), "hist_since": vr["since"].isoformat()}
    pills = []
    for label, sym in _INDEX_PILLS:
        label = label if sym in ("DGS2:FRED", "TNX:CGI", "TYX:CGI") else short_name(sym, label)   # 2026-11-09: yields keep fixed 2Y/10Y/30Y labels
        r = by.get(sym)
        o = (r["outlook"] or "") if r else ""
        ol = "Bullish" if "bull" in o.lower() else "Bearish" if "bear" in o.lower() else ("Neutral" if o else None)
        pills.append({"label": label, "symbol": sym,
                      "pct_change": float(r["pct_change"]) if r and r["pct_change"] is not None else None,
                      "last_price": float(r["last_price"]) if r and r["last_price"] is not None else None,
                      "open_price": float(r["open_price"]) if r and r["open_price"] is not None else None,
                      "high_price": float(r["high_price"]) if r and r["high_price"] is not None else None,
                      "low_price": float(r["low_price"]) if r and r["low_price"] is not None else None,
                      "outlook": ol, **(vix_pct if sym == "VIX" and vix_pct else {})})
    return {"as_of": anchor.isoformat(), "pills": pills}


@router.get("/api/cockpit/quad-check")
def get_quad_check(date: Optional[str] = Query(None)) -> dict:
    """Quad market check detail: the summary, every factor row (grouped by family in the UI) and the last 20 days of risk."""
    d = _resolve_date(date)
    with session_scope() as s:
        chips = _mw_quad_chips(s, d)
        dd = s.execute(text("SELECT MAX(as_of_date) FROM drv_quad_check WHERE as_of_date <= :d"), {"d": d}).scalar()
        if not dd:
            return {"as_of": d.isoformat(), "summary": None, "factors": [], "history": []}
        facs = s.execute(text("""
            SELECT f.factor_key, f.label, f.family, f.meter, f.kind, f.notes, f.sort_order,
                   f.band_3w, f.band_3m, f.direction, f.trend_direction,
                   x.state, x.ret_3w, x.ret_3m, x.trend_state, x.breakdown, x.stale_since, x.weight, x.note
              FROM ref_quad_factor f LEFT JOIN drv_quad_factor x
                ON x.factor_key = f.factor_key AND x.as_of_date = :d
             WHERE f.enabled ORDER BY f.family, f.sort_order"""), {"d": dd}).mappings().all()
        hist = s.execute(text(
            "SELECT as_of_date, risk, growth_score, inflation_score FROM drv_quad_check WHERE as_of_date <= :d "
            "ORDER BY as_of_date DESC LIMIT 20"), {"d": dd}).mappings().all()
    unit = {"fred_change": "bp", "relative": "pts", "claims": "%"}
    return {
        "as_of": dd.isoformat(),
        "summary": _quad_check_summary(d, chips),
        "factors": [{
            "key": f["factor_key"], "label": f["label"], "family": f["family"], "meter": f["meter"],
            "unit": unit.get(f["kind"], "%"), "kind": f["kind"], "weight": float(f["weight"]) if f["weight"] is not None else None,
            "state": f["state"], "ret_3w": float(f["ret_3w"]) if f["ret_3w"] is not None else None,
            "ret_3m": float(f["ret_3m"]) if f["ret_3m"] is not None else None,
            "trend_state": f["trend_state"], "breakdown": bool(f["breakdown"]),
            "band_3w": float(f["band_3w"]) if f["band_3w"] is not None else None,
            "band_3m": float(f["band_3m"]) if f["band_3m"] is not None else None,
            "direction": f["direction"], "trend_direction": f["trend_direction"],
            "stale_since": f["stale_since"].isoformat() if f["stale_since"] else None,
            "note": f["note"] or f["notes"],
        } for f in facs],
        "history": [{"d": h["as_of_date"].isoformat(), "risk": float(h["risk"]) if h["risk"] is not None else None,
                     "g": float(h["growth_score"]) if h["growth_score"] is not None else None,
                     "i": float(h["inflation_score"]) if h["inflation_score"] is not None else None} for h in reversed(hist)],
    }


# ---------------------------------------------------------------------------
# Today panel (top of the middle column): the day's move across markets, sectors,
# factors and areas. Display only -- a thin read over drv_quote (anchor date) and
# ref_symbol_theme; nothing here feeds rules or the Final Call.
# ---------------------------------------------------------------------------
_TS_SECTORS = [("Tech", "XLK"), ("Financials", "XLF"), ("Energy", "XLE"), ("Healthcare", "XLV"),
               ("Discretionary", "XLY"), ("Staples", "XLP"), ("Utilities", "XLU"), ("Industrials", "XLI"),
               ("Materials", "XLB"), ("Real estate", "XLRE"), ("Comm. svcs", "XLC")]
# (label, tos_symbol, kind) -- kind 'yld' = a yield quoted in tenths of a percent (TNX 49.8 = 4.98%).
_TS_CROSS = [("S&P 500", "SPX", "pct"), ("Nasdaq", "$COMP", "pct"), ("Russell", "RUT", "pct"), ("DJIA", "$DJI", "pct"),
             ("US Dollar", "$DXY", "pct"), ("2Y", "DGS2:FRED", "yld"), ("10Y", "TNX:CGI", "yld"), ("30Y", "TYX:CGI", "yld"), ("Gold", "/GC", "pct"),
             ("Oil", "/CL", "pct"), ("VIX", "VIX", "pct"), ("HY bonds", "HYG", "pct"), ("BTC", "/BTC", "pct"), ("Copper", "/HG", "pct"), ("EWY", "EWY", "pct"),
             # 2026-11-13: Actionable screen Today panel also shows LQD, QQQ and the yen future
             ("LQD", "LQD", "pct"), ("QQQ", "QQQ", "pct"), ("YEN", "/6J", "pct"),
             # the other Macro Rail volatility gauges (2026-11-12, chips like the VIX chip)
             ("VXN", "VXN:CGI", "pct"), ("VXD", "VXD", "pct"), ("RVX", "RVX", "pct"), ("GVZ", "GVZ:CGI", "pct"), ("OVX", "OVX:CGI", "pct"), ("MOVE", "MOVE:GIF", "pct")]
# Themes already shown elsewhere in the strip, or that are not a market area.
_TS_SKIP_THEMES = {"Breadth", "Volatility", "USD", "Rates up", "Quantum & speculative"}


@router.get("/api/cockpit/today-strip")
def get_today_strip(date: Optional[str] = Query(None)):
    d = _resolve_date(date)
    f2 = lambda v: None if v is None else round(float(v), 2)
    with session_scope() as s:
        q = {r["tos_symbol"]: r for r in s.execute(text(
            "SELECT tos_symbol, last_price, net_chng, pct_change, export_date FROM drv_quote WHERE as_of_date = :d"), {"d": d}).mappings()}
        stamp = s.execute(text("SELECT MAX(loaded_at) FROM drv_quote WHERE as_of_date = :d"), {"d": d}).scalar()

        ol = {r[0]: r[1] for r in s.execute(text(
            "SELECT tos_symbol, outlook FROM drv_rr WHERE as_of_date = :d AND tos_symbol = ANY(:syms)"),
            {"d": d, "syms": [c[1] for c in _TS_CROSS]}).all()}
        # 2026-11-11, user: the S&P 500 chip shows the risk-range bar (position between the low and high range lines), like the US Dollar chip.
        from api._helpers import rr_pos as _rr_pos_spx
        # 2026-11-12, user: every price chip in the first line shows its risk-range position as a plain % next to the price (no bar).
        rr_by = {r["tos_symbol"]: r for r in s.execute(text(
            "SELECT tos_symbol, lrr, trr FROM drv_rr WHERE as_of_date = :d AND tos_symbol = ANY(:syms)"),
            {"d": d, "syms": [c[1] for c in _TS_CROSS]}).mappings()}
        cross = []
        for label, sym, kind in _TS_CROSS:
            r = q.get(sym)
            if not r or r["last_price"] is None:
                continue
            if kind == "yld":
                cross.append({"name": label, "sym": sym, "level": round(float(r["last_price"]) / 10, 3), "bp": f2(None if r["net_chng"] is None else float(r["net_chng"]) * 10), "pct": None, "outlook": ol.get(sym),
                              "stale": bool(r["export_date"] and r["export_date"] < d),
                              "rr_pos": _rr_pos_spx(float(r["last_price"]), rr_by[sym]["lrr"], rr_by[sym]["trr"]) if sym in rr_by else None})
            else:
                cross.append({"name": label, "sym": sym, "level": f2(r["last_price"]), "pct": f2(r["pct_change"]), "bp": None, "outlook": ol.get(sym),
                              "rr_pos": _rr_pos_spx(float(r["last_price"]), rr_by[sym]["lrr"], rr_by[sym]["trr"]) if sym in rr_by else None})

        # Treasury yields for the headline: 2Y (short end) and 10Y/30Y (long end). Quoted in tenths of a percent,
        # so bp = net change x 10. The 2Y comes from the Hedgeye risk-range feed and can be a day old (stale = true).
        rates = {}
        for key, sym in (("y2", "DGS2:FRED"), ("y10", "TNX:CGI"), ("y30", "TYX:CGI")):
            r = s.execute(text(
                "SELECT last_price, net_chng, export_date FROM drv_quote WHERE as_of_date = :d AND tos_symbol = :s"),
                {"d": d, "s": sym}).mappings().first()
            if r and r["last_price"] is not None and r["net_chng"] is not None:
                rates[key] = {"level": round(float(r["last_price"]) / 10, 3), "bp": round(float(r["net_chng"]) * 10, 1),
                              "stale": bool(r["export_date"] and r["export_date"] < d)}
        # 2026-11-13, user: the sector chips' left edge shows the Hedgeye outlook, like the price chips above them.
        sec_ol = {r[0]: r[1] for r in s.execute(text(
            "SELECT tos_symbol, outlook FROM drv_rr WHERE as_of_date = :d AND tos_symbol = ANY(:syms)"),
            {"d": d, "syms": [x[1] for x in _TS_SECTORS]}).all()}
        sectors = [{"name": n, "sym": sym, "pct": f2(q[sym]["pct_change"]), "outlook": sec_ol.get(sym)}
                   for n, sym in _TS_SECTORS if sym in q and q[sym]["pct_change"] is not None]

        # 2026-11-12, user: Volatility breadth chip -- the gauges of the Macro Rail's Volatility panel (ref_macro_area area_key 'volatility').
        from api._helpers import load_vol_thresholds as _vt, vol_zone as _vz
        _vtm = _vt(s)
        vol = []
        for r in s.execute(text(
                "SELECT a.member_symbol, x.pct_change, x.last_price FROM ref_macro_area a JOIN drv_quote x ON x.tos_symbol = a.member_symbol AND x.as_of_date = :d "
                "WHERE a.enabled AND a.area_key = 'volatility' AND x.pct_change IS NOT NULL ORDER BY a.sort_order"), {"d": d}).mappings():
            t = _vtm.get(r["member_symbol"], {})
            vol.append({"name": r["member_symbol"].split(":")[0], "sym": r["member_symbol"], "pct": f2(r["pct_change"]), "last": f2(r["last_price"]),
                        "zone": _vz(r["last_price"], t.get("low"), t.get("high")) if t else None})

        # 2026-11-12, user: FX breadth chip -- six currencies vs the dollar (a futures/ETF price up = that currency up vs USD).
        _fx_def = [("EUR", "/6E"), ("GBP", "/6B"), ("CAD", "/6C"), ("JPY", "/6J"), ("AUD", "FXA"), ("CHF", "FXF")]
        fx = [{"name": n, "sym": sym, "pct": f2(q[sym]["pct_change"])} for n, sym in _fx_def if sym in q and q[sym]["pct_change"] is not None]

        # 2026-12-04, user: before 9:30 ET the S&P / Nasdaq / Russell chips show their futures (marked "fut").
        from etl.derive_risk_dial import futures_state
        from etl.yahoo_fetch import before_open
        fs = futures_state(s, d) if before_open() else None
        if fs and fs["kind"] == "Futures" and fs["fresh"]:
            pcts = dict(fs["items"])
            for c in cross:
                key = {"S&P 500": "S&P", "Nasdaq": "Nasdaq", "Russell": "Russell"}.get(c["name"])
                if key in pcts:
                    c.update(level=f2(fs["levels"][key]), pct=f2(pcts[key]), rr_pos=None, fut=True)

        # US Dollar chip: same facts as the top-bar US Dollar pill (level, 5-session move, risk-range position, Hedgeye outlook).
        from api._helpers import rr_pos as _rr_pos
        usd = None
        if "$DXY" in q and q["$DXY"]["last_price"] is not None:
            six = s.execute(text(
                "SELECT last_price FROM (SELECT last_price, ROW_NUMBER() OVER (ORDER BY as_of_date DESC) rn FROM drv_quote "
                "WHERE tos_symbol = '$DXY' AND as_of_date <= :d AND as_of_date > :d - 20) x WHERE rn = 6"), {"d": d}).scalar()
            rr = s.execute(text(
                "SELECT lrr, trr, outlook FROM drv_rr WHERE as_of_date = :d AND tos_symbol = '$DXY'"), {"d": d}).mappings().first()
            last = float(q["$DXY"]["last_price"])
            usd = {"last": f2(last), "day_pct": f2(q["$DXY"]["pct_change"]),
                   "chg5": None if six is None else round(last - float(six), 3),
                   "rr_pos": _rr_pos(last, rr["lrr"], rr["trr"]) if rr else None,
                   "outlook": rr["outlook"] if rr else None}

        # 2026-12-23, user: NYSE + Nasdaq volume line (etl/market_volume.py; None until the first fetch).
        from etl.market_volume import summary as _vol_summary
        volume = _vol_summary(s, d)

        # Breadth across the symbols this system tracks (stocks and ETFs; index, futures and feed tickers left out).
        b = s.execute(text(
            "SELECT COUNT(*) FILTER (WHERE pct_change > 0), COUNT(*) FILTER (WHERE pct_change < 0) FROM drv_quote "
            "WHERE as_of_date = :d AND pct_change IS NOT NULL AND tos_symbol NOT LIKE '$%' "
            "AND tos_symbol NOT LIKE '/%' AND tos_symbol NOT LIKE '%:%'"), {"d": d}).first()
        h = s.execute(text(
            "SELECT COUNT(*) FILTER (WHERE x.pct_change > 0), COUNT(*) FILTER (WHERE x.pct_change < 0) "
            "FROM drv_portfolio p JOIN drv_quote x ON x.tos_symbol = p.tos_symbol AND x.as_of_date = p.as_of_date "
            "WHERE p.as_of_date = :d AND x.pct_change IS NOT NULL "
            "AND (COALESCE(p.held_qty_fid,0) > 0 OR COALESCE(p.held_qty_cs,0) > 0)"), {"d": d}).first()

        trows = s.execute(text(
            "SELECT theme, symbol FROM ref_symbol_theme ORDER BY theme, symbol")).all()
    themes: dict = {}
    for th, sym in trows:
        if th in _TS_SKIP_THEMES or sym not in q or q[sym]["pct_change"] is None:
            continue
        m = themes.setdefault(th, {})
        m[sym] = float(q[sym]["pct_change"])
    theme_out = [{"theme": th, "avg": round(sum(m.values()) / len(m), 2), "n": len(m),
                  "members": [{"s": k, "pct": round(v, 2)} for k, v in sorted(m.items(), key=lambda kv: -kv[1])]}
                 for th, m in themes.items()]

    def _bre(row):
        up, dn = int(row[0] or 0), int(row[1] or 0)
        return {"up": up, "down": dn, "n": up + dn, "pct": round(100.0 * up / (up + dn)) if (up + dn) else None}
    return {"as_of": d.isoformat(), "price_time": stamp.isoformat() if stamp else None,
            "cross": cross, "usd": usd, "rates": rates, "sectors": sectors, "vol": vol, "fx": fx, "breadth": _bre(b), "holdings": _bre(h), "themes": theme_out,
            "volume": volume}


# ---------------------------------------------------------------------------
# GET /api/cockpit/positives  (2026-11-24, user-directed)
# The Positives panel: good signs, shown next to the Risk Dial. Only one so far:
# the VIX "panic is ending" flip -- 1-month VIX falls back under 3-month VIX after
# being above it for 3+ days. Display only; never changes the Risk Dial score.
# ---------------------------------------------------------------------------
_FLIP_MIN_INVERTED_DAYS = 3
_OVERSOLD_NOTE_DAYS = 5      # 2026-12-05, user: "Last oversold <date>" shows for one week
_FLIP_RECENT_DAYS = 10
# 2026-12-26, user: points per good sign (display only). Set from each sign's past 20-day S&P result against a normal
# period (docs/positives_logic.md); the two with no usable history are judgement. A sign not listed scores 0.
_POSITIVE_POINTS = {"market_oversold": 3, "fear_draining": 2, "nov_down_december": 2, "vol_flip": 2, "vix_calmer": 1,
                    "gamma_flows_up": 1, "spx_bottom_range": 1,
                    "nasdaq_oversold": 1, "russell_oversold": 1, "dow_oversold": 1}
_INDEX_OVERSOLD = ("nasdaq_oversold", "russell_oversold", "dow_oversold")


def _score_positives(items):
    """Adds "points" to each row and returns (total, level). The three index "oversold" rows count as one group: 1 point
    together, nothing when the S&P row is already on."""
    group_used = any(i["on"] and i["key"] == "market_oversold" for i in items)
    total = 0
    for it in items:
        pts = _POSITIVE_POINTS.get(it["key"], 0)
        if it["key"] in _INDEX_OVERSOLD and it["on"]:
            pts, group_used = (0 if group_used else pts), True
        it["points"] = pts
        total += pts if it["on"] else 0
    level = "none" if total == 0 else "weak" if total <= 2 else "fair" if total <= 4 else "strong"
    return total, level


def _positives_live(d):
    """Today's prices for the Positives panel: {symbol: (price, day)}. Only quotes taken on a trading day at 9:30 ET or later
    (a pre-market or weekend pull just repeats the prior close). RVX has no Yahoo quote, so it comes from the newest TOS export."""
    import pandas as pd
    from etl.market_date import market_date_for, _holidays
    live = {}
    with session_scope() as s:
        hol = _holidays(s)
        for sym, px, ts in s.execute(text(
                "SELECT tos_symbol, last_price, fetched_at AT TIME ZONE 'America/New_York' FROM cache_yahoo_quote "
                "WHERE fetch_status = 'ok' AND last_price IS NOT NULL "
                "AND tos_symbol IN ('SPX','VIX','VIX3M','RUT','$INDU','$COMP','$VXN','VXD')")).all():
            if market_date_for(ts, hol) == ts.date():
                live[sym] = (float(px), pd.Timestamp(ts.date()))
        rvx = s.execute(text("SELECT last_price, export_date FROM drv_quote WHERE tos_symbol = 'RVX' AND as_of_date = :d "
                             "AND last_price IS NOT NULL"), {"d": d}).first()
    if rvx and rvx[1]:
        live["RVX"] = (float(rvx[0]), pd.Timestamp(rvx[1]))
    return live


def _positives_panic(d, cap, live):
    """Row 1: 1-month VIX back under 3-month VIX. Returns the item dict or None."""
    with session_scope() as s:
        rows = s.execute(text(
            "SELECT v.obs_date, v.close AS vix, t.close AS vix3m, p.close AS spx "
            "FROM hist_quote_daily v "
            "JOIN hist_quote_daily t ON t.source='yfinance' AND t.symbol='^VIX3M' AND t.obs_date=v.obs_date "
            "LEFT JOIN hist_quote_daily p ON p.source='yfinance' AND p.symbol='^SPX' AND p.obs_date=v.obs_date "
            "WHERE v.source='yfinance' AND v.symbol='^VIX' AND v.obs_date <= :d ORDER BY v.obs_date"
        ), {"d": cap}).all()
    # 2026-12-05: drop closed-day rows (no S&P close) so "N trading days ago" counts trading days; keep a newer last row.
    rows = [r for i, r in enumerate(rows) if r[3] is not None or i == len(rows) - 1]
    if len(rows) < 30:
        return None

    # Add today's live reading when both VIX and 3-month VIX are newer than the last stored close.
    last_day = rows[-1][0]
    v_now, t_now = live.get("VIX"), live.get("VIX3M")
    stale_note = ""
    if v_now and v_now[1].date() > last_day:
        if t_now and t_now[1] == v_now[1]:
            spx_now = live.get("SPX")
            rows = list(rows) + [(v_now[1].date(), v_now[0], t_now[0], spx_now[0] if spx_now else None)]
        else:
            stale_note = f" (As of the {last_day:%m/%d} close; today's 3-month VIX is not loaded yet.)"

    dates = [r[0] for r in rows]
    ratio = [float(r[1]) / float(r[2]) for r in rows]
    spx = [float(r[3]) if r[3] is not None else None for r in rows]
    inv = [x > 1 for x in ratio]

    # Every past flip back (needs 3+ inverted days first).
    flips = []
    for i in range(_FLIP_MIN_INVERTED_DAYS, len(rows)):
        if not inv[i] and all(inv[i - k] for k in range(1, _FLIP_MIN_INVERTED_DAYS + 1)):
            flips.append(i)
    hist_idx = [i for i in flips if i < len(rows) - 20]

    def _fwd(idxs, h):
        v = [spx[i + h] / spx[i] - 1 for i in idxs if i + h < len(rows) and spx[i] and spx[i + h]]
        return (100 * sum(v) / len(v), 100 * sum(1 for x in v if x > 0) / len(v), len(v)) if v else (None, None, 0)
    allidx = [i for i in range(len(rows) - 20)]
    f_avg, f_hit, f_n = _fwd(hist_idx, 20)
    b_avg, b_hit, _ = _fwd(allidx, 20)

    n = len(rows) - 1
    recent = [i for i in flips if n - i <= _FLIP_RECENT_DAYS]
    run = 0
    while run <= n and inv[n - run]:
        run += 1

    # 2026-11-25, user: a row turns off as soon as its condition reverses, even inside the recent window.
    if recent and not inv[n]:
        i = recent[-1]
        on, txt = True, f"Short-term fear (1-month VIX) dropped back under 3-month fear {n - i} trading day(s) ago."
    elif inv[n]:
        on, txt = False, (f"{'Not now' if recent else 'Not yet'}. Short-term fear is {'back' if recent else 'still'} above 3-month fear "
                          f"(for {run} trading day(s)). This turns on when it drops back under.")
    else:
        on, txt = False, "No panic to end right now: short-term fear is below 3-month fear."
    item = {"key": "vol_flip", "on": on, "title": "Market panic is ending", "text": txt + stale_note, "ratio": round(ratio[n], 3)}
    if f_avg is not None:
        item["history"] = (f"Since {dates[0].year}, after {f_n} past panics ended, the S&P 500 rose {f_avg:.1f}% on average over the next 20 trading days "
                           f"(normal: {b_avg:.1f}%) and was higher {f_hit:.0f}% of the time (normal: {b_hit:.0f}%). "
                           "A better-than-usual sign, not a guarantee.")
    return item


def _fwd_stats(sig_dates, fwd20, start):
    """Average / up-share of the S&P's next-20-day return after each episode (signals 30+ days apart), vs a normal day."""
    ep, last = [], None
    for x in sig_dates:
        if x >= start and (last is None or (x - last).days > 30):
            ep.append(x)
        last = x
    base = fwd20[fwd20.index >= start].dropna()
    got = fwd20.reindex(ep).dropna()
    if not len(got):
        return None
    return {"n": len(got), "avg": 100 * got.mean(), "hit": 100 * (got > 0).mean(), "bavg": 100 * base.mean(), "bhit": 100 * (base > 0).mean()}


def _hist_line(st, since, what):
    if not st:
        return None
    verdict = ("A better-than-usual sign, not a guarantee." if st["avg"] > st["bavg"] and st["hit"] > st["bhit"]
               else "History shows no clear edge over a normal day.")
    return (f"Since {since}, after {st['n']} past cases of {what}, the S&P 500 rose {st['avg']:.1f}% on average over the next 20 trading days "
            f"(normal: {st['bavg']:.1f}%) and was higher {st['hit']:.0f}% of the time (normal: {st['bhit']:.0f}%). "
            f"{verdict}")


def _last_oversold(sig) -> str:
    """" Last oversold Nov 20." when all three marks were true within the last week (not today), else nothing."""
    recent = sig.iloc[-(_OVERSOLD_NOTE_DAYS + 1):-1]
    hits = recent[recent]
    return f" Last oversold {hits.index[-1]:%b} {hits.index[-1].day}." if len(hits) else ""


@router.get("/api/cockpit/positives")
def get_positives(date: Optional[str] = Query(None)):
    """Positives panel (display only). Rows: panic ending (VIX 1M/3M), vol funds buying (higher of realized 1M/3M falling),
    credit stress easing (HY/BBB/IG spreads), fear draining out (VIX back under 30), S&P at the bottom of its range, 1M realized vol crossing below 3M. Thresholds backtested 2026-11-24."""
    import datetime as _dt
    import pandas as pd
    import numpy as np
    from etl.market_window import FUNDS_FLAT_PTS, vol_fund_state
    d = _resolve_date(date)
    # 2026-11-25, user: on the latest data date the panel uses current values (the page always sends a date, so "no date" is not
    # the test). A past date sees only that date's closes.
    latest_view = not date or d >= _resolve_date(None)
    cap = _dt.date(2999, 1, 1) if latest_view else d
    live = _positives_live(d) if latest_view else {}
    items = []
    panic = _positives_panic(d, cap, live)
    if panic:
        items.append(panic)

    # 2026-12-25, user: negative gamma with Bullish fund flows is listed as a good sign. Same inputs as the "How careful"
    # box. No points yet (the point system for this panel is still being discussed).
    from etl.market_window import load_inputs, next_open, target_day, _open_fn
    with session_scope() as s:
        day = target_day(s, d) if latest_view else next_open(d, _open_fn())
        inp = load_inputs(s, day)
    gamma, flow = inp["gamma"], inp["flow"]
    up = gamma == "negative" and flow == "Bullish"
    now_g = f"Gamma {gamma or 'unknown'}, fund flows {flow or 'unknown'}."
    items.append({"key": "gamma_flows_up", "on": up, "title": "Negative gamma + positive flows",
                  "text": (f"Sharp jumps up are possible, but prices can still swing a lot both ways. {now_g}" if up
                           else f"Not now. {now_g}")})

    # 2026-12-25, user: in an up year, reinvestment buying adds to the year-end window. Same flags and windows as the box.
    from etl.market_window import date_tags
    is_open = _open_fn()
    ytd = next((f for f in inp["flags"] if f["flag"] in ("YTD_UP", "YTD_DOWN")), None)
    in_window = bool({"SANTA_RALLY", "NEW_YEAR_MONEY"} & set(date_tags(day, is_open)))
    up_year = bool(ytd and ytd["flag"] == "YTD_UP")
    items.append({"key": "up_year_reinvest", "on": up_year and in_window, "title": "Up year: year-end reinvestment buying",
                  "text": (f"{ytd['text']}. Money put back to work around year end can add to buying." if up_year and in_window
                           else "Not now. It applies only around the last days of December and the first days of January, "
                                "after an up year.")})

    # 2026-12-25, user: after a down November, December has more often risen (S&P 1927-2025: 30 of 37, 81%, against 67%
    # after an up November). The flag exists only in December.
    nov = next((f for f in inp["flags"] if f["flag"] == "NOV_NEGATIVE"), None)
    items.append({"key": "nov_down_december", "on": bool(nov), "title": "November fell: December usually rises",
                  "text": (f"{nov['text']}. Since 1927, December rose in 30 of 37 such years (81%), against 67% after an up November. "
                           "Not a promise." if nov else "Not now. It applies only in December, after a down November.")})

    # 2026-12-25, user: VIX dropping into a calmer range is listed here (it was a line in the "How careful" box). On for 10
    # sessions, from closes before the day.
    from etl.market_window import VIX_BUCKETS, _closes, _vix_levels
    from api._helpers import vol_zone
    with session_scope() as s:
        vx, th = _closes(s, "^VIX", day), _vix_levels(s)
    fell = None
    if vx and th is not None:
        zones = [vol_zone(c, float(th[0]), float(th[1])) for _x, c in vx]
        i = len(zones) - 1
        while i > 0 and zones[i - 1] == zones[-1]:
            i -= 1
        order = list(VIX_BUCKETS)
        if i > 0 and len(zones) - i <= 10 and order.index(zones[i - 1]) > order.index(zones[-1]):
            fell = (VIX_BUCKETS[zones[i - 1]], VIX_BUCKETS[zones[-1]], vx[i][0], vx[-1][1])
    items.append({"key": "vix_calmer", "on": bool(fell), "title": "VIX fell into a calmer range",
                  "text": (f"VIX {fell[3]:.1f}: fell from {fell[0]} into {fell[1]} on {fell[2]:%b %d}." if fell
                           else "Not now. VIX has not dropped a range in the last 10 trading days.")})

    # 2026-12-25, user: VIX dropping fast during the day (same live test as the dial's vix_falling_fast).
    from etl.market_window import vix_live
    with session_scope() as s:
        live_vix = vix_live(s, d)
    easing = bool(live_vix and live_vix["fast"])
    items.append({"key": "vix_falling_today", "on": easing, "title": "VIX falling fast today",
                  "text": live_vix["text"] if easing else
                          "Not now. " + (live_vix["text"] if live_vix else "No VIX price from today's session.")})

    # 2026-12-24, user: "S&P at the bottom of its range" is a buying sign here, not a Risk Dial warning.
    with session_scope() as s:
        rng = s.execute(text("SELECT r.lrr, r.trr, q.last_price FROM drv_rr r JOIN drv_quote q ON q.tos_symbol = r.tos_symbol "
                             "AND q.as_of_date = r.as_of_date WHERE r.tos_symbol = 'SPX' AND r.as_of_date = :d"), {"d": d}).first()
    if rng and None not in rng and float(rng[1]) > float(rng[0]):
        low, top, px = float(rng[0]), float(rng[1]), float(rng[2])
        pos = (px - low) / (top - low)
        on_low = pos <= 0.15
        items.append({"key": "spx_bottom_range", "on": on_low, "title": "S&P is at the bottom of its range",
                      "text": ("" if on_low else "Not now. ") + f"S&P {px:.0f} is {pos*100:.0f}% of the way up its range "
                              f"({low:.0f} to {top:.0f}). On at 15% or less. It means prices are low in the range: a chance to buy "
                              "lower, not a promise of a bounce."})

    with session_scope() as s:
        spx_rows = s.execute(text("SELECT obs_date, close FROM hist_quote_daily WHERE source='yfinance' AND symbol='^SPX' "
                                  "AND obs_date >= '1989-01-01' AND obs_date <= :c ORDER BY obs_date"), {"c": cap}).all()
        vix_rows = s.execute(text("SELECT obs_date, close FROM hist_quote_daily WHERE source='yfinance' AND symbol='^VIX' "
                                  "AND obs_date >= '1989-01-01' AND obs_date <= :c ORDER BY obs_date"), {"c": cap}).all()
    if len(spx_rows) < 300:
        total, level = _score_positives(items)
        return {"as_of": d.isoformat(), "items": items, "points": total, "level": level}
    spx = pd.Series([float(r[1]) for r in spx_rows], index=pd.to_datetime([r[0] for r in spx_rows]))
    fwd20 = spx.shift(-20) / spx - 1
    RECENT = _FLIP_RECENT_DAYS
    START = pd.Timestamp("1990-01-01")

    # A live price is added only when it is newer than the last stored day.
    def _plus_live(ser, sym):
        if sym in live and len(ser) and live[sym][1] > ser.index[-1]:
            out = ser.copy()
            out.loc[live[sym][1]] = live[sym][0]
            return out
        return ser

    def _recent(sig):
        n_ = len(sig) - 1
        idx = np.flatnonzero(sig.to_numpy())
        idx = idx[idx >= n_ - RECENT]
        return (n_ - int(idx[-1])) if len(idx) else None

    spx_o = _plus_live(spx, "SPX")

    # Row 2: vol funds buying. 2026-12-05, user: same rule as the "How careful" box and the dial gauge -- funds size on the
    # HIGHER of 1M / 3M realized vol, so they buy while that figure is falling. (Was: only after 1M crossed under 3M.)
    r = np.log(spx_o).diff()
    rv1 = r.rolling(21).std() * np.sqrt(252) * 100
    rv3 = r.rolling(63).std() * np.sqrt(252) * 100
    high = pd.concat([rv1, rv3], axis=1).max(axis=1, skipna=False)
    buying = (high - high.shift(5)) <= -FUNDS_FLAT_PTS
    state, chg = vol_fund_state(rv1.iloc[-1], rv3.iloc[-1], rv1.iloc[-6], rv3.iloc[-6])
    which = "1-month" if rv1.iloc[-1] > rv3.iloc[-1] else "3-month"
    figure = f"The volatility figure funds size on ({which}, {high.iloc[-1]:.1f}%)"
    if state == "buying":
        txt = f"{figure} fell {abs(chg):.1f} points over 5 sessions. Funds that follow volatility are adding stocks."
    elif state == "selling":
        txt = f"Not now. {figure} rose {abs(chg):.1f} points over 5 sessions: these funds are cutting stocks."
    else:
        txt = f"Not now. {figure} has barely moved over 5 sessions: little push either way."
    st = _fwd_stats(list(buying[buying].index), fwd20, START)
    items.append({"key": "vol_funds_buying", "on": state == "buying", "title": "Vol funds are buying", "text": txt,
                  "history": _hist_line(st, 1990, "this buying starting after a quiet month")})

    # 2026-12-24, user: a notice when 1-month realized vol crosses below 3-month. On for the same recent days as the panic row,
    # while it stays below. Display only.
    below = (rv1 < rv3) & rv3.notna()
    crossed = below & (rv1.shift(1) >= rv3.shift(1))
    ago = _recent(crossed)
    on_x = bool(below.iloc[-1]) and ago is not None
    now_x = f"1-month {rv1.iloc[-1]:.1f}%, 3-month {rv3.iloc[-1]:.1f}%."
    if on_x:
        when = "today" if ago == 0 else f"{ago} trading day(s) ago"
        txt = f"The S&P's 1-month swings dropped below its 3-month swings {when}: the market is calming. {now_x}"
    else:
        txt = ("Not now. " + ("1-month is already below 3-month, the cross was a while ago. " if below.iloc[-1]
                              else "1-month is above 3-month. ") + now_x)
        # 2026-12-25, user: show the expected cross date here too (same estimate as the "How careful" box).
        if not below.iloc[-1]:
            from etl.market_window import vol_funds
            with session_scope() as s:
                expected = vol_funds(s, day, _open_fn())["cross"]
            if expected:
                txt += f" {expected}."
    items.append({"key": "rv_cross_down", "on": on_x, "title": "1M swings crossed below 3M", "text": txt})

    # Row 3: fear draining out -- VIX closed back under 30 after being at or above it, and is not bouncing back up.
    # 2026-11-24, user review: it was staying on while VIX ticked up the next day. Backtest (1990+): crosses where VIX rose the next day
    # had no 5-day edge (-0.1%, up 48%), crosses where it kept falling did (+1.3%, up 68%). Uses VIX's own latest close, which can be newer than SPX's.
    vs = pd.Series([float(x[1]) for x in vix_rows], index=pd.to_datetime([x[0] for x in vix_rows]))
    vs = _plus_live(vs[vs.index.isin(spx.index) | (vs.index > spx.index[-1])], "VIX")   # no closed-day rows
    crossv = (vs < 30) & (vs.shift(1) >= 30)
    ci = np.flatnonzero(crossv.to_numpy())
    ci = ci[ci >= len(vs) - 1 - RECENT]
    latest = float(vs.iloc[-1])
    on_v = False
    if len(ci):
        cd = int(ci[-1])
        cross_close = float(vs.iloc[cd])
        days_ago = len(vs) - 1 - cd
        if latest >= 30:
            txt = f"Not now. VIX is back above 30 ({latest:.1f})."
        elif latest > cross_close:
            txt = (f"Paused. VIX closed under 30 {days_ago} trading day(s) ago ({cross_close:.1f}) but is back up to {latest:.1f}. "
                   "Turns on when it falls back to that level or lower.")
        elif latest > float(vs.iloc[-4]):
            # 2026-12-05, user: off while VIX is higher than 3 trading days earlier.
            txt = (f"Paused. VIX closed under 30 {days_ago} trading day(s) ago but has risen from {float(vs.iloc[-4]):.1f} "
                   f"to {latest:.1f} over 3 days.")
        else:
            on_v = True
            txt = (f"VIX closed back under 30 {days_ago} trading day(s) ago and is not higher than 3 days earlier ({latest:.1f}). "
                   "Fear is draining out.")
    elif latest >= 30:
        txt = f"Not yet. VIX is {latest:.1f}. Turns on when it closes under 30."
    else:
        txt = f"No fear spike to recover from. VIX is {latest:.1f}."
    good_cross = crossv & (vs.shift(-1) <= vs)
    items.append({"key": "fear_draining", "on": on_v, "title": "Fear is draining out", "text": txt,
                  "history": _hist_line(_fwd_stats(list(good_cross[good_cross].index), fwd20, START), 1990, "VIX falling back under 30 and not bouncing the next day")})


    # Row 4: market is oversold -- S&P 14-day RSI under 30 AND 5%+ under its 200-day average AND VIX at 30+, all together (5% tests the same as 6%: +3.9%, up 80%).
    # Backtest 1990+: 16 cases, next 20 days +3.9% (normal +0.8%), up 80%, but the next 10 days averaged -1.6% (stocks usually fall further first).
    dlt = spx_o.diff()
    avg_up = dlt.clip(lower=0).ewm(alpha=1 / 14, adjust=False).mean()
    avg_dn = (-dlt.clip(upper=0)).ewm(alpha=1 / 14, adjust=False).mean()
    rsi14 = 100 - 100 / (1 + avg_up / avg_dn)
    dist200 = spx_o / spx_o.rolling(200).mean() - 1
    vxs = _plus_live(pd.Series([float(x[1]) for x in vix_rows], index=pd.to_datetime([x[0] for x in vix_rows])), "VIX").reindex(spx_o.index).ffill()
    three = (rsi14 < 30) & (dist200 <= -0.05) & (vxs >= 30)
    entry3 = three & ~three.shift(1, fill_value=False)
    rs, ds, vv = float(rsi14.iloc[-1]), 100 * float(dist200.iloc[-1]), float(vxs.iloc[-1])
    now3 = bool(three.iloc[-1])
    if now3:
        txt = (f"The S&P 500 is at all three oversold marks (RSI under 30, 5%+ under its 200-day average, VIX 30+). "
               "A bounce usually comes within weeks, not days. Stocks often fall further first. "
               f"Now: RSI {rs:.0f}, {abs(ds):.1f}% under its 200-day average, VIX {vv:.1f}.")
    else:
        met = [("RSI under 30", rs < 30), ("5%+ under 200-day average", ds <= -5), ("VIX 30+", vv >= 30)]
        txt = (f"Not oversold. RSI {rs:.0f}, {abs(ds):.1f}% {'under' if ds < 0 else 'over'} its 200-day average, VIX {vv:.1f}. "
               f"Needs all three: {', '.join(n + (' (met)' if ok else '') for n, ok in met)}." + _last_oversold(three))
    items.append({"key": "market_oversold", "on": now3, "title": "Market is oversold", "text": txt,
                  "history": _hist_line(_fwd_stats(list(entry3[entry3].index), fwd20, START), 1990, "the S&P hitting all three oversold marks")})

    # Rows 5-7: the same all-3 oversold rule for Nasdaq-100 (VXN 32+), Russell 2000 (RVX 40+, from the TOS export) and Dow (VXD 30+).
    # 2026-11-24, user: "same as SPX", no separate backtest wanted; vol lines are the elevated buckets in ref_vol_threshold.
    with session_scope() as s2:
        def _closes(sym):
            rr_ = s2.execute(text("SELECT obs_date, close FROM hist_quote_daily WHERE source='yfinance' AND symbol=:s "
                                  "AND obs_date >= '2024-01-01' AND obs_date <= :c ORDER BY obs_date"), {"s": sym, "c": cap}).all()
            return pd.Series([float(x[1]) for x in rr_], index=pd.to_datetime([x[0] for x in rr_]), dtype=float)
        idx_px = {k: _closes(k) for k in ("^IXIC", "^RUT", "^DJI")}
        idx_vol = {"^VXN": _closes("^VXN"), "^VXD": _closes("^VXD")}
        rv = s2.execute(text("SELECT as_of_date, last_price FROM drv_quote WHERE tos_symbol='RVX' AND source='TD' AND as_of_date <= :c "
                             "AND as_of_date >= '2025-06-01' ORDER BY as_of_date"), {"c": cap}).all()
        idx_vol["RVX"] = pd.Series([float(x[1]) for x in rv], index=pd.to_datetime([x[0] for x in rv]), dtype=float)

    def _oversold_row(key, name, vol_name, px, vol, line, live_px=None, live_vol=None):
        px = _plus_live(px, live_px) if live_px else px
        vol = _plus_live(vol, live_vol) if live_vol else vol
        if len(px) < 260 or not len(vol):
            return
        dl = px.diff()
        au = dl.clip(lower=0).ewm(alpha=1 / 14, adjust=False).mean()
        ad = (-dl.clip(upper=0)).ewm(alpha=1 / 14, adjust=False).mean()
        rsi_ = 100 - 100 / (1 + au / ad)
        dist_ = px / px.rolling(200).mean() - 1
        v_ = vol.reindex(px.index.union(vol.index)).ffill().reindex(px.index)
        three_ = (rsi_ < 30) & (dist_ <= -0.05) & (v_ >= line)
        r_, d_, v_now = float(rsi_.iloc[-1]), 100 * float(dist_.iloc[-1]), float(v_.iloc[-1])
        now_ = bool(three_.iloc[-1])
        if now_:
            t_ = (f"{name} is at all three oversold marks (RSI under 30, 5%+ under its 200-day average, {vol_name} {line:g}+). "
                  "A bounce usually comes within weeks, not days. "
                  f"Now: RSI {r_:.0f}, {abs(d_):.1f}% under its 200-day average, {vol_name} {v_now:.1f}.")
        else:
            t_ = (f"Not oversold. RSI {r_:.0f}, {abs(d_):.1f}% {'under' if d_ < 0 else 'over'} its 200-day average, {vol_name} {v_now:.1f}. "
                  f"Needs all three: RSI under 30, 5%+ under 200-day average, {vol_name} {line:g}+." + _last_oversold(three_))
        items.append({"key": key, "on": now_, "title": f"{name} is oversold", "text": t_})

    _oversold_row("nasdaq_oversold", "Nasdaq", "VXN", idx_px["^IXIC"], idx_vol["^VXN"], 32, "$COMP", "$VXN")
    _oversold_row("russell_oversold", "Russell 2000", "RVX", idx_px["^RUT"], idx_vol["RVX"], 40, "RUT", "RVX")
    _oversold_row("dow_oversold", "Dow", "VXD", idx_px["^DJI"], idx_vol["^VXD"], 30, "$INDU", "VXD")

    for it in items:
        if not it.get("history"):
            it.pop("history", None)
    total, level = _score_positives(items)
    return {"as_of": spx.index[-1].date().isoformat(), "items": items, "points": total, "level": level}


@router.get("/api/cockpit/market-window")
def get_market_window(date: Optional[str] = Query(None)):
    """The "how careful today" box under the Risk Dial. Logic: docs/market_window_logic.md."""
    from etl.market_window import card
    d = _resolve_date(date)
    with session_scope() as s:
        return card(s, d)


@router.get("/api/cockpit/market-window/review")
def get_market_window_review(since: int = Query(1990, ge=1950, le=2025)):
    from etl.market_window import history_check, log_check
    with session_scope() as s:
        return {"history": history_check(s, since), "record": log_check(s)}


@router.get("/api/cockpit/group-turns")
def get_group_turns(date: Optional[str] = Query(None), weeks: int = Query(4, ge=1, le=26)):
    from etl.group_turns import group_turns
    d = _resolve_date(date)
    with session_scope() as s:
        return group_turns(s, d, weeks)
