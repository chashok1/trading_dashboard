"""Per-account min / max / unit sizes (TASK_151).

For every trading account (ref_accounts.size_mult > 0, active) and every
symbol with a sizing category in drv_actionable:

    account min/max/unit = category pct x account value x size_mult

For categories with buy steps (2026-12-13) the percentages apply to the sizing
amount (value x size_mult rounded down to $100,000, see sizing_base()), giving
min, step and max = min + 2 steps (see limits()). Other categories are rounded to
the nearest $1,000, max down. Raw (from the exact value) and final amounts are
both stored, plus the
account's own held dollars in the symbol and an over-max flag.

2026-11-25: each row also carries the account's own suggested buy / sell under the Final Call
(etl/account_sizing.py). Sizes and amounts are per account only: nothing is added across accounts.
Reads drv_actionable; never changes it.

Account value = latest position-file total per account on or before the
position ceiling (Schwab hist_cs.market_value, Fidelity hist_f.current_value,
cash and money market included), each holding repriced to date D's latest quote
(etl/position_value.py). An account whose latest file is more than
5 trading days old gets no rows. Neutral / Other categories carry 0 pct, so
their sizes are $0.

Idempotent: DELETE WHERE as_of_date=D then INSERT. tos_symbol only.
Runs in derive_all right after derive_actionable.
"""
import json
import logging
from datetime import date
from decimal import Decimal, ROUND_FLOOR
from typing import Optional

from sqlalchemy import text
from sqlalchemy.orm import Session

from etl._derive_common import position_ceiling
from etl.account_sizing import account_trade, lists_add
from etl.position_value import latest_quotes, revalue

log = logging.getLogger(__name__)

_UNIT_PCT_BASE = Decimal("400000")    # the old fixed base behind units_pct
_STALE_TRADING_DAYS = 5
_ONE_K = Decimal("1000")
_HALF_K = Decimal("500")
_BASE_STEP = Decimal("100000")


def round_to_k(x: Decimal) -> Decimal:
    """Nearest $1,000, .5 rounds up; any positive amount is at least $1,000."""
    if x is None or x <= 0:
        return Decimal(0)
    r = ((x / _ONE_K) + Decimal("0.5")).to_integral_value(rounding=ROUND_FLOOR) * _ONE_K
    return r if r >= _ONE_K else _ONE_K


def floor_to_k(x: Decimal) -> Decimal:
    """Down to the whole $1,000."""
    if x is None or x <= 0:
        return Decimal(0)
    return (x / _ONE_K).to_integral_value(rounding=ROUND_FLOOR) * _ONE_K


def floor_to_half_k(x: Decimal) -> Decimal:
    """Down to the whole $500."""
    if x is None or x <= 0:
        return Decimal(0)
    return (x / _HALF_K).to_integral_value(rounding=ROUND_FLOOR) * _HALF_K


def sizing_base(value: Decimal) -> Decimal:
    """2026-12-13, user: the amount the percentages apply to for stepped categories = account value x multiplier, rounded
    DOWN to the nearest $100,000 (below $100,000: the value itself). Easy numbers, and never above the real value."""
    if value < _BASE_STEP:
        return value
    return (value / _BASE_STEP).to_integral_value(rounding=ROUND_FLOOR) * _BASE_STEP


def is_stepped(mn: Decimal, mx: Decimal, un: Decimal) -> bool:
    """A category with a minimum, a unit and room between min and max (not Cash / Other)."""
    return mn > 0 and un > 0 and mx > mn


def limits(mn: Decimal, mx: Decimal, un: Decimal) -> tuple[Decimal, Decimal, Decimal]:
    """(min, max, unit) from the amounts before rounding. 2026-12-13, user: max NEVER exceeds the max %. Stepped
    categories: max is min + 2 equal steps (Buy Some, Buy More), in $500s; the step is the unit, made smaller when two of
    them would pass the max. Otherwise (Cash, Other): nearest $1,000, max rounded down."""
    if not is_stepped(mn, mx, un):
        cap = floor_to_k(mx)
        return min(round_to_k(mn), cap), cap, round_to_k(un)
    cap = floor_to_half_k(mx)
    rmn = min(floor_to_half_k(mn), cap)
    step = min(floor_to_half_k(un), floor_to_half_k((mx - rmn) / 2))
    if step <= 0:          # no room for two steps
        return rmn, cap, floor_to_half_k(un)
    return rmn, rmn + 2 * step, step


def _dec(v) -> Decimal:
    return Decimal(str(v)) if v is not None else Decimal(0)


def _load_accounts(session: Session) -> dict:
    """{short_name: {'mult': Decimal, 'cs': [acct...], 'f': [acct...]}} for active
    trading accounts. Rows sharing a short name (two HSA labels) are one account."""
    out: dict = {}
    for r in session.execute(text("""
        SELECT account_number, short_name, source, size_mult
        FROM ref_accounts
        WHERE is_active AND size_mult > 0 AND short_name IS NOT NULL
          AND account_number <> '85911'
    """)).fetchall():
        a = out.setdefault(r[1], {"mult": Decimal(0), "cs": [], "f": []})
        a["mult"] = max(a["mult"], _dec(r[3]))
        (a["cs"] if r[2] == "CS" else a["f"]).append(r[0])
    return out


