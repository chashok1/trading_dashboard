"""
Macro read card endpoint — TASK_78.

GET /api/macro-areas?date=D
  Returns per-area stance roll-up from drv_rr, drv_technicals, drv_quote,
  plus a ranked sectors row and a one-line top-down posture sentence.

All computation is done server-side (keeps stance logic co-located with the
MACRO-column logic, not duplicated in JS).
"""
from __future__ import annotations

import json
import math
import statistics
from datetime import timedelta
from typing import Optional

from fastapi import APIRouter, Query
from sqlalchemy import text

from api._helpers import (
    _resolve_date, _get_ref_setting, load_quote_ohlc, load_vol_thresholds, periodic_cap, rr_pos, vol_zone,
)
from etl.db import session_scope
from etl.derive_macro import _classify_style

router = APIRouter(tags=["macro_areas"])

# GICS 11 standard sector names — canonical display form.
# Comparison is done lower-case so "Health Care" / "Health care" both match.
_GICS_11_LOWER = {
    "communication services",
    "consumer discretionary",
    "consumer staples",
    "energy",
    "financials",
    "health care",
    "healthcare",   # alias for "health care"
    "industrials",
    "information technology",
    "materials",
    "real estate",
    "utilities",
}

# Display-form map (lower -> display)
_GICS_DISPLAY = {
    "communication services": "Communication Services",
    "consumer discretionary": "Consumer Discretionary",
    "consumer staples": "Consumer Staples",
    "energy": "Energy",
    "financials": "Financials",
    "health care": "Health Care",
    "healthcare": "Health Care",
    "industrials": "Industrials",
    "information technology": "Information Technology",
    "materials": "Materials",
    "real estate": "Real Estate",
    "utilities": "Utilities",
}

# SPDR sector ETF proxy per GICS-11 sector — a single-symbol read (price,
# %chg, Trade/Trend direction, Risk Range position) shown alongside the
# breadth score, which averages across every symbol tagged with that sector.
_SECTOR_ETF = {
    "Communication Services": "XLC",
    "Consumer Discretionary": "XLY",
    "Consumer Staples":       "XLP",
    "Energy":                 "XLE",
    "Financials":              "XLF",
    "Health Care":             "XLV",
    "Industrials":             "XLI",
    "Information Technology": "XLK",
    "Materials":               "XLB",
    "Real Estate":             "XLRE",
    "Utilities":               "XLU",
    # 2026-08-10 -- NOT a GICS-11 sector -- country/region ETFs (EWZ, FXI,
    # INDY, etc.) that Yahoo Finance mistags equity_sector='Financials'
    # (fund-issuer classification quirk, not what the fund holds -- see
    # db/seeds_country_etf_sector.sql). Added here only so
    # etl/derive_category_perf.py::_canon_sector accepts it (_GICS_SET =
    # set(_SECTOR_ETF.keys())) -- this dict is the shared source of truth
    # both that file and this one's own breadth panel (below) import from.
    # No benchmark ETF: VEU/ACWX/VXUS/EFA (broad ex-US equity proxies) all
    # have zero drv_quote history in this system. Does NOT create a new row
    # in this file's OWN Actionable breadth panel below -- that logic gates
    # on the separate, fixed _GICS_11_LOWER set, so a "country etf" sector
    # symbol is skipped there exactly like any other non-GICS-11 sector
    # already was. User: "why can't name them as 'Country ETF'?"
    "Country ETF":             None,
}

# Canonical ordering for areas — each of these is now its own side-panel
# section (broken out one row per member); frontend routes each area_key to
# its own container based on this same set of keys.
# 2026-08-27 -- 'sector_etfs' added: the 11 GICS sector SPDR ETFs (XLF/XLK/
# etc.) as their own full rail panel, same railAreaRow rendering as every
# other area here -- distinct from the separate breadth-based "sectors" roll-
# up below (data.sectors, keyed off drv_technicals per-stock breadth, not
# this table) which now shows breadth stats + $ exposure instead of a single
# ETF-proxy sub-row. User: "add a SECTORS panel in the middle with
# corresponding ETFs (starts with X) similar to other panels."
# 2026-09-23 -- 'cannabis' added, right after 'country_etfs' (same column in
# the rail, index.html) -- MSOS/TOKE, the 2 cannabis-tagged ETFs (the rest of
# that universe is individual equities). Members: db/seeds_macro_area.sql.
# 2026-09-23 follow-up -- 'commodities_credit' retired, split into 3 by
# commodity type: 'commodities_energy' (WTI/Brent/Nat Gas),
# 'commodities_metals' (Gold/Silver/GLD/SLV/PPLT/PALL), 'commodities_ag'
# (Copper/URA/CORN/WEAT/SOYB/WOOD) -- user: "Commodities -> Is there way to
# separate them into multple panels by some grouping?" -> "yes".
_AREA_ORDER = [
    "volatility", "top9", "rates_duration", "credit",
    "commodities_energy", "commodities_metals", "commodities_ag", "commodities_industrial",
    "usd_currency", "country_etfs", "cannabis", "crypto", "sector_etfs", "remaining", "software",
]

# Canonical area display name, matching the side-rail section headers in
# actionable.html exactly (2026-07-04). Hardcoded here rather than derived
# from ref_macro_area.label: that column is reused per-member for two
# different things (the area's own name, repeated on most rows, vs. a
# genuine per-member override like '/GC' -> 'Gold' on a few) -- once enough
# members in an area carry a real override, neither "last row" nor "most
# common" reliably recovers the true area name from that column anymore.
_AREA_DISPLAY_NAME = {
    "volatility":          "Volatility",
    "top9":                "Major Markets",
    # 2026-09-23 -- "Rates & Duration" -> "USD, Rates, & Duration": Dollar
    # ($DXY) moved in here (rates_duration, sort_order=10) after a brief
    # stop in Major Markets. See db/seeds_macro_area.sql's own comment.
    "rates_duration":      "Rates & Duration",   # 2026-10-16: "USD, Rates, & Duration" -> "Rates & Duration" (user)
    "credit":              "Credit",
    "commodities_energy":  "Energy",
    "commodities_metals":  "Precious Metals",
    "commodities_ag":      "Ag",   # 2026-11-11: "Industrial & Ag" split in two (db/seeds_commodity_industrial.sql)
    "commodities_industrial": "Industrial",
    # 2026-09-23 -- "USD & Currency" -> "Currency": Dollar ($DXY) moved out
    # (first into Major Markets, then into Rates & Duration -- see above),
    # so the old name no longer fits. See db/seeds_macro_area.sql.
    "usd_currency":        "Currency",
    "country_etfs":        "Country ETFs",
    "cannabis":            "Cannabis & Crypto",   # 2026-10-16: was "Cannabis" (ETHA added)
    "crypto":              "Crypto",
    "sector_etfs":         "Sectors",
    "remaining":           "Tech",
    "software":            "Software",   # 2026-11-23, user-directed
}

# Symbols that are yield-curve members — skip rr_pos
_CURVE_SYMS = {"DGS2:FRED", "TNX:CGI", "TYX:CGI"}

# Symbols whose color convention flips vs. plain price direction (HY credit —
# rising spread = risk-off = red), mirroring web/market_bar.js's INVERTED
# set (keyed there by chip short-label 'HY'/'HYSPRD'; keyed here by
# tos_symbol so the frontend consolidation (TASK_116) can read it straight
# off each member instead of keeping its own list).
_INVERTED_SYMBOLS = {"HYG", "HYOAS"}


def _sign(x: Optional[float]) -> int:
    if x is None or not math.isfinite(x):
        return 0
    if x > 0:
        return 1
    if x < 0:
        return -1
    return 0


def _outlook_sig(outlook: Optional[str]) -> int:
    if not outlook:
        return 0
    ol = outlook.lower()
    if "bull" in ol:
        return 1
    if "bear" in ol:
        return -1
    return 0


