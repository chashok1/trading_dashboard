"""derive_actionable — resolver: most-aggressive wins + sizing + suppression.

Reads drv_outlook_action (all sources for a date) + drv_stks (rules engine)
+ ref_my_stocks + ref_asset_allocation + holdings, and produces one row per
symbol in drv_actionable.
"""
from __future__ import annotations

import json
import logging
from datetime import date
from typing import Optional

from sqlalchemy import text
from sqlalchemy.orm import Session

from etl.account_sizing import account_trade, lists_add, stock_suppression
from etl._derive_common import position_ceiling, _ps_drop_verdicts, _setting_num
from etl.position_value import latest_quotes, revalue
from etl.size_class import size_class, STOCKS, STOCKS_LOW_BETA
from etl import sell_hold

log = logging.getLogger("etl.derive_actionable")

_SSS_REMOVE_KEEP_DAYS = 5   # how long a "dropped from SSS list" REMOVE stays visible (calendar days)
ACTION_RANK  = {"REMOVE": 4, "REDUCE": 3, "INCREASE": 2, "ADD": 1, "HOLD": 0}
# RTA (long-book, same-day trigger) ranks highest — a real-time alert on a
# held position should always headline over a standing weekly/monthly list.
# TOP5 (Hedgeye's daily Top-5 list) sits right behind it -- user decision
# 2026-08-19 ("TOP5 acts like RTA"): now an independent actionable source
# (same classifier shape as RTA's long side), ranked just under RTA even
# though it's drawn from the same Call email CALL scores separately --
# plain priority, no special tie-break between the two.
# SSSCHG (Signal Strength Stocks Gmail Added/Removed, same-day trigger)
# follows, same rationale — user decision 2026-07-19: a same-day add/remove
# overrides the file-based weekly SSS source until SSS's own next snapshot
# catches up (SSS stays at its own tier, unchanged).
# RTAINFO (short-book, informational-only HOLD) ranks near the bottom so it
# never masks a real signal. MACROSHOW (Hedgeye Macro Show bullish/bearish
# stance, also now an independent actionable source) ranks lowest of all --
# it's the broadest, least symbol-specific call, so it shouldn't override
# any dedicated per-symbol source.
SOURCE_ORDER = {"RTA": 1, "TOP5": 2, "SSSCHG": 3, "PS": 4, "ETF": 5, "RR": 6,
                "SSS": 7, "II": 8, "CALL": 9, "RTAINFO": 10, "MACROSHOW": 11,
                "GOANY": 12}

# Final-call strength scale (mirrors JS _FC_SCALE in actionable.js).
_FC_SCALE: dict[str, int] = {
    "SA": -3, "REMOVE": -3,
    "SS": -2, "STM": -2, "REDUCE": -2,
    "OVER_MAX": -1,
    "HOLD": 0, "NONE": 0,
    "BS": 2, "INCREASE": 2, "BMN": 2, "ADD": 2, "BM": 2,
}

# Canonical action-code → (label, code, side) — mirrors actions.js _MAP.
_ACTION_DISPLAY: dict[str, tuple[str, str, str]] = {
    "REMOVE":   ("SELL ALL",     "SA",   "sell"),
    "SA":       ("SELL ALL",     "SA",   "sell"),
    "REDUCE":   ("SELL SOME",    "SS",   "sell"),
    "SS":       ("SELL SOME",    "SS",   "sell"),
    "STM":      ("SELL TO MIN",  "STM",  "sell"),
    "OVER_MAX": ("SELL OVERAGE", "SO",   "sell"),
    "SO":       ("SELL OVER",    "SO",   "sell"),
    "INCREASE": ("BUY SOME",     "BS",   "buy"),
    "BS":       ("BUY SOME",     "BS",   "buy"),
    "BM":       ("BUY MORE",     "BM",   "buy"),
    "ADD":      ("BUY TO MIN",   "BMN",  "buy"),
    "BMN":      ("BUY TO MIN",   "BMN",  "buy"),
    "HOLD":     ("HOLD",         "HOLD", "neutral"),
    "N":        ("NEUTRAL",      "N",    "neutral"),
    "NONE":     ("None",         "",     "neutral"),
}


def _action_display(code: Optional[str]) -> tuple[str, str, str]:
    """Return (label, code, side) for an action code (case-insensitive)."""
    if not code:
        return ("None", "", "neutral")
    return _ACTION_DISPLAY.get(str(code).upper(),
                               (str(code), "", "neutral"))


def _is_ps_rank_reduce(a) -> bool:
    """A PS REDUCE that comes from the rank getting worse (not a drop from the list)."""
    return (str(a["source_code"]).upper() == "PS" and a["action"] == "REDUCE"
            and str(a.get("action_reason") or "").startswith("rank degraded"))


def _is_warning_only(a, rr_action=None) -> bool:
    """Shown but never counted: an SSS weight-fell REDUCE, or a PS rank-degraded REDUCE (2026-10-26, user: warning only, always)."""
    if str(a["source_code"]).upper() == "SSS" and a["action"] == "REDUCE":
        return True
    return _is_ps_rank_reduce(a)


def _compute_final_call(
    consolidated_action: Optional[str],
    rr_action: Optional[str],
    held_today: bool,
    current_position_dollar: float,
    target_max_dollar: Optional[float],
    stop_breached: bool = False,
    bypass_technical: bool = False,
    low_confidence: bool = False,
    unproven_sell_mode: str = "annotate",
) -> dict:
    """Python port of JS finalCall() in web/actionable.js.

    bypass_technical (winning_source == RTA only, 2026-09-12): a Real-Time
    Alert is itself a live signal — it doesn't need Technical (rr_action) to
    also confirm the entry point the way a standing weekly/monthly source
    does. TOP5 and SSSCHG previously shared this bypass (2026-08-19/07-19)
    but user decision 2026-09-12 reverted them to normal sources — both are
    same-day-equivalent triggers, not real-time per-symbol alerts like RTA,
    so their ADD/INCREASE now needs Technical to agree for high-confidence
    display, same as RR/CALL/PS/etc. MACROSHOW was never in this list — it's
    a broad daily macro call, not a live per-symbol trigger. Only applies to
    the buy side (src_is_buy); sells still go through REMOVE's existing
    Technical-agnostic exit gate (step 1) or REDUCE's normal
    Technical-confirmation path, unchanged.

    Returns dict with keys: final_action, final_code, final_side,
    fc_strength, fc_confidence, fc_feasible.

    current_position_dollar/target_max_dollar (2026-09-12): kept in the
    signature for call-site/caching stability, but no longer drive a gate
    here — the at/over-Max → HOLD downgrade ("gate 4") was removed per user
    decision (see the strategic-gate comment below). Sizing's own AT
    CEILING suppression (etl/derive_actionable.py's sizing block) and the
    client-side OVER MAX pill (web/actionable.js) already communicate
    "no room to add" without touching the badge.

    TASK_141 Part B (2026-09-21): a sell-side call that would render
    fc_confidence='high' is downgraded to 'mixed' when its evidence is
    flagged low_confidence (the row's only sell-side evidence is an
    unproven rule — v_unproven_sell_rules) AND unproven_sell_mode=
    'suppress'. Under the default 'annotate' mode this never fires — the
    badge renders exactly as before. Mirrored in web/actionable.js's
    finalCall() — keep both in sync (see docs/audit/bull_calc_analysis.md
    D6 on the two-stack drift risk).
    """
    ca  = (consolidated_action or "").upper()
    rra = (rr_action           or "").upper()

    # ── 0. No recommendation at all ──────────────────────────────────────
    if not ca or ca == "NONE":
        lbl, code, side = _action_display("HOLD")
        return {
            "final_action": lbl, "final_code": code, "final_side": side,
            "fc_strength": 0, "fc_confidence": "none", "fc_feasible": False,
            "fc_reason": "no_rec",
        }

    # ── TASK_119: stop breach downgrade ──────────────────────────────────
    # A held position trading below its stop can never headline as an
    # effective ADD/INCREASE — downgrade to HOLD (caller sets
    # suppressed_reason='STOP BREACHED'; the original stays in
    # source_actions so the user still sees what the system would have
    # said). Takes priority over the at-Max / gate checks below. Breach ≠
    # auto-sell — REMOVE/REDUCE/HOLD rows are left untouched here, just
    # flagged via drv_actionable.stop_breached.
    # 2026-10-26, user: REMOVED -- a breached stop no longer turns an ADD/INCREASE into HOLD. Technical already reads price vs the
    # Trade/Trend lines, so the stop was double-counting it. stop_breached is still computed and stored (live advice, trade mode).

    # ── Helper classifiers ──────────────────────────────────────────────
    is_held    = held_today

    src_is_exit   = ca in ("REMOVE", "SA")
    src_is_reduce = ca in ("REDUCE", "SS", "STM")
    src_is_buy    = ca in ("INCREASE", "BS", "BM", "ADD", "BMN")
    src_is_add    = ca in ("ADD", "BMN")

    tech_is_sell   = rra in ("SS", "STM", "SO", "REDUCE", "SA", "REMOVE")
    tech_is_buy    = rra in ("BS", "BM", "INCREASE")
    tech_is_buy_min = rra in ("BMN", "ADD")

    # ── 1. Strategic gate: SELL ALL / REMOVE ─────────────────────────────
    # (2026-09-03, user: "Sell Overage ... should not drive the main
    # action". Over-max used to short-circuit here exactly like SELL ALL,
    # replacing whatever Sources+Technical actually recommended with a
    # synthetic OVER_MAX/"SO" headline even when nothing else said sell.
    # It's now purely informational, surfaced client-side as the OVER MAX
    # pill (web/actionable.js) — never overrides the real Final Call.
    # 2026-09-12: removed gate 4 too (at/over Max used to cap a confirmed
    # buy to HOLD) for the same reason, per user: "why can't we just have
    # the pill ... amount is going to tell me anyway I shouldn't buy" —
    # AMT$ is already $0 at/over Max (sizing's own AT CEILING suppression,
    # untouched) and the OVER MAX pill is visible everywhere the badge is,
    # Trade Mode included (a row filter on the same grid, not a separate
    # column set) — so a confirmed Technical buy now shows through as BM/BS
    # even at/over Max, with $0 behind it and the pill explaining why.)
    if src_is_exit:
        lbl, code, side = _action_display("SA")
        if not is_held:
            hold_lbl, hold_code, hold_side = _action_display("HOLD")
            return {
                "final_action": hold_lbl, "final_code": hold_code,
                "final_side": hold_side, "fc_strength": 0,
                "fc_confidence": "gate", "fc_feasible": False,
                "fc_reason": "exit_not_held",
            }
        return {
            "final_action": lbl, "final_code": code, "final_side": side,
            "fc_strength": _FC_SCALE.get("SA", -3), "fc_confidence": "gate", "fc_feasible": True,
            "fc_reason": "exit_held",
        }

    # ── 2. Don't-initiate guard ──────────────────────────────────────────
    if not is_held and not src_is_buy:
        hold_lbl, hold_code, hold_side = _action_display("HOLD")
        return {
            "final_action": hold_lbl, "final_code": hold_code,
            "final_side": hold_side, "fc_strength": 0,
            "fc_confidence": "gate", "fc_feasible": True,
            "fc_reason": "dont_initiate",
        }

    signal_code = None      # 2026-12-15, user: what the call would be for a stock already held (shown on a new add that starts at Min)
    fc_label: str
    fc_code: str
    fc_side: str
    fc_strength: int
    confidence: str

    # ── RTA bypass: a live trigger resolves the buy on its own, no Technical
    # confirmation required. Only reached when src_is_buy (sells are exempt).
    if bypass_technical and src_is_buy:
        # 2026-12-13, user: not held starts at the minimum; a held stock goes up one step (BUY SOME).
        buy_code = "BS" if is_held else "BMN"
        if not is_held:
            signal_code = "BS"
        fc_lbl, fc_code, fc_side = _action_display(buy_code)
        fc_strength = _FC_SCALE.get(buy_code, 2)
        return {
            "final_action": fc_lbl, "final_code": fc_code, "final_side": fc_side,
            "fc_strength": fc_strength, "fc_confidence": "high", "fc_feasible": True,
            "fc_reason": "bypass_rta", "fc_signal_code": signal_code,
        }

    reason = ""
    if tech_is_sell:
        # User decision 2026-09-15: when Technical's own read is specifically
        # STM ("sell to min"), the headline should say so too, not collapse
        # to the generic SS/SELL SOME — mirrors tech_is_buy_min preserving
        # BMN/BUY TO MIN below instead of collapsing to BM/BUY MORE.
        sell_code = "STM" if rra == "STM" else "SS"
        if not is_held:
            fc_lbl, fc_code, fc_side = _action_display("HOLD")
            fc_strength = 0
            confidence = "mixed"
            reason = "tech_sell_not_held"
        elif src_is_reduce:
            reason = "tech_sell_reduce"
            fc_lbl, fc_code, fc_side = _action_display(sell_code)
            fc_strength = _FC_SCALE.get(sell_code, -2)
            # TASK_141 Part B: don't let the badge assert confidence the
            # evidence hasn't earned. Buy-side confidence is untouched.
            if low_confidence and unproven_sell_mode == "suppress":
                confidence = "mixed"
            else:
                confidence = "high"
        else:
            reason = "tech_sell_other"
            fc_lbl, fc_code, fc_side = _action_display(sell_code)
            fc_strength = _FC_SCALE.get(sell_code, -2)
            confidence = "mixed"
    elif tech_is_buy or tech_is_buy_min:
        if src_is_reduce:
            reason = "tech_buy_reduce"
            fc_lbl, fc_code, fc_side = _action_display("HOLD")
            fc_strength = 0
            confidence = "mixed"
        elif not is_held:
            # 2026-12-13, user: not held starts at the minimum, whatever the Technical step says.
            reason = "tech_buy_new_add" if src_is_add else "tech_buy_new"
            if not src_is_buy:
                signal_code = "BM" if rra == "BM" else "BS"
            else:
                signal_code = {"BMN": "BMN", "ADD": "BMN", "BS": "BS"}.get(rra, "BM")
            fc_lbl, fc_code, fc_side = _action_display("BMN")
            fc_strength = _FC_SCALE.get("BMN", 2)
            confidence = "high"
        else:
            # 2026-12-13, user: a held stock follows the Technical step (To Min / Some / More); a source INCREASE no
            # longer raises it to BUY MORE. HOLD sources are handled as before.
            # 2026-12-29, user (CASY): an ADD source follows the Technical step too -- BUY TO MIN is no longer raised to BUY SOME.
            reason = "tech_buy"
            if not src_is_buy:
                buy_code = "BM" if rra == "BM" else "BS"
            else:
                buy_code = {"BMN": "BMN", "ADD": "BMN", "BS": "BS"}.get(rra, "BM")
            fc_lbl, fc_code, fc_side = _action_display(buy_code)
            fc_strength = _FC_SCALE.get(buy_code, 2)
            confidence = "high" if src_is_buy else "mixed"
    else:
        # Technical neutral. 2026-09-12, user: an unheld ADD with no
        # Technical support ("Technicals need to support it") is not even a
        # weak entry — Technical must actively confirm before a new position
        # opens, so this now falls through to the generic HOLD/gate case
        # below rather than a standalone BMN. (An already-held ADD/INCREASE
        # still nets to HOLD/gate here too — see src_is_reduce below and the
        # final else — since a standing re-list with no Technical support
        # isn't grounds to keep signaling BUY either.)
        if src_is_reduce:
            reason = "tech_neutral_reduce"
            fc_lbl, fc_code, fc_side = _action_display("HOLD")
            fc_strength = 0
            confidence = "mixed"
        else:
            reason = "tech_neutral_hold"
            fc_lbl, fc_code, fc_side = _action_display("HOLD")
            fc_strength = 0
            confidence = "gate"

    return {
        "final_action": fc_lbl, "final_code": fc_code, "final_side": fc_side,
        "fc_strength": fc_strength, "fc_confidence": confidence, "fc_feasible": True,
        "fc_reason": reason,
        "fc_signal_code": signal_code if signal_code in ("BM", "BS") else None,
    }


