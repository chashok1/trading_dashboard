"""Shared helpers, dependencies, and constants used by multiple routers.

Extracted from the original api/main.py monolith. Each helper here is used by
at least two routers; helpers used by only one router stayed with that router.
"""
from __future__ import annotations

from datetime import date, datetime, time as _dtime, timedelta
from functools import lru_cache as _lru_cache  # noqa: F401  (kept for parity)
from pathlib import Path
from typing import Optional

from fastapi import HTTPException
from sqlalchemy import text

from etl.db import session_scope


# -----------------------------------------------------------------------------
# SQL Identifier validation (prevent injection)
# -----------------------------------------------------------------------------

def safe_ident(name: str, allowed: set) -> str:
    """Validate identifier is in the allowed list; raise ValueError if not."""
    if name not in allowed:
        raise ValueError(f"'{name}' is not a valid column name")
    return name


# -----------------------------------------------------------------------------
# Filesystem constants
# -----------------------------------------------------------------------------

PROJECT_ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = PROJECT_ROOT / "web"


# -----------------------------------------------------------------------------
# Date resolver — used by dash, ref, rules endpoints
# -----------------------------------------------------------------------------

def periodic_cap(session, d: date) -> date:
    """Upper bound for the 'newest snapshot' lookup of the periodic Hedgeye lists (SSS, PS, ETF, II, CALL, GOANY ...).

    2026-10-20, user-directed: on the LATEST day (d is the live anchor = MAX(export_date) FROM hist_td) these lists show their newest
    file even when it is newer than the last TOS close; when an OLDER date is picked it stays `d`, so the page goes back to that day.
    Same rule as etl/_derive_common.py::position_ceiling (which the derive layer uses)."""
    anchor = session.execute(text("SELECT MAX(export_date) FROM hist_td")).scalar()
    return date.max if (anchor is not None and d >= anchor) else d


def _resolve_date(d: Optional[str]) -> date:
    """If date is None, return the default (latest available); else parse
    YYYY-MM-DD.

    The default is the anchor D = MAX(export_date) FROM hist_td (TOSD market
    close): v_available_dates is capped at the anchor, so MAX(as_of_date) there
    IS the anchor. See docs/derive_date_logic.md."""
    if d is None:
        with session_scope() as s:
            row = s.execute(text(
                "SELECT MAX(as_of_date) FROM v_available_dates"
            )).first()
        if not row or row[0] is None:
            raise HTTPException(status_code=404,
                                detail="No data loaded. Run etl/tickers_initial_load.py first.")
        return row[0]
    try:
        return datetime.strptime(d, "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(status_code=400,
                            detail="date must be YYYY-MM-DD")


# -----------------------------------------------------------------------------
# Expected market-close date — for the "data is stale" toolbar warning
# -----------------------------------------------------------------------------

def _get_ref_setting(name: str, default: str) -> str:
    """Read a ref_settings value, falling back to `default` on any miss/error."""
    try:
        with session_scope() as s:
            row = s.execute(text(
                "SELECT setting_value FROM ref_settings WHERE setting_name = :n"
            ), {"n": name}).first()
        return row[0] if row and row[0] is not None else default
    except Exception:
        return default


def close_cutoff_time(d: date):
    """When `d`'s end-of-day data counts as due: ref_settings.market_close_cutoff is the time on a normal day
    (4:30 PM), kept as the same delay after that day's close, so an early close moves it."""
    from etl.market_date import REGULAR_CLOSE, after_close
    cutoff_str = _get_ref_setting("market_close_cutoff", "16:30")  # close-ok: normal-day setting
    try:
        hh, mm = (int(x) for x in str(cutoff_str).split(":")[:2])
        delay = (hh - REGULAR_CLOSE.hour) * 60 + mm - REGULAR_CLOSE.minute
    except Exception:
        delay = 30
    return after_close(d, delay)