def _stance_label(sig: int) -> str:
    if sig > 0:
        return "Long"
    if sig < 0:
        return "Short"
    return "Neutral"


def _safe_median(vals: list[float]) -> Optional[float]:
    clean = [v for v in vals if v is not None and math.isfinite(v)]
    if not clean:
        return None
    return statistics.median(clean)


def _build_top_down(areas: list[dict]) -> str:
    """Generate a one-line posture sentence from the area roll-up."""
    long_count = sum(1 for a in areas if a.get("stance") == "Long")
    short_count = sum(1 for a in areas if a.get("stance") == "Short")
    hot_count = sum(
        1 for a in areas
        if a.get("rr_pos") is not None and a["rr_pos"] >= 0.85
    )
    total = len([a for a in areas if a.get("stance") is not None])
    if total == 0:
        return "Insufficient data for posture read."

    if long_count >= 5 and hot_count >= 3:
        posture = (
            f"Risk-on bias ({long_count}/{total} areas Long) but broadly "
            f"stretched — {hot_count} area(s) above 85% of range. "
            "Harvest extended longs; raise cash."
        )
    elif long_count >= 4:
        posture = (
            f"Risk-on trend intact ({long_count}/{total} areas Long). "
            "Hold positions; watch for stretch signals."
        )
    elif short_count >= 4:
        posture = (
            f"Risk-off ({short_count}/{total} areas Short). "
            "Reduce exposure; favour defensive posture."
        )
    else:
        posture = (
            f"Mixed signals — {long_count} Long, {short_count} Short "
            f"of {total} areas. Selective exposure."
        )
    return posture