def _open_drv_run(session, target, as_of_date, parent_run_id=None):
    row = session.execute(text("""
        INSERT INTO meta_derived_run (as_of_date, target_table, status, parent_run_id)
        VALUES (:d, :t, 'running', :prid) RETURNING run_id
    """), {"d": as_of_date, "t": target, "prid": parent_run_id}).first()
    return row[0] if row else 0


def _close_drv_run(session, run_id, *, rows_built=0, status="success", error_msg=None):
    if not run_id:
        return
    session.execute(text("""
        UPDATE meta_derived_run SET rows_built=:rb, status=:st, error_msg=:em
        WHERE run_id = :rid
    """), {"rb": rows_built, "st": status, "em": error_msg, "rid": run_id})


def _load_holdings_with_dollars(session, as_of_date):
    """Return {symbol: total_dollar_value}, at the date's latest price (etl/position_value.py).

    Uses position_ceiling so weekend/holiday position exports (snapshot_date > D)
    are included on the live anchor but excluded on historical re-derives."""
    ceil = position_ceiling(session, as_of_date)
    rows = session.execute(text("""
        WITH fid AS (
            SELECT tos_symbol, SUM(current_value) AS val, MAX(last_price) AS px
            FROM hist_f
            WHERE snapshot_date = (
                SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :ceil
            )
            AND account_number NOT IN (
                SELECT account_number FROM ref_accounts WHERE is_active = FALSE
            )
            GROUP BY tos_symbol
        ),
        cs AS (
            SELECT tos_symbol, SUM(market_value) AS val, MAX(price) AS px
            FROM hist_cs
            WHERE snapshot_date = (
                SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date <= :ceil
            )
            AND account NOT IN (
                SELECT account_number FROM ref_accounts WHERE is_active = FALSE
            )
            GROUP BY tos_symbol
        )
        SELECT COALESCE(fid.tos_symbol, cs.tos_symbol) AS tos_symbol,
               fid.val, fid.px, cs.val, cs.px
        FROM fid FULL OUTER JOIN cs ON cs.tos_symbol = fid.tos_symbol
    """), {"ceil": ceil}).fetchall()
    quotes = latest_quotes(session, as_of_date, [r[0] for r in rows])
    return {r[0]: revalue(r[1], r[2], quotes.get(r[0]))[0] + revalue(r[3], r[4], quotes.get(r[0]))[0] for r in rows}