def expected_market_close_date(now: Optional[datetime] = None) -> date:
    """Most recent COMPLETED US market session as of `now`, in market time.

    A session counts as complete once the wall clock passes close_cutoff_time
    (30 minutes after that day's close by default) in the market timezone
    (ref_settings.market_timezone, default 'America/New_York'). So Friday after
    16:30 ET → Friday; Sat/Sun → Friday; Monday before 16:30 ET → Friday.

    Weekends and ref_holiday dates are not sessions. On Windows, accurate tz
    handling needs the `tzdata` package; without it this falls back to the
    server's local clock."""
    tzname = _get_ref_setting("market_timezone", "America/New_York")
    if now is None:
        try:
            from zoneinfo import ZoneInfo
            now = datetime.now(ZoneInfo(tzname))
        except Exception:
            now = datetime.now()  # fallback: server local clock
    # Market holidays (recent window — we only ever walk back a few days).
    holidays: set = set()
    try:
        with session_scope() as s:
            rows = s.execute(text(
                "SELECT holiday_date FROM ref_holiday "
                "WHERE holiday_date >= :lo AND holiday_date <= :hi"
            ), {"lo": now.date() - timedelta(days=20), "hi": now.date()}).all()
        holidays = {r[0] for r in rows}
    except Exception:
        holidays = set()

    def _is_session(dd: date) -> bool:
        return dd.weekday() < 5 and dd not in holidays

    d = now.date()
    # Today qualifies only if it's a trading day AND we're past the cutoff.
    if _is_session(d) and now.time().replace(tzinfo=None) >= close_cutoff_time(d):
        return d
    # Otherwise the latest completed session is the most recent prior trading day.
    d -= timedelta(days=1)
    while not _is_session(d):
        d -= timedelta(days=1)
    return d


# -----------------------------------------------------------------------------
# Shared market-data source helpers — TASK_115.
# Same source queries used by /api/rr-bar (api/routers/marketbar.py) and now
# /api/macro-areas, factored here so neither router hand-copies the SQL.
# -----------------------------------------------------------------------------

def load_quote_ohlc(session, as_of_date: Optional[date] = None) -> dict:
    """tos_symbol -> {open, high, low, last, pct_change} from drv_quote.

    as_of_date=None (marketbar/rr-bar usage): latest date in drv_quote.
    as_of_date=<D> (macro-areas usage): that specific anchor date, so OHLC
    stays consistent with the last/pct_change already resolved at that date.
    """
    if as_of_date is None:
        rows = session.execute(text(
            "SELECT tos_symbol, open_price, high_price, low_price, "
            "last_price, pct_change FROM drv_quote "
            "WHERE as_of_date = (SELECT MAX(as_of_date) FROM drv_quote)"
        )).mappings().all()
    else:
        rows = session.execute(text(
            "SELECT tos_symbol, open_price, high_price, low_price, "
            "last_price, pct_change FROM drv_quote WHERE as_of_date = :d"
        ), {"d": as_of_date}).mappings().all()
    out: dict = {}
    for r in rows:
        out[r["tos_symbol"]] = {
            "open":  float(r["open_price"])  if r["open_price"]  is not None else None,
            "high":  float(r["high_price"])  if r["high_price"]  is not None else None,
            "low":   float(r["low_price"])   if r["low_price"]   is not None else None,
            "last":  float(r["last_price"])  if r["last_price"]  is not None else None,
            "pct_change": float(r["pct_change"]) if r["pct_change"] is not None else None,
        }
    return out


def rr_pos(last_price, lrr, trr) -> Optional[float]:
    """Position within a Hedgeye risk range, clamped to [0, 1].

    0 = at the low risk range (lrr), 1 = at the top risk range (trr).
    Shared implementation (TASK_133) for the three duplicate copies of this
    formula: api/routers/macro_areas.py, web/actionable.js (:4288), and
    web/market_bar.js::rangeBar. The two JS call sites can't literally import
    this Python function (different language/runtime) so they keep their own
    copies of the same formula; this is the single Python-side source of
    truth used by macro_areas.py and etl/derive_risk_dial.py.

    Defensive scale guard (TASK_133 finding): TNX:CGI's drv_quote last_price
    is inconsistently scaled day to day -- most days it matches drv_rr's lrr/
    trr (a x10 index-level convention, e.g. last=46.2 vs lrr/trr~45.9/47.1),
    but on days sourced from the 'Y' feed it lands in plain percent (e.g.
    4.62), an order of magnitude off. Rather than silently return a garbage
    clamped 0 or 1 (falsely reading "at the edge of the range"), detect an
    order-of-magnitude mismatch against the range midpoint and rescale.
    """
    if last_price is None or lrr is None or trr is None:
        return None
    last_price, lrr, trr = float(last_price), float(lrr), float(trr)
    if trr == lrr:
        return None
    mid = (lrr + trr) / 2.0
    if mid != 0 and last_price != 0:
        ratio = abs(last_price) / abs(mid)
        if ratio < 0.3:
            last_price *= 10
        elif ratio > 3:
            last_price /= 10
    pos = (last_price - lrr) / (trr - lrr)
    return max(0.0, min(1.0, pos))