@router.get("/api/macro-areas")
def get_macro_areas(date: Optional[str] = Query(None)) -> dict:
    d = _resolve_date(date)

    hot_pct  = float(_get_ref_setting("macro_area_hot_pct",  "0.85"))
    cold_pct = float(_get_ref_setting("macro_area_cold_pct", "0.15"))

    with session_scope() as s:
        # Anchor: MAX(as_of_date) from drv_rr <= d
        anchor_row = s.execute(text(
            "SELECT MAX(as_of_date) FROM drv_rr WHERE as_of_date <= :d"
        ), {"d": d}).first()
        anchor = anchor_row[0] if anchor_row and anchor_row[0] else d
        # 2026-10-20, user-directed: on the LATEST day the periodic Hedgeye lists (Signal Strength, PS, ETF, CALL) show their newest
        # file even when it is newer than the last TOS close; an OLDER picked date goes back to that day (api/_helpers.py::periodic_cap).
        _snap_cap = periodic_cap(s, anchor)

        # Load ref_macro_area members
        members_rows = s.execute(text("""
            SELECT area_key, label, member_symbol, role, sort_order, pinned
            FROM ref_macro_area
            WHERE enabled = TRUE
            ORDER BY sort_order
        """)).mappings().all()

        # 2026-10-16 -- AI Bubble panel membership (ref_ai_layer): (group header, symbol, display name), in layer order.
        ai_layers = [(str(r[0]) + " " + r[1], r[2], r[3]) for r in s.execute(text(
            "SELECT layer_no, layer_name, symbol, display_name FROM ref_ai_layer WHERE enabled "
            "ORDER BY layer_no, sort_order, symbol")).all()]

        # 2026-10-16 -- "Other RR" panel: every symbol on the newest Hedgeye RR snapshot that is not a member of
        # any rail panel above. Rebuilt on every call from hist_rr + ref_macro_area, nothing hardcoded, so a
        # symbol Hedgeye adds/drops (or one later added to a proper panel) follows automatically.
        rr_other_syms = [r[0] for r in s.execute(text("""
            SELECT DISTINCT tos_symbol FROM hist_rr
            WHERE tos_symbol IS NOT NULL
              AND snapshot_date = (SELECT MAX(snapshot_date) FROM hist_rr WHERE snapshot_date <= :d)
              AND tos_symbol NOT IN (SELECT member_symbol FROM ref_macro_area WHERE enabled = TRUE)
            ORDER BY tos_symbol"""), {"d": anchor})]

        # Load drv_rr for anchor date
        rr_rows = s.execute(text("""
            SELECT tos_symbol, lrr, trr, mrr, outlook
            FROM drv_rr
            WHERE as_of_date = :d
        """), {"d": anchor}).mappings().all()
        rr_map = {r["tos_symbol"]: dict(r) for r in rr_rows}

        # 2026-09-30, user-directed: risk-range bar end dots (green = today's
        # LRR/TRR >= the previous reading, red = lower). Previous reading = the
        # most recent EARLIER drv_rr row per symbol (your loads can skip days).
        # 2026-12-15: one index lookup per symbol (was a 250k-row sort, 1.4 s).
        prev_rr_rows = s.execute(text("""
            SELECT x.tos_symbol, r.lrr, r.trr
            FROM (SELECT DISTINCT tos_symbol FROM drv_rr) x
            CROSS JOIN LATERAL (SELECT lrr, trr FROM drv_rr
                                WHERE tos_symbol = x.tos_symbol AND as_of_date < :d
                                ORDER BY as_of_date DESC LIMIT 1) r
        """), {"d": anchor}).mappings().all()
        prev_rr_map = {r["tos_symbol"]: dict(r) for r in prev_rr_rows}

        # Load drv_technicals for anchor date
        tech_rows = s.execute(text("""
            SELECT tos_symbol, a_trade_value, a_trend_value,
                   sector, asset_class, last_price
            FROM drv_technicals
            WHERE as_of_date = :d
        """), {"d": anchor}).mappings().all()
        tech_map = {r["tos_symbol"]: dict(r) for r in tech_rows}

        # Load drv_quote for last_price
        # net_chng (2026-09-24) -- feeds the rail's "$" dollar-change radio
        # mode (web/macro_areas.js) alongside the existing pct_change.
        q_rows = s.execute(text("""
            SELECT tos_symbol, last_price, pct_change, net_chng
            FROM drv_quote
            WHERE as_of_date = :d
        """), {"d": anchor}).mappings().all()
        q_map = {r["tos_symbol"]: dict(r) for r in q_rows}

        # 2026-10-15 -- MTD/QTD/YTD base closes (ref_perf_base, refreshed monthly
        # from Yahoo by etl/fetch_perf_base.py) for the Major Markets + Sectors
        # rail columns.
        perf_base = {r["tos_symbol"]: r for r in s.execute(text(
            "SELECT tos_symbol, month_base_close, quarter_base_close, year_base_close "
            "FROM ref_perf_base")).mappings().all()}

        def _period_pcts(sym, last):
            b = perf_base.get(sym)
            if not b or last is None:
                return {}
            out = {}
            for k in ("month", "quarter", "year"):
                bc = _maybe_float(b[k + "_base_close"])
                out[{"month": "mtd_pct", "quarter": "qtd_pct", "year": "ytd_pct"}[k]] = (
                    round((last / bc - 1.0) * 100.0, 2) if bc else None)
            return out

        # 2026-10-19, user-directed -- trailing 1-week / 3-week / 3-month returns for EVERY member of every panel (rails, AI Bubble, Accounts, ...) (the Day / 1WK / 1M / 3M
        # columns on all macro rails). Base = the stored EOD close (hist_td, max sequence per day) on or before anchor - 7 days /
        # - 21 days / - 3 months; current = the live quote the Day pill already uses. Missing history -> None (pill shows a dash).
        from dateutil.relativedelta import relativedelta
        _tr_lo = anchor - relativedelta(months=3) - timedelta(days=10)
        _tr_raw: dict = {}
        _tr_hist: dict = {}   # symbol -> [(export_date, close)] ascending
        for r in s.execute(text("""
            SELECT DISTINCT ON (tos_symbol, export_date) tos_symbol, export_date, last_price, net_chng
              FROM hist_td
             WHERE export_date BETWEEN :lo AND :d AND last_price IS NOT NULL
               AND tos_symbol IN (SELECT tos_symbol FROM drv_quote WHERE as_of_date = :d)
             ORDER BY tos_symbol, export_date, sequence DESC"""),
                {"lo": _tr_lo, "d": anchor}).all():
            _tr_raw.setdefault(r[0], []).append((r[1], float(r[2]), r[3]))
        from api._helpers import split_adjust as _split_adjust
        for _sym, _pts in _tr_raw.items():   # restate pre-split closes so 1wk/3wk/3m returns don't show a fake crash
            _tr_hist[_sym] = [(p[0], av) for p, av in zip(_pts, _split_adjust(_pts))]
        _tr_targets = {"w1_pct": anchor - timedelta(days=7),
                       "w3_pct": anchor - timedelta(days=21),
                       "m3_pct": anchor - relativedelta(months=3)}

        def _trail_pcts(sym, last):
            hist = _tr_hist.get(sym)
            last_f = _maybe_float(last)
            if not hist or last_f is None:
                return {}
            scale = (lambda v: v / 10.0 if v >= 15 else v) if sym in ("DGS2:FRED", "TNX:CGI", "TYX:CGI") else (lambda v: v)   # yields are x10 on some days
            out = {}
            for key, tgt in _tr_targets.items():
                base = None
                for dte, px in hist:                       # ascending: keep the latest close on/before the target
                    if dte <= tgt and dte < anchor:
                        base = px
                    else:
                        break
                out[key] = round((scale(last_f) / scale(base) - 1.0) * 100.0, 2) if base else None
            return out

        # 2026-08-31 -- final_action (post-suppression, NOT consolidated_action
        # -- see the MSFT investigation this session: consolidated_action is
        # the raw pre-suppression source label and can show a stale/wrong
        # call like ADD on an already-overweight position) for the hover
        # tooltip's action line. Most rail symbols (VIX, /GC, currencies,
        # indices) have no drv_actionable row at all -- left as a graceful
        # gap in the tooltip, not a placeholder dash.
        act_rows = s.execute(text("""
            SELECT tos_symbol, final_action, final_code FROM drv_actionable WHERE as_of_date = :d
        """), {"d": anchor}).mappings().all()
        act_map = {r["tos_symbol"]: r["final_action"] for r in act_rows}
        act_code_map = {r["tos_symbol"]: r["final_code"] for r in act_rows}   # SA / BM / BMN / HOLD ... (what the rail Act tag shows)

        # OHLC (candle) at the same anchor date, and vol thresholds — shared
        # helpers, same source query /api/rr-bar uses (api/_helpers.py
        # ::load_quote_ohlc / load_vol_thresholds), factored out so this
        # router doesn't copy-paste the SQL a third time.
        ohlc_map = load_quote_ohlc(s, anchor)
        vt_map = load_vol_thresholds(s)

        # Load drv_macro_score (Quad-calendar-derived monthly_score + the
        # detail JSONB behind the 6-caret window/quarter breakdown) — same
        # source as rrTape's tile glyph (api/routers/marketbar.py::_RR_SQL).
        ms_rows = s.execute(text("""
            SELECT tos_symbol, monthly_score, detail
            FROM drv_macro_score
            WHERE as_of_date = (SELECT MAX(as_of_date) FROM drv_macro_score)
        """)).mappings().all()
        ms_map = {
            r["tos_symbol"]: {
                "monthly_score": r["monthly_score"],
                "macro6": _macro6_from_detail(r["monthly_score"], r["detail"]),
            }
            for r in ms_rows
        }

        # Fund/instrument description, for the symbol-link hover title
        # (web/macro_areas.js::symLink) when a rail member has no friendly
        # ref_macro_area.label override — e.g. HYG's own label is just its
        # area's name ("Credit"), so the row falls back to the raw ticker;
        # ref_sector.description gives "Tracks an index of U.S.
        # dollar-denominated high-yield corporate bonds." instead of
        # nothing. User: "Why HYG is not saying High yield credit?"
        desc_rows = s.execute(text("""
            SELECT ticker, description, sub_asset_class FROM ref_sector
        """)).mappings().all()
        desc_map = {r["ticker"]: (r["description"] or r["sub_asset_class"]) for r in desc_rows}

        # Category Drivers (Sector/Asset Class/Style membership breakdown),
        # for the rail carets' hover popover -- same content, same rules,
        # as the Actionable grid's MACRO-cell popover (api/routers/dash.py::
        # _resolve_memberships), reused here rather than duplicated: same
        # _classify_style() import, same Fixed Income -> sub_asset_class
        # redirect (2026-08-27 HYG/XLF fix), same ref_rrt bridge for
        # symbols ref_sector can't reach directly (2026-08-27 TNX/TYX fix)
        # -- minus drv_actionable, which most rail symbols (VIX, /GC, ...)
        # don't have a row in at all. User: "display the same popover that
        # is just fixed on dashboard screen carets popover."
        fund_rows = s.execute(text("""
            SELECT tos_symbol, sector, asset_class, sub_asset_class,
                   beta, pe_ratio, div_yield, rsi, market_cap_str
            FROM drv_ma WHERE as_of_date = (SELECT MAX(as_of_date) FROM drv_ma)
        """)).mappings().all()
        fund_map = {r["tos_symbol"]: r for r in fund_rows}
        bridge_rows = s.execute(text("""
            SELECT DISTINCT ON (rrt.tos_ticker)
                   rrt.tos_ticker, rs.asset_class, rs.sub_asset_class
            FROM ref_rrt rrt
            JOIN ref_sector rs ON rs.ticker = rrt.y_ticker
            WHERE rrt.tos_ticker IS NOT NULL
            ORDER BY rrt.tos_ticker, rrt.preferred_display DESC NULLS LAST, rrt.y_ticker
        """)).fetchall()
        bridge_map = {b.tos_ticker: b for b in bridge_rows}
        quad_rows = s.execute(text("""
            SELECT category, sub_category, quad1, quad2, quad3, quad4
            FROM ref_quad_outlook
        """)).mappings().all()
        quad_lookup = {
            (r["category"], (r["sub_category"] or "").lower()):
                (r["quad1"], r["quad2"], r["quad3"], r["quad4"])
            for r in quad_rows
        }

        # WoW: quote 5 trading days ago (best effort)
        # Use the 5th-most-recent as_of_date in drv_quote before anchor
        wow_row = s.execute(text("""
            SELECT as_of_date FROM drv_quote
            WHERE as_of_date < :d
            GROUP BY as_of_date
            ORDER BY as_of_date DESC
            LIMIT 1 OFFSET 4
        """), {"d": anchor}).first()
        wow_date = wow_row[0] if wow_row else None
        wow_map: dict = {}
        if wow_date:
            wq = s.execute(text("""
                SELECT tos_symbol, last_price
                FROM drv_quote
                WHERE as_of_date = :d
            """), {"d": wow_date}).mappings().all()
            wow_map = {r["tos_symbol"]: r["last_price"] for r in wq}
            # Restate a week-ago price that predates a stock split (MTUM 4:1, ITA 3:1 on 2026-11-05) using the split-adjusted
            # history built above, so week-over-week % isn't a fake -70% crash.
            for _sym, _pts in _tr_raw.items():
                _adj = _tr_hist.get(_sym) or []
                for (_rd, _rv, _nc), (_ad, _av) in zip(_pts, _adj):
                    if _rd == wow_date and _sym in wow_map and wow_map[_sym] is not None and _rv:
                        wow_map[_sym] = float(wow_map[_sym]) * (_av / _rv)
                        break

        # Sectors roll-up from drv_technicals
        sector_rows = s.execute(text("""
            SELECT tos_symbol, sector,
                   last_price, a_trade_value, a_trend_value
            FROM drv_technicals
            WHERE as_of_date = :d
              AND sector IS NOT NULL
        """), {"d": anchor}).mappings().all()

        # 2026-09-30 -- the same sector rows ~5 market days ago, so the
        # Sectors panel can show whether each sector's Trade-line breadth is
        # RISING (the Rotate-in rule). Nearest loaded date on/before
        # anchor-7 days, at most 4 days older (your loads can skip days).
        prev_sector_rows = []
        try:
            prev_d = s.execute(text(
                "SELECT MAX(as_of_date) FROM drv_technicals "
                "WHERE as_of_date <= :d AND as_of_date >= :lo"
            ), {"d": anchor - timedelta(days=7), "lo": anchor - timedelta(days=11)}).scalar()
            if prev_d:
                prev_sector_rows = s.execute(text("""
                    SELECT tos_symbol, sector, last_price, a_trade_value, a_trend_value
                    FROM drv_technicals
                    WHERE as_of_date = :d AND sector IS NOT NULL
                """), {"d": prev_d}).mappings().all()
        except Exception:
            prev_sector_rows = []

        # 2026-09-24 -- current holdings per ACCOUNT (ref_accounts.short_name
        # -- e.g. F-A, F-M, HSA, IRA -- not just per broker), for the new
        # "Accounts" area built below (outside this session block, so
        # computed here while `s` is still open). Same grouping/query
        # pattern as etl/generate_account_watchlist_files.py::
        # _held_symbols_for_group (a short_name can span >1 account_number
        # of the SAME source, e.g. HSA's "HSA" + "HSA_Brokerage" rows --
        # union across them, not one row per raw account), plus excluding
        # digit-containing symbols (option contracts like NON40O26D) --
        # user: "No need to display those." 2026-09-24 follow-up -- grouped
        # by account (not flattened) specifically so the frontend can show a
        # separator before each account's block -- user: "display a
        # separator row as a header for account symbols start".
        holdings_by_group: dict[str, list[str]] = {}
        holdings_mv: dict[tuple, float] = {}   # (short_name, sym) -> market value, for the Accounts cards
        holdings_qty: dict[tuple, float] = {}  # (short_name, sym) -> shares held, for the header's after-hours move
        account_groups: dict[str, list[str]] = {}   # 2026-10-16: short_name -> account numbers, so the page can filter the Accounts rail
        try:
            acct_rows = s.execute(text("""
                SELECT short_name, source, account_number FROM ref_accounts
                WHERE is_active = TRUE AND short_name IS NOT NULL AND short_name <> ''
                ORDER BY short_name
            """)).fetchall()
            groups: dict[str, dict[str, list]] = {}
            for short_name, source, account_number in acct_rows:
                groups.setdefault(short_name, {}).setdefault(source, []).append(account_number)
                account_groups.setdefault(short_name, []).append(str(account_number))

            for short_name, by_source in groups.items():
                syms: set[str] = set()
                mv_sum: dict[str, float] = {}
                qty_sum: dict[str, float] = {}
                f_accts = by_source.get("F")
                if f_accts:
                    latest_f = s.execute(text(
                        "SELECT MAX(snapshot_date) FROM hist_f "
                        "WHERE account_number = ANY(:a) AND snapshot_date <= :d"
                    ), {"a": f_accts, "d": anchor}).scalar()
                    if latest_f:
                        rows = s.execute(text("""
                            SELECT COALESCE(NULLIF(tos_symbol, ''), symbol) AS sym, SUM(current_value) AS mv, SUM(qty) AS qty
                            FROM hist_f
                            WHERE account_number = ANY(:a) AND snapshot_date = :d
                              AND NOT is_cash(COALESCE(NULLIF(tos_symbol, ''), symbol), type, description)
                            GROUP BY 1
                        """), {"a": f_accts, "d": latest_f}).fetchall()
                        syms |= {r[0] for r in rows if r[0]}
                        for r in rows:
                            if r[0] and r[1] is not None:
                                mv_sum[r[0]] = mv_sum.get(r[0], 0.0) + float(r[1])
                            if r[0] and r[2] is not None:
                                qty_sum[r[0]] = qty_sum.get(r[0], 0.0) + float(r[2])

                cs_accts = by_source.get("CS")
                if cs_accts:
                    latest_cs = s.execute(text(
                        "SELECT MAX(snapshot_date) FROM hist_cs "
                        "WHERE account = ANY(:a) AND snapshot_date <= :d"
                    ), {"a": cs_accts, "d": anchor}).scalar()
                    if latest_cs:
                        rows = s.execute(text("""
                            SELECT COALESCE(NULLIF(tos_symbol, ''), symbol) AS sym, SUM(market_value) AS mv, SUM(qty) AS qty
                            FROM hist_cs
                            WHERE account = ANY(:a) AND snapshot_date = :d
                              AND NOT is_cash(COALESCE(NULLIF(tos_symbol, ''), symbol), security_type, description)
                            GROUP BY 1
                        """), {"a": cs_accts, "d": latest_cs}).fetchall()
                        syms |= {r[0] for r in rows if r[0]}
                        for r in rows:
                            if r[0] and r[1] is not None:
                                mv_sum[r[0]] = mv_sum.get(r[0], 0.0) + float(r[1])
                            if r[0] and r[2] is not None:
                                qty_sum[r[0]] = qty_sum.get(r[0], 0.0) + float(r[2])

                clean = sorted(sym for sym in syms if sym and not any(c.isdigit() for c in sym))
                if clean:
                    holdings_by_group[short_name] = clean
                    for sym in clean:
                        if sym in mv_sum:
                            holdings_mv[(short_name, sym)] = mv_sum[sym]
                        if sym in qty_sum:
                            holdings_qty[(short_name, sym)] = qty_sum[sym]
        except Exception:
            holdings_by_group = {}
            holdings_mv = {}
            holdings_qty = {}

        # 2026-09-30, user-directed: Accounts/Signal Strength panels each get
        # a toggle to show the OTHER panel's presentation. The Signal Strength
        # list needs rail-row data (candle/Td/Tn/range bar/%chg) per stock, so
        # it is built here as one more area, one group per SSS sector (reuses
        # the account_group separator mechanism). Ranked -> bench -> km order,
        # same as /api/market-read/sectors.
        sss_by_sector: dict[str, list[str]] = {}
        try:
            from etl.derive_sss_breadth import build_sss_symbol_areas, resolve_sss_sector, _parse_rank
            snap = s.execute(text(
                "SELECT MAX(snapshot_date) FROM hist_sss WHERE snapshot_date <= :d"
            ), {"d": _snap_cap}).scalar()
            if snap:
                kind_order = {"ranked": 0, "bench": 1, "km": 2, None: 3}
                raw = s.execute(text(
                    "SELECT symbol, tos_symbol, sector, anlst_best_idea_rank "
                    "FROM hist_sss WHERE snapshot_date = :snap"
                ), {"snap": snap}).mappings().all()
                tmp: dict[str, list] = {}
                _areas = build_sss_symbol_areas(s)
                for r in raw:
                    sym = r["tos_symbol"] or r["symbol"]
                    if not sym:
                        continue
                    kind, rank, _b = _parse_rank(r["anlst_best_idea_rank"])
                    sec = resolve_sss_sector(r["sector"], sym, _areas) or "Unclassified"
                    tmp.setdefault(sec, []).append(
                        (kind_order.get(kind, 3), rank if rank is not None else 999, sym))
                for sec in sorted(tmp):
                    seen: set[str] = set()
                    for _k, _r, sym in sorted(tmp[sec]):
                        if sym not in seen:
                            seen.add(sym)
                            sss_by_sector.setdefault(sec, []).append(sym)
        except Exception:
            sss_by_sector = {}

        # 2026-10-17, user-directed: PS & ETF Pro (two groups, one panel) and CALL as rail panels under Signal Strength.
        # Full lists (not Bullish-only): PS by rank, ETF Pro / CALL with Bullish first. Latest snapshot <= anchor.
        ps_etf_cfg: list[dict] = []
        call_cfg: list[dict] = []
        try:
            _orank = "CASE UPPER(COALESCE({c}, '')) WHEN 'BULLISH' THEN 0 WHEN 'NEUTRAL' THEN 1 WHEN 'BEARISH' THEN 2 ELSE 3 END"
            psnap = s.execute(text("SELECT MAX(snapshot_date) FROM hist_ps WHERE snapshot_date <= :d"), {"d": _snap_cap}).scalar()
            if psnap:
                seen_ps: set[str] = set()
                for r in s.execute(text(
                        "SELECT COALESCE(tos_symbol, ticker) AS sym FROM hist_ps WHERE snapshot_date = :s "
                        "ORDER BY rank ASC NULLS LAST, ticker"), {"s": psnap}).mappings().all():
                    if r["sym"] and r["sym"] not in seen_ps:
                        seen_ps.add(r["sym"])
                        ps_etf_cfg.append({"member_symbol": r["sym"], "role": "dual", "label": "PS & ETF", "account_group": "PS"})
            esnap = s.execute(text("SELECT MAX(snapshot_date) FROM hist_etf WHERE snapshot_date <= :d"), {"d": _snap_cap}).scalar()
            if esnap:
                seen_e: set[str] = set()
                for r in s.execute(text(
                        "SELECT COALESCE(tos_symbol, symbol) AS sym, outlook FROM hist_etf WHERE snapshot_date = :s "
                        "ORDER BY " + _orank.format(c="outlook") + ", symbol"), {"s": esnap}).mappings().all():
                    if r["sym"] and r["sym"] not in seen_e:
                        seen_e.add(r["sym"])
                        # 2026-11-13, user: ETF Pro is two groups -- Longs (Bullish) and Shorts (Bearish); anything not Bearish stays with the Longs.
                        grp = "ETF Pro Shorts" if str(r["outlook"] or "").upper() == "BEARISH" else "ETF Pro Longs"
                        ps_etf_cfg.append({"member_symbol": r["sym"], "role": "dual", "label": "PS & ETF", "account_group": grp})
            csnap = s.execute(text("SELECT MAX(snapshot_date) FROM hist_call WHERE snapshot_date <= :d"), {"d": _snap_cap}).scalar()
            if csnap:
                seen_c: set[str] = set()
                for r in s.execute(text(
                        "SELECT COALESCE(tos_symbol, symbol) AS sym FROM hist_call WHERE snapshot_date = :s "
                        "ORDER BY " + _orank.format(c="outlook") + ", symbol"), {"s": csnap}).mappings().all():
                    if r["sym"] and r["sym"] not in seen_c:
                        seen_c.add(r["sym"])
                        call_cfg.append({"member_symbol": r["sym"], "role": "dual", "label": "CALL", "account_group": "CALL"})
            # 2026-12-09, user: II (Hedgeye Investing Ideas) as sub sections of the CALL panel, Long then Short; a stock may sit in both CALL and II.
            isnap = s.execute(text("SELECT MAX(snapshot_date) FROM hist_ii WHERE snapshot_date <= :d"), {"d": _snap_cap}).scalar()
            if isnap:
                seen_i: set[tuple] = set()
                ii_rows = s.execute(text(
                    "SELECT COALESCE(tos_symbol, symbol) AS sym, outlook FROM hist_ii WHERE snapshot_date = :s "
                    "ORDER BY CASE UPPER(COALESCE(outlook, '')) WHEN 'LONG' THEN 0 ELSE 1 END, symbol"), {"s": isnap}).mappings().all()
                for r in ii_rows:
                    grp = "II Short" if str(r["outlook"] or "").upper() == "SHORT" else "II Long"
                    if r["sym"] and (grp, r["sym"]) not in seen_i:
                        seen_i.add((grp, r["sym"]))
                        call_cfg.append({"member_symbol": r["sym"], "role": "dual", "label": "CALL", "account_group": grp})
        except Exception:
            ps_etf_cfg, call_cfg = [], []

    # Total held per symbol across ALL accounts (the rails' Hld radio; the Accounts panel itself shows the per-account amount).
    held_total_map: dict[str, float] = {}
    for (_sn, _sym), _mv in holdings_mv.items():
        held_total_map[_sym] = held_total_map.get(_sym, 0.0) + (_mv or 0.0)
    held_acct_map: dict[str, list] = {}   # symbol -> [[account short name, market value], ...] largest first (hover breakdown)
    for (_sn, _sym), _mv in holdings_mv.items():
        held_acct_map.setdefault(_sym, []).append([_sn, round(float(_mv or 0.0), 2)])
    for _l in held_acct_map.values():
        _l.sort(key=lambda x: -x[1])

    # --- Build per-area results ---
    # Group members by area
    from collections import defaultdict
    area_members: dict[str, list] = defaultdict(list)
    for r in members_rows:
        area_members[r["area_key"]].append(dict(r))

    # 2026-09-24 -- factored out of the ref_macro_area loop below so the new
    # "Accounts" areas (live holdings, not a ref_macro_area row) can reuse
    # the exact same per-member computation -- closure captures every map
    # already built above (rr_map/tech_map/q_map/etc.), same as the loop did
    # inline before. members_cfg is a list of {member_symbol, role, label}
    # dicts either way, so this function doesn't need to know which source
    # it came from.
    def _build_area_result(area_key: str, label: str, members_cfg: list[dict]) -> dict:
        member_details: list[dict] = []
        sigs: list[int] = []
        rr_positions: list[float] = []
        trade_sigs: list[int] = []
        trend_sigs: list[int] = []

        for mc in members_cfg:
            sym = mc["member_symbol"]
            role = mc["role"]

            # last price: prefer drv_quote, fall back to drv_technicals
            last = None
            pct_chg = None
            net_chg = None
            if sym in q_map:
                last = _maybe_float(q_map[sym].get("last_price"))
                pct_chg = _maybe_float(q_map[sym].get("pct_change"))
                net_chg = _maybe_float(q_map[sym].get("net_chng"))
            if last is None and sym in tech_map:
                last = _maybe_float(tech_map[sym].get("last_price"))
            # A member that comes only from a source list (Signal Strength) and has no TOS price: the row is still listed and flagged
            # `no_tos` (no price, no range bar, no trend). The SSS file's own last_close / pct_delta are NOT used as a price: pct_delta is
            # the move since the signal date (not the day's change) and last_close is not a live price (it differs from TOS for the same
            # names), so showing them as today's price/% was wrong (2026-10-20).
            no_tos = bool(mc.get("source_only")) and last is None

            rr = rr_map.get(sym, {})
            tech = tech_map.get(sym, {})
            ohlc = ohlc_map.get(sym, {})
            inverted = sym in _INVERTED_SYMBOLS

            # Gauge (VIX): compute zone from ref_vol_threshold
            if role == "gauge":
                vt = vt_map.get(sym, {})
                zone = None
                if last is not None and vt:
                    zone = vol_zone(last, vt.get("low") or 0, vt.get("high") or 0)
                member_details.append({
                    **_trail_pcts(sym, last),
                    "symbol": sym,
                    "role": role,
                    "label": mc.get("label"),
                    "last": _maybe_float(last),
                    "pct_change": _maybe_float(pct_chg),
                    "net_chng": _maybe_float(net_chg),
                    "open": ohlc.get("open"),
                    "high": ohlc.get("high"),
                    "low": ohlc.get("low"),
                    "vol_low": vt.get("low"),
                    "vol_high": vt.get("high"),
                    "zone": zone,
                    "outlook": rr.get("outlook"),
                    # 2026-10-22: risk range for the volatility rows' range bar (same fields the other rows carry).
                    "rr_pos": _pct(rr_pos(last, _maybe_float(rr.get("lrr")), _maybe_float(rr.get("trr")))),
                    "lrr": _maybe_float(rr.get("lrr")),
                    "trr": _maybe_float(rr.get("trr")),
                    "prev_lrr": _prev_range_val(_maybe_float(rr.get("lrr")), prev_rr_map.get(sym, {}).get("lrr")),
                    "prev_trr": _prev_range_val(_maybe_float(rr.get("trr")), prev_rr_map.get(sym, {}).get("trr")),
                    "monthly_score": _maybe_float(ms_map.get(sym, {}).get("monthly_score")),
                    "macro6": ms_map.get(sym, {}).get("macro6"),
                    "desc": desc_map.get(sym),
                    "drivers": _category_drivers_for(sym, fund_map, bridge_map, quad_lookup),
                    "inverted": inverted,
                })
                continue

            # 2026-09-01 -- curve members (10Y/30Y Treasury) now go through
            # the SAME rr_pos() computation as everything else below,
            # instead of skipping it. The 2026-08-01 "nonsensical values"
            # revert predates rr_pos()'s own defensive scale guard (see its
            # docstring in api/_helpers.py) -- built specifically for
            # TNX:CGI's day-to-day scale inconsistency (x10 index-level
            # most days, plain percent on 'Y'-feed days) -- which already
            # handles exactly the case that broke the old inline attempt.
            # trade/trend stay None automatically below (that block is
            # gated on role=="dual", which curve members aren't -- they
            # have no drv_technicals Trade/Trend lines to show anyway).
            # User: "Display RR bar for 10year and 30year like others."
            curve_lrr_raw = curve_trr_raw = None
            if role == "curve":
                curve_lrr_raw = _maybe_float(rr.get("lrr"))
                curve_trr_raw = _maybe_float(rr.get("trr"))

            # RR position (all non-gauge) — shared TASK_133 helper
            lrr = _maybe_float(rr.get("lrr"))
            trr = _maybe_float(rr.get("trr"))
            rr_pos_val = rr_pos(last, lrr, trr)

            # Dual: technicals available
            trade_sig = None
            trend_sig = None
            trade_val = None
            trend_val = None
            if role == "dual" and tech:
                trade_val = _maybe_float(tech.get("a_trade_value"))
                trend_val = _maybe_float(tech.get("a_trend_value"))
                if last is not None and trade_val is not None:
                    trade_sig = _sign(last - trade_val)
                if last is not None and trend_val is not None:
                    trend_sig = _sign(last - trend_val)

            # Area signal contribution: prefer trade_sig, else outlook
            if role == "dual" and trade_sig is not None:
                sigs.append(trade_sig)
                trade_sigs.append(trade_sig)
                if trend_sig is not None:
                    trend_sigs.append(trend_sig)
            else:
                ol_sig = _outlook_sig(rr.get("outlook"))
                if ol_sig != 0:
                    sigs.append(ol_sig)

            if rr_pos_val is not None:
                rr_positions.append(rr_pos_val)

            wow_pct = _wow_pct(last, wow_map.get(sym))
            member_details.append({
                **_period_pcts(sym, last),
                **_trail_pcts(sym, last),
                "symbol": sym,
                "role": role,
                "label": mc.get("label"),
                "pinned": bool(mc.get("pinned")),
                "last": _maybe_float(last),
                "pct_change": _maybe_float(pct_chg),
                "net_chng": _maybe_float(net_chg),
                "open": ohlc.get("open"),
                "high": ohlc.get("high"),
                "low": ohlc.get("low"),
                "outlook": rr.get("outlook"),
                "rr_pos": _pct(rr_pos_val),
                "lrr": lrr,
                "trr": trr,
                "prev_lrr": _prev_range_val(lrr, prev_rr_map.get(sym, {}).get("lrr")),
                "prev_trr": _prev_range_val(trr, prev_rr_map.get(sym, {}).get("trr")),
                "trade": trade_sig,
                "trend": trend_sig,
                "trade_val": trade_val,
                "trend_val": trend_val,
                "action": act_map.get(sym),
                "action_code": act_code_map.get(sym),
                "held_total": held_total_map.get(sym),
                "held_accounts": held_acct_map.get(sym),
                "is_hot": rr_pos_val is not None and rr_pos_val >= hot_pct,
                "is_cold": rr_pos_val is not None and rr_pos_val <= cold_pct,
                "curve_lrr_pct": (curve_lrr_raw / 10.0) if curve_lrr_raw is not None else None,
                "curve_trr_pct": (curve_trr_raw / 10.0) if curve_trr_raw is not None else None,
                "wow_pct": wow_pct,
                "monthly_score": _maybe_float(ms_map.get(sym, {}).get("monthly_score")),
                "macro6": ms_map.get(sym, {}).get("macro6"),
                "desc": desc_map.get(sym),
                "drivers": _category_drivers_for(sym, fund_map, bridge_map, quad_lookup),
                "inverted": inverted,
                # 2026-09-24 -- passthrough only, None for every area except
                # "accounts" below. Lets the frontend insert a separator row
                # before each account's block of symbols -- user: "display a
                # separator row as a header for account symbols start".
                "account_group": mc.get("account_group"),
                "market_value": mc.get("market_value"),
                "qty": mc.get("qty"),
                # 2026-09-30 -- lets the Accounts panel's card view group
                # holdings by sector.
                "sector": tech.get("sector"),
                "no_tos": no_tos,
            })

        # Area roll-up
        n = len(sigs)
        area_sig_sum = sum(sigs)
        area_stance_raw = _sign(area_sig_sum)
        conviction = abs(area_sig_sum) / n if n else 0.0
        area_rr_pos = _safe_median(rr_positions)
        extremes_hot = [
            m["symbol"] for m in member_details
            if m.get("is_hot")
        ]
        extremes_cold = [
            m["symbol"] for m in member_details
            if m.get("is_cold")
        ]

        # Trade/Trend area-level (majority vote from dual members)
        area_trade = _sign(sum(trade_sigs)) if trade_sigs else None
        area_trend = _sign(sum(trend_sigs)) if trend_sigs else None

        return {
            "area_key": area_key,
            "label": label,
            "stance": _stance_label(area_stance_raw),
            "conviction": round(conviction, 2),
            "trade": area_trade,
            "trend": area_trend,
            "rr_pos": _pct(area_rr_pos),
            "extremes_hot": extremes_hot,
            "extremes_cold": extremes_cold,
            "hot_pct": hot_pct,
            "cold_pct": cold_pct,
            "members": member_details,
        }

    areas_out: list[dict] = []
    for area_key in _AREA_ORDER:
        if area_key not in area_members:
            continue
        areas_out.append(_build_area_result(
            area_key, _AREA_DISPLAY_NAME.get(area_key, area_key), area_members[area_key]))

    if ai_layers:
        # 2026-10-16, user-directed: the AI supply-chain layers as a rail panel -- one group header per layer, rows from live data.
        ai_cfg = [{"member_symbol": sym, "role": "dual", "label": disp or "AI Bubble", "account_group": grp}
                  for grp, sym, disp in ai_layers]
        areas_out.append(_build_area_result("ai_bubble", "AI Bubble", ai_cfg))

    if rr_other_syms:
        areas_out.append(_build_area_result("rr_other", "Other RR", [
            {"member_symbol": sym, "role": "dual", "label": "Other RR"} for sym in rr_other_syms]))

    # 2026-09-24, user-directed: "similar to macro rail panel add a new
    # panel for accounts below that -> display all stocks in all accounts."
    # Unlike every area above (ref_macro_area, a hand-curated, rarely-
    # changing membership list edited via /ref), these members are whatever
    # is ACTUALLY held right now (holdings_by_group, computed inside the
    # session block above) -- refreshes automatically as positions change,
    # no seed-file edit needed. role='dual' for every holding (real tradable
    # stocks, same as Tech & ETFs). Digit-containing symbols (option
    # contracts, e.g. NON40O26D) already excluded when holdings_by_group
    # was built -- user: "No need to display those."
    # 2026-09-24 follow-up -- one panel, one header ("I only need one header
    # bar 'Accounts'"), 5 CSS columns (frontend-only concern).
    # 2026-09-24 follow-up 2 -- "display a separator row as a header for
    # account symbols start": members_cfg is now built account-by-account
    # (short_name order) instead of one flattened/de-duped union, each
    # member tagged account_group=short_name -- a stock held in 2 accounts
    # now appears once per account (a real, distinct position each time),
    # and web/macro_areas.js inserts a separator row wherever account_group
    # changes.
    if holdings_by_group:
        members_cfg = [
            {"member_symbol": sym, "role": "dual", "label": "Accounts", "account_group": short_name,
             "market_value": holdings_mv.get((short_name, sym)),
             "qty": holdings_qty.get((short_name, sym))}
            for short_name in sorted(holdings_by_group)
            for sym in holdings_by_group[short_name]
        ]
        areas_out.append(_build_area_result("accounts", "Accounts", members_cfg))

    if sss_by_sector:
        sss_cfg = [
            {"member_symbol": sym, "role": "dual", "label": "Signal Strength", "account_group": sec,
             "source_only": True}
            for sec in sss_by_sector
            for sym in sss_by_sector[sec]
        ]
        areas_out.append(_build_area_result("sss_signal", "Signal Strength", sss_cfg))

    if ps_etf_cfg:
        areas_out.append(_build_area_result("ps_etf", "PS & ETF", ps_etf_cfg))
    if call_cfg:
        areas_out.append(_build_area_result("call_list", "CALL", call_cfg))

    # --- Sectors roll-up ---
    from collections import defaultdict as _dd
    sec_data: dict[str, list] = _dd(list)
    for row in sector_rows:
        sec_raw = row.get("sector")
        if not sec_raw:
            continue
        sec_lower = sec_raw.strip().lower()
        if sec_lower not in _GICS_11_LOWER:
            continue
        # Use canonical display form (merges "Health care" and "Health Care")
        sec_display = _GICS_DISPLAY.get(sec_lower, sec_raw.strip())
        last = _maybe_float(row.get("last_price"))
        tv = _maybe_float(row.get("a_trade_value"))
        trv = _maybe_float(row.get("a_trend_value"))
        above_trade = (last is not None and tv is not None and last > tv)
        above_trend = (last is not None and trv is not None and last > trv)
        sec_data[sec_display].append({
            "sym": row["tos_symbol"],
            "above_trade": above_trade,
            "above_trend": above_trend,
        })

    # Prior-week Trade-line breadth per sector (same rule as above).
    prev_trade: dict[str, float] = {}
    _prev: dict[str, list] = _dd(list)
    for row in prev_sector_rows:
        sec_raw = row.get("sector")
        if not sec_raw or sec_raw.strip().lower() not in _GICS_11_LOWER:
            continue
        last = _maybe_float(row.get("last_price"))
        tv = _maybe_float(row.get("a_trade_value"))
        _prev[_GICS_DISPLAY.get(sec_raw.strip().lower(), sec_raw.strip())].append(
            last is not None and tv is not None and last > tv)
    for sec, flags in _prev.items():
        if len(flags) >= 5:
            prev_trade[sec] = sum(flags) / len(flags)

    sector_scores: list[dict] = []
    for sec, syms in sec_data.items():
        n = len(syms)
        if n == 0:
            continue
        pct_trade = sum(1 for x in syms if x["above_trade"]) / n
        pct_trend = sum(1 for x in syms if x["above_trend"]) / n
        score = (pct_trade + pct_trend) / 2
        etf_symbol = _SECTOR_ETF.get(sec)
        etf = _sector_etf_proxy(etf_symbol, q_map, tech_map, rr_map, ms_map, prev_rr_map) if etf_symbol else None
        if etf:
            # 2026-09-30 -- 6-caret MacroNet strip (+ its hover drivers) for the
            # sector ETF, same data the rail rows carry (web/macro_areas.js
            # _macro6CaretsHtml), shown next to the ETF in the Rotate-in detail.
            etf["macro6"] = ms_map.get(etf_symbol, {}).get("macro6")
            # 2026-10-19 -- ETF's own price change over the same ~5 market days (price confirmation for Rotate in).
            etf["wow_pct"] = _wow_pct(etf["last"], wow_map.get(etf_symbol))
            etf["drivers"] = _category_drivers_for(etf_symbol, fund_map, bridge_map, quad_lookup)
        prev = prev_trade.get(sec)
        sector_scores.append({
            "sector": sec,
            "n": n,
            "pct_above_trade": round(pct_trade, 2),
            "pct_above_trend": round(pct_trend, 2),
            "pct_above_trade_prev": round(prev, 2) if prev is not None else None,
            "td_change": round(pct_trade - prev, 2) if prev is not None else None,
            "score": round(score, 2),
            "etf": etf,
        })
    sector_scores.sort(key=lambda x: -x["score"])

    # 2026-09-30, user-directed redesign, backed by a history test (153 days,
    # sector ETF forward returns vs the other sectors): near-term = Trade
    # line. Rotate-in = Trade-line breadth still under 60% but up 10+ points
    # over ~5 market days (the only bucket with an edge: ~+1.0% over 10d,
    # ~55% hit rate; small sample). No Trend requirement (the old "Trend good,
    # Trade weak" rule was the worst bucket). Already-strong-and-rising
    # sectors underperformed, so they are NOT rotate-ins. Leaders/Laggards
    # are a current-snapshot read (no edge over 5-10d), now Trade-first.
    leaders = [
        s_["sector"] for s_ in sorted(
            (x for x in sector_scores
             if x["pct_above_trade"] >= 0.5 and x["pct_above_trend"] >= 0.5),
            key=lambda x: (-x["pct_above_trade"], -x["pct_above_trend"]))
    ][:3]
    laggards = [
        s_["sector"] for s_ in sorted(
            (x for x in sector_scores if x["pct_above_trade"] < 0.3),
            key=lambda x: x["pct_above_trade"])
    ][:2]
    # 2026-10-19, user-directed: XLI qualified on breadth alone (stocks nudging over a flat Trade line) while the ETF itself
    # was flat/down -- Rotate in now also needs the sector ETF up at least ROTATE_MIN_ETF_PCT % over the same ~5 market days.
    ROTATE_MIN_ETF_PCT = 1.0
    rotate_cands = sorted(
        (x for x in sector_scores
         if x["pct_above_trade"] < 0.6 and x["td_change"] is not None and x["td_change"] >= 0.10
         and (x.get("etf") or {}).get("wow_pct") is not None and x["etf"]["wow_pct"] >= ROTATE_MIN_ETF_PCT),
        key=lambda x: -x["td_change"])[:3]
    rotate_in = [x["sector"] for x in rotate_cands]
    # Caution flag: sector ETF's RR outlook is Bearish (breadth and ETF disagree).
    rotate_caution = [
        x["sector"] for x in rotate_cands
        if ((x.get("etf") or {}).get("outlook") or "").strip().lower() == "bearish"
    ]

    # 2026-11-09, user-directed: clicking "Sec Breadth" under a Rotate-in sector opens a popup of the stocks behind that breadth,
    # in the same row format as the rail. Built only for the (at most 3) Rotate-in sectors; above-both-lines first, then the rest.
    by_sector_score = {x["sector"]: x for x in sector_scores}
    for _name in rotate_in:
        _flags = {m_["sym"]: m_ for m_ in sec_data.get(_name, [])}
        if not _flags:
            continue
        _built = _build_area_result("sector_breadth", _name, [
            {"member_symbol": sym_, "role": "dual", "label": _name} for sym_ in _flags])
        for _mem in _built["members"]:
            _f = _flags.get(_mem.get("symbol")) or {}
            _mem["above_trade"] = _f.get("above_trade")
            _mem["above_trend"] = _f.get("above_trend")
        _built["members"].sort(key=lambda mm: (
            -((1 if mm.get("above_trade") else 0) + (1 if mm.get("above_trend") else 0)), str(mm.get("symbol"))))
        by_sector_score[_name]["breadth_members"] = _built["members"]

    top_down = _build_top_down(areas_out)

    return {
        "as_of": str(anchor),
        "areas": areas_out,
        "sectors": {
            "all": sector_scores,
            "leaders": leaders,
            "laggards": laggards,
            "rotate_in": rotate_in,
            "rotate_caution": rotate_caution,
        },
        "top_down": top_down,
        "account_groups": account_groups,
    }