def _derive_actionable_impl(session: Session, as_of_date: date, run_id: int) -> int:
    # ─── TASK_140: source_order_mode + ref_source_precedence ───────────────
    # 'static' (default) = today's SOURCE_ORDER dict, byte for byte.
    # 'measured' = resolve the six outlook sources via COALESCE(measured_rank,
    # static_rank); RTA/TOP5/SSSCHG/RTAINFO/MACROSHOW are untouched by either
    # mode (see SOURCE_ORDER comment above — timing rule, not an edge claim).
    _mode_row = session.execute(text(
        "SELECT setting_value FROM ref_settings WHERE setting_name = 'source_order_mode'"
    )).first()
    source_order_mode = (_mode_row[0] if _mode_row and _mode_row[0] else "static")

    # ─── TASK_141: unproven_sell_mode ───────────────────────────────────────
    # 'annotate' (default) = today's behaviour: low_confidence flag only,
    # consolidated_action never changed. 'suppress' = the unproven-sell-only
    # candidates are excluded from the winner contest (see below).
    _sell_mode_row = session.execute(text(
        "SELECT setting_value FROM ref_settings WHERE setting_name = 'unproven_sell_mode'"
    )).first()
    unproven_sell_mode = (_sell_mode_row[0] if _sell_mode_row and _sell_mode_row[0] else "annotate")

    # ─── TASK_150: lowconf_sell_sources ─────────────────────────────────────
    # Sources whose REMOVE/REDUCE showed no edge (SSS/RR/ETF sells). A sell
    # backed ONLY by these gets low_confidence (annotation only).
    _lc_row = session.execute(text(
        "SELECT setting_value FROM ref_settings WHERE setting_name = 'lowconf_sell_sources'"
    )).first()
    lowconf_sell_sources = {
        x.strip().upper()
        for x in ((_lc_row[0] if _lc_row and _lc_row[0] is not None else "SSS,RR,ETF").split(","))
        if x.strip()
    }

    source_precedence: dict = {}
    for r in session.execute(text(
        "SELECT source_code, static_rank, measured_rank, buy_edge_20d, n "
        "FROM ref_source_precedence"
    )).mappings().all():
        source_precedence[r["source_code"]] = dict(r)

    # Load reference data
    # asset_alloc is keyed by UPPER-CASED, trimmed category so the lookup is
    # case-insensitive (row category 'Call' matches ref_asset_allocation 'CAll').
    asset_alloc = {}
    for r in session.execute(text("""
        SELECT category, min_dollar, max_dollar, units, maintain_min_position
        FROM ref_asset_allocation
    """)).fetchall():
        asset_alloc[str(r[0] or "").strip().upper()] = {
            "min_dollar": float(r[1]) if r[1] is not None else 0.0,
            "max_dollar": float(r[2]) if r[2] is not None else 0.0,
            "units":      float(r[3]) if r[3] is not None else 0.0,
            "maintain":   bool(r[4]),
        }

    # 2026-11-25, user: min / max / unit and suggested amounts are judged ONE ACCOUNT AT A TIME and never added
    # across accounts (etl/account_sizing.py). asset_alloc above only decides which sizing category exists.
    try:
        from etl.derive_account_size import account_sizer
        _acct_sizer = account_sizer(session, as_of_date)
    except Exception:
        log.exception("account sizes unavailable; no sizing suppression for %s", as_of_date)
        _acct_sizer = None

    def _alloc_key(cat):
        return str(cat).strip().upper() if cat else ""
    alloc_has = lambda cat: _alloc_key(cat) in asset_alloc

    # Hedgeye's PS/ETF feeds use finer-grained asset_class labels than the
    # coarse ref_asset_allocation buckets actually configured (Equities,
    # Fixed Income, Foreign Currency) — map the near-synonyms onto those
    # buckets so they size against the existing envelope instead of falling
    # back to the generic PS/ETF one. Exact matches (e.g. literal "Equities")
    # bypass this map untouched since alloc_has() already finds them.
    _ASSET_CLASS_ALIAS = {
        "domestic equities":          "Equities",
        "global equities":            "Equities",
        "international equities":     "Equities",
        "emerging markets equities":  "Equities",
        "domestic fixed income":      "Fixed Income",
        "us fixed income":            "Fixed Income",
        "foreign currencies":         "Foreign Currency",
    }

    def _norm_asset_class(cat):
        if not cat:
            return cat
        return _ASSET_CLASS_ALIAS.get(str(cat).strip().lower(), cat)

    my_stocks = {r[0] for r in session.execute(
        text("SELECT tos_symbol FROM ref_my_stocks WHERE active = 'Y'")
    ).fetchall()}

    holdings = _load_holdings_with_dollars(session, as_of_date)

    # 2026-08-12: stop_level ($ price formula: MAX(trade_line,
    # price*(1-stop_pct))) is retired in favor of Trade/Trend-line signals
    # -- a same-day dip below the line was too easy to whipsaw ("not the
    # same day movement"). See migration comment in db/baseline.sql and
    # docs/actionable_logic.md for the full writeup.
    #
    # Trade line = drv_technicals.a_trade_value ("Td"), Trend line =
    # a_trend_value ("Tn") -- same two lines the Rule Flow crossover
    # formulas use. Load today's values plus the prior 3 as_of_dates'
    # (drv_technicals is historized, one row per as_of_date/symbol) -- both
    # the Trend- and Trade-line crossover checks (2026-08-12 follow-up)
    # need the full 4-date window, see _compute_stop_signal.
    _stop_dates = [r[0] for r in session.execute(text("""
        SELECT DISTINCT as_of_date FROM drv_technicals
        WHERE as_of_date <= :d ORDER BY as_of_date DESC LIMIT 4
    """), {"d": as_of_date}).fetchall()]

    _trade_val: dict[str, float] = {}
    _trend_val: dict[str, float] = {}
    _hist_trade: dict = {}   # {as_of_date: {symbol: value}}
    _hist_trend: dict = {}
    _hist_price: dict = {}
    try:
        for r in session.execute(text("""
            SELECT as_of_date, tos_symbol, a_trade_value, a_trend_value, last_price
            FROM drv_technicals WHERE as_of_date = ANY(:ds)
        """), {"ds": _stop_dates}).fetchall():
            dt, sym_, trade, trend, px = r
            if trade is not None:
                _hist_trade.setdefault(dt, {})[sym_] = float(trade)
            if trend is not None:
                _hist_trend.setdefault(dt, {})[sym_] = float(trend)
            if px is not None:
                _hist_price.setdefault(dt, {})[sym_] = float(px)
            if dt == as_of_date:
                if trade is not None:
                    _trade_val[sym_] = float(trade)
                if trend is not None:
                    _trend_val[sym_] = float(trend)
    except Exception:
        pass

    # Live (intraday-capable) price for today only -- drv_quote holds just
    # the latest read for the current anchor date, no history. Prior days
    # fall back to that day's frozen EOD drv_technicals.last_price above.
    _last_price: dict[str, float] = {}
    try:
        for r in session.execute(text("""
            SELECT tos_symbol, last_price
            FROM drv_quote WHERE as_of_date = :d
              AND last_price IS NOT NULL
        """), {"d": as_of_date}).fetchall():
            if r[1] is not None:
                _last_price[r[0]] = float(r[1])
    except Exception:
        pass

    # HV (2026-08-20, proximity-to-stop -- see the stop_proximity_sd
    # migration comment in db/baseline.sql for the full rationale). Same
    # source as the API's own hv join (api/routers/dash.py): ThinkOrSwim's
    # own HistoricalVolatility, hist_td.historical_vol, latest snapshot
    # on/before this as_of_date.
    _hv: dict[str, float] = {}
    try:
        for r in session.execute(text("""
            SELECT DISTINCT ON (tos_symbol) tos_symbol, historical_vol
            FROM hist_td
            WHERE tos_symbol = ANY(:syms) AND snapshot_date <= :d
              AND historical_vol IS NOT NULL
            ORDER BY tos_symbol, snapshot_date DESC, sequence DESC
        """), {"syms": list(my_stocks), "d": as_of_date}).fetchall():
            _hv[r[0]] = float(r[1])
    except Exception:
        pass

    def _compute_stop_signal(sym):
        """Trade/Trend stop signal (2026-08-12, replaces the old $
        stop_level formula; both legs redesigned 2026-08-12 follow-up to
        fire on a crossover event instead of N-day persistence -- a
        symbol sitting below a line for weeks otherwise re-fired every
        single day). Returns one of 'TN SA' / 'TD STM' / 'TD BM' /
        'TD BMN' / None. Checked in this priority order (sell conditions
        first, then the strongest buy confirmation, then the weaker one):

          1. Trend-line CROSSOVER, down: each of the PRIOR 3 as_of_dates
             (not today) above the Trend line, and TODAY below it ->
             'TN SA' (Sell All) -- most severe, checked first.
          2. Trade-line CROSSOVER, down: each of the PRIOR 3 as_of_dates
             above the Trade line, and TODAY below it -> 'TD STM'
             (Sell To Min).
          3 & 4. Trade-line CROSSOVER, up: each of the PRIOR 3 as_of_dates
             below the Trade line, TODAY above it -- same crossover as
             TD STM, opposite direction. Split into two tiers by whether
             price is ALSO above the Trend line TODAY (same-day, not a
             crossover/lookback on this leg -- just today's position):
               TODAY also above Trend -> 'TD BM'  (Buy More)
               TODAY still at/below Trend -> 'TD BMN' (Buy Min)

        Every crossover check is self-resetting by construction: the day
        after a flip, that flip day itself joins the "prior 3" window and
        breaks the uniformity, so a signal only fires once, on the actual
        crossing day -- not every day price happens to sit on that side.
        None if there isn't a full 4-date window yet, or none of the above
        hold.
        """
        def _px(dt):
            return _last_price.get(sym) if dt == as_of_date else _hist_price.get(dt, {}).get(sym)

        def _trade_at(dt):
            return _trade_val.get(sym) if dt == as_of_date else _hist_trade.get(dt, {}).get(sym)

        def _trend_at(dt):
            return _trend_val.get(sym) if dt == as_of_date else _hist_trend.get(dt, {}).get(sym)

        def _crossover(line_at):
            """(cross_down, cross_up) vs. `line_at(dt)` -- prior 3
            as_of_dates (not today) uniformly on one side, today flips to
            the other by more than a noise tolerance. Needs the full
            4-date window (today + prior 3).

            2026-09-19 -- tolerance added (same 0.25x-one-day-move,
            HV-normalized formula as _three_day_up_streak below): found
            live, MSFT sat $3-13 ABOVE its Trade line for 3 straight days,
            then closed 3 CENTS below a Trade line that itself jumped up
            to $493.81 -- a strict > /< fired a full "SELL TO MIN" off
            that 3-cent gap. Tolerance scales with the stock's own normal
            daily wiggle (same reasoning as the up-streak rule) so a
            change of THIS size doesn't count as a real break, while the
            same 3 cents would still matter for a much calmer stock.
            User: "Technical can we do something instead of hard curr
            val < Trade value?" -- chose option 2 of the several discussed.
            """
            if len(_stop_dates) < 4:
                return False, False
            prior3 = _stop_dates[1:4]
            p_today = _px(as_of_date)
            line_today = line_at(as_of_date)
            if p_today is None or line_today is None:
                return False, False
            prior_above = prior_below = True
            for dt in prior3:
                p = _px(dt)
                line = line_at(dt)
                if p is None or line is None:
                    prior_above = prior_below = False
                    break
                if not (p > line):
                    prior_above = False
                if not (p < line):
                    prior_below = False
            tolerance = 0.0
            hvv = _hv.get(sym)
            if hvv is not None and hvv > 0 and p_today > 0:
                tolerance = 0.25 * (p_today * hvv / (252 ** 0.5))
            cross_down = (p_today < line_today - tolerance) and prior_above
            cross_up = (p_today > line_today + tolerance) and prior_below
            return cross_down, cross_up

        trend_cross_down, _trend_cross_up = _crossover(_trend_at)
        if trend_cross_down:
            return "TN SA"

        trade_cross_down, trade_cross_up = _crossover(_trade_at)
        if trade_cross_down:
            return "TD STM"

        # 3 & 4. Trade-line crossover up, split by whether price is ALSO
        # above Trend today (same-day check, not a lookback).
        if trade_cross_up:
            p_today = _last_price.get(sym)
            tn_today = _trend_val.get(sym)
            if p_today is not None and tn_today is not None and p_today > tn_today:
                return "TD BM"
            return "TD BMN"

        return None

    # 2026-08-20 -- premature-drop conflict pill color (web/actionable.js's
    # _srcReasonsHtml/_actpopDriverBullets): "up 3 days in a row" = today's
    # price > yesterday's > the day before's > 3 days ago's, i.e. 3
    # consecutive daily gains. Reuses the exact same 4-date window
    # (_stop_dates, ordered DESC -- [0]=today) and price lookups already
    # loaded for _compute_stop_signal above, no extra query.
    #
    # Strict day-over-day > was too brittle to ordinary noise: found live,
    # XLE ran 62.58 -> 63.68 -> 63.58 -> 64.45 -- a clean 3-day rally with
    # one -0.16% tick in the middle -- and strict comparison called it "not
    # a streak" even though nothing about the trend actually reversed.
    # Tolerance is HV-normalized (same daily_move formula as
    # stop_proximity_sd above) rather than a flat %, since what counts as
    # "noise" scales with the stock's own normal daily wiggle: a day only
    # breaks the streak if it's down by MORE than 0.25 of that stock's own
    # daily move, not by any amount at all.
    def _three_day_up_streak(sym):
        if len(_stop_dates) < 4:
            return False
        def _px(dt):
            return _last_price.get(sym) if dt == as_of_date else _hist_price.get(dt, {}).get(sym)
        p0, p1, p2, p3 = (_px(d) for d in _stop_dates[:4])
        if None in (p0, p1, p2, p3):
            return False
        tolerance = 0.0
        hvv = _hv.get(sym)
        if hvv is not None and hvv > 0 and p0 > 0:
            tolerance = 0.25 * (p0 * hvv / (252 ** 0.5))
        return (p0 > p1 - tolerance) and (p1 > p2 - tolerance) and (p2 > p3 - tolerance)

    # BuySell action → numeric score map for trig_action computation.
    # Populated from ref_param_lookup where table_name='buysell', extra1=numeric score.
    # e.g. SA→-10, STM→-9, SS→-8, BM→10, BS→9, BMN→8. Gracefully empty if not loaded.
    buysell_scores: dict[str, float] = {}
    # BuySell code → seq for priority_rank (mirrors JS state.buysellSeq).
    buysell_seq: dict[str, float] = {}
    try:
        for r in session.execute(text(
            "SELECT code, extra1, seq FROM ref_param_lookup"
            " WHERE table_name = 'buysell'"
        )).fetchall():
            try:
                if r[1] is not None:
                    buysell_scores[str(r[0])] = float(r[1])
                if r[2] is not None:
                    buysell_seq[str(r[0]).upper()] = float(r[2])
            except (TypeError, ValueError):
                pass
    except Exception:
        pass

    # TASK_118 Part A: rule-scorecard direction/confidence per composite id, +
    # the self-updating "unproven sell rule" set (v_unproven_sell_rules:
    # SELL, fires>=500, edge_20d<0). Used to flag low_confidence rows whose
    # only sell-side evidence is a rule with a demonstrated negative edge —
    # BUY-side scoring/thresholds are untouched, this is read-only annotation.
    rule_scorecard: dict[str, dict] = {}
    try:
        for r in session.execute(text(
            "SELECT rule_id, direction, confidence FROM v_rule_scorecard"
        )).mappings().all():
            rule_scorecard[r["rule_id"]] = {
                "direction": r["direction"], "confidence": r["confidence"],
            }
    except Exception:
        log.warning("v_rule_scorecard load failed (low_confidence stays False)", exc_info=True)

    unproven_sell_ids: set[str] = set()
    try:
        for r in session.execute(text(
            "SELECT rule_id FROM v_unproven_sell_rules"
        )).fetchall():
            unproven_sell_ids.add(r[0])
    except Exception:
        log.warning("v_unproven_sell_rules load failed (low_confidence stays False)", exc_info=True)

    # 2026-08-14: long-term conviction holds (analyst call notes) — annotation
    # only, same spirit as low_confidence. At most one ACTIVE row per symbol
    # (enforced by ux_ref_conviction_hold_one_active), so this dict is unambiguous.
    # 2026-08-15: carries `direction` too ('HOLD' = don't sell, 'AVOID' =
    # don't buy) so the mirrored AVOID badge can be built downstream.
    conviction_by_sym: dict[str, tuple[str, str]] = {}
    try:
        for r in session.execute(text(
            "SELECT tos_symbol, thesis_note, direction FROM ref_conviction_hold WHERE status = 'ACTIVE'"
        )).fetchall():
            conviction_by_sym[r[0]] = (r[1], r[2])
    except Exception:
        log.warning("ref_conviction_hold load failed (conviction_hold stays False)", exc_info=True)

    # 2026-10-20: the Technical stage trail (etl/technical_why.py::technical_trail) for the "Why this action" card.
    tech_trail_map: dict[str, dict] = {}
    try:
        for r in session.execute(text(
                "SELECT tos_symbol, tech_trail FROM drv_tn_td_bb_rr WHERE as_of_date = :d AND tech_trail IS NOT NULL"
        ), {"d": as_of_date}).fetchall():
            tech_trail_map[r[0]] = r[1] if isinstance(r[1], dict) else json.loads(r[1])
    except Exception:
        log.warning("tech_trail load failed (why_card falls back to no Technical stages)", exc_info=True)

    # Load td_tn_bb_action_desc (the rr_action for finalCall) from drv_tn_td_bb_rr.
    rr_action_map: dict[str, str] = {}
    try:
        for r in session.execute(text("""
            SELECT tos_symbol, td_tn_bb_action_desc
            FROM drv_tn_td_bb_rr WHERE as_of_date = :d
              AND td_tn_bb_action_desc IS NOT NULL
        """), {"d": as_of_date}).fetchall():
            if r[0] and r[1]:
                rr_action_map[r[0]] = r[1]
    except Exception:
        pass

    # 2026-10-21: symbols whose Technical BUY SOME is the "reclaim" buy (etl/derive.py Pass 2b) -- low confidence, fill-only.
    reclaim_syms: set[str] = set()
    try:
        reclaim_syms = {r[0] for r in session.execute(text(
            "SELECT tos_symbol FROM drv_tn_td_bb_rr WHERE as_of_date = :d AND reclaim_buy"), {"d": as_of_date}).fetchall()}
    except Exception:
        log.warning("reclaim_buy load failed (no reclaim tags)", exc_info=True)

    # Per-symbol asset_class for sources that bucket by it (PS + ETF/ETFCHG).
    # Keyed by tos_symbol (normalized) — fixes ticker/symbol vs tos_symbol bug.
    asset_class_ps: dict[str, str] = {}
    for r in session.execute(text("""
        SELECT DISTINCT ON (COALESCE(tos_symbol, ticker))
               COALESCE(tos_symbol, ticker) AS sym, asset_class
        FROM hist_ps
        WHERE asset_class IS NOT NULL AND asset_class <> ''
          AND snapshot_date <= :d
        ORDER BY COALESCE(tos_symbol, ticker), snapshot_date DESC
    """), {"d": as_of_date}).fetchall():
        if r[0] and r[1]: asset_class_ps[r[0]] = r[1]

    asset_class_etf: dict[str, str] = {}
    for r in session.execute(text("""
        SELECT DISTINCT ON (COALESCE(tos_symbol, symbol))
               COALESCE(tos_symbol, symbol) AS sym, asset_class
        FROM hist_etf
        WHERE asset_class IS NOT NULL AND asset_class <> ''
          AND snapshot_date <= :d
        ORDER BY COALESCE(tos_symbol, symbol), snapshot_date DESC
    """), {"d": as_of_date}).fetchall():
        if r[0] and r[1]: asset_class_etf[r[0]] = r[1]

    # 2026-11-19, user: size by what the symbol IS (asset class + Yahoo quote type), not by source list.
    # Asset class = drv_technicals (ref_sector) on the derive date; quote type = cache_yahoo_quote.
    _sz_ac: dict[str, str] = {}
    for r in session.execute(text(
            "SELECT tos_symbol, asset_class FROM drv_technicals "
            "WHERE as_of_date = :d AND asset_class IS NOT NULL"), {"d": as_of_date}).fetchall():
        _sz_ac[r[0]] = r[1]
    # 2026-12-07, user: money market funds are sized as Cash, whether or not TOS exports them
    from etl.builder_data import money_market_symbols
    _sz_ac.update({m: "Cash" for m in money_market_symbols(session)})
    _sz_qt: dict[str, str] = {}
    try:
        for r in session.execute(text(
                "SELECT tos_symbol, quote_type FROM cache_yahoo_quote WHERE quote_type IS NOT NULL")).fetchall():
            _sz_qt[r[0]] = r[1]
    except Exception:
        log.warning("quote_type load failed (stock/ETF split falls back to asset class)", exc_info=True)

    _sz_beta: dict[str, float] = {}          # 2026-12-06, user: low-beta stocks (beta <= 0.8) are sized 1.5-4%
    try:
        for r in session.execute(text(
                "SELECT tos_symbol, beta FROM drv_fundamentals WHERE as_of_date = :d AND beta IS NOT NULL"), {"d": as_of_date}).fetchall():
            _sz_beta[r[0]] = float(r[1])
    except Exception:
        session.rollback()
        log.warning("beta load failed (low-beta sizing skipped)", exc_info=True)

    def _category_for(sym, win_src, fallback):
        """Resolve ref_asset_allocation lookup key.
        PS     → hist_ps.asset_class (must map to a row, else fallback)
        ETF    → hist_etf.asset_class (must map to a row, else fallback)
        ETFCHG → 1) 'ETFCHG' row if present
                 2) hist_etf.asset_class for the symbol (must map to a row)
                 3) 'ETF' row if present
                 4) fallback
        else  → fallback (ref_outlook_source.position_category)

        A symbol's asset_class is used only when it actually maps to a
        ref_asset_allocation row. A present-but-unmapped class falls through
        to the fallback (and logs a warning) instead of silently sizing to $0."""
        def _use_ac(ac):
            # Return ac (post-alias) if it maps to an allocation row; else warn + None.
            if not ac:
                return None
            if alloc_has(STOCKS):
                return None   # by-class table in use (2026-11-19): size_class() decides, no legacy warnings
            ac = _norm_asset_class(ac)
            if alloc_has(ac):
                return ac
            log.warning("derive_actionable: %s asset_class %r for %s has no "
                        "ref_asset_allocation row; using fallback %r",
                        win_src, ac, sym, fallback)
            try:
                from etl.warnings import add_warning
                add_warning(session, "actionable",
                            f"{sym}: {win_src} asset_class '{ac}' has no "
                            f"ref_asset_allocation row — sized via fallback "
                            f"'{fallback}'",
                            as_of_date=as_of_date, symbol=sym,
                            code="UNMAPPED_ASSET_CLASS")
            except Exception:
                log.exception("add_warning failed (continuing)")
            return None
        if win_src == "PS":
            hit = _use_ac(asset_class_ps.get(sym))
            if hit: return hit
        elif win_src == "ETF":
            hit = _use_ac(asset_class_etf.get(sym))
            if hit: return hit
        elif win_src == "ETFCHG":
            if alloc_has("ETFCHG"): return "ETFCHG"
            hit = _use_ac(asset_class_etf.get(sym))
            if hit: return hit
            if alloc_has("ETF"): return "ETF"
        return fallback

    # Source priority lookup for tie-breaking and fallback category
    src_priority = {}
    src_category = {}
    for r in session.execute(text("""
        SELECT source_code, investment_priority, position_category
        FROM ref_outlook_source
    """)).fetchall():
        src_priority[r[0]] = int(r[1])
        src_category[r[0]] = r[2]

    # Periodic sources look up to the live ceiling (same one their derive step
    # uses) so a same-day file shows before the anchor advances.
    # Load all per-source actions for this date.
    # Periodic sources (ETF/II/SSS/PS) store actions with their period's snapshot date,
    # not the current derive date. Map to their effective snapshot dates like v_outlook_changes does.
    source_dates_sql = text("""
        WITH source_snapshot_dates AS (
            SELECT DISTINCT source_code,
                   CASE
                       WHEN source_code = 'ETF' THEN
                           (SELECT MAX(as_of_date) FROM drv_outlook_action doa1
                            WHERE doa1.source_code = 'ETF'
                              AND as_of_date <= :ceil)
                       WHEN source_code = 'II' THEN
                           (SELECT MAX(as_of_date) FROM drv_outlook_action doa2
                            WHERE doa2.source_code = 'II'
                              AND as_of_date <= :ceil)
                       WHEN source_code = 'SSS' THEN
                           (SELECT MAX(as_of_date) FROM drv_outlook_action doa3
                            WHERE doa3.source_code = 'SSS'
                              AND as_of_date <= :ceil)
                       WHEN source_code = 'PS' THEN
                           (SELECT MAX(as_of_date) FROM drv_outlook_action doa4
                            WHERE doa4.source_code = 'PS'
                              AND as_of_date <= :ceil)
                       WHEN source_code = 'RR' THEN
                           (SELECT MAX(as_of_date) FROM drv_outlook_action doa5
                            WHERE doa5.source_code = 'RR'
                              AND as_of_date <= :ceil)
                       WHEN source_code = 'GOANY' THEN
                           (SELECT MAX(as_of_date) FROM drv_outlook_action doa6
                            WHERE doa6.source_code = 'GOANY'
                              AND as_of_date <= :ceil)
                       ELSE :d
                   END AS effective_date
            FROM (SELECT DISTINCT source_code FROM drv_outlook_action) sources
        )
        SELECT doa.tos_symbol, doa.source_code, doa.base_weight, doa.prev_weight, doa.prev_date,
               doa.weight_delta, doa.held_today, doa.action, doa.action_reason, doa.category,
               doa.analyst_rank, doa.as_of_date, doa.source_snapshot_date
        FROM drv_outlook_action doa
        JOIN source_snapshot_dates ssd ON doa.source_code = ssd.source_code
        WHERE doa.as_of_date = ssd.effective_date
        ORDER BY doa.tos_symbol, doa.source_code
    """)
    all_actions = session.execute(
        source_dates_sql,
        {"d": as_of_date, "ceil": position_ceiling(session, as_of_date)}).mappings().all()

    # Group by symbol
    by_sym: dict[str, list[dict]] = {}
    for r in all_actions:
        by_sym.setdefault(r["tos_symbol"], []).append(dict(r))

    # 2026-10-14, user: SSS now arrives daily, and only the newest file's rows are read above,
    # so a "dropped from SSS list" REMOVE was visible for one day only (NVDA, AMAT). Keep a
    # recent SSS REMOVE visible for _SSS_REMOVE_KEEP_DAYS (the SSSCHG window) unless the stock
    # is back on the newest list (or already has a row there).
    _sss_dates = [r["as_of_date"] for r in all_actions if r["source_code"] == "SSS"]
    if _sss_dates:
        _sss_eff = max(_sss_dates)
        _on_now = {r["tos_symbol"] for r in all_actions if r["source_code"] == "SSS"}
        _seen: set = set()
        for r in session.execute(text("""
            SELECT tos_symbol, source_code, base_weight, prev_weight, prev_date,
                   weight_delta, held_today, action, action_reason, category,
                   analyst_rank, as_of_date, source_snapshot_date
            FROM drv_outlook_action
            WHERE source_code = 'SSS' AND action = 'REMOVE'
              AND as_of_date < :eff
              AND as_of_date >= CAST(:eff AS date) - CAST(:keep AS integer)
            ORDER BY as_of_date DESC
        """), {"eff": _sss_eff, "keep": _SSS_REMOVE_KEEP_DAYS}).mappings().all():
            if r["tos_symbol"] in _on_now or r["tos_symbol"] in _seen:
                continue
            _seen.add(r["tos_symbol"])
            by_sym.setdefault(r["tos_symbol"], []).append(dict(r))

    # 2026-10-09, user rule: a held PS drop is evaluated HERE (read time, every
    # derive) not when the row was written, because RR/price/Trade line change
    # daily while the stored REMOVE row is frozen at the PS snapshot date.
    # Default HOLD (PS steps aside); stays REMOVE only if RR not Bullish, price
    # below Trade line, or >= ps_drop_sell_pct below its close at the drop.
    # 2026-10-14, user: an SSS drop is judged the same way ("make SSS like PS").
    _ps_drops: dict = {}
    for _sym, _acts in by_sym.items():
        for _a in _acts:
            _lbl = ("PS" if (_a["source_code"] == "PS"
                             and (_a["action_reason"] or "").startswith("dropped from list"))
                    else "SSS" if (_a["source_code"] == "SSS"
                                   and (_a["action_reason"] or "").startswith("dropped from SSS list"))
                    else None)
            if _lbl and _a["action"] == "REMOVE" and _a["held_today"]:
                _ps_drops.setdefault((_lbl, _a["as_of_date"]), []).append((_sym, _a))
    for (_lbl, _snap), _items in _ps_drops.items():
        _verd = _ps_drop_verdicts(session, as_of_date, _snap, [x[0] for x in _items], _lbl)
        for _sym, _a in _items:
            if _sym in _verd:
                _a["action"], _a["action_reason"] = _verd[_sym]

    # 2026-09-21, user-directed: SSS and SSSCHG are not two independently-
    # weighted signals -- they're two extracts of the SAME near-daily SSS
    # feed (SSSCHG = daily added/removed-only categorization; SSS = the
    # full-list reprocess, done weekly). SOURCE_ORDER's fixed SSSCHG>SSS
    # priority let a stale SSSCHG event outrank a fresher SSS read on held
    # rows (whose winner sort ignores date entirely -- see _order() below).
    # Merge them here, before either enters src_actions/candidates, so
    # every downstream use (winner selection, the popover's driven-by list,
    # source_actions JSONB) sees one candidate for this pair: whichever has
    # the more recent effective date. Every other source's priority is
    # unaffected.
    for sym, actions in by_sym.items():
        sss = next((a for a in actions if a["source_code"] == "SSS"), None)
        chg = next((a for a in actions if a["source_code"] == "SSSCHG"), None)
        if sss and chg:
            sss_dt = sss["source_snapshot_date"] or sss["as_of_date"]
            chg_dt = chg["source_snapshot_date"] or chg["as_of_date"]
            drop = "SSS" if (chg_dt or date.min) >= (sss_dt or date.min) else "SSSCHG"
            by_sym[sym] = [a for a in actions if a["source_code"] != drop]

    # Augment with my_stocks symbols that have no actions today
    for sym in my_stocks:
        by_sym.setdefault(sym, [])

    # Drv_stks (rules engine fires) keyed by tos_symbol
    stks = {}
    for r in session.execute(text("""
        SELECT tos_symbol, description, sector, asset_class, triggered_composite_ids
        FROM drv_stks
        WHERE as_of_date = :d
    """), {"d": as_of_date}).mappings().all():
        stks[r["tos_symbol"]] = dict(r)

    # ─── Buy-signal advisory warnings (2026-08-10) ─────────────────────────
    # Annotation only, same spirit as low_confidence -- never changes
    # consolidated_action/final_code. User: "I should only buy a stock if
    # above trade/trend and at LRR ... can we have them as warnings in case
    # of buys instead of adding a concrete rule?"
    low_lrr_by_sym: dict[str, Optional[int]] = {}
    for r in session.execute(text("""
        SELECT tos_symbol, low_lrr FROM drv_cat_atomic_input WHERE as_of_date = :d
    """), {"d": as_of_date}).mappings().all():
        low_lrr_by_sym[r["tos_symbol"]] = r["low_lrr"]

    # "This leg" = since the most recent date the symbol's price closed
    # at/above TRR. Bounded to 200 trading days back (drv_quote/drv_rr
    # history currently runs ~7 months) -- a legitimate leg is never that
    # old in practice, and an unbounded scan would only get more expensive
    # as history accumulates. Uses real Buy transactions (hist_cst.action=
    # 'Buy' / hist_ft.action_kind='BUY'), not app-logged actions, per user:
    # "use my actual buy imports (i am not using logged actions)".
    added_this_leg_by_sym: dict[str, bool] = {}
    for r in session.execute(text("""
        WITH leg_start AS (
            SELECT DISTINCT ON (q.tos_symbol) q.tos_symbol, q.as_of_date AS leg_start_date
            FROM drv_quote q
            JOIN drv_rr r ON r.tos_symbol = q.tos_symbol AND r.as_of_date = q.as_of_date
            WHERE q.as_of_date <= :d AND q.as_of_date >= :d - 200
              AND r.trr IS NOT NULL AND q.last_price >= r.trr
            ORDER BY q.tos_symbol, q.as_of_date DESC
        )
        SELECT ls.tos_symbol,
               EXISTS (
                   SELECT 1 FROM hist_cst c WHERE c.tos_symbol = ls.tos_symbol
                     AND c.action = 'Buy' AND c.trade_date > ls.leg_start_date AND c.trade_date <= :d
                   UNION ALL
                   SELECT 1 FROM hist_ft f WHERE f.tos_symbol = ls.tos_symbol
                     AND f.action_kind = 'BUY' AND f.trade_date > ls.leg_start_date AND f.trade_date <= :d
               ) AS added_this_leg
        FROM leg_start ls
    """), {"d": as_of_date}).mappings().all():
        added_this_leg_by_sym[r["tos_symbol"]] = bool(r["added_this_leg"])

    # Load action-type rule groups so we can fold rule-engine signals into the
    # actionable mix alongside the outlook-source signals.  A group fires for
    # a symbol when its member composites (per the AND/OR logic) all fire on
    # that symbol's drv_stks.triggered_composite_ids list.  Groups with
    # group_type='action' contribute a candidate action; group_type='logical'
    # groups are evaluated only as nested members of action groups.
    action_groups = session.execute(text("""
        SELECT rule_group_code, action_label, priority, category
        FROM ref_trig_rule_group
        WHERE deprecated_at IS NULL
          AND group_type = 'action'
          AND action_label IS NOT NULL
    """)).mappings().all()
    from etl.rule_groups import eval_rule_group  # lazy import — avoids cycle

    # Cross-asset rules (2026-09-01, user request) -- multi-symbol RR-
    # position conditions the atomic engine above can't express (e.g.
    # "Bonds and USD at TRR, Gold at LRR -> buy Gold"). Evaluated daily by
    # etl/derive_cross_asset_rules.py -> drv_cross_asset_signal; a fired row
    # here is folded into a symbol's candidate list the exact same way a
    # fired rule GROUP is below (group_candidates), just keyed by
    # target_symbol instead of being evaluated per-symbol against
    # drv_stks. Priority 60: below every real outlook source and action
    # rule group (all <=10 in practice) so a fired cross-asset rule only
    # wins on a symbol nothing else has an opinion on, never overrides a
    # real signal -- these are cross-market context, not this symbol's own
    # technicals/fundamentals.
    CROSS_ASSET_PRIORITY = 60
    cross_asset_by_symbol: dict = {}
    for r in session.execute(text("""
        SELECT rule_code, target_symbol, target_action, description
        FROM drv_cross_asset_signal
        WHERE as_of_date = :d AND fired = TRUE
          AND mode = 'actionable' AND target_symbol IS NOT NULL
    """), {"d": as_of_date}).mappings().all():
        cross_asset_by_symbol.setdefault(r["target_symbol"], []).append(dict(r))

    # Wipe today
    session.execute(text("DELETE FROM drv_actionable WHERE as_of_date = :d"), {"d": as_of_date})
    from etl.warnings import clear_screen_warnings
    clear_screen_warnings(session, "actionable", as_of_date)

    insert_sql = text("""
        INSERT INTO drv_actionable
          (as_of_date, tos_symbol, description, sector,
           consolidated_action, winning_source, winning_priority,
           position_category, asset_class, source_asset_class,
           target_min_dollar, target_max_dollar,
           units_dollar, maintain_min, suggested_target_dollar,
           held_today, current_position_dollar, in_my_list,
           rules_engine_fires, source_actions, suppressed_reason,
           triggered_group_ids, trig_action,
           stop_level, stop_signal, source_run_id,
           final_action, final_code, final_side,
           fc_strength, fc_confidence, fc_feasible, priority_rank,
           stop_breached, low_confidence, reclaim_buy, fc_signal_code,
           warn_not_at_lrr, warn_added_this_leg,
           conviction_hold, conviction_note, conviction_direction,
           stop_proximity_sd, stop_proximity_line,
           trade_line_value, trend_line_value,
           winning_source_rank, winning_source_edge,
           unproven_sell_suppressed, why_card)
        VALUES
          (:d, :sym, :desc, :sect,
           :ca, :ws, :wp,
           :cat, :ac, :sac, :tmin, :tmax,
           :unit, :mm, :stgt,
           :held, :curr, :iml,
           CAST(:fires AS JSONB), CAST(:srca AS JSONB), :supp,
           CAST(:groups AS JSONB), :trig,
           :stop, :stop_signal, :rid,
           :f_action, :f_code, :f_side,
           :f_strength, :f_confidence, :f_feasible, :f_priority,
           :stop_breached, :low_confidence, :reclaim_buy, :fc_signal_code,
           :warn_lrr, :warn_leg,
           :conviction_hold, :conviction_note, :conviction_direction,
           :stop_prox_sd, :stop_prox_line,
           :trade_line, :trend_line,
           :win_src_rank, :win_src_edge,
           :unproven_sell_suppressed, CAST(:why_card AS JSONB))
    """)

    rows_written = 0
    batch: list[dict] = []
    accts_by_sym: dict[str, list] = {}   # per-account sizes, for the sell overlay's ordering amount
    for sym, src_actions in by_sym.items():
        # 2026-10-20, user: an SSS "weight fell" REDUCE is a WARNING only -- it no longer competes for the consolidated action
        # or counts as sell evidence. It stays in source_actions (flag warning_only) so the grid and popup can show it.
        # SSS "dropped from list" is a REMOVE and is unchanged.
        # 2026-10-26, user: a PS "rank degraded" REDUCE is a warning only (like SSS weight-fell): shown, never counted.
        src_all = src_actions
        _rr_now = rr_action_map.get(sym)
        src_actions = [a for a in src_all if not _is_warning_only(a, _rr_now)]
        # ─── Evaluate rule groups against this symbol's fired composites ───
        # Build composite_results = {composite_code: True} from drv_stks.
        fired_composites = set()
        stk_fires = (stks.get(sym, {}) or {}).get("triggered_composite_ids") or []
        for t in stk_fires:
            if isinstance(t, dict):
                cid = t.get("rule_id")
                if cid:
                    fired_composites.add(cid)
        composite_results = {c: True for c in fired_composites}

        # ─── TASK_118 Part A: low_confidence annotation ────────────────────
        # True when this symbol's ONLY sell-side evidence is a fired composite
        # in v_unproven_sell_rules — no source (PS/ETF/RR/SSS/II/CALL) emitted
        # a REMOVE/REDUCE, and no fired SELL composite is proven. Diagnostic
        # flag only; does not touch consolidated_action or any BUY-side logic.
        fired_sell_composites = [
            c for c in fired_composites
            if rule_scorecard.get(c, {}).get("direction") == "SELL"
        ]
        has_proven_sell = any(
            rule_scorecard.get(c, {}).get("confidence") == "proven"
            for c in fired_sell_composites
        )
        has_unproven_sell = any(c in unproven_sell_ids for c in fired_sell_composites)
        sell_srcs = {
            str(a["source_code"]).upper() for a in src_actions
            if a["action"] in ("REMOVE", "REDUCE")
        }
        # A sell from a source outside the weak list is real evidence: no demotion.
        kept_source_sell = any(c not in lowconf_sell_sources for c in sell_srcs)
        has_weak_source_sell = bool(sell_srcs) and not kept_source_sell
        low_confidence = (
            (has_unproven_sell or has_weak_source_sell)
            and not has_proven_sell and not kept_source_sell
        )

        triggered_groups: list[dict] = []  # for the JSONB column + trig_action
        group_candidates: list[dict] = []  # synthetic actions for consolidated_action
        for g in action_groups:
            grp_code = g["rule_group_code"]
            label    = g["action_label"]
            grp_prio = g["priority"]
            try:
                fired, action, _ = eval_rule_group(session, grp_code,
                                                   composite_results, {})
            except Exception as e:
                log.warning("rule group %s eval failed for %s: %s", grp_code, sym, e)
                continue
            if not fired:
                continue
            triggered_groups.append({
                "rule_group_code": grp_code,
                "action": action or label,
                "priority": grp_prio,
                "category": g.get("category"),
            })
            # Only groups with consolidated-action vocab feed the winner sort.
            # BuySell-vocab groups (SA, SS, BM, …) contribute to trig_action only.
            if label not in ACTION_RANK:
                continue
            # Treat each fired group as a synthetic per-source action so the
            # existing tie-break logic still applies. Use a 'RULES:' source
            # prefix and the group's priority (which is *lower=stronger* by
            # convention) so groups can outrank outlook sources when intended.
            group_candidates.append({
                "action":       action or label,
                "source_code":  f"RULES:{grp_code}",
                "_group_prio":  grp_prio if grp_prio is not None else 500,
            })

        # ─── Cross-asset rules (2026-09-01) ───
        # Same treatment as a fired action rule group just above -- a
        # synthetic candidate in group_candidates so it can win
        # consolidated_action, and an entry in triggered_groups so it's
        # visible/traceable via the same triggered_group_ids JSONB column
        # (tagged "cross_asset": True to tell the two apart). Not part of
        # trig_action (BuySell vocabulary) -- these rules speak the
        # consolidated_action vocabulary (ADD/INCREASE/...) only.
        for r in cross_asset_by_symbol.get(sym, []):
            action = r["target_action"]
            triggered_groups.append({
                "rule_group_code": r["rule_code"],
                "action": action,
                "priority": CROSS_ASSET_PRIORITY,
                "category": None,
                "cross_asset": True,
                "description": r["description"],
            })
            if action in ACTION_RANK:
                group_candidates.append({
                    "action":      action,
                    "source_code": f"CROSS:{r['rule_code']}",
                    "_group_prio": CROSS_ASSET_PRIORITY,
                })

        # ─── Compute trig_action from fired rule groups (BuySell vocabulary) ───
        # For each fired group, look up its action_label in the BuySell score
        # map (SA=-10, STM=-9, SS=-8, BMN=8, BS=9, BM=10 etc.).
        # Bearish wins: if any negative scores, take the group with the min score.
        # Otherwise take the group with the max (most bullish) score.
        trig_action = None
        if triggered_groups and buysell_scores:
            scored = [
                (g["action"], buysell_scores[g["action"]])
                for g in triggered_groups
                if g.get("action") and g["action"] in buysell_scores
            ]
            if scored:
                neg = [(a, s) for a, s in scored if s < 0]
                pos = [(a, s) for a, s in scored if s > 0]
                if neg:
                    trig_action = min(neg, key=lambda x: x[1])[0]
                elif pos:
                    trig_action = max(pos, key=lambda x: x[1])[0]

        # ─── Pick the winning action ───
        # Held symbol  → fixed source order PS>ETF>RR>SSS>II>CALL.
        # Not-held     → latest update wins; tie on date → source order.
        # Rule-group candidates keep their group priority and rank after the six sources.
        _held_now = holdings.get(sym, 0.0) > 0

        for gc in group_candidates:
            gc["_update_date"] = as_of_date    # rule groups fire on the current derive date

        def _order(a):
            if "_group_prio" in a:
                return a["_group_prio"]
            src = a["source_code"]
            # 2026-10-14, user: an SSS "dropped from list" removal ranks like a PS drop.
            if (src == "SSS" and a.get("action") == "REMOVE"
                    and (a.get("action_reason") or "").startswith("dropped from SSS list")):
                src = "PS"
            # 2026-12-10, user: an ETF Pro REMOVE (dropped from the list, or listed short) drives the call like a PS drop. It takes
            # PS's place, half a step ahead so it also beats a PS ADD/INCREASE on the same stock (ITB, IAK); RTA/TOP5/SSSCHG still outrank it.
            _etf_remove = (src == "ETF" and a.get("action") == "REMOVE")
            if _etf_remove:
                src = "PS"
            _adj = -0.5 if _etf_remove else 0
            if source_order_mode == "measured" and src in source_precedence:
                p = source_precedence[src]
                if p.get("measured_rank") is not None:
                    return p["measured_rank"] + _adj
                return p.get("static_rank", SOURCE_ORDER.get(src, 99)) + _adj
            return SOURCE_ORDER.get(src, 99) + _adj

        def _upd_ord(a):                       # higher = more recent
            d = a.get("_update_date") or a.get("source_snapshot_date") or a.get("as_of_date")
            return d.toordinal() if d else 0

        candidates = [a for a in src_actions if a["action"] in ACTION_RANK] + group_candidates

        # ─── TASK_141 Part A: enforce (don't just annotate) unproven sell ──
        # `low_confidence` (computed above) is already exactly the right
        # condition: this symbol's ONLY sell-side evidence is a fired
        # composite in v_unproven_sell_rules -- no source-driven REMOVE/
        # REDUCE (source_driven_sell False) and no proven sell rule backing
        # it. That means source_driven_sell=False already guarantees no
        # src_actions REMOVE/REDUCE is present, so any REMOVE/REDUCE
        # candidate left at this point is a group_candidate backed only by
        # the unproven rule. Under 'suppress', drop those candidates before
        # the sort so they cannot win consolidated_action. The original
        # action + rule ids are untouched in source_actions/
        # triggered_group_ids (built from src_actions/triggered_groups, not
        # from this filtered `candidates` list) -- the drilldown still shows
        # what the system would have said.
        unproven_sell_suppressed = False
        if unproven_sell_mode == "suppress" and low_confidence:
            _kept = [a for a in candidates if a["action"] not in ("REMOVE", "REDUCE")]
            if len(_kept) != len(candidates):
                unproven_sell_suppressed = True
                candidates = _kept

        # 2026-10-29, user: an outdated TOP5/RTA call (window passed or price broke Trade/Trend since) stays visible in
        # source_actions but cannot drive the headline. 2026-11-30: removed BEFORE the CALL rule below, so an outdated
        # call no longer counts as "another source" (it used to set CALL aside and then drop out itself -- CELH).
        candidates = [a for a in candidates
                      if not (a.get("action_reason") or "").startswith("OUTDATED")]

        # 2026-10-28, user: CALL only drives the action when no other source
        # has one. With any other source present CALL still shows in
        # source_actions (supports/opposes) but cannot win the headline.
        if any(a["source_code"] != "CALL" for a in candidates if "_group_prio" not in a):
            candidates = [a for a in candidates if a.get("source_code") != "CALL"]

        winning_source = None
        winning_priority = None
        winning_source_rank = None
        winning_source_edge = None
        consolidated = None
        if candidates:
            if _held_now:
                candidates.sort(key=_order)                            # source order
            elif source_order_mode == "measured":
                # TASK_140 item 5: today's not-held sort (-latest_update,
                # source_order) structurally favours CALL, the highest-
                # volume/lowest-edge feed. Under 'measured', rank first,
                # recency as tie-break. 'static' mode keeps the old sort
                # exactly (branch below), unchanged.
                candidates.sort(key=lambda a: (_order(a), -_upd_ord(a)))
            else:
                candidates.sort(key=lambda a: (-_upd_ord(a), _order(a)))  # latest update, tie→order
            winner = candidates[0]
            consolidated = winner["action"]
            winning_source = winner["source_code"]
            winning_priority = _order(winner)
            winning_source_rank = winning_priority
            _wp = source_precedence.get(winning_source)
            if _wp and _wp.get("buy_edge_20d") is not None:
                winning_source_edge = float(_wp["buy_edge_20d"])

        # ─── Decide category for sizing ───
        # For PS / ETF / ETFCHG winners, the lookup key is the per-symbol
        # asset_class (Defensive / Offensive / etc.), NOT the literal 'PS' or 'etf'.
        category = None
        if winning_source:
            category = _category_for(sym, winning_source, src_category.get(winning_source))
        else:
            # No action fired — pick the lowest-priority source that covered this symbol
            cover = [a for a in src_actions if a["category"]]
            if cover:
                cover.sort(key=lambda a: src_priority.get(a["source_code"], 999))
                fallback_src = cover[0]["source_code"]
                category = _category_for(sym, fallback_src, cover[0]["category"])
        # 2026-11-19, user: the allocation row is chosen by asset class / stock vs ETF / Signal Strength
        # (etl/size_class.py). The old source-list category is only the fallback when the new rows are absent.
        _on_srcs = {str(a["source_code"]).upper() for a in src_all if a.get("action") != "REMOVE"}
        _sc = size_class(_sz_ac.get(sym), _sz_qt.get(sym), _on_srcs, category, _sz_beta.get(sym))
        if _sc == STOCKS_LOW_BETA and not alloc_has(_sc):
            _sc = STOCKS            # the low-beta row is not in the table yet: size as a regular stock
        if _sc is not None and alloc_has(_sc):
            category = _sc
        elif alloc_has(STOCKS):
            category = None            # new table in use and symbol unclassifiable: no sizing (as before)
        # ─── Current state ───
        held_dollar = holdings.get(sym, 0.0)      # what you hold, added across accounts (a summary figure only)
        held_today  = held_dollar > 0
        in_my_list  = sym in my_stocks

        # ─── Per-account sizes (2026-11-25: never added across accounts) ───
        _accts = []
        if category and _acct_sizer is not None:
            _accts = [{"held": float(x["held"]), "min": float(x["mn"]), "max": float(x["mx"]),
                       "unit": float(x["un"])} for x in _acct_sizer(sym, category)]
        accts_by_sym[sym] = _accts

        # ─── Position-aware suppression ───
        # Marks the row with a suppressed_reason; the action itself is preserved so the user can see what the
        # system would have recommended. Applies only when EVERY account has nothing to do.
        if consolidated == "REMOVE" and not held_today:
            suppressed = "NOT HELD — nothing to remove"
        else:
            suppressed = stock_suppression(consolidated, held_today, _accts)

        # TASK_141: unproven-sell suppression reason, same pattern as the
        # position-aware reasons just above (NOT HELD / AT CEILING / AT
        # FLOOR). By this point `consolidated` is no longer REMOVE/REDUCE
        # (that candidate was excluded before the sort), so none of the
        # branches above could have set `suppressed` for it — set it here,
        # but don't clobber a reason some other branch already found.
        if unproven_sell_suppressed and not suppressed:
            suppressed = "UNPROVEN SELL"

        # ─── Suppress edge cases ───
        # Keep the row when any source emitted a real action (ADD/REMOVE/
        # INCREASE/REDUCE) even if none won the consolidated slot (e.g. a
        # not-held PS REMOVE that was excluded from the winner contest).
        has_other_signal = any(
            a["action"] in ("REMOVE", "REDUCE", "INCREASE", "ADD")
            for a in src_all
        )
        if (not consolidated and not in_my_list and not held_today
                and not has_other_signal):
            # Skip entirely — nothing interesting
            continue

        # ─── Build display payloads ───
        rules_fires = (stks.get(sym, {}) or {}).get("triggered_composite_ids") or []
        source_actions_payload = []
        for a in sorted(src_all, key=lambda x: src_priority.get(x["source_code"], 999)):
            source_actions_payload.append({
                "warning_only": _is_warning_only(a, rr_action_map.get(sym)),
                "source":      a["source_code"],
                "action":      a["action"],
                "weight":      float(a["base_weight"]) if a["base_weight"] is not None else None,
                "prev_weight": float(a["prev_weight"]) if a["prev_weight"] is not None else None,
                "prev_date":   a["prev_date"].isoformat() if a["prev_date"] else None,
                "weight_delta": float(a["weight_delta"]) if a["weight_delta"] is not None else None,
                "reason":      a["action_reason"],
                "held_today":  bool(a.get("held_today") or False),
                "analyst_rank": a.get("analyst_rank"),
                "snapshot_date": (a["source_snapshot_date"] or a["as_of_date"]).isoformat() if (a["source_snapshot_date"] or a["as_of_date"]) else None,
            })

        # Capture the actual source asset_class (from hist_ps, hist_etf, or drv_ma)
        source_ac = None
        if winning_source == "PS":
            source_ac = asset_class_ps.get(sym)
        elif winning_source in ("ETF", "ETFCHG"):
            source_ac = asset_class_etf.get(sym)
        # For other sources (RR, SSS, II, etc.), asset_class comes from drv_ma lookup

        # Task 8 / 2026-08-12: compute stop_signal for BUY-family, held, and
        # SELL-family rows (stop_level, the old $ price, is retired).
        _show_stop = (
            held_today
            or consolidated in ("INCREASE", "ADD", "REMOVE", "REDUCE")
        )
        stop_signal_val = _compute_stop_signal(sym) if _show_stop else None

        # ─── TASK_119: stop-consistency flag ───────────────────────────────
        # A held position flagged 'TD STM' or 'TN SA' (price sustained below
        # its Trade/Trend line) is always flagged. ADD/INCREASE also get
        # suppressed_reason overridden so the user sees why the effective
        # action was downgraded to HOLD. 'TD BM'/'TD BMN' (buy-side signals)
        # never count as a breach.
        stop_breached = False
        if held_today and stop_signal_val in ("TD STM", "TN SA"):
            stop_breached = True   # flag only (2026-10-26): no longer overrides suppressed_reason or the Final Call

        # ─── Proximity-to-stop (2026-08-20) ────────────────────────────
        # Only meaningful for a held position not already breached -- an
        # early warning while price is still drifting toward its line, not
        # a duplicate of stop_breached. See db/baseline.sql's migration
        # comment for the full rationale (HV-normalized, not raw %).
        stop_proximity_sd = None
        stop_proximity_line = None
        if held_today and not stop_breached:
            _px = _last_price.get(sym)
            _hvv = _hv.get(sym)
            _trade = _trade_val.get(sym)
            _trend = _trend_val.get(sym)
            if _px is not None and _hvv is not None and _hvv > 0:
                _daily_move = _px * _hvv / (252 ** 0.5)
                if _daily_move > 0:
                    _candidates = []
                    if _trade is not None and _px > _trade:
                        _candidates.append(((_px - _trade) / _daily_move, "TD"))
                    if _trend is not None and _px > _trend:
                        _candidates.append(((_px - _trend) / _daily_move, "TN"))
                    if _candidates:
                        # Trend is the more severe break (see
                        # _compute_stop_signal) -- prefer reporting it on a
                        # near-tie (within 0.05 SD) instead of whichever
                        # happens to sort first.
                        _candidates.sort(key=lambda c: c[0])
                        _best_sd, _best_line = _candidates[0]
                        if len(_candidates) > 1:
                            _other_sd, _other_line = _candidates[1]
                            if _other_line == "TN" and (_other_sd - _best_sd) < 0.05:
                                _best_sd, _best_line = _other_sd, _other_line
                        stop_proximity_sd = round(_best_sd, 2)
                        stop_proximity_line = _best_line

        # ─── TASK_53: Compute final_call + priority_rank at derive time ───
        rr_act = rr_action_map.get(sym)
        fc = _compute_final_call(
            consolidated_action=consolidated,
            rr_action=rr_act,
            held_today=held_today,
            current_position_dollar=held_dollar,
            target_max_dollar=None,
            stop_breached=stop_breached,
            bypass_technical=(winning_source == "RTA"),
            low_confidence=low_confidence,
            unproven_sell_mode=unproven_sell_mode,
        )
        # 2026-10-21: a reclaim buy is low confidence -- never "high"; tagged on the row (drv_actionable.reclaim_buy) for the grid.
        is_reclaim = sym in reclaim_syms and fc["final_side"] == "buy"
        if is_reclaim:
            # ...and never bigger than BUY SOME (a BUY TO MIN, e.g. a stock not held, stays as it is).
            if fc["final_code"] == "BM":
                _bl, _bc, _bs = _action_display("BS")
                fc.update({"final_action": _bl, "final_code": _bc, "final_side": _bs, "fc_strength": _FC_SCALE.get("BS", 2)})
            if fc["fc_confidence"] == "high":
                fc["fc_confidence"] = "mixed"
        # User decision 2026-09-15: suppressed (ALREADY ESTABLISHED/AT
        # CEILING/...) is computed off the Sources-side consolidated_action
        # above, purely to silence redundant *buy* noise -- it must never
        # hide a row whose reconciled Final Call actually came out SELL
        # (Technical/rules overrode a Sources ADD/INCREASE). Confirmed cases:
        # ILMN (ALREADY ESTABLISHED), TXG/OIH (AT CEILING).
        if suppressed and fc["final_side"] == "sell":
            suppressed = None
        # 2026-12-15, user: an ADD with a Buy More Final Call buys on up to the maximum, so "already established" no longer applies.
        if suppressed and suppressed.startswith("ALREADY ESTABLISHED") and (fc["final_code"] or "").upper() == "BM" \
                and any(account_trade(fc["final_code"], consolidated, x["held"], x["min"], x["max"], x["unit"],
                                  lists_add(source_actions_payload))[0] > 0 for x in _accts):
            suppressed = None
        # priority_rank mirrors JS _computePriority: seq * 1e6 + amt.
        # amt = the largest single-account buy or sell (ordering only; amounts are never added).
        _amt = max((max(account_trade(fc["final_code"], consolidated, x["held"], x["min"], x["max"],
                                      x["unit"], lists_add(source_actions_payload))[:2]) for x in _accts), default=0.0)
        fc_code_upper = (fc["final_code"] or "").upper()
        if fc_code_upper == "SO":  # OVER_MAX synthetic maps to SO for seq lookup
            _seq_key = "SO"
        else:
            _seq_key = fc_code_upper
        _seq = buysell_seq.get(_seq_key, -1.0) if fc["fc_feasible"] else -1.0
        priority_rank = _seq * 1e6 + _amt

        # ─── Buy-signal advisory warnings ──────────────────────────────────
        # Only meaningful on a buy-side Final Call -- a HOLD/sell row is
        # never "not at LRR" or "already added this leg" in any actionable
        # sense, so both stay False off that gate regardless of the
        # underlying low_lrr/leg data.
        warn_not_at_lrr = False
        warn_added_this_leg = False
        if fc["final_side"] == "buy":
            _low_lrr = low_lrr_by_sym.get(sym)
            warn_not_at_lrr = _low_lrr is not None and _low_lrr != 3
            warn_added_this_leg = added_this_leg_by_sym.get(sym, False)

        # ─── 2026-08-14: conviction_hold annotation ─────────────────────────
        # 2026-08-15: direction added ('HOLD'/'AVOID') — see conviction_by_sym above.
        _conviction = conviction_by_sym.get(sym)
        conviction_note = _conviction[0] if _conviction else None
        conviction_direction = _conviction[1] if _conviction else None
        conviction_hold = conviction_note is not None

        # ─── 2026-10-20: plain-English "Why this action" card (etl/why_card.py) ───
        try:
            from etl.why_card import build_why_card
            _card = build_why_card({
                "consolidated": consolidated, "winning_source": winning_source,
                "sources": source_actions_payload, "rr_action": rr_act,
                "trail": tech_trail_map.get(sym), "held_today": held_today, "held_dollar": held_dollar,
                "stop_breached": stop_breached, "stop_signal": stop_signal_val,
                "suppressed": suppressed, "fc": fc, "trig_action": trig_action,
                "groups": triggered_groups, "low_confidence": low_confidence,
            })
            why_card_json = json.dumps(_card)
        except Exception:
            log.warning("why_card build failed for %s", sym, exc_info=True)
            why_card_json = None

        stk = stks.get(sym, {})
        batch.append({
            "d":     as_of_date,
            "sym":   sym,
            "desc":  stk.get("description"),
            "sect":  stk.get("sector"),
            "ca":    consolidated,
            "ws":    winning_source,
            "wp":    winning_priority,
            "win_src_rank": winning_source_rank,
            "win_src_edge": winning_source_edge,
            "unproven_sell_suppressed": unproven_sell_suppressed,
            "cat":   category,
            "ac":    category,
            "sac":   source_ac,
            # 2026-11-25: no combined limits or amounts are stored; per-account ones live in drv_account_size.
            "tmin":  None,
            "tmax":  None,
            "unit":  None,
            "mm":    True,
            "stgt":  None,
            "held":  held_today,
            "curr":  held_dollar,
            "iml":   in_my_list,
            "fires": json.dumps(rules_fires) if rules_fires else None,
            "srca":  json.dumps(source_actions_payload),
            "supp":  suppressed,
            "groups": json.dumps(triggered_groups) if triggered_groups else None,
            "trig":  trig_action,
            "stop":  None,  # 2026-08-12: $ stop_level retired, see stop_signal
            "stop_signal": stop_signal_val,
            "stop_prox_sd":   stop_proximity_sd,
            "stop_prox_line": stop_proximity_line,
            "trade_line":     _trade_val.get(sym),
            "trend_line":     _trend_val.get(sym),
            "rid":   run_id,
            "f_action":     fc["final_action"],
            "f_code":       fc["final_code"],
            "f_side":       fc["final_side"],
            "f_strength":   fc["fc_strength"],
            "f_confidence": fc["fc_confidence"],
            "f_feasible":   fc["fc_feasible"],
            "f_priority":   priority_rank,
            "stop_breached":   stop_breached,
            "low_confidence":  low_confidence,
            "reclaim_buy":     is_reclaim,
            "fc_signal_code":  ("BS" if (is_reclaim and fc.get("fc_signal_code") == "BM") else fc.get("fc_signal_code")),
            "warn_lrr":        warn_not_at_lrr,
            "warn_leg":        warn_added_this_leg,
            "conviction_hold": conviction_hold,
            "conviction_note": conviction_note,
            "conviction_direction": conviction_direction,
            "why_card":        why_card_json,
        })
        rows_written += 1

    # ─── Premature-drop conflict (2026-08-20) ───────────────────────────
    # Enriches every source_actions entry with action='REMOVE' ("dropped
    # from list") with pct_since_drop: the price move from that source's
    # own snapshot_date (its drop date, nearest prior hist_td close) to
    # today's price. Always populated (not just past a threshold) -- the
    # UI shows it next to the drop message on every REMOVE entry and
    # additionally flags it (drop_conflict=true) only when the move is UP
    # past +4% (ref_settings premature_drop_up_pct), since a down move after a drop means the source's call was
    # right, not a conflict. No new column -- folded into the existing
    # source_actions JSONB per entry, read by web/actionable.js's
    # _srcReasonsHtml (grid Sources column) and _actpopDriverBullets
    # (Action popup driver bullets).
    # 2026-10-09: up-move threshold now a setting (was hard-coded 5.0); 4 default.
    try:
        _v = session.execute(text(
            "SELECT setting_value FROM ref_settings WHERE setting_name = 'premature_drop_up_pct'")).scalar()
        _drop_up_pct = float(_v) if _v is not None else 4.0
    except Exception:
        _drop_up_pct = 4.0
    _drop_pairs = set()
    for b in batch:
        for a in json.loads(b["srca"] or "[]"):
            if a.get("action") == "REMOVE" and a.get("snapshot_date"):
                _drop_pairs.add((b["sym"], a["snapshot_date"]))

    _price_at_drop: dict[tuple[str, str], float] = {}
    _drop_pairs_list = list(_drop_pairs)
    _CHUNK = 20  # keeps each generated VALUES-list query modestly sized
    for _i in range(0, len(_drop_pairs_list), _CHUNK):
        chunk = _drop_pairs_list[_i:_i + _CHUNK]
        # CAST(...AS date), not :dN::date -- SQLAlchemy's text() bind-param
        # parser misreads a `::` cast immediately following a named param.
        values_sql = ", ".join(f"(:s{j}, CAST(:d{j} AS date))" for j in range(len(chunk)))
        params = {}
        for j, (sym_, dt_) in enumerate(chunk):
            params[f"s{j}"] = sym_
            params[f"d{j}"] = dt_
        rows = session.execute(text(f"""
            WITH pairs(tos_symbol, drop_date) AS (VALUES {values_sql})
            SELECT p.tos_symbol, p.drop_date, h.last_price
            FROM pairs p
            JOIN LATERAL (
                SELECT last_price FROM hist_td
                WHERE tos_symbol = p.tos_symbol AND export_date <= p.drop_date
                  AND last_price IS NOT NULL
                ORDER BY export_date DESC, sequence DESC LIMIT 1
            ) h ON true
        """), params).fetchall()
        for r in rows:
            _price_at_drop[(r[0], r[1].isoformat())] = float(r[2])

    # 2026-11-30, user: a real-time alert is measured from the price quoted in the alert (saved price if it has none).
    _alert_px = sell_hold.alert_prices(session, [
        (b["sym"], a["snapshot_date"]) for b in batch for a in json.loads(b["srca"] or "[]")
        if a.get("source") == "RTA" and a.get("action") == "REMOVE" and a.get("snapshot_date")])

    if _price_at_drop or _alert_px:
        for b in batch:
            srca_list = json.loads(b["srca"] or "[]")
            changed = False
            for a in srca_list:
                if a.get("action") == "REMOVE" and a.get("snapshot_date"):
                    _key = (b["sym"], a["snapshot_date"])
                    px_drop = (a.get("source") == "RTA" and _alert_px.get(_key)) or _price_at_drop.get(_key)
                    px_now = _last_price.get(b["sym"])
                    if px_drop and px_now:
                        pct = (px_now - px_drop) / px_drop * 100
                        streak = _three_day_up_streak(b["sym"])
                        a["pct_since_drop"] = round(pct, 1)
                        a["up_streak_3d"] = streak
                        # 2026-08-20: flag (drop_conflict) on EITHER the >5%
                        # magnitude check OR a fresh 3-day up-streak -- but
                        # ALWAYS gated on the cumulative move being positive
                        # first. Bug found live: MSFT/CALL was -0.8% since
                        # its drop yet streak-flagged green -- a stock that
                        # dropped hard right after being sold and only
                        # recently ticked up for 3 days is still net
                        # negative since the call; a small bounce inside a
                        # bigger downtrend doesn't make the sell look wrong.
                        a["drop_conflict"] = pct > 0 and ((pct > _drop_up_pct) or streak)
                        changed = True
            if changed:
                b["srca"] = json.dumps(srca_list)

    # ─── Soften SELL ALL on a list drop (2026-10-20; remembered HOLD + Technical's sell 2026-11-30) ───
    # etl/sell_hold.py holds the rule. A breached stop is never softened. Sources/Technical stay visible; only the
    # Final Call changes. Real-time alerts keep the same-day-only softening.
    _fall_pct = _setting_num(session, "ps_drop_sell_pct", 4.0)
    _history = sell_hold.load_history(session, as_of_date, [b["sym"] for b in batch if b["held"]])
    for b in batch:
        if not (b["held"] and b["ca"] == "REMOVE" and b["f_code"] == "SA"):
            continue
        _w = next((a for a in json.loads(b["srca"] or "[]")
                   if a.get("source") == b["ws"] and a.get("action") == "REMOVE"), None)
        if not _w:
            continue
        _since = sell_hold.flag_in_force(sell_hold.drop_history(
            _history.get(b["sym"], []), b["ws"], _w.get("snapshot_date")), _fall_pct)
        _out = sell_hold.decide(b["ws"], bool(_w.get("drop_conflict")), _w.get("pct_since_drop"), _since,
                                rr_action_map.get(b["sym"]), b["stop_breached"], _fall_pct)
        if not _out:
            continue
        _code, _why = _out
        _lbl, _code, _side = _action_display(_code)
        if _code == "HOLD":
            # 2026-10-21: "gate"/feasible so the grid shows a HOLD badge, not a dash. Ordering only: what is held.
            _conf, _prio = "gate", -1e6 + float(b["curr"] or 0.0)
        else:
            _amt = max((account_trade(_code, b["ca"], x["held"], x["min"], x["max"], x["unit"])[1]
                        for x in accts_by_sym.get(b["sym"], [])), default=0.0)
            _conf, _prio = "high", buysell_seq.get(_code, -1.0) * 1e6 + _amt
            b["supp"] = None
        b.update({"f_action": _lbl, "f_code": _code, "f_side": _side, "f_strength": _FC_SCALE.get(_code, 0),
                  "f_confidence": _conf, "f_feasible": True, "f_priority": _prio})
        try:
            _c = json.loads(b["why_card"]) if b.get("why_card") else None
            if _c:
                _result, _flip = sell_hold.card_text(_why, b["ws"], _lbl, _w.get("pct_since_drop"), _since,
                                                     _fall_pct, _drop_up_pct)
                _c.update({"verdict": _lbl, "side": _side, "result": _result, "flip": _flip})
                b["why_card"] = json.dumps(_c)
        except Exception:
            log.warning("why_card soften patch failed for %s", b["sym"], exc_info=True)

    # ─── Information-only sell notes on held stocks (2026-11-30); never change the Final Call ───
    _held_acts = {b["sym"]: json.loads(b["srca"] or "[]") for b in batch if b["held"]}
    _notes = sell_hold.build_notes(session, as_of_date, position_ceiling(session, as_of_date), _held_acts,
                                   _last_price, int(_setting_num(session, "rta_sell_note_days", 0)))
    # every source's last buy / sell / drop once it stops showing; buys are listed in the popup only
    _past_sells, _past_buys = sell_hold.build_past_notes(session, as_of_date, _held_acts, _last_price, _history)
    for b in batch:
        _n = _notes.get(b["sym"], []) + _past_sells.get(b["sym"], [])
        _pb = _past_buys.get(b["sym"], [])
        if (_n or _pb) and b.get("why_card"):
            _c = json.loads(b["why_card"])
            if _n:
                _c["notes"] = _n
            if _pb:
                _c["past_buys"] = _pb
            b["why_card"] = json.dumps(_c)

    # Single executemany — previous version did one INSERT per symbol.
    if batch:
        session.execute(insert_sql, batch)

    return rows_written


def derive_actionable(session: Session, as_of_date: date,
                      parent_run_id: Optional[int] = None) -> int:
    rid = _open_drv_run(session, "drv_actionable", as_of_date, parent_run_id)
    try:
        n = _derive_actionable_impl(session, as_of_date, rid)
        _close_drv_run(session, rid, rows_built=n)
        log.info("drv_actionable @ %s: %d rows", as_of_date, n)
        return n
    except Exception as e:
        _close_drv_run(session, rid, rows_built=0, status="error", error_msg=str(e)[:500])
        raise