def load_vol_thresholds(session) -> dict:
    """tos_symbol -> {low, high} from ref_vol_threshold (volatility regime bands).

    Same query as api/routers/marketbar.py's _load_vol_thresh / get_marketbar's
    inline vol_thresh dict — factored here so /api/macro-areas doesn't
    copy-paste it a third time."""
    return {
        r["tos_symbol"]: {"low": float(r["low"]), "high": float(r["high"])}
        for r in session.execute(text(
            "SELECT tos_symbol, low, high FROM ref_vol_threshold"
        )).mappings().all()
    }


def vol_zone(last, low, high):
    """Vol-regime zone for one gauge reading: 'investable' (<= low), 'chop'
    (<= high), 'elevated' (above high); None when the reading or band is
    missing. THE single zone definition -- /api/macro-areas rails, the area
    verdict derive (etl/derive_cross_asset_rules.py) and the dashboard tiles
    all call this so a tile can never say calm while the rail says chop."""
    if last is None or low is None or high is None:
        return None
    last, low, high = float(last), float(low), float(high)
    if last <= low:
        return "investable"
    if last <= high:
        return "chop"
    return "elevated"


def eod_feed_status(as_of_date) -> dict:
    """Check whether the EOD price feed (hist_tl) has rows for `as_of_date`.

    Returns {missing: bool, date: str, message: str|None}.
    Used by GET /api/eod-feed-status and consumed by actionable.js for the
    blocking red banner (Task 2 — missing-feed guardian)."""
    try:
        with session_scope() as s:
            row = s.execute(text(
                "SELECT 1 FROM hist_tl WHERE export_date = :d LIMIT 1"
            ), {"d": as_of_date}).first()
        missing = row is None
    except Exception:
        missing = False  # DB error — don't block the UI
    msg = None
    if missing:
        d_str = as_of_date.isoformat() if hasattr(as_of_date, 'isoformat') else str(as_of_date)
        msg = (f"EOD price feed (TOSL) missing for {d_str} — "
               f"recommendations may be unreliable.")
    return {
        "missing": missing,
        "date": as_of_date.isoformat() if hasattr(as_of_date, 'isoformat') else str(as_of_date),
        "message": msg,
    }


def anchor_date_and_status(now: Optional[datetime] = None) -> dict:
    """Resolve the loaded anchor (MAX(export_date) FROM hist_td) and whether it
    is behind the expected market close. Used by GET /api/anchor-status."""
    with session_scope() as s:
        row = s.execute(text("SELECT MAX(export_date) FROM hist_td")).first()
    anchor = row[0] if row and row[0] else None
    expected = expected_market_close_date(now)
    is_stale = False
    message = None
    if anchor is None:
        is_stale = True
        message = "No TOSD (hist_td) data loaded yet."
    elif anchor < expected:
        is_stale = True
        message = (f"Latest market session ({expected:%a %Y-%m-%d}) not loaded — "
                   f"showing {anchor:%a %Y-%m-%d}. Load that day's "
                   f"TOSD/TOSL/TOSW/Y files.")
    return {
        "anchor_date": anchor.isoformat() if anchor else None,
        "expected_close": expected.isoformat(),
        "is_stale": is_stale,
        "message": message,
    }