def _account_snapshot(session: Session, acct: dict, ceil: date, anchor: date):
    """Return (value_date, total, {tos_symbol: dollars}) or None if no fresh file."""
    if acct["cs"]:
        tbl, acol, vcol, pcol, accts = "hist_cs", "account", "market_value", "price", acct["cs"]
    elif acct["f"]:
        tbl, acol, vcol, pcol, accts = "hist_f", "account_number", "current_value", "last_price", acct["f"]
    else:
        return None
    snap = session.execute(text(
        f"SELECT MAX(snapshot_date) FROM {tbl} "
        f"WHERE {acol} = ANY(:a) AND snapshot_date <= :c"),
        {"a": accts, "c": ceil}).scalar()
    if snap is None:
        return None
    # trading days between the file and the anchor (hist_td export dates)
    gap = session.execute(text(
        "SELECT COUNT(DISTINCT export_date) FROM hist_td "
        "WHERE export_date > :s AND export_date <= :d"),
        {"s": snap, "d": anchor}).scalar() or 0
    if gap > _STALE_TRADING_DAYS:
        return None
    rows = session.execute(text(
        f"SELECT tos_symbol, SUM({vcol}), MAX({pcol}) FROM {tbl} "
        f"WHERE {acol} = ANY(:a) AND snapshot_date = :s GROUP BY tos_symbol"),
        {"a": accts, "s": snap}).fetchall()
    quotes = latest_quotes(session, anchor, [r[0] for r in rows])      # 2026-12-03: at the latest price
    vals = [(r[0], _dec(revalue(r[1], r[2], quotes.get(r[0]))[0]).quantize(Decimal("0.01"))) for r in rows]
    held = {s: v for s, v in vals if s}
    total = sum((v for _, v in vals), Decimal(0))
    return snap, total, held


def account_sizer(session: Session, as_of_date: date):
    """Returns f(tos_symbol, category) -> list of per-account sizes for that stock, one dict per trading account with a
    fresh position file. The single source of the per-account min / max / unit / held used by derive_actionable and
    by drv_account_size. Nothing here is ever added across accounts."""
    accounts = _load_accounts(session)
    alloc = {}
    for r in session.execute(text(
            "SELECT category, min_pct, max_pct, units_pct, units FROM ref_asset_allocation")).fetchall():
        units_pct = r[3] if r[3] is not None else (
            _dec(r[4]) / _UNIT_PCT_BASE if r[4] is not None else Decimal(0))
        alloc[str(r[0] or "").strip().upper()] = (_dec(r[1]), _dec(r[2]), _dec(units_pct))

    ceil = position_ceiling(session, as_of_date)
    snaps = []
    for short, acct in accounts.items():
        snap = _account_snapshot(session, acct, ceil, as_of_date)
        if snap is None:
            log.warning("account sizes %s: no fresh position file for %s (no rows)", as_of_date, short)
            continue
        snaps.append((short, acct["mult"], snap))

    def sizes(sym: str, category) -> list:
        pct = alloc.get(str(category or "").strip().upper())
        if pct is None:
            return []
        out = []
        for short, mult, (vdate, total, held) in snaps:
            base = total * mult
            mn, mx, un = base * pct[0], base * pct[1], base * pct[2]
            h = held.get(sym, Decimal(0))
            if is_stepped(mn, mx, un):
                b = sizing_base(base)
                rmn, rmx, run = limits(b * pct[0], b * pct[1], b * pct[2])
            else:
                rmn, rmx, run = limits(mn, mx, un)
            out.append({
                "acct": short, "val": total, "mult": mult, "vd": vdate, "mnr": mn, "mxr": mx, "unr": un,
                "mn": rmn, "mx": rmx, "un": run, "held": h,
                "over": bool(rmx > 0 and h > rmx),
            })
        return out

    return sizes


def _derive_account_size_impl(session: Session, as_of_date: date, run_id=None) -> int:
    d = as_of_date
    session.execute(text("DELETE FROM drv_account_size WHERE as_of_date = :d"), {"d": d})

    sizes = account_sizer(session, d)
    syms = session.execute(text(
        "SELECT tos_symbol, position_category, final_code, consolidated_action, source_actions FROM drv_actionable "
        "WHERE as_of_date = :d AND position_category IS NOT NULL"), {"d": d}).fetchall()

    out = []
    for sym, cat, code, consolidated, srca in syms:
        adds = lists_add(json.loads(srca) if isinstance(srca, str) else srca)
        for a in sizes(sym, cat):
            buy, sell, note = account_trade(code, consolidated, a["held"], a["mn"], a["mx"], a["un"], adds)
            out.append({**a, "d": d, "sym": sym, "cat": cat, "buy": buy, "sell": sell, "note": note})
    if out:
        session.execute(text("""
            INSERT INTO drv_account_size
              (as_of_date, tos_symbol, account_short, category, account_value, size_mult,
               value_date, min_raw, max_raw, unit_raw, min_dollar, max_dollar, unit_dollar,
               held_dollar, over_max, buy_dollar, sell_dollar, size_note)
            VALUES
              (:d, :sym, :acct, :cat, :val, :mult, :vd, :mnr, :mxr, :unr, :mn, :mx, :un,
               :held, :over, :buy, :sell, :note)
        """), out)
    session.commit()
    log.info("derive_account_size @ %s: %d rows", d, len(out))
    return len(out)


def derive_account_size(session: Session, as_of_date: date,
                        parent_run_id: Optional[int] = None) -> int:
    """derive_all() call-site signature (session, as_of_date, parent_run_id)."""
    return _derive_account_size_impl(session, as_of_date)