# ---- helpers ----

def _maybe_float(v) -> Optional[float]:
    if v is None:
        return None
    try:
        f = float(v)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


def _pct(v: Optional[float]) -> Optional[float]:
    if v is None:
        return None
    return round(v, 3)


# The 6-caret MacroNet breakdown (60D window, this/next/following month,
# Qtr, Next Qtr) — same 6 legs the Actionable grid's MACRO-cell popover
# shows (web/actionable.js's Window + Quarter sections), sourced from the
# SAME drv_macro_score.detail JSONB that endpoint reads. Deliberately NOT
# reusing /api/actionable/macro-detail here: that endpoint 404s for any
# symbol without a drv_actionable row (rail-panel members — VIX, DXY,
# futures, gauges — mostly don't have one), while detail/monthly_score on
# drv_macro_score itself are populated for the full quad-engine universe.
def _macro6_leg(leg, fallback_label):
    if not leg:
        return None
    return {
        "label": leg.get("m") or leg.get("label") or fallback_label,
        "quad":  leg.get("quad"),
        "w":     _maybe_float(leg.get("w")),
        "stance": _maybe_float(leg.get("stance")),
    }


def _macro6_from_detail(monthly_score, detail) -> Optional[dict]:
    if isinstance(detail, str):
        try:
            detail = json.loads(detail)
        except (TypeError, ValueError):
            detail = None
    if not isinstance(detail, dict):
        detail = {}
    months = detail.get("months") or []
    qw = detail.get("quarter_window") or {}
    carets = {
        "window":    {"label": "60D window", "quad": None, "w": None,
                       "stance": _maybe_float(monthly_score)},
        "month1":    _macro6_leg(months[0] if len(months) > 0 else None, "This month"),
        "month2":    _macro6_leg(months[1] if len(months) > 1 else None, "Next month"),
        "month3":    _macro6_leg(months[2] if len(months) > 2 else None, "Following month"),
        "qtr":       _macro6_leg(qw.get("cur"),  "Qtr"),
        "next_qtr":  _macro6_leg(qw.get("next"), "Next Qtr"),
    }
    if not any(v and v.get("stance") is not None for v in carets.values()):
        return None
    return carets