def set_freshness_headers(response, session, table_name: str) -> Optional[dict]:
    """TASK_142: stamp `X-Analytics-As-Of` / `X-Analytics-Stale` response
    headers from `ref_freshness_contract` for the table backing this
    endpoint's payload — the "show the age at the point of decision" part of
    the freshness contract. Headers (not the JSON body) so existing
    list-shaped responses (`/api/rules/scorecard`, `/api/actionable`, ...)
    stay byte-identical for callers that don't look. Returns the freshness
    dict (or None if the table has no active contract row) so callers can
    also fold it into the payload where that's cheap to do.

    `response` may be None (e.g. non-FastAPI callers) — headers are skipped,
    the freshness dict is still returned."""
    from etl.analytics_freshness import get_freshness
    try:
        fresh = get_freshness(session, table_name)
    except Exception:
        return None
    if fresh and response is not None:
        response.headers["X-Analytics-As-Of"] = fresh["as_of"] or ""
        response.headers["X-Analytics-Stale"] = "true" if fresh["stale"] else "false"
    return fresh


# -----------------------------------------------------------------------------
# Table discovery — SQL-driven (information_schema). Replaces hardcoded lists.
# Adding a CREATE TABLE in db/*.sql and re-running schema is enough — no Python
# changes needed for new tables to appear in the dropdowns.
# -----------------------------------------------------------------------------

# Tables hidden from the user-facing dropdowns even though they exist.
# Use sparingly — only for true ops/internal tables that shouldn't be edited.
HIDDEN_TABLES: set = set()


def _list_tables_like(patterns):
    """Query information_schema for public BASE TABLEs matching any pattern."""
    where = " OR ".join(f"table_name LIKE :p{i}" for i in range(len(patterns)))
    params = {f"p{i}": p for i, p in enumerate(patterns)}
    with session_scope() as s:
        rows = s.execute(text(
            "SELECT table_name FROM information_schema.tables "
            "WHERE table_schema = 'public' AND table_type = 'BASE TABLE' "
            f"AND ({where}) ORDER BY table_name"
        ), params).all()
    return [r[0] for r in rows if r[0] not in HIDDEN_TABLES]


def _list_views_like(patterns):
    """Same as _list_tables_like but for VIEWs (v_* are views)."""
    where = " OR ".join(f"table_name LIKE :p{i}" for i in range(len(patterns)))
    params = {f"p{i}": p for i, p in enumerate(patterns)}
    with session_scope() as s:
        rows = s.execute(text(
            "SELECT table_name FROM information_schema.tables "
            "WHERE table_schema = 'public' AND table_type = 'VIEW' "
            f"AND ({where}) ORDER BY table_name"
        ), params).all()
    return [r[0] for r in rows if r[0] not in HIDDEN_TABLES]


def discover_ref_tables():
    """All ref_* tables currently in the public schema."""
    return _list_tables_like(["ref_%"])


def discover_data_tables():
    """All hist_/drv_/meta_/cache_ tables and v_* views — browsable in /explore."""
    base = _list_tables_like(["hist_%", "drv_%", "meta_%", "cache_%"])
    views = _list_views_like(["v_%"])
    return sorted(set(base + views))


# -----------------------------------------------------------------------------
# Data-filter registry (driven by ref_data_filter_logic table)
# -----------------------------------------------------------------------------

# Filter type constants — keep in sync with db/baseline.sql CHECK.
FILTER_EXACT_MATCH         = "EXACT_MATCH"
FILTER_LATEST_BEFORE       = "LATEST_BEFORE"
FILTER_LATEST_ON_OR_BEFORE = "LATEST_ON_OR_BEFORE"
FILTER_WINDOW_30_DAYS      = "WINDOW_30_DAYS"
FILTER_WINDOW_14_DAYS      = "WINDOW_14_DAYS"
FILTER_NO_FILTER           = "NO_FILTER"


def _lookup_filter_rule(session, table_name: str) -> Optional[dict]:
    """Return the ref_data_filter_logic row for this table (or None)."""
    row = session.execute(text("""
        SELECT table_name, filter_type, date_column, window_days, description
        FROM ref_data_filter_logic
        WHERE table_name = :t
    """), {"t": table_name}).mappings().first()
    return dict(row) if row else None


