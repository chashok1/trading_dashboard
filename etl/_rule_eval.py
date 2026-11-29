"""etl/_rule_eval.py — pure-function rule-evaluation utilities.

Extracted from etl/derive.py (2026-06-17, TASK_55) so both derive.py and
api/routers/trace.py can import them without coupling the serving layer to
ETL internals.

Public API:
    eval_atomic_rule(value, rule)         -> float
    _eval_precondition(expr, row)         -> bool
    _composite_operator(code, threshold)  -> str   ('>=' or '<=')
    _MA_COL_MAP                           -> dict[str, str]  (legacy column aliases)
"""
from __future__ import annotations

import ast
import logging
import math
import re
from typing import Any

log = logging.getLogger("etl.rule_eval")


# =============================================================================
# Atomic rule evaluation
# =============================================================================

def eval_atomic_rule(value: Any, rule: dict) -> float:
    """Evaluate an atomic rule using the configured scoring_mode.

    Args:
        value: The measured value from drv_ma / drv_cat_atomic_input.
        rule:  Dict with keys scoring_mode, brkeout_from, brkeout_to,
               wt_below, wt_between, wt_above, score_params.

    Returns:
        float: the computed weight.
    """
    if value is None:
        return 0.0
    try:
        v = float(value)
    except (TypeError, ValueError):
        return 0.0

    lo_val = rule.get("brkeout_from")
    hi_val = rule.get("brkeout_to")
    wb     = rule.get("wt_below")
    wbt    = rule.get("wt_between")
    wa     = rule.get("wt_above")

    # Pass-through: no thresholds or weights configured — column value IS the score.
    if lo_val is None and hi_val is None and wb is None and wbt is None and wa is None:
        return v

    try:
        lo = float(lo_val) if lo_val is not None else 0.0
    except (TypeError, ValueError):
        lo = 0.0
    try:
        hi = float(hi_val) if hi_val is not None else 100.0
    except (TypeError, ValueError):
        hi = 100.0
    try:
        wt_below = float(wb) if wb is not None else 0.0
    except (TypeError, ValueError):
        wt_below = 0.0
    try:
        wt_between = float(wbt) if wbt is not None else 0.0
    except (TypeError, ValueError):
        wt_between = 0.0
    try:
        wt_above = float(wa) if wa is not None else 0.0
    except (TypeError, ValueError):
        wt_above = 0.0

    mode = rule.get("scoring_mode", "jump")

    if mode == "jump":
        if v < lo:
            return wt_below
        elif v > hi:
            return wt_above
        else:
            return wt_between

    elif mode == "linear":
        if v <= lo:
            return wt_below
        elif v >= hi:
            return wt_above
        else:
            t = (v - lo) / (hi - lo) if hi != lo else 0.5
            return wt_below + t * (wt_above - wt_below)

    elif mode == "sigmoid":
        params = rule.get("score_params") or {}
        k  = float(params.get("k",  0.1)) if params else 0.1
        x0 = float(params.get("x0", (lo + hi) / 2)) if params else (lo + hi) / 2
        try:
            s = 1.0 / (1.0 + math.exp(-k * (v - x0)))
            return wt_below + s * (wt_above - wt_below)
        except (OverflowError, ValueError):
            return wt_above if v > x0 else wt_below

    return 0.0


# =============================================================================
# Composite operator helper
# =============================================================================

_BUY_PREFIXES  = {"B", "BS", "BR", "BW", "BM", "BMN"}
_SELL_PREFIXES = {"SA", "SS", "STM", "SW", "SH"}


def _composite_operator(code: str, threshold: Any) -> str:
    """Return '>=' for BUY rules, '<=' for SELL rules, else derive from threshold sign."""
    m = re.match(r"^\d+-([A-Z]+)-", code or "")
    if m:
        p = m.group(1)
        if p in _BUY_PREFIXES:  return ">="
        if p in _SELL_PREFIXES: return "<="
    try:
        return ">=" if float(threshold) >= 0 else "<="
    except (TypeError, ValueError):
        return ">="


# =============================================================================
# Precondition expression evaluator
# =============================================================================