def _driver_leg(cat: str, sub: str, weight: float, quad_lookup: dict) -> Optional[dict]:
    q = quad_lookup.get((cat, (sub or "").lower()))
    if not q:
        return None
    return {"category": cat, "sub_cat": sub, "weight": weight,
            "quad1": q[0], "quad2": q[1], "quad3": q[2], "quad4": q[3]}


def _category_drivers_for(sym: str, fund_map: dict, bridge_map: dict,
                          quad_lookup: dict) -> list[dict]:
    """Sector/Asset Class/Style membership breakdown for one symbol -- same
    rows, same rules, as the Actionable grid's MACRO-cell popover (see
    api/routers/dash.py::_resolve_memberships, kept in sync by hand since
    that copy also needs drv_actionable context this one doesn't have)."""
    f = fund_map.get(sym)
    sector    = (f["sector"] if f else None) or ""
    asset_cls = (f["asset_class"] if f else None) or ""
    sub_asset = f["sub_asset_class"] if f else None
    if not sector and not asset_cls:
        b = bridge_map.get(sym)
        if b:
            asset_cls = b.asset_class or ""
            sub_asset = b.sub_asset_class

    drivers = []
    if asset_cls == "Fixed Income":
        if sub_asset:
            leg = _driver_leg("Fixed Income", sub_asset, 2.0, quad_lookup)
            if leg: drivers.append(leg)
    elif sector:
        leg = _driver_leg("Equity Sectors", sector, 2.0, quad_lookup)
        if leg: drivers.append(leg)
    if asset_cls:
        leg = _driver_leg("Asset Class", asset_cls, 1.0, quad_lookup)
        if leg: drivers.append(leg)
    if f:
        for cat, sub, wt in _classify_style(
                f["beta"], f["pe_ratio"], f["div_yield"], f["rsi"],
                f["market_cap_str"], sector, asset_cls):
            leg = _driver_leg(cat, sub, wt, quad_lookup)
            if leg: drivers.append(leg)
    return drivers