def _apply_filter_rule(session, table, table_name: str, rule: dict, d):
    """Translate a ref_data_filter_logic row into (where_clause, params, description).

    `table` is the SQLAlchemy Table reflection (used only to detect timestamp
    columns that need ::date casting). `d` is the resolved as-of date.
    """
    if not rule:
        # Unknown table — show everything, but no description
        return "", {}, None

    ft = rule["filter_type"]
    date_col = rule["date_column"]
    win = rule["window_days"]

    # NO_FILTER: nothing to do
    if ft == FILTER_NO_FILTER or not date_col:
        return "", {}, "all rows (no date filter applied)"

    # Cast timestamp columns to date for sane comparisons
    is_ts = str(table.columns[date_col].type).startswith("TIMESTAMP")
    date_cast = f"{date_col}::date" if is_ts else date_col

    if ft == FILTER_EXACT_MATCH:
        return (
            f"WHERE {date_cast} = :d",
            {"d": d},
            f"{date_col} = {d.isoformat()} (exact match for as-of date)",
        )

    if ft == FILTER_LATEST_BEFORE:
        max_d = session.execute(
            text(f"SELECT MAX({date_cast}) FROM {table_name} WHERE {date_cast} < :d"),
            {"d": d},
        ).scalar()
        if max_d:
            return (
                f"WHERE {date_cast} = :max_d",
                {"max_d": max_d},
                f"latest {date_col} < {d.isoformat()} (resolved to {max_d.isoformat()})",
            )
        return ("WHERE 1=0", {}, f"no {date_col} < {d.isoformat()} found - empty result")

    if ft == FILTER_LATEST_ON_OR_BEFORE:
        # Special case: for hist_etfchg/hist_iichg, get the absolute latest date in the table
        if table_name in ("hist_etfchg", "hist_iichg"):
            max_d = session.execute(
                text(f"SELECT MAX({date_cast}) FROM {table_name}"),
            ).scalar()
        else:
            max_d = session.execute(
                text(f"SELECT MAX({date_cast}) FROM {table_name} WHERE {date_cast} <= :d"),
                {"d": d},
            ).scalar()
        if max_d:
            return (
                f"WHERE {date_cast} = :max_d",
                {"max_d": max_d},
                f"latest {date_col} = {max_d.isoformat()}",
            )
        return ("WHERE 1=0", {}, f"no data found in {table_name}")

    if ft in (FILTER_WINDOW_30_DAYS, FILTER_WINDOW_14_DAYS):
        from datetime import timedelta as _td
        days = win or (30 if ft == FILTER_WINDOW_30_DAYS else 14)
        d_minus = d - _td(days=days)
        return (
            f"WHERE {date_cast} >= :d_minus AND {date_cast} <= :d",
            {"d": d, "d_minus": d_minus},
            f"{date_col} between {d_minus.isoformat()} and {d.isoformat()} ({days}-day window)",
        )

    # Unknown filter_type — defensive: show everything
    # (fallthrough to the caller's own default; nothing else in this block)


# -----------------------------------------------------------------------------
# Quad monthly-weighted stance (TASK_143) — shared by
# GET /api/quad/band-factors (api/routers/health.py, the Quad Rotation tiles'
# own bull/bear factor pills) and etl/derive_market_read.py's `quad_says`
# column + etl/derive_risk_dial.py's `exposed_bear_themes` gauge. Same
# algorithm as get_quad_band_factors's own monthly_score loop (ref_quad_
# periods' current-month quad1..4_pct weights x ref_quad_outlook's per-quad
# Bullish/Neutral/Bearish stance for the row), extracted here so "the quad"
# is computed in exactly one place and is never hard-coded per Addendum F.
# Deliberately NOT wired into get_quad_band_factors itself (that endpoint
# only ever needed 'Equity Sectors'/'Equity Style'; this covers every
# category in ref_quad_outlook, including Asset Class/Fixed Income, which
# Market Read's finer-grained themes — e.g. "Duration" needs Fixed Income/
# Long Bond distinct from "Cash/short FI"'s Fixed Income/Treasury Bills —
# require and the coarse drv_category_perf axis/category buckets cannot
# distinguish).
# -----------------------------------------------------------------------------

_QUAD_STANCE_MAP = {"Bullish": 1, "Neutral": 0, "Bearish": -1}


