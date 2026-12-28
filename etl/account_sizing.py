"""Buy / sell amounts, ONE ACCOUNT AT A TIME (2026-11-25, user).

Rule: minimum, maximum, unit and suggested amounts apply to a single account and are never added across accounts.
Holdings may be added only in summaries. docs/actionable_logic.md (2026-11-25).

  Buy      follows the sources' action for that account: ADD fills up to the account minimum (2026-12-15, user: except a
           Buy More Final Call, which uses the Buy More level, the maximum, in an account that already holds the stock). INCREASE aims for a
           TOTAL position by the Final Call's buy code (2026-12-09, user): Buy Min = the minimum, Buy Some = the middle
           (minimum + half the min-to-max gap = minimum + one unit), Buy More = the maximum. Never sells, never past the
           maximum; an account already at or above the target buys nothing. An account that does not hold the stock only
           fills to the minimum, whatever the buy code (2026-12-13, user).
  Sell     SELL ALL sells everything the account holds. SELL SOME sells about one unit and leaves a whole level (minimum + whole units), the one
           nearest to "holding - one unit" (2026-12-28, user); never below the minimum.
           SELL TO MIN sells down to the minimum.

Pure functions, no DB.
"""
from __future__ import annotations

import math
from typing import Iterable, Optional

BUY_CODES = ("BM", "BS", "BMN")
SELL_CODES = ("SA", "SS", "STM")


def buy_level(code: Optional[str], mn: float, mx: float, unit: float) -> float:
    """Total position a buy code aims for: BMN = minimum, BS = middle, BM = maximum (no maximum: minimum + 1 / 2 units)."""
    code = (code or "").upper()
    if mx > mn:
        return {"BMN": mn, "BM": mx}.get(code, mn + (mx - mn) / 2)
    return {"BMN": mn, "BM": mn + 2 * unit}.get(code, mn + unit)


def target_holding(consolidated: Optional[str], held: float, mn: float, mx: float, unit: float,
                   code: Optional[str] = None) -> float:
    """What this account should end up holding under the sources' action (held = no change)."""
    ca = (consolidated or "").upper()
    if ca == "REMOVE":
        return 0.0
    if ca == "ADD" and (code or "").upper() == "BM" and held > 0:
        # 2026-12-15, user: Buy More uses the Buy More level (the maximum) for an ADD too -- but only in an account that already holds the stock.
        return max(held, min(buy_level(code, mn, mx, unit), mx) if mx > 0 else buy_level(code, mn, mx, unit))
    if ca == "ADD":
        return held if (mn > 0 and held >= mn) else max(held, mn)
    if ca == "INCREASE":
        # 2026-12-13, user: each account on its own -- an account that does not hold the stock only fills to the minimum.
        if held <= 0:
            level = mn if mn > 0 else unit
        else:
            level = buy_level(code, mn, mx, unit)
        return max(held, min(level, mx) if mx > 0 else level)
    if ca == "REDUCE":
        return held if held <= mn else max(mn, held - unit)
    return held


def sell_some_amount(held: float, mn: float, mx: float, unit: float) -> float:
    """SELL SOME: sell down to the level (minimum + whole units) nearest to "held - one unit", so what is left is a
    multiple of units. Levels carry on past the maximum, so a large holding still sells about one unit. Never below
    the minimum. Categories without steps sell one unit."""
    above_min = max(0.0, held - mn)
    if unit <= 0 or above_min <= 0:
        return 0.0
    if not (mn > 0 and mx > mn):
        return min(unit, above_min)
    steps = max(0, math.floor((held - unit - mn) / unit + 0.5))
    return round(max(0.0, held - (mn + steps * unit)), 2)


def lists_add(source_actions: Optional[Iterable[dict]]) -> bool:
    """True when any list asks to add or increase the stock (warning-only entries do not count)."""
    return any((a.get("action") or "").upper() in ("ADD", "INCREASE") and not a.get("warning_only")
               for a in (source_actions or []))


def account_trade(final_code: Optional[str], consolidated: Optional[str], held: float, mn: float, mx: float,
                  unit: float, list_says_add: bool = False) -> tuple[float, float, Optional[str]]:
    """(buy $, sell $, note) for one account under the stock's Final Call. note says why a call has no amount."""
    code = (final_code or "").upper()
    held, mn, mx, unit = (float(v or 0) for v in (held, mn, mx, unit))
    if code in SELL_CODES:
        if held <= 0:
            return 0.0, 0.0, "not held"
        if code == "SA":
            return 0.0, held, None
        above_min = max(0.0, held - mn)
        sell = sell_some_amount(held, mn, mx, unit) if code == "SS" else above_min
        if sell <= 0:
            return 0.0, 0.0, "at or below minimum" if above_min <= 0 else "no unit size"
        return 0.0, sell, None
    if code in BUY_CODES:
        # 2026-12-16, user: the call is a buy, the winning list says Hold but another list says Add -- an account that
        # already holds the stock is sized as an Add (the Hold alone would give $0).
        if list_says_add and held > 0 and (consolidated or "").upper() == "HOLD":
            consolidated = "ADD"
        buy = max(0.0, target_holding(consolidated, held, mn, mx, unit, code) - held)
        if buy > 0:
            return buy, 0.0, None
        if mx > 0 and held >= mx:
            return 0.0, 0.0, "at maximum"
        if (consolidated or "").upper() == "ADD" and mn > 0 and held >= mn:
            return 0.0, 0.0, "already at minimum or more"
        return 0.0, 0.0, "no amount"
    return 0.0, 0.0, None


def stock_suppression(consolidated: Optional[str], held_anywhere: bool, accounts: Iterable[dict]) -> Optional[str]:
    """Stock-level "nothing to do" reason: only when EVERY account says so. accounts = [{held, min, max}, ...]."""
    ca = (consolidated or "").upper()
    accts = list(accounts)
    if not accts or not held_anywhere:
        return None
    if ca == "ADD" and all(a["min"] > 0 and a["held"] >= a["min"] for a in accts):
        return "ALREADY ESTABLISHED — every account is at its minimum or more"
    if ca == "INCREASE" and all(a["max"] > 0 and a["held"] >= a["max"] for a in accts):
        return "AT CEILING — every account is at its maximum"
    if ca == "REDUCE" and all(a["held"] <= a["min"] for a in accts):
        return "AT FLOOR — no account holds more than its minimum"
    return None
