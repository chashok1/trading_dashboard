"""Health, dates, sectors, dashboard side-panel endpoints."""
from __future__ import annotations

import logging
import re
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta
from typing import Optional

from fastapi import APIRouter, Body, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import text

from config.settings import settings
from etl.db import get_engine, session_scope
from etl.market_date import add_trading_days
from etl.not_trading import not_trading_notes

from api.models import HealthResponse
from api._helpers import close_cutoff_time, discover_data_tables, _resolve_date, _get_ref_setting, periodic_cap

logger = logging.getLogger(__name__)

router = APIRouter()


# -----------------------------------------------------------------------------
# Debug
# -----------------------------------------------------------------------------

@router.get("/debug/tables-dict")
def debug_tables_dict():
    """Debug endpoint: show what's actually discovered as data tables"""
    return {
        "total": len(discover_data_tables()),
        "drv_cat_count": len([k for k in discover_data_tables() if k.startswith('drv_cat_')]),
        "drv_cat_tables": sorted([k for k in discover_data_tables() if k.startswith('drv_cat_')]),
        "all_tables": discover_data_tables(),
    }


# -----------------------------------------------------------------------------
# Health
# -----------------------------------------------------------------------------

@router.get("/health", response_model=HealthResponse)
def health():
    db_ok = "ok"
    try:
        with get_engine().connect() as conn:
            conn.execute(text("SELECT 1"))
    except Exception as e:
        db_ok = f"error: {e}"
    return HealthResponse(
        status="ok" if db_ok == "ok" else "degraded",
        db=db_ok,
        server_time=datetime.now(),
        pg_database=settings.pg_database,
    )


# -----------------------------------------------------------------------------
# Date listing
# -----------------------------------------------------------------------------

@router.get("/api/dates")
def list_dates():
    """Distinct snapshot dates available across drv_dash + drv_stks."""
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT as_of_date FROM v_available_dates ORDER BY 1 DESC
        """)).fetchall()
    return [r[0].isoformat() for r in rows]


@router.get("/api/derive-cascade-status")
def get_derive_cascade_status(date: Optional[str] = Query(None)):
    """Latest cascade_status for the viewed date (or anchor if date omitted).

    Returns {date, cascade_status, failed_steps, ok}.
    Used by warning_badge.js to surface 'derivation incomplete for D' banner.
    Task 3 — derive_all SUCCESS/PARTIAL/FAILED."""
    from api._helpers import _resolve_date
    d = _resolve_date(date)
    with session_scope() as s:
        row = s.execute(text("""
            SELECT cascade_status, error_msg, started_at
            FROM meta_derived_run
            WHERE as_of_date = :d AND target_table = '_cascade'
            ORDER BY started_at DESC LIMIT 1
        """), {"d": d}).mappings().first()
    if not row:
        return {"date": d.isoformat(), "cascade_status": None,
                "failed_steps": [], "ok": True}
    cs = row["cascade_status"]
    steps = [s.strip() for s in (row["error_msg"] or "").split(",") if s.strip()]
    return {
        "date": d.isoformat(),
        "cascade_status": cs,
        "failed_steps": steps,
        "ok": cs == "SUCCESS" or cs is None,
    }


@router.get("/api/eod-feed-status")
def eod_feed_status(date: Optional[str] = Query(None)):
    """Check whether the EOD price feed (TOSL/hist_tl) has rows for `date`.

    When `date` is omitted the anchor date (MAX(export_date) FROM hist_td) is
    used. Returns {missing, date, message}. The Actionable page shows a blocking
    red banner when missing=true. See TASK 2 — missing-feed guardian."""
    from api._helpers import _resolve_date, eod_feed_status as _check
    d = _resolve_date(date)
    return _check(d)


@router.get("/api/market-session")
def market_session():
    """Today's session (ET) from the saved market calendar, for the screens'
    own open/closed checks: {date, trading_day, close_min, open}. close_min is
    minutes after midnight ET (780 on an early close), null when closed."""
    from etl.market_date import _now_et, close_time, is_market_open, is_trading_day
    now = _now_et()
    trading = is_trading_day(now.date())
    close = close_time(now.date()) if trading else None
    return {"date": now.date().isoformat(), "trading_day": trading,
            "close_min": close.hour * 60 + close.minute if close else None,
            "open": is_market_open(now)}


@router.get("/api/anchor-status")
def anchor_status():
    """Anchor date (MAX(export_date) FROM hist_td) vs the expected market close.

    Request-time check (depends on the current clock, so it can't be baked into
    the derive-time meta_warning store). The toolbar (warning_badge.js) polls
    this to raise the 'data behind latest market close' warning and highlight
    the date control. See docs/derive_date_logic.md."""
    from api._helpers import anchor_date_and_status
    return anchor_date_and_status()


@router.get("/api/sectors")
def list_sectors():
    """Distinct sectors present in drv_ma (used for filter dropdowns)."""
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT DISTINCT sector FROM drv_ma
            WHERE sector IS NOT NULL
            ORDER BY 1
        """)).fetchall()
    return [r[0] for r in rows]


# -----------------------------------------------------------------------------
# Dashboard side panels: economic indicators, earnings/calendar events, quads
# -----------------------------------------------------------------------------

def _last_business_day(d):
    """Most recent Mon-Fri on or before d (Sat/Sun roll back to that Friday)."""
    wd = d.weekday()  # Mon=0 .. Sun=6
    if wd == 5:
        return d - timedelta(days=1)
    if wd == 6:
        return d - timedelta(days=2)
    return d


@router.get("/api/dashboard/econ-indicators")
def get_dashboard_econ_indicators(
    date: Optional[str] = Query(None, description="As-of date (defaults to today)"),
    limit: int = Query(60, ge=1, le=200),
):
    """
    Economic/macro calendar for the dashboard side panel -- releases (CPI,
    PPI, NFP, ...) AND market-structure dates (Fed Meeting, FOMC Minutes,
    Beige Book, options/futures expiration, Jackson Hole) in one combined,
    date-sorted list.

    ref_calendar_event is the primary source: it's kept current (unlike
    ref_econ_indicator, which is only hand-flagged show_on_dashboard='Y' on a
    handful of rows and can go stale for months). Any ref_econ_indicator row
    that IS flagged and current gets folded in too — e.g. one-off items like
    a buyback-blackout note that ref_calendar_event doesn't carry — and where
    a ref_econ_indicator row's (name, date) lines up with a ref_calendar_event
    row, its outlook (bullish/bearish) is attached as that row's signal.
    Name matching is whitespace-normalized only, so it only catches exact
    matches (e.g. "JOLTS" == "JOLTS") — ref_econ_indicator's long-form names
    ("Consumer Price Index - CPI YoY") won't match ref_calendar_event's short
    codes ("CPI YOY"); that's fine, it's a bonus signal, not the primary date.

    Floor of the window is the last business day on/before the as-of date
    (not a flat 7-day lookback) — so a Monday view still shows Friday's
    releases, but nothing older.

    2026-08-14 -- `actual` field added: a user-entered reading from
    ref_indicator_actual (indicator + date, matched with the same
    whitespace/case-insensitive join used between cal/econ above), entered
    directly from this panel's own UI (PUT /api/dashboard/econ-indicators/
    actual below) -- not the /ref screen. First use is ISM Mfg/Svcs (no
    free data source exists for the real PMI print), but works for any
    indicator name that shows up in this list.
    """
    d = datetime.strptime(date, "%Y-%m-%d").date() if date else datetime.now().date()
    floor = _last_business_day(d)
    with session_scope() as s:
        rows = s.execute(text("""
            WITH cal AS (
                SELECT category AS indicator, event_date AS indicator_date
                FROM ref_calendar_event
                WHERE event_date >= :floor
            ),
            econ AS (
                SELECT indicator, indicator_date, ol AS signal
                FROM ref_econ_indicator
                WHERE COALESCE(show_on_dashboard, incl) = 'Y'
                  AND indicator_date >= :floor
            ),
            combined AS (
                SELECT c.indicator, c.indicator_date, e.signal
                FROM cal c
                LEFT JOIN econ e
                  ON LOWER(REGEXP_REPLACE(e.indicator, '\\s+', '', 'g'))
                     = LOWER(REGEXP_REPLACE(c.indicator, '\\s+', '', 'g'))
                 AND e.indicator_date = c.indicator_date
                UNION ALL
                SELECT e.indicator, e.indicator_date, e.signal
                FROM econ e
                WHERE NOT EXISTS (
                    SELECT 1 FROM cal c
                    WHERE LOWER(REGEXP_REPLACE(c.indicator, '\\s+', '', 'g'))
                          = LOWER(REGEXP_REPLACE(e.indicator, '\\s+', '', 'g'))
                      AND c.indicator_date = e.indicator_date
                )
            )
            SELECT combined.indicator, combined.indicator_date, combined.signal, ia.actual
            FROM combined
            LEFT JOIN ref_indicator_actual ia
              ON LOWER(REGEXP_REPLACE(ia.indicator, '\\s+', '', 'g'))
                 = LOWER(REGEXP_REPLACE(combined.indicator, '\\s+', '', 'g'))
             AND ia.obs_date = combined.indicator_date
            ORDER BY combined.indicator_date ASC
            LIMIT :lim
        """), {"floor": floor, "lim": limit}).mappings().all()
    return [
        {
            "indicator": r["indicator"],
            "indicator_date": r["indicator_date"].isoformat() if r["indicator_date"] else None,
            "days": (r["indicator_date"] - d).days if r["indicator_date"] else None,
            "signal": r["signal"],
            "actual": float(r["actual"]) if r["actual"] is not None else None,
        }
        for r in rows
    ]