def _eval_precondition(expr: str, row: dict) -> bool:
    """Safely evaluate a compound precondition expression against a drv_ma row.

    Supports: column names, int/float/str literals, comparisons (==, !=, <, <=,
    >, >=, in, not in), boolean ops (and, or, not), parentheses, and SQL-style
    synonyms (=, <>, AND, OR, NOT, IS NULL, IS NOT NULL).

    Derived aliases: is_held, is_etf, is_equity, has_position.

    Fails-OPEN by design: returns True on any parse/eval error.
    """
    if not expr or not expr.strip():
        return True

    src = expr.strip()
    repls = [
        (r"\bAND\b",              "and"),
        (r"\bOR\b",               "or"),
        (r"\bNOT\b",              "not"),
        (r"\bIS\s+NOT\s+NULL\b",  "is not None"),
        (r"\bIS\s+NULL\b",        "is None"),
        (r"\bIN\b",               "in"),
        (r"<>",                   "!="),
        (r"(?<![<>!=])=(?!=)",    "=="),
    ]
    for pat, sub in repls:
        src = re.sub(pat, sub, src, flags=re.IGNORECASE)

    ALLOWED = (
        ast.Expression, ast.BoolOp, ast.UnaryOp, ast.Compare, ast.Name, ast.Load,
        ast.Constant, ast.Tuple, ast.List, ast.And, ast.Or, ast.Not,
        ast.Eq, ast.NotEq, ast.Lt, ast.LtE, ast.Gt, ast.GtE, ast.In, ast.NotIn,
        ast.Is, ast.IsNot,
    )
    try:
        tree = ast.parse(src, mode="eval")
        for node in ast.walk(tree):
            if not isinstance(node, ALLOWED):
                log.warning("precondition_expr disallowed node %s in %r — failing open",
                            type(node).__name__, expr)
                return True
        sector_v     = row.get("sector")
        asset_class_v = row.get("asset_class")
        pos_dollar   = row.get("current_position_dollar") or row.get("position_dollar")
        try:
            pos_num = float(pos_dollar) if pos_dollar is not None else 0.0
        except (TypeError, ValueError):
            pos_num = 0.0
        derived = {
            "is_held":      bool(row.get("held_today")),
            "is_etf":       (sector_v == "ETF") or (asset_class_v == "ETF"),
            "is_equity":    (asset_class_v == "Equity"),
            "has_position": pos_num > 0,
        }
        ns_data = {**derived, **row}

        class _Namespace(dict):
            def __missing__(self, k):  # noqa: D105
                return None

        ns = _Namespace(ns_data)
        result = eval(compile(tree, "<precond>", "eval"), {"__builtins__": {}}, ns)  # noqa: S307
        return bool(result)
    except Exception as e:
        log.warning("precondition_expr eval failed for %r (%s) — failing open", expr, e)
        return True


# =============================================================================
# Legacy column alias map (kept for backward compat with drv_ma column refs)
# =============================================================================

_MA_COL_MAP: dict[str, str] = {
    # MACD family — shadowed by ref_ma_columns for active rules; kept for legacy dryruns
    "MACDH Direction":        "a_macdh_d_brr",
    "MACD Direction":         "a_macd_brr",
    "MACD Rule":              "a_macd_brr",
    "MACDH Rule":             "a_macdh_d_brr",
    "MACDH Days":             "a_macdh_d_brr",
    "MACDH Days2":            "a_macdh_d_brr",
    "MACD_BRR Puts":          "a_macd_brr",
    "MACDH_BRR Puts":         "a_macdh_d_brr",
    # BB family — active rules resolved via ref_ma_columns; kept for legacy
    "BB Direction":           "a_bb_streak",
    "BBThresh CO Days":       "a_bb_streak",
    "BBStreak Rule":          "a_bb_streak",
    "BBStreak Rule2":         "a_bb_streak",
    "BBStreak Days Rule":     "a_bb_streak",
    "BBStreak Days Rule2":    "a_bb_streak",
    "BBHighDays":             "a_bb_streak",
    "BBLowDays":              "a_bb_streak",
    "BBHighLow Days Rule":    "a_bb_streak",
    "BBHighLow_SD Rule":      "a_bb_streak",
    "Trade Cross Over":       "pct_brr",
    "RSI":                    "rsi",
    "Overbought":             "rsi",
    "IV":                     "imp_volatility",
    "IVAbsolute":             "imp_volatility",
    "TrendValue":             "a_trend_value",
    "TradeValue":             "a_trade_value",
    "Trend-Rule":             "a_trend_value",
    "Trade-Rule":             "a_trade_value",
    "Trade Trend SD Rule":    "a_trend_value",
    "BB Top":                 "a_bb_top",
    "BB Bottom":              "a_bb_bottom",
    "BRR":                    "rr_brr",
    "Last":                   "last_price",
    "Last Price":             "last_price",
    "Volume":                 "volume",
    "Current Volume Rule":    "vlm_projected",
    "52-Wk High Rule":        "sma_200",
    "52-Wk Low Rule":         "sma_200",
    "200-DMA-Rule":           "sma_200",
    "50-DMA-Rule":            "sma_50",
    "3m-High-Rule":           "sma_200",
    "3m-Low-Rule":            "sma_200",
    "3mn-High-Rule":          "sma_200",
    "3mn-Low-Rule":           "sma_200",
    "3wk Outlook":            "a_macd_brr",
    "3wk Outlook Days":       "a_macd_brr",
    "3m-Low-Days Rule":       "a_bb_streak",
    "3mn Outlook":            "a_macd_brr",
    "3mn Outlook Days":       "a_macd_brr",
    "Perf1D SD Rule":         "last_price",
    "Perf2M SD Rule":         "volume",
    "Perf3D SD Rule":         "range_compression",
    "Perf3mn SD Rule":        "range_compression",
    "LRR_Idx":                "a_trend_value",
    "MRR_Idx":                "a_trade_value",
    "TRR_Idx":                "a_bb_top",
    "Short Term Oulook (If LT Bearish)": "a_macd_brr",
    "Short Term Oulook (If LT Bullish)": "a_macd_brr",
    "VS Days":                "earnings_days",
    "VS LT Outlook Rule":     "a_macd_brr",
}