def quad_switch_period(session, d: date, ptype: str) -> dict:
    """Which month / quarter the Quad checks look at for data date d. Near the end of a period they switch to the next one
    (calendar days left <= quad_month_lead_days, 5 / quad_qtr_lead_days, 10). Stays on the current one, with next_missing,
    when the next period has no Quad entered. ptype: 'monthly' | 'quarterly'. The 60-day blend does not use this."""
    month = ptype == "monthly"
    lead = int(_get_ref_setting("quad_month_lead_days" if month else "quad_qtr_lead_days", "5" if month else "10"))
    size = 1 if month else 3
    first = (d.month - 1) // size * size + 1
    nxt = date(d.year + (first + size > 12), (first + size - 1) % 12 + 1, 1)
    year, num, missing = d.year, (d.month - 1) // size + 1, False
    if (nxt - d).days - 1 <= lead:
        n_year, n_num = nxt.year, (nxt.month - 1) // size + 1
        cols = "COALESCE(quad1_pct, quad2_pct, quad3_pct, quad4_pct) IS NOT NULL" if month else "quad IS NOT NULL"
        if session.execute(text(f"SELECT 1 FROM ref_quad_periods WHERE period_type=:t AND year=:y AND period_num=:n AND {cols}"),
                           {"t": ptype, "y": n_year, "n": n_num}).first():
            year, num = n_year, n_num
        else:
            missing = True
    return {"year": year, "num": num, "next_missing": missing}


def compute_quad_monthly_stance(session, as_of_date: date) -> dict:
    """Returns {(category, sub_category): 'BULLISH'|'BEARISH'|'NEUTRAL'} for
    every row in ref_quad_outlook, using the SAME monthly-weighted-quad
    algorithm as GET /api/quad/band-factors (ref_quad_periods' current-month
    quad1..4_pct distribution x each row's own quad1..4 Bullish/Neutral/
    Bearish stance). A row with no active monthly period, or whose weighted
    score nets to exactly 0, is 'NEUTRAL'. Never returns a hard-coded quad —
    every call re-reads ref_quad_periods for as_of_date's own month."""
    per = quad_switch_period(session, as_of_date, "monthly")
    mo = session.execute(text(
        "SELECT quad1_pct, quad2_pct, quad3_pct, quad4_pct FROM ref_quad_periods "
        "WHERE period_type='monthly' AND year=:y AND period_num=:m"
    ), {"y": per["year"], "m": per["num"]}).mappings().first()
    if not mo:
        return {}
    pcts = [float(mo[f"quad{i+1}_pct"] or 0) / 100.0 for i in range(4)]

    rows = session.execute(text(
        "SELECT category, sub_category, quad1, quad2, quad3, quad4 FROM ref_quad_outlook"
    )).mappings().all()

    out: dict = {}
    for r in rows:
        cols = [r["quad1"], r["quad2"], r["quad3"], r["quad4"]]
        score = sum(pcts[i] * _QUAD_STANCE_MAP.get((cols[i] or "").strip().capitalize(), 0)
                    for i in range(4))
        stance = "BULLISH" if score > 0 else "BEARISH" if score < 0 else "NEUTRAL"
        out[(r["category"], r["sub_category"])] = stance
    return out
    return "", {}, f"unknown filter_type {ft!r} - showing all rows"


def split_adjust(points: list) -> list:
    """Restate old closes after a stock split so a price line does not fall off a cliff.
    points = [(date, close, net_chng), ...] ascending, one symbol. Returns adjusted closes (same order).
    A split day is one where the previous close is a whole-number multiple (or fraction, for a reverse split) of the
    previous close implied by that day's own reported change (close - net_chng). Earlier closes are divided by that ratio."""
    n = len(points)
    ratio = [1.0] * n   # ratio[i] = split ratio between day i-1 and day i
    for i in range(1, n):
        net = points[i][2]
        if net is None:
            continue
        implied_prev = float(points[i][1]) - float(net)
        prev = float(points[i - 1][1])
        if implied_prev <= 0 or prev <= 0:
            continue
        f = prev / implied_prev
        if abs(f - 1.0) <= 0.4:
            continue
        k = round(f) if f > 1 else round(1.0 / f)
        if k < 2:
            continue
        target = float(k) if f > 1 else 1.0 / k
        if abs(f - target) / target <= 0.05:
            ratio[i] = target
    adj, cum = [0.0] * n, 1.0
    for j in range(n - 1, -1, -1):
        adj[j] = float(points[j][1]) / cum
        cum *= ratio[j]
    return adj