@router.put("/api/dashboard/econ-indicators/actual")
def put_econ_indicator_actual(body: dict = Body(...)):
    """Save (or clear, if `actual` is null) a user-entered reading for one
    indicator+date row -- see get_dashboard_econ_indicators's own docstring.
    Entered directly from the Indicator/Event panel (Dashboard + Actionable),
    not /ref. Body: {"indicator": "ISM Mfg", "indicator_date": "2026-08-01",
    "actual": 46.2}."""
    indicator = body.get("indicator")
    indicator_date = body.get("indicator_date")
    if not indicator or not indicator_date:
        raise HTTPException(422, "body must include indicator and indicator_date")
    try:
        d = datetime.strptime(indicator_date, "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(422, "indicator_date must be YYYY-MM-DD")
    actual = body.get("actual")
    with session_scope() as s:
        if actual is None:
            s.execute(text(
                "DELETE FROM ref_indicator_actual WHERE indicator = :ind AND obs_date = :d"
            ), {"ind": indicator, "d": d})
        else:
            try:
                actual_val = float(actual)
            except (TypeError, ValueError):
                raise HTTPException(422, "actual must be numeric or null")
            s.execute(text("""
                INSERT INTO ref_indicator_actual (indicator, obs_date, actual)
                VALUES (:ind, :d, :v)
                ON CONFLICT (indicator, obs_date) DO UPDATE
                    SET actual = EXCLUDED.actual, entered_at = now()
            """), {"ind": indicator, "d": d, "v": actual_val})
        s.commit()
    return {"ok": True}


# 2026-08-14 -- Dashboard Regime line's new configurable "Events" line
# (web/app.js loadRegimeBand()) -- lets the user pick which
# ref_calendar_event categories show up there (e.g. "CPI", "Fed Meeting"),
# distinct from the fixed OPEX line above it (which now also reads
# ref_calendar_event directly -- Monthly Exp/Qtly Exp -- instead of a
# client-side 3rd-Friday guess; see loadRegimeBand's own comment for why).
# Single-user app -- one global ref_settings row, no per-session state.
_DEFAULT_CALENDAR_TYPES = ["CPI YOY", "CPI MoM", "Fed Meeting", "FMOC Minutes", "PCE", "NFP"]


@router.get("/api/dashboard/calendar-types")
def get_dashboard_calendar_types():
    """{"all": [<every distinct ref_calendar_event category>], "selected":
    [<the ones the user has chosen to show>]}. Falls back to
    _DEFAULT_CALENDAR_TYPES before the user has ever saved a choice."""
    with session_scope() as s:
        all_cats = [r[0] for r in s.execute(text(
            "SELECT DISTINCT category FROM ref_calendar_event ORDER BY category"
        )).fetchall()]
        raw = s.execute(text(
            "SELECT setting_value FROM ref_settings WHERE setting_name = 'dashboard_calendar_types'"
        )).scalar()
        if raw:
            selected = [c.strip() for c in raw.split(",") if c.strip()]
        else:
            selected = list(_DEFAULT_CALENDAR_TYPES)
        # Drop any saved category no longer present (renamed/removed upstream
        # in the workbook) so a stale selection can't silently show nothing.
        selected = [c for c in selected if c in all_cats]
    return {"all": all_cats, "selected": selected}


@router.put("/api/dashboard/calendar-types")
def put_dashboard_calendar_types(body: dict = Body(...)):
    selected = body.get("selected")
    if not isinstance(selected, list) or not all(isinstance(c, str) for c in selected):
        raise HTTPException(422, "body must be {'selected': [<category strings>]}")
    value = ",".join(selected)
    with session_scope() as s:
        s.execute(text("""
            INSERT INTO ref_settings (setting_name, setting_value, description)
            VALUES ('dashboard_calendar_types', :v,
                    'Dashboard Regime-line Events row: which ref_calendar_event categories to show')
            ON CONFLICT (setting_name) DO UPDATE
                SET setting_value = EXCLUDED.setting_value, updated_at = now()
        """), {"v": value})
        s.commit()
    return {"ok": True, "selected": selected}


# 2026-08-10 -- GET /api/dashboard/earnings (market-structure events: VIX/
# monthly/qtly expiration, Fed Meeting, FOMC Minutes, Beige Book, Jackson
# Hole) removed -- it whitelisted a subset of category names out of
# ref_calendar_event for the old #eventBand grid, but get_dashboard_econ_
# indicators below reads the SAME table with no category filter at all, so
# every one of those rows was already rendering there too (unfiltered) --
# pure duplication, not two different data slices. #eventBand was deleted
# and merged into #indicatorBand (web/index.html), which needed no query
# change since it already returned the full deduplicated set on its own.
# User: "Are the entries in panels (INDICATOR and EVENT grids) duplicated?
# Can we merge those two?" -> "Merge into one grid."


def _earn_shift(s, d, hol) -> int:
    """Sessions already started since data date `d` when `d` is the latest -- earnings_days is counted from `d`, so the
    live view subtracts this (earnings on a day that has passed drop off; today's stay). See etl.market_date."""
    from datetime import date as _date
    from etl.market_date import live_session_shift
    latest = s.execute(text("SELECT MAX(as_of_date) FROM drv_technicals")).scalar()
    return live_session_shift(d, latest, _date.today(), hol)


@router.get("/api/dashboard/symbol-earnings")
def get_dashboard_symbol_earnings(
    date: Optional[str] = Query(None, description="As-of date (defaults to the current anchor)"),
    days_ahead: int = Query(30, ge=1, le=365),
    limit: int = Query(50, ge=1, le=500),
    symbols: Optional[str] = Query(
        None, description="Comma-separated tos_symbol list -- when given, scopes to exactly "
        "these symbols instead of the ref_my_stocks watchlist."),
    universe: str = Query(
        "watchlist", pattern="^(watchlist|signals)$",
        description="'watchlist' (default) = ref_my_stocks active='Y'. 'signals' = held "
        "positions UNION Call Bullish-or-Neutral UNION SSS membership (Dashboard Regime-line "
        "earnings row's default-watched pool -- see /api/dashboard/earnings-unwatch). Ignored "
        "when `symbols` is given."),
):
    """
    Upcoming per-symbol earnings dates for the dashboard side panel. Default
    scope is the user's tracked universe (ref_my_stocks, active='Y'); pass
    `universe=signals` for the narrower held/Call-Bullish/SSS pool instead, or
    `symbols` to override scoping entirely with an explicit list. Sourced from
    drv_technicals.earnings_days (TOS feed; already used by the rules engine)
    -- ref_calendar_event has no per-ticker earnings data at all. A symbol
    simply stops appearing once its earnings_days goes negative (next
    as_of_date's TOS feed refresh) -- "falls off automatically", no explicit
    removal needed.
    """
    with session_scope() as s:
        if date:
            d = datetime.strptime(date, "%Y-%m-%d").date()
        else:
            d = s.execute(text("SELECT MAX(as_of_date) FROM drv_technicals")).scalar()
        if d is None:
            return []
        symbols_list = [x.strip() for x in symbols.split(",") if x.strip()] if symbols else None
        if symbols_list:
            join_clause, scope_clause = "", "t.tos_symbol = ANY(:symbols)"
        elif universe == "signals":
            # 2026-08-27 -- "Select the only ones that are my holdings, call
            # bullish, SSS by default not all." + "Call -> Not Bearish" ->
            # "call -> bullish or neutral" (final: only an explicit Bullish
            # or Neutral call counts -- any other value, including NULL/no
            # call at all, does not). Same 3 criteria/tables as
            # etl/generate_source_watchlist_files.py's own CALL/SSS scoping.
            # Single-line (not the usual multi-line triple-quote) to stay
            # under the 965-byte SQL-command limit -- the 4-way UNION join
            # alone runs long.
            join_clause = (
                "JOIN (SELECT tos_symbol FROM hist_cs WHERE snapshot_date=(SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date<=:d) "
                "UNION SELECT tos_symbol FROM hist_f WHERE snapshot_date=(SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date<=:d) "
                "UNION SELECT tos_symbol FROM drv_outlooks WHERE as_of_date=:d AND (call_outlook ILIKE 'BULLISH' OR call_outlook ILIKE 'NEUTRAL') "
                "UNION SELECT COALESCE(NULLIF(tos_symbol,''),symbol) FROM hist_sss WHERE snapshot_date=(SELECT MAX(snapshot_date) FROM hist_sss WHERE snapshot_date<=:cap)"
                ") u ON u.tos_symbol=t.tos_symbol"
            )
            scope_clause = "TRUE"
        else:
            join_clause = ""
            scope_clause = "EXISTS (SELECT 1 FROM ref_my_stocks m WHERE m.tos_symbol = t.tos_symbol AND m.active = 'Y')"
        hol = {r[0] for r in s.execute(text("SELECT holiday_date FROM ref_holiday")).all()}
        shift = _earn_shift(s, d, hol)
        rows = s.execute(text(
            "SELECT t.tos_symbol, t.earnings_days, NULL AS event_date "
            "FROM drv_technicals t "
            f"{join_clause} "
            "WHERE t.as_of_date = :d AND t.earnings_days IS NOT NULL AND t.earnings_days BETWEEN CAST(:sh AS INTEGER) AND CAST(:days_ahead AS INTEGER) + CAST(:sh AS INTEGER) "
            f"AND {scope_clause} "
            "ORDER BY t.earnings_days ASC, t.tos_symbol ASC LIMIT :lim"
        ), {"d": d, "cap": periodic_cap(s, d), "days_ahead": days_ahead, "lim": limit, "symbols": symbols_list, "sh": shift}).mappings().all()
        # 2026-11-05, user: the Dashboard earnings box lists the stocks you own first -- "held" = in any CS or F position snapshot
        # in the last 30 days (so a stock you just sold still counts).
        held = {r[0] for r in s.execute(text(
            "SELECT tos_symbol FROM hist_cs WHERE snapshot_date BETWEEN :d - 30 AND :d "
            "UNION SELECT tos_symbol FROM hist_f WHERE snapshot_date BETWEEN :d - 30 AND :d"
        ), {"d": d}).all()}
    return [
        {"symbol": r["tos_symbol"], "days_until": r["earnings_days"] - shift,
         "event_date": add_trading_days(d, int(r["earnings_days"]), hol).isoformat(),
         "held": r["tos_symbol"] in held}
        for r in rows
    ]


# 2026-08-14 -- Regime line's Earnings-watch row (web/app.js loadRegimeBand())
# -- arbitrary user-picked symbol list, distinct from ref_my_stocks (the
# whole tracked watchlist) or held/actionable positions (near-term-earnings
# above). Same ref_settings single-row pattern as
# GET/PUT /api/dashboard/calendar-types.
# 2026-08-27 -- reversed: was an opt-IN watch list (`dashboard_earnings_
# watch_symbols`, started empty); now every symbol with upcoming earnings is
# watched by default and this stores the OPT-OUT exclude list instead, under
# a new setting name (the old row is left as an unused orphan -- its value
# meant the opposite thing, so reinterpreting it would silently un-watch
# everyone the user previously watched). User: "reverse the logic -> watch
# all symbols by default but allow me not to watch."
# 2026-10-20, user-directed: one-click list of every symbol that is on a Hedgeye list with a BULLISH read but is missing from TOS
# (not in the newest TOSD / TOSL / TOSW export), so it can be added to a TOS watchlist. "Bullish": SSS and PS = on the list; CALL / ETF / RR =
# outlook Bullish; II = Long. Read from drv_source_standing (which uses the newest file of each list on the latest day). Short SQL on purpose
# (965-byte command limit): the TOS set and the list rows are two small queries joined in Python.
@router.get("/api/dashboard/not-trading")
def get_not_trading(date: Optional[str] = Query(None)):
    """Stocks / ETFs that look bought out, delisted or halted (etl/not_trading.py), to remove from the TOS watchlists."""
    d = _resolve_date(date)
    with session_scope() as s:
        notes = not_trading_notes(s, d)
        held = set(s.execute(text(
            "SELECT tos_symbol FROM drv_actionable WHERE as_of_date = :d AND held_today"), {"d": d}).scalars())
    return {"as_of": d.isoformat(), "count": len(notes),
            "symbols": [{"symbol": k, "why": v, "held": k in held} for k, v in sorted(notes.items())]}


@router.get("/api/dashboard/missing-from-tos")
def get_missing_from_tos(date: Optional[str] = Query(None)):
    d = _resolve_date(date)
    with session_scope() as s:
        cap = periodic_cap(s, d)
        tos: set = set()
        for tbl in ("hist_td", "hist_tl", "hist_tw"):
            tos |= {r[0] for r in s.execute(text(
                f"SELECT tos_symbol FROM {tbl} WHERE export_date = (SELECT MAX(export_date) FROM {tbl} WHERE export_date <= :c)"
            ), {"c": cap}).all()}
        rows = s.execute(text(
            "SELECT tos_symbol, source_code, outlook FROM drv_source_standing "
            "WHERE as_of_date = :d AND on_list AND tos_symbol IS NOT NULL"
        ), {"d": d}).all()
    lists: dict = {}
    for sym, src, outlook in rows:
        ol = (outlook or "").upper()
        bullish = src in ("SSS", "PS") or (src in ("CALL", "ETF", "RR") and ol == "BULLISH") or (src == "II" and ol in ("LONG", "BULLISH"))
        if bullish and sym not in tos:
            lists.setdefault(sym, set()).add(src)
    order = {"SSS": 0, "PS": 1, "CALL": 2, "ETF": 3, "II": 4, "RR": 5}
    out = [{"symbol": sym, "lists": sorted(srcs, key=lambda x: order.get(x, 9)),
            "us_ticker": bool(re.fullmatch(r"[A-Z]{1,5}", sym))}
           for sym, srcs in sorted(lists.items())]
    return {"as_of": d.isoformat(), "count": len(out), "symbols": out}


@router.get("/api/dashboard/earnings-unwatch")
def get_dashboard_earnings_unwatch():
    with session_scope() as s:
        raw = s.execute(text(
            "SELECT setting_value FROM ref_settings WHERE setting_name = 'dashboard_earnings_unwatched_symbols'"
        )).scalar()
    symbols = [x.strip() for x in raw.split(",") if x.strip()] if raw else []
    return {"symbols": symbols}


@router.put("/api/dashboard/earnings-unwatch")
def put_dashboard_earnings_unwatch(body: dict = Body(...)):
    symbols = body.get("symbols")
    if not isinstance(symbols, list) or not all(isinstance(x, str) for x in symbols):
        raise HTTPException(422, "body must be {'symbols': [<tos_symbol strings>]}")
    # Normalize (upper-case, de-dup, drop blanks) so the same symbol typed
    # in different cases doesn't create duplicate exclude entries.
    seen, cleaned = set(), []
    for x in symbols:
        u = x.strip().upper()
        if u and u not in seen:
            seen.add(u)
            cleaned.append(u)
    value = ",".join(cleaned)
    with session_scope() as s:
        s.execute(text("""
            INSERT INTO ref_settings (setting_name, setting_value, description)
            VALUES ('dashboard_earnings_unwatched_symbols', :v,
                    'Dashboard Regime-line Earnings row: tos_symbols the user opted OUT of '
                    'watching -- everyone else with upcoming earnings is watched by default')
            ON CONFLICT (setting_name) DO UPDATE
                SET setting_value = EXCLUDED.setting_value, updated_at = now()
        """), {"v": value})
        s.commit()
    return {"ok": True, "symbols": cleaned}


# 2026-08-14 -- default selection for the Accounts filter bar's
# Today/Yesterday/MTD/QTD/YTD radio group (web/app.js::_initCatReturnsPeriod,
# #catReturnsPeriod). Previously a hardcoded 'mtd' checked= in index.html.
# User: "Default to today if there is a middle of the data loaded else
# default to yesertday" -> "TL load or Yahoo load in middle of the trading
# day" -- 'today' only once a genuine INTRADAY refresh has landed for
# today's anchor date (TOSL and/or YFiles/YFILES processed during market
# hours, not just the routine post-close EOD batch -- per db/baseline.sql's
# own note, "TOSL and YFiles run optionally several times per day"), else
# 'yesterday' (today's own numbers wouldn't reflect a fresh session yet).
@router.get("/api/dashboard/returns-period-default")
def get_returns_period_default():
    d = _resolve_date(None)
    close_cutoff = close_cutoff_time(d).strftime("%H:%M")
    with session_scope() as s:
        loaded = s.execute(text("""
            SELECT 1 FROM meta_file_processed
            WHERE UPPER(file_type) IN ('TOSL', 'YFILES')
              AND file_date = :d
              AND processed_at::time BETWEEN TIME '09:30' AND CAST(:close_cutoff AS time)
            LIMIT 1
        """), {"d": d, "close_cutoff": close_cutoff}).scalar()
    return {"default": "today" if loaded else "yesterday", "as_of": d.isoformat()}


@router.get("/api/dashboard/near-term-earnings")
def get_near_term_earnings(
    date: Optional[str] = Query(None, description="As-of date (defaults to the current anchor)"),
    days_ahead: int = Query(7, ge=1, le=60),
):
    """
    Upcoming per-symbol earnings for the "new grid below Event" cockpit
    request -- narrower universe than /api/dashboard/symbol-earnings
    (ref_my_stocks' whole tracked watchlist): only symbols currently HELD
    (latest hist_cs/hist_f snapshot <= d) or "actionable" on d (drv_actionable
    has a non-null consolidated_action -- 971 of drv_actionable's 1217 rows
    on a typical date are NULL there, meaning "not evaluated," so filtering
    on that instead of every tracked row keeps this to symbols the
    Actionable screen would actually flag, not the full universe). Same
    drv_technicals.earnings_days source as symbol-earnings.
    """
    with session_scope() as s:
        if date:
            d = datetime.strptime(date, "%Y-%m-%d").date()
        else:
            d = s.execute(text("SELECT MAX(as_of_date) FROM drv_technicals")).scalar()
        if d is None:
            return []
        hol = {r[0] for r in s.execute(text("SELECT holiday_date FROM ref_holiday")).all()}
        shift = _earn_shift(s, d, hol)
        rows = s.execute(text("""
            WITH universe AS (
              SELECT tos_symbol FROM hist_cs
              WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date <= :d)
              UNION
              SELECT tos_symbol FROM hist_f
              WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d)
              UNION
              SELECT tos_symbol FROM drv_actionable
              WHERE as_of_date = :d AND consolidated_action IS NOT NULL
            )
            SELECT t.tos_symbol, t.earnings_days,
                   NULL AS event_date
            FROM drv_technicals t
            JOIN universe u ON u.tos_symbol = t.tos_symbol
            WHERE t.as_of_date = :d
              AND t.earnings_days IS NOT NULL
              AND t.earnings_days BETWEEN CAST(:sh AS INTEGER) AND CAST(:days_ahead AS INTEGER) + CAST(:sh AS INTEGER)
            ORDER BY t.earnings_days ASC, t.tos_symbol ASC
        """), {"d": d, "days_ahead": days_ahead, "sh": shift}).mappings().all()
    return [
        {"symbol": r["tos_symbol"], "days_until": r["earnings_days"] - shift,
         "event_date": add_trading_days(d, int(r["earnings_days"]), hol).isoformat()}
        for r in rows
    ]


# 2026-09-30: /api/market-news (Yahoo RSS) removed -- the feed was stale and the
# Market News panel is gone from the Dashboard.


@router.get("/api/quad/band-factors")
def get_quad_band_factors(
    date: Optional[str] = Query(None, description="As-of date (defaults to today)"),
):
    """
    Bull/Bear factor pills for the regime band (TASK_86).

    Returns monthly-weighted stance (bull/bear) for each style/sector factor
    from ref_quad_outlook, plus per-period outlooks for tooltip display.

    Response shape:
      { "bull": [{"factor":"Cyclical","qtr":"bull"}, ...],
        "bear": [...],
        "quads": {"cur_month":"Quad 2","next_month":"Quad 3","cur_qtr":"Quad 2"},
        "factors": [{"category":"sector","factor":"Info Tech",
                     "cur_month":"Bullish","next_month":"Bearish","cur_qtr":"Bullish"}, ...] }

    Resilient: returns empty lists when no monthly/quarterly period exists.
    SQL per statement <= 965 bytes.
    """
    d = datetime.strptime(date, "%Y-%m-%d").date() if date else datetime.now().date()
    STANCE = {"Bullish": 1, "Neutral": 0, "Bearish": -1}
    QUAD_LABELS = ["Quad 1", "Quad 2", "Quad 3", "Quad 4"]

    def _argmax_quad(pcts_list):
        vals = [float(v or 0) for v in pcts_list]
        return QUAD_LABELS[vals.index(max(vals))] if any(vals) else None

    def _eff_quad(row):
        if not row:
            return None
        q = _argmax_quad([row.get(f"quad{i+1}_pct", 0) for i in range(4)])
        return q or row.get("quad")

    def _quad_col(qname):
        if not qname:
            return None
        for n in "1234":
            if n in qname:
                return f"quad{n}"
        return None

    # Derive current and next calendar periods from d
    _cur_mo_y, _cur_mo_n = d.year, d.month
    _cur_qtr_n = (d.month - 1) // 3 + 1
    _cur_qtr_y = d.year
    _nxt_mo_n = d.month + 1 if d.month < 12 else 1
    _nxt_mo_y = d.year if d.month < 12 else d.year + 1
    _nxt_qtr_n = _cur_qtr_n + 1 if _cur_qtr_n < 4 else 1
    _nxt_qtr_y = d.year if _cur_qtr_n < 4 else d.year + 1

    with session_scope() as s:
        # 1. Active monthly period — quad distribution pcts
        mo = s.execute(text(
            "SELECT quad1_pct,quad2_pct,quad3_pct,quad4_pct,quad"
            " FROM ref_quad_periods"
            " WHERE period_type='monthly' AND year=:cy AND period_num=:cm"
        ), {"cy": _cur_mo_y, "cm": _cur_mo_n}).mappings().first()

        # 2. Next monthly period
        nm = s.execute(text(
            "SELECT quad1_pct,quad2_pct,quad3_pct,quad4_pct,quad"
            " FROM ref_quad_periods"
            " WHERE period_type='monthly' AND year=:ny AND period_num=:nm"
        ), {"ny": _nxt_mo_y, "nm": _nxt_mo_n}).mappings().first()

        # 3. Active quarterly period
        qtr_row = s.execute(text(
            "SELECT quad,quad1_pct,quad2_pct,quad3_pct,quad4_pct"
            " FROM ref_quad_periods"
            " WHERE period_type='quarterly' AND year=:cy AND period_num=:cq"
        ), {"cy": _cur_qtr_y, "cq": _cur_qtr_n}).mappings().first()

        # 3b. Next quarterly period
        nq_row = s.execute(text(
            "SELECT quad FROM ref_quad_periods"
            " WHERE period_type='quarterly' AND year=:ny AND period_num=:nq"
        ), {"ny": _nxt_qtr_y, "nq": _nxt_qtr_n}).mappings().first()

        # 4. Style/sector factors with category. ticker added 2026-07-05 for
        # the Regime Band's quad-bullish-sector cross-reference against the
        # Sectors panel (Equity Style rows have no ticker, stays null there).
        factors = s.execute(text(
            "SELECT category,sub_category,ticker,quad1,quad2,quad3,quad4"
            " FROM ref_quad_outlook"
            " WHERE category IN ('Equity Sectors','Equity Style')"
            " ORDER BY category,sub_category"
        )).mappings().all()

    if not mo or not factors:
        return {"bull": [], "bear": [], "quads": {}, "factors": []}

    pcts = [float(mo[f"quad{i+1}_pct"] or 0) / 100.0 for i in range(4)]

    cur_month_q = _eff_quad(mo)
    nxt_month_q = _eff_quad(nm)
    qtr_quad = _eff_quad(qtr_row) or ""
    nxt_qtr_quad = (nq_row["quad"] if nq_row else None) or ""

    cur_col = _quad_col(cur_month_q)
    nxt_col = _quad_col(nxt_month_q)
    qtr_col = _quad_col(qtr_quad)
    nxt_qtr_col = _quad_col(nxt_qtr_quad)

    qtr_col_idx = None
    if "1" in qtr_quad: qtr_col_idx = 0
    elif "2" in qtr_quad: qtr_col_idx = 1
    elif "3" in qtr_quad: qtr_col_idx = 2
    elif "4" in qtr_quad: qtr_col_idx = 3

    bull_list, bear_list, factor_list = [], [], []
    for row in factors:
        cols = [row["quad1"], row["quad2"], row["quad3"], row["quad4"]]
        _st = lambda v: STANCE.get((v or "").strip().capitalize(), 0)
        monthly_score = sum(pcts[i] * _st(cols[i]) for i in range(4))

        if monthly_score != 0:
            qtr_stance = _st(cols[qtr_col_idx]) if qtr_col_idx is not None else 0
            qtr_dir = "bull" if qtr_stance > 0 else "bear" if qtr_stance < 0 else "neutral"
            entry = {"factor": row["sub_category"], "qtr": qtr_dir}
            (bull_list if monthly_score > 0 else bear_list).append(entry)

        factor_list.append({
            "category": row["category"],
            "factor": row["sub_category"],
            "ticker": row["ticker"],
            "cur_month": row[cur_col] if cur_col else None,
            "next_month": row[nxt_col] if nxt_col else None,
            "cur_qtr": row[qtr_col] if qtr_col else None,
            "next_qtr": row[nxt_qtr_col] if nxt_qtr_col else None,
            # Raw per-quad stance (period-independent) -- lets callers like the
            # regime band's window-mix popover look up bull/bear factors for
            # ANY quad number directly, not just the cur/next month|qtr periods
            # this endpoint otherwise resolves (TASK_126 window can span more
            # months than cur_month/next_month cover).
            "quad1": row["quad1"], "quad2": row["quad2"],
            "quad3": row["quad3"], "quad4": row["quad4"],
        })

    return {
        "bull": bull_list,
        "bear": bear_list,
        "quads": {
            "cur_month": cur_month_q,
            "next_month": nxt_month_q,
            "cur_qtr": qtr_quad or None,
            "next_qtr": nxt_qtr_quad or None,
        },
        "factors": factor_list,
    }


@router.get("/api/dashboard/quads")
def get_dashboard_quads(
    date: Optional[str] = Query(None, description="As-of date (defaults to today)"),
):
    """
    Quads for the dashboard banner:
      - current_quarter: quarter containing :d
      - next_quarter:    quarter immediately after current_quarter
      - months:          list of 4 monthly periods (current month + next 3)
    All resolved from ref_quad_periods (year/period_num schema).
    start_date and end_date are computed at query time for JS compatibility.
    """
    d = datetime.strptime(date, "%Y-%m-%d").date() if date else datetime.now().date()
    cur_qtr_n = (d.month - 1) // 3 + 1
    cur_qtr_y = d.year
    nxt_qtr_n = cur_qtr_n + 1 if cur_qtr_n < 4 else 1
    nxt_qtr_y = d.year if cur_qtr_n < 4 else d.year + 1

    def _row(r):
        return dict(r) if r else None

    with session_scope() as s:
        cq = s.execute(text("""
            SELECT period_type, year, period_num, label, quad,
                   quad1_pct, quad2_pct, quad3_pct, quad4_pct,
                   make_date(year, (period_num-1)*3+1, 1) AS start_date,
                   (make_date(year, period_num*3, 1)
                    + INTERVAL '1 month' - INTERVAL '1 day')::date AS end_date
            FROM ref_quad_periods
            WHERE period_type = 'quarterly'
              AND year = :y AND period_num = :qn
        """), {"y": cur_qtr_y, "qn": cur_qtr_n}).mappings().first()

        nq = s.execute(text("""
            SELECT period_type, year, period_num, label, quad,
                   quad1_pct, quad2_pct, quad3_pct, quad4_pct,
                   make_date(year, (period_num-1)*3+1, 1) AS start_date,
                   (make_date(year, period_num*3, 1)
                    + INTERVAL '1 month' - INTERVAL '1 day')::date AS end_date
            FROM ref_quad_periods
            WHERE period_type = 'quarterly'
              AND year = :y AND period_num = :qn
        """), {"y": nxt_qtr_y, "qn": nxt_qtr_n}).mappings().first()

        # 2026-09-01, user request ("Add Global Quad to Quads panel... I
        # added it to the ref table") -- same year/period_num lookup as the
        # US quarterly rows above, just period_type='global'. Global quad
        # periods only ever carry a single declared `quad` (no quad1..4_pct
        # distribution) -- a separate, non-US macro-regime read, distinct
        # from the US current_quarter/next_quarter above.
        gq = s.execute(text("""
            SELECT period_type, year, period_num, label, quad,
                   quad1_pct, quad2_pct, quad3_pct, quad4_pct,
                   make_date(year, (period_num-1)*3+1, 1) AS start_date,
                   (make_date(year, period_num*3, 1)
                    + INTERVAL '1 month' - INTERVAL '1 day')::date AS end_date
            FROM ref_quad_periods
            WHERE period_type = 'global'
              AND year = :y AND period_num = :qn
        """), {"y": cur_qtr_y, "qn": cur_qtr_n}).mappings().first()

        gnq = s.execute(text("""
            SELECT period_type, year, period_num, label, quad,
                   quad1_pct, quad2_pct, quad3_pct, quad4_pct,
                   make_date(year, (period_num-1)*3+1, 1) AS start_date,
                   (make_date(year, period_num*3, 1)
                    + INTERVAL '1 month' - INTERVAL '1 day')::date AS end_date
            FROM ref_quad_periods
            WHERE period_type = 'global'
              AND year = :y AND period_num = :qn
        """), {"y": nxt_qtr_y, "qn": nxt_qtr_n}).mappings().first()

        months = s.execute(text("""
            SELECT period_type, year, period_num, label, quad,
                   quad1_pct, quad2_pct, quad3_pct, quad4_pct,
                   make_date(year, period_num, 1) AS start_date,
                   (make_date(year, period_num, 1)
                    + INTERVAL '1 month' - INTERVAL '1 day')::date AS end_date
            FROM ref_quad_periods
            WHERE period_type = 'monthly'
              AND (year > :y OR (year = :y AND period_num >= :mn))
            ORDER BY year ASC, period_num ASC
        """), {"y": d.year, "mn": d.month}).mappings().all()

    return {
        "as_of_date": d.isoformat(),
        "current_quarter": _row(cq),
        "next_quarter":    _row(nq),
        "global_quarter":      _row(gq),
        "global_next_quarter": _row(gnq),
        "months":          [dict(m) for m in months],
    }



# =============================================================================
# Derive-status health check + admin rebuild
# =============================================================================
# These run a handful of cheap SQL queries to surface the "things can fall
# through" cases for the derive pipeline (see docs/ma_jg_no_audit.md Â§2026-05-12
# "Deferred" notes). The status payload drives the topbar banner in web/.

# Hours to consider the scheduler "alive" â€” covers a 2-day weekend.
_SCHEDULER_HEARTBEAT_HOURS = 60

# How many recent dashboard dates to scan for "missing source" check.
_RECENT_DATE_WINDOW = 5


@router.get("/api/health/derive-status")
def get_derive_status():
    """
    Run three health checks against the derive pipeline. Returns a payload the
    UI banner can render. Each check is non-fatal: a failed check produces a
    warning, not a 500.

    Checks (all read-only, fast):
      1. stale_ref         â€” ref_param or ref_outlook_source edited after the last derive_outlook_action run
      2. source_missing    â€” for dashboard dates older than 24 hours, is every active source
                              represented in drv_outlook_action? Only alerts for stale data.
      3. scheduler_idle    â€” no file processed via meta_file_processed in the last _SCHEDULER_HEARTBEAT_HOURS
    """
    checks = []
    with session_scope() as s:
        # ------------------------------------------------------------------
        # 1. hist_gap check removed (too noisy during normal operations)
        # ------------------------------------------------------------------

        # ------------------------------------------------------------------
        # 2. stale_ref: ref_param / ref_outlook_source edited after last derive
        # ------------------------------------------------------------------
        try:
            last_derive = s.execute(text("""
                SELECT MAX(finished_at) AS last_derive
                FROM meta_derived_run
                WHERE target_table = 'drv_outlook_action' AND status = 'success'
            """)).first()
            last_derive_dt = last_derive[0] if last_derive and last_derive[0] else None

            stale = []
            for tbl, label in (
                ("ref_param", "Outlook weights (ref_param)"),
                ("ref_outlook_source", "Source priorities (ref_outlook_source)"),
                ("ref_asset_allocation", "Asset allocation envelopes"),
            ):
                # Each table has a loaded_at column.
                row = s.execute(text(f"SELECT MAX(loaded_at) FROM {tbl}")).first()
                edit_dt = row[0] if row and row[0] else None
                if edit_dt is None or last_derive_dt is None:
                    continue
                if edit_dt > last_derive_dt:
                    stale.append({
                        "table": tbl, "label": label,
                        "last_edit": edit_dt.isoformat(),
                        "last_derive": last_derive_dt.isoformat(),
                    })
            checks.append({
                "id": "stale_ref",
                "ok": len(stale) == 0,
                "severity": "warning" if stale else "ok",
                "title": "Reference-data edits not yet propagated",
                "detail": (f"{len(stale)} reference table(s) edited after last derive â€” "
                           f"rebuild to apply new weights/priorities"
                           if stale else "All reference edits have been propagated."),
                "items": stale,
            })
        except Exception as e:
            checks.append({
                "id": "stale_ref", "ok": False, "severity": "error",
                "title": "Reference-data edits not yet propagated",
                "detail": f"check failed: {e}", "items": [],
            })

        # ------------------------------------------------------------------
        # 3. source_missing: for dashboard dates older than 24 hours,
        #    check the daily-expected sources (RR, CALL) actually delivered raw
        #    data into hist_rr / hist_call. (Checking drv_outlook_action instead
        #    gave false positives: a quiet day with no emitted actions looked
        #    identical to a missing file.)
        #    Event-driven (ETFCHG, IICHG) and weekly sources (ETF, II, SSS, PS) are excluded.
        # ------------------------------------------------------------------
        try:
            recent_dates = [
                r[0] for r in s.execute(text("""
                    SELECT DISTINCT as_of_date FROM drv_dash
                    WHERE as_of_date < CURRENT_DATE - INTERVAL '1 day'
                      AND EXTRACT(DOW FROM as_of_date) NOT IN (0, 6)
                      AND as_of_date NOT IN (SELECT holiday_date FROM ref_holiday)
                    ORDER BY as_of_date DESC LIMIT :n
                """), {"n": _RECENT_DATE_WINDOW}).fetchall()
            ]
            # Only check daily sources (RR = daily risk range, CALL = manual daily)
            # Exclude event-driven (ETFCHG, IICHG) and less-frequent (ETF, II, SSS, PS)
            daily_sources = ['RR', 'CALL']
            missing_items = []
            for d in recent_dates:
                # A source is "present" when its raw feed delivered any row for
                # the date, not when it emitted an action (a quiet day emits none).
                got = set()
                for _src, _tbl in (('RR', 'hist_rr'), ('CALL', 'hist_call')):
                    hit = s.execute(text(
                        f"SELECT 1 FROM {_tbl} WHERE snapshot_date = :d LIMIT 1"
                    ), {"d": d}).first()
                    if hit:
                        got.add(_src)
                miss = sorted(set(daily_sources) - got)
                if miss:
                    date_str = d.isoformat() if hasattr(d, "isoformat") else str(d)
                    missing_items.append({
                        "date": date_str,
                        "missing_sources": miss,
                        "label": f"{date_str}: missing {', '.join(miss)}",
                    })
            checks.append({
                "id": "source_missing",
                "ok": len(missing_items) == 0,
                "severity": "error" if missing_items else "ok",
                "title": "Missing daily sources (24+ hours old)",
                "detail": (f"{len(missing_items)} date(s) older than 24 hours missing RR or CALL â€” "
                           f"investigate scheduler or file delivery"
                           if missing_items else
                           "All daily sources (RR, CALL) present for dates older than 24 hours."),
                "items": missing_items,
            })
        except Exception as e:
            checks.append({
                "id": "source_missing", "ok": False, "severity": "error",
                "title": "Source missing for recent dates",
                "detail": f"check failed: {e}", "items": [],
            })

        # ------------------------------------------------------------------
        # 4. scheduler_idle: no file processed in the last N hours
        # ------------------------------------------------------------------
        try:
            row = s.execute(text("""
                SELECT MAX(processed_at) FROM meta_file_processed
            """)).first()
            last_file_dt = row[0] if row and row[0] else None
            cutoff = datetime.now() - timedelta(hours=_SCHEDULER_HEARTBEAT_HOURS)
            ok = last_file_dt is not None and last_file_dt >= cutoff
            checks.append({
                "id": "scheduler_idle",
                "ok": ok,
                "severity": "warning" if not ok else "ok",
                "title": "ETL scheduler heartbeat",
                "detail": (f"No file processed in the last {_SCHEDULER_HEARTBEAT_HOURS}h"
                           f" (last: {last_file_dt.isoformat() if last_file_dt else 'never'})"
                           if not ok else
                           f"Last file processed {last_file_dt.isoformat()}"),
                "items": [],
            })
        except Exception as e:
            checks.append({
                "id": "scheduler_idle", "ok": False, "severity": "error",
                "title": "ETL scheduler heartbeat",
                "detail": f"check failed: {e}", "items": [],
            })

    overall_ok = all(c["ok"] for c in checks)
    n_warn = sum(1 for c in checks if not c["ok"])
    return {
        "ok": overall_ok,
        "n_warnings": n_warn,
        "summary": "All checks passing." if overall_ok else f"{n_warn} warning(s)",
        "checks": checks,
        "checked_at": datetime.now().isoformat(),
    }


@router.get("/api/warnings")
def get_warnings():
    """The single warnings feed for the topbar badge (warning_badge.js).

    Aggregates every warning source into one list of {id, level, title, items}:
      - recent ETL failures      (meta_etl_run)
      - recent derive failures   (meta_derived_run)
      - the meta_warning table   (derive-discovered / per-screen warnings)
      - the derive-status checks (stale ref, missing sources, scheduler idle)
    """
    warnings = []
    with session_scope() as s:
        # A) Recent ETL failures (last 24 hours)
        try:
            rows = s.execute(text("""
                SELECT file_type, error_msg
                FROM meta_etl_run
                WHERE status = 'error' AND started_at > NOW() - INTERVAL '24 hours'
                ORDER BY started_at DESC LIMIT 10
            """)).fetchall()
            if rows:
                warnings.append({
                    "id": "etl_error",
                    "level": "error",
                    "title": f"{len(rows)} ETL failure(s)",
                    "items": [{"label": r[0], "detail": r[1] or ''} for r in rows]
                })
        except Exception:
            pass

        # B) Recent derive failures (last 24 hours)
        try:
            rows = s.execute(text("""
                SELECT target_table, error_msg
                FROM meta_derived_run
                WHERE status = 'error' AND started_at > NOW() - INTERVAL '24 hours'
                ORDER BY started_at DESC LIMIT 10
            """)).fetchall()
            if rows:
                warnings.append({
                    "id": "derive_error",
                    "level": "error",
                    "title": f"{len(rows)} derive failure(s)",
                    "items": [{"label": r[0], "detail": r[1] or ''} for r in rows]
                })
        except Exception:
            pass

        # C) meta_warning table - derive-discovered / per-screen warnings
        try:
            from etl.warnings import get_warnings as _meta_warnings
            for w in _meta_warnings(s):
                # Unmapped RR symbols get one live, actionable item (block D).
                if w.get("code") in ("rr_symbol_unmapped", "rr_unmapped_count"):
                    continue
                warnings.append({
                    "id": "mw-" + str(w["id"]),
                    "level": "error" if w.get("severity") == "error" else "warning",
                    "title": w.get("message") or w.get("code") or "Warning",
                    "items": [],
                })
        except Exception:
            pass

        # C.5) Check for missing tos_symbol in hist_rr (not defined in ref_rrt)
        try:
            # Per symbol, last 14 days of RR, with a hint on how to fix each.
            rows = s.execute(text("""
                SELECT rr.symbol, MIN(rr.snapshot_date) AS since, COUNT(*) AS n,
                       EXISTS (SELECT 1 FROM hist_td t
                               WHERE t.tos_symbol = rr.symbol) AS in_tosd
                FROM hist_rr rr
                WHERE rr.tos_symbol IS NULL
                  AND rr.snapshot_date >= (SELECT MAX(snapshot_date) - 14 FROM hist_rr)
                GROUP BY rr.symbol ORDER BY MIN(rr.snapshot_date)
            """)).fetchall()
            if rows:
                warnings.append({
                    "id": "hist_rr_missing_tos_symbol",
                    "level": "error",
                    "title": f"{len(rows)} Hedgeye RR symbol(s) not mapped - ranges not shown",
                    "items": [{"label": (
                        f"{r[0]} (since {r[1]}, {r[2]} days): "
                        + ("will map on next derive" if r[3] else
                           "not in TOSD - add to a TOS watchlist, or add a ref_rrt row")
                    )} for r in rows],
                })
        except Exception:
            pass

    # D.5) Derive cascade PARTIAL/FAILED for anchor date
    try:
        from api._helpers import _resolve_date
        d_anchor = _resolve_date(None)
        with session_scope() as s_cs:
            cs_row = s_cs.execute(text("""
                SELECT cascade_status, error_msg FROM meta_derived_run
                WHERE as_of_date = :d AND target_table = '_cascade'
                ORDER BY started_at DESC LIMIT 1
            """), {"d": d_anchor}).mappings().first()
        if cs_row and cs_row["cascade_status"] in ("PARTIAL", "FAILED"):
            steps = cs_row["error_msg"] or ""
            warnings.append({
                "id": "derive_cascade",
                "level": "error" if cs_row["cascade_status"] == "FAILED" else "warning",
                "title": f"Derivation {cs_row['cascade_status']} for {d_anchor}",
                "items": [{"label": f"Failed steps: {steps}"}] if steps else [],
            })
    except Exception:
        pass

    # D) Derive-status health checks (stale ref, missing sources, scheduler idle)
    try:
        ds = get_derive_status()
        for c in ds.get("checks", []):
            if c.get("ok"):
                continue
            warnings.append({
                "id": c.get("id"),
                "level": c.get("severity") or "warning",
                "title": c.get("title") or c.get("id"),
                "items": [{"label": (it.get("label") or it.get("date") or "")}
                          for it in (c.get("items") or [])][:5],
            })
    except Exception:
        pass

    # E) Holiday / early-close lists running out (typed in, nothing fetches them)
    try:
        from etl.market_date import calendar_expiry_warnings, calendar_fetch_note, calendar_verify_warning
        for i, message in enumerate(calendar_expiry_warnings() + calendar_verify_warning() + calendar_fetch_note()):
            warnings.append({"id": f"market_calendar_{i}", "level": "warning",
                             "title": message, "items": []})
    except Exception:
        pass

    return warnings


class RebuildRequest(BaseModel):
    days: Optional[int] = None       # rebuild last N dashboard dates
    date: Optional[str] = None       # or one specific date (YYYY-MM-DD)


@router.post("/api/admin/rebuild")
def post_admin_rebuild(req: RebuildRequest):
    """
    Rebuild drv_outlook_action + drv_actionable for either:
      - the last N distinct dashboard dates (req.days), or
      - a single specific date (req.date YYYY-MM-DD).

    Inline / blocking. For each date, derive_outlook_action is called first,
    then derive_actionable. Failures on one date don't stop the others.
    Returns per-date counts.
    """
    if not req.days and not req.date:
        raise HTTPException(status_code=400, detail="Provide either 'days' or 'date'")
    if req.days and req.date:
        raise HTTPException(status_code=400, detail="Provide 'days' OR 'date', not both")
    if req.days is not None and (req.days < 1 or req.days > 90):
        raise HTTPException(status_code=400, detail="'days' must be in [1, 90]")

    # Resolve target dates
    target_dates: list = []
    with session_scope() as s:
        if req.date:
            try:
                target_dates = [datetime.strptime(req.date, "%Y-%m-%d").date()]
            except ValueError:
                raise HTTPException(status_code=400, detail="'date' must be YYYY-MM-DD")
        else:
            rows = s.execute(text("""
                SELECT DISTINCT as_of_date FROM drv_dash
                ORDER BY as_of_date DESC LIMIT :n
            """), {"n": req.days}).fetchall()
            target_dates = [r[0] for r in rows]

    if not target_dates:
        return {"ok": True, "rebuilt": [], "summary": "No dates to rebuild."}

    # Imports kept inline to avoid pulling derive at module load â€” these are
    # heavy imports that touch many tables, and the route is rarely called.
    from etl.derive_outlook_action import derive_outlook_action
    from etl.derive_actionable import derive_actionable

    rebuilt = []
    n_ok = 0
    for d in target_dates:
        entry = {"date": d.isoformat(), "ok": False,
                 "drv_outlook_action_rows": 0, "drv_actionable_rows": 0,
                 "error": None}
        try:
            with session_scope() as s:
                entry["drv_outlook_action_rows"] = derive_outlook_action(s, d, None)
                entry["drv_actionable_rows"] = derive_actionable(s, d)
                entry["ok"] = True
                n_ok += 1
        except Exception as e:
            entry["error"] = str(e)[:300]
        rebuilt.append(entry)

    return {
        "ok": n_ok == len(target_dates),
        "rebuilt": rebuilt,
        "summary": f"Rebuilt {n_ok}/{len(target_dates)} date(s).",
    }


class BackfillRRRequest(BaseModel):
    days: int = 365   # calendar days back from today


@router.post("/api/admin/backfill-drv-rr")
def post_backfill_drv_rr(req: BackfillRRRequest):
    """Populate drv_rr for every weekday in the last N calendar days that
    has no entry yet. Blocking. Safe to re-run (skips existing dates)."""
    from datetime import date
    if req.days < 1 or req.days > 1825:
        raise HTTPException(400, "'days' must be in [1, 1825]")
    d_end   = date.today()
    d_start = d_end - timedelta(days=req.days)
    from etl.derive import backfill_drv_rr
    result = backfill_drv_rr(d_start, d_end)
    return {"ok": result["errors"] == 0, **result,
            "range": f"{d_start} → {d_end}"}


class BackfillQuoteRequest(BaseModel):
    days: int = 365


@router.post("/api/admin/backfill-drv-quote")
def post_backfill_drv_quote(req: BackfillQuoteRequest):
    """Populate drv_quote for every weekday in the last N calendar days that
    has no entry yet. Blocking. Safe to re-run (skips existing dates)."""
    from datetime import date
    if req.days < 1 or req.days > 1825:
        raise HTTPException(400, "'days' must be in [1, 1825]")
    d_end   = date.today()
    d_start = d_end - timedelta(days=req.days)
    from etl.derive import backfill_drv_quote
    result = backfill_drv_quote(d_start, d_end)
    return {"ok": result["errors"] == 0, **result,
            "range": f"{d_start} → {d_end}"}


# =============================================================================
# Symbol comparison (master list vs all tables)
# =============================================================================

_KNOWN_NON_EQUITY = {'SSEC', 'SHCOMP', 'HSI', 'N225', 'FTSE'}

# Foreign-exchange suffixes used by Yahoo Finance / Bloomberg for non-US listings
_FOREIGN_SUFFIXES = {'.SS', '.SZ', '.HK', '.T', '.L', '.PA', '.DE', '.AS', '.MI', '.MC'}

def _is_non_equity(sym: str) -> bool:
    return (sym.startswith('^')        # Yahoo/TOS indices     e.g. ^VIX, ^SPX
            or sym.startswith('$')     # TOS index notation    e.g. $INDU, $GVZ, $VXN
            or sym.startswith('/')     # TOS futures contracts e.g. /CL, /GC, /6B
            or sym.endswith('=F')      # Yahoo futures         e.g. CL=F
            or sym.endswith('=X')      # Yahoo forex           e.g. EURUSD=X
            or ':FRED' in sym          # FRED economic data    e.g. DGS2:FRED
            or any(sym.endswith(sfx) for sfx in _FOREIGN_SUFFIXES)  # e.g. 000001.SS
            or sym in _KNOWN_NON_EQUITY)


@router.get("/api/symbols/comparison")
def get_symbols_comparison(exclude_non_equity: bool = True):
    """
    Compare symbols across all hist_* tables using LATEST snapshots (not a fixed date).

    Returns ONLY missing symbols:
      - tl_date: latest date in hist_tl
      - tl_count: count of TL symbols
      - missing_by_source: list of {source, date, symbols, count} for symbols in other tables but NOT in TL

    Y and RR symbols are compared using tos_symbol (mapped via RRT table).
    TL, TW, TO, TD symbols are compared directly (TOS exports, no mapping needed).
    """
    result = {
        "tl_date": None,
        "tl_count": 0,
        "missing_by_source": [],
    }

    with session_scope() as s:
        # Get latest TL date and symbols
        tl_date_row = s.execute(text("SELECT MAX(snapshot_date) FROM hist_tl")).first()
        tl_date = tl_date_row[0] if tl_date_row and tl_date_row[0] else None
        result["tl_date"] = tl_date.isoformat() if tl_date else None

        if tl_date:
            # TL: Get direct symbols (TOS export format)
            tl_rows = s.execute(text("""
                SELECT DISTINCT symbol
                FROM hist_tl
                WHERE snapshot_date = :d
                ORDER BY symbol
            """), {"d": tl_date}).fetchall()
            tl_symbols = sorted(set(r[0] for r in tl_rows if r[0]))
            result["tl_count"] = len(tl_symbols)

            # Check core tables (TW, TO, TD, Y) with their latest dates
            source_names = {"tw": "TW", "to": "TO", "td": "TD", "y": "Y"}
            for table, key in [("hist_tw", "tw"), ("hist_to", "to"), ("hist_td", "td"), ("hist_y", "y")]:
                # Get latest date for this table
                table_date_row = s.execute(text(f"SELECT MAX(snapshot_date) FROM {table}")).first()
                table_date = table_date_row[0] if table_date_row and table_date_row[0] else None

                if table_date:
                    if key == "y":
                        # Y: join ref_rrt on tos_ticker to get y_ticker for non-equity
                        # detection — same approach as RR. Symbols whose y_ticker matches
                        # _is_non_equity (e.g. DX=F, JPY=X) are excluded automatically.
                        rows = s.execute(text("""
                            SELECT DISTINCT
                                COALESCE(h.tos_symbol, h.symbol) AS sym,
                                r.y_ticker
                            FROM hist_y h
                            LEFT JOIN ref_rrt r
                                ON r.tos_ticker = COALESCE(h.tos_symbol, h.symbol)
                            WHERE h.snapshot_date = :d
                            ORDER BY sym
                        """), {"d": table_date}).fetchall()
                        yticker_map_y = {r[0]: r[1] for r in rows if r[0]}
                        y_symbols = sorted(yticker_map_y.keys())

                        # Missing: symbols in Y not in TL
                        missing = sorted(set(y_symbols) - set(tl_symbols))

                        if exclude_non_equity:
                            def _y_is_non_equity(sym: str) -> bool:
                                yt = yticker_map_y.get(sym)
                                return _is_non_equity(yt) if yt else _is_non_equity(sym)
                            missing = [s for s in missing if not _y_is_non_equity(s)]
                    else:
                        # TW, TO, TD: prefer tos_symbol when available (handles renamed
                        # tickers like BNY→BK where symbol=BNY but tos_symbol=BK)
                        rows = s.execute(text(f"""
                            SELECT DISTINCT COALESCE(tos_symbol, symbol) AS symbol
                            FROM {table}
                            WHERE snapshot_date = :d
                            ORDER BY symbol
                        """), {"d": table_date}).fetchall()
                        table_symbols = sorted(set(r[0] for r in rows if r[0]))
                        missing = sorted(set(table_symbols) - set(tl_symbols))

                    # For non-Y tables apply generic pattern filter (Y already filtered above)
                    if exclude_non_equity and key != "y":
                        missing = [s for s in missing if not _is_non_equity(s)]

                    if missing:
                        result["missing_by_source"].append({
                            "source": source_names[key],
                            "date": table_date.isoformat(),
                            "symbols": missing,
                            "count": len(missing),
                        })

            # Check all other hist_* tables for symbols NOT in TL
            other_tables = [
                ("hist_rr", "RR"),
                ("hist_call", "CALL"),
                ("hist_etf", "ETF"),
                ("hist_ii", "II"),
                ("hist_sss", "SSS"),
                ("hist_ps", "PS"),
                ("hist_goany", "GOANY"),
                ("hist_etfchg", "ETFCHG"),
                ("hist_iichg", "IICHG"),
                ("hist_f", "FIDELITY"),
                ("hist_cs", "SCHWAB"),
            ]

            for table, source_name in other_tables:
                try:
                    # Get latest date for this table
                    date_col = "event_date" if table in ("hist_etfchg", "hist_iichg") else "snapshot_date"
                    table_date_row = s.execute(text(f"SELECT MAX({date_col}) FROM {table}")).first()
                    table_date = table_date_row[0] if table_date_row and table_date_row[0] else None

                    if table_date:
                        if table == "hist_rr":
                            # RR: join to ref_rrt to get y_ticker for non-equity detection.
                            # Symbols in ref_rrt with a non-equity y_ticker are excluded via
                            # _is_non_equity(y_ticker). Symbols not in ref_rrt fall back to
                            # pattern matching on the tos_symbol itself.
                            rows = s.execute(text("""
                                SELECT DISTINCT
                                    COALESCE(h.tos_symbol, h.symbol) AS sym,
                                    r.y_ticker
                                FROM hist_rr h
                                LEFT JOIN ref_rrt r ON r.tos_ticker = COALESCE(h.tos_symbol, h.symbol)
                                WHERE h.snapshot_date = :d
                                ORDER BY sym
                            """), {"d": table_date}).fetchall()
                            rr_symbols = sorted(set(r[0] for r in rows if r[0]))

                            # Missing: symbols in RR (tos_symbol) not in TL
                            missing = sorted(set(rr_symbols) - set(tl_symbols))

                            if exclude_non_equity:
                                # Build y_ticker lookup for ref_rrt-mapped symbols
                                yticker_map = {r[0]: r[1] for r in rows if r[0]}
                                def _rr_is_non_equity(sym: str) -> bool:
                                    yt = yticker_map.get(sym)
                                    # If in ref_rrt: classify by y_ticker (Yahoo format)
                                    if yt:
                                        return _is_non_equity(yt)
                                    # Not in ref_rrt: fall back to pattern on sym itself
                                    return _is_non_equity(sym)
                                missing = [s for s in missing if not _rr_is_non_equity(s)]
                        else:
                            rows = s.execute(text(f"""
                                SELECT DISTINCT symbol FROM {table}
                                WHERE {date_col} = :d ORDER BY symbol
                            """), {"d": table_date}).fetchall()

                            table_symbols = sorted(set(r[0] for r in rows if r[0]))
                            # Find symbols NOT in TL
                            missing = sorted(set(table_symbols) - set(tl_symbols))

                        # For non-RR tables apply generic pattern filter
                        if exclude_non_equity and table != "hist_rr":
                            missing = [s for s in missing if not _is_non_equity(s)]
                        if missing:
                            result["missing_by_source"].append({
                                "source": source_name,
                                "date": table_date.isoformat(),
                                "symbols": missing,
                                "count": len(missing),
                            })
                except Exception:
                    # Table doesn't exist or query failed
                    pass

    return result

