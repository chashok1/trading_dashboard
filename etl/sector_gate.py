"""Sector risk rules (2026-12-06, user): not every stock in a sector should sit at its Max at once. PURE (no DB); tests in tests/test_sector_gate.py.

For each sector that has a target in the active plan: how full it is, how many stocks sit at Max, and -- for each stock that signals a buy --
whether one more unit fits (room under the sector target AND fewer than `cap` stocks at Max). Stocks that do not fit wait in a list; the top
of the list gets the next unit. Sells (planned) free room first. Also splits each sector's unused room into a small cash buffer and a money market fund.
Information only: it never changes a Final Call and never trades."""
from __future__ import annotations

from typing import Optional

DEFAULT_RULES = {"cap": 5, "buffer_units": 2}


def _f(v) -> Optional[float]:
    try:
        return None if v is None else float(v)
    except (TypeError, ValueError):
        return None


def sector_gate(plan: dict, value: float, holdings: dict, info: dict, caps: dict, sizes: dict, default_size: dict,
                buy_syms: set, sells: dict, rules: dict, rank: dict, tol: float) -> dict:
    """plan['sector'] {name: % of the account}; holdings {sym: {value}}; info {sym: {sector}}; caps {sym: max $ (rule Max lowered by the user's own)};
    sizes {sym: {min, max, unit}}; buy_syms = stocks asking for a buy now; sells {sym: planned sale $}; rank {sym: n} (drag order, low = first).
    Returns {"rows": {sym: gate}, "sectors": {name: summary}}."""
    r = {**DEFAULT_RULES, **{k: v for k, v in (rules or {}).items() if v is not None}}
    cap = int(r["cap"])
    unit0 = _f((default_size or {}).get("unit")) or _f((default_size or {}).get("min")) or 0.0
    out_rows: dict = {}
    sectors: dict = {}
    for sec, pct in (plan.get("sector") or {}).items():
        pct = _f(pct)
        if not pct or pct <= 0 or not value:
            continue
        tgt = value * pct / 100.0
        mem = [s for s, h in holdings.items() if (info.get(s) or {}).get("sector") == sec and float(h.get("value") or 0.0) > 0]
        held = {s: float(holdings[s].get("value") or 0.0) - float(sells.get(s) or 0.0) for s in mem}
        held = {s: max(0.0, v) for s, v in held.items()}
        total = sum(held.values())
        def at_max(s, h):
            mx = _f(caps.get(s))
            return mx is not None and mx > 0 and h >= mx - tol
        n_max = sum(1 for s, h in held.items() if at_max(s, h))
        cands = [s for s in buy_syms if (info.get(s) or {}).get("sector") == sec]
        cap_eff = max(1, min(cap, len(set(mem) | set(cands)) // 2))      # half the sector's stocks, up to the setting
        order = sorted(cands, key=lambda s: (rank.get(s, 9999), s))
        waiting = []
        used_total, used_max = total, n_max
        for s in order:
            h = held.get(s, 0.0)
            mx = _f(caps.get(s))
            unit = _f((sizes.get(s) or {}).get("unit")) or unit0 or _f((sizes.get(s) or {}).get("min")) or 0.0
            if mx is not None and mx > 0 and h >= mx - tol:
                out_rows[s] = {"state": "max", "sector": sec, "why": "already at its Max"}
                continue
            add = unit if mx is None else max(0.0, min(unit, mx - h))
            becomes_max = mx is not None and mx > 0 and (h + add) >= mx - tol
            room_ok = used_total + add <= tgt + tol
            cap_ok = (not becomes_max) or used_max < cap_eff
            if room_ok and cap_ok:
                used_total += add
                used_max += 1 if becomes_max else 0
                out_rows[s] = {"state": "ok", "sector": sec, "why": ""}
            else:
                waiting.append(s)
                why = (f"{sec} is full (held {total:,.0f} of {tgt:,.0f})" if not room_ok
                       else f"{used_max} of {cap_eff} stocks already at Max")
                out_rows[s] = {"state": "wait", "sector": sec, "why": why, "pos": len(waiting)}
        fill = total / tgt * 100.0 if tgt else 0.0
        sectors[sec] = {"target": tgt, "held": total, "pct_full": fill, "at_max": n_max, "cap": cap_eff,
                        "warn": fill >= 80.0 and fill < 100.0 + 0.5, "full": fill >= 100.0 - 0.5,
                        "waiting": waiting}
        for s in out_rows:
            if out_rows[s].get("sector") == sec:
                out_rows[s].update({"pct_full": fill, "at_max": n_max, "cap": cap_eff})
    return {"rows": out_rows, "sectors": sectors}


def cash_plan(cash: float, mmf_held: float, planned_buys: float, unit: float, rules: dict, cash_target: float = 0.0) -> dict:
    """Account level (one money market fund per account): the Cash target splits into a small cash buffer (units x one unit) and the fund.
    After the planned buys: move spare cash into the fund up to its target, or sell fund to refill the buffer."""
    r = {**DEFAULT_RULES, **{k: v for k, v in (rules or {}).items() if v is not None}}
    buffer = float(unit or 0.0) * float(r["buffer_units"])
    fund_target = max(0.0, float(cash_target or 0.0) - buffer)
    after = float(cash or 0.0) - float(planned_buys or 0.0)
    move_in = min(max(0.0, after - buffer), max(0.0, fund_target - float(mmf_held or 0.0)))
    refill = min(max(0.0, buffer - after), float(mmf_held or 0.0))
    return {"buffer": buffer, "cash_target": float(cash_target or 0.0), "fund_target": fund_target, "cash": float(cash or 0.0),
            "mmf_held": float(mmf_held or 0.0), "move_in": move_in, "refill": refill}
