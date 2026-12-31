"""Final Call history for the Done / Focus card: one entry per CHANGE of call, newest first (display only)."""
from __future__ import annotations


def call_runs(days, acted, limit: int = 12) -> list:
    """days = [(date, final_code, price)] oldest first; acted = dates you marked Done. Each entry: the call, the day it
    started, the price that day, and whether you acted on any day it held."""
    runs: list = []
    for d, code, price in days:
        if not code:
            continue
        if not runs or runs[-1]["code"] != code:
            runs.append({"code": code, "date": d.isoformat(), "price": None if price is None else float(price), "acted": False})
        if d in acted:
            runs[-1]["acted"] = True
    return runs[::-1][:limit]