def _prev_range_val(cur, prev) -> Optional[float]:
    """Previous risk-range edge for the bar's end dot, or None when missing or
    on a different scale than today's (e.g. TNX:CGI flips between a x10 index
    convention and plain percent day to day -- see api/_helpers.py::rr_pos)."""
    c, p = _maybe_float(cur), _maybe_float(prev)
    if c is None or p is None or c <= 0 or p <= 0:
        return None
    ratio = c / p
    return p if 0.2 < ratio < 5 else None


def _sector_etf_proxy(symbol: str, q_map: dict, tech_map: dict, rr_map: dict, ms_map: dict,
                      prev_rr_map: Optional[dict] = None) -> Optional[dict]:
    """Single-symbol ETF read for a sector row: price/%chg (drv_quote, so it
    reflects the latest intraday quote on the anchor date), Trade/Trend
    direction (drv_technicals), and Risk Range position (drv_rr) — same
    fields/formula as the area rows above (rr_pos = (last-lrr)/(trr-lrr))."""
    q = q_map.get(symbol, {})
    t = tech_map.get(symbol, {})
    r = rr_map.get(symbol, {})
    last = _maybe_float(q.get("last_price"))
    if last is None:
        last = _maybe_float(t.get("last_price"))
    if last is None:
        return None
    tv = _maybe_float(t.get("a_trade_value"))
    trv = _maybe_float(t.get("a_trend_value"))
    lrr = _maybe_float(r.get("lrr"))
    trr = _maybe_float(r.get("trr"))
    rr_pos_val = rr_pos(last, lrr, trr)
    return {
        "symbol": symbol,
        "last": last,
        "pct_change": _maybe_float(q.get("pct_change")),
        "td": "up" if tv is not None and last > tv else ("down" if tv is not None else None),
        "tn": "up" if trv is not None and last > trv else ("down" if trv is not None else None),
        "rr_pos": _pct(rr_pos_val),
        "lrr": lrr,
        "trr": trr,
        "prev_lrr": _prev_range_val(lrr, ((prev_rr_map or {}).get(symbol) or {}).get("lrr")),
        "prev_trr": _prev_range_val(trr, ((prev_rr_map or {}).get(symbol) or {}).get("trr")),
        "outlook": r.get("outlook"),
        "monthly_score": _maybe_float(ms_map.get(symbol)),
    }


def _wow_pct(
    last, prior
) -> Optional[float]:
    try:
        l, p = float(last), float(prior)
    except (TypeError, ValueError):
        return None
    if p == 0:
        return None
    return round((l - p) / abs(p) * 100, 2)
