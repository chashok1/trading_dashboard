"""Groups turning: which industries Hedgeye is moving up or down (read-only,
display only). See docs/group_turns_logic.md."""
from __future__ import annotations

from datetime import date, timedelta

from sqlalchemy import text

# Call outlook_modifier -> step on the ladder.
LADDER = {"best idea short": -3, "short": -2, "short bench": -1, "neutral": 0,
          "long bench": 1, "long": 2, "best idea long": 3}
STEP_NAME = {-3: "Best idea short", -2: "Short", -1: "Short bench", 0: "Neutral",
             1: "Long bench", 2: "Long", 3: "Best idea long"}
# Yahoo industry -> plain group name. Industries not listed keep Yahoo's name.
GROUP_NAME = {
    "Lodging": "Hotels", "Travel Services": "Travel & cruises",
    "Resorts & Casinos": "Gaming & casinos", "Gambling": "Gaming & casinos",
    "Software - Application": "Software", "Software - Infrastructure": "Software",
    "Residential Construction": "Home builders", "Credit Services": "Cards & lending",
    "REIT - Residential": "Residential REITs", "REIT - Hotel & Motel": "Hotel REITs",
}
CALL_FRESH_DAYS = 60   # a stock not mentioned on the Call for longer is not counted
MIN_MOVES = 2          # moves needed (and twice the other side) to call a group


def group_read(up: int, down: int) -> str:
    if up >= MIN_MOVES and up >= 2 * down:
        return "up"
    if down >= MIN_MOVES and down >= 2 * up:
        return "down"
    return "mixed"


def stock_move(calls: list, start: date, on_then: bool, on_now: bool) -> tuple:
    """(+1/0/-1, path text). `calls` = [(date, step)] oldest first. A change of
    view on the Call wins; otherwise joining / leaving Signal Strength counts."""
    if calls:
        before = [c for c in calls if c[0] <= start]
        base = before[-1] if before else calls[0]
        now = calls[-1][1]
        if now != base[1]:
            path = [base[1]]
            for d, step in calls:
                if d > base[0] and step != path[-1]:
                    path.append(step)
            return (1 if now > base[1] else -1), " → ".join(STEP_NAME[p] for p in path)
    if on_now and not on_then:
        return 1, "joined Signal Strength"
    if on_then and not on_now:
        return -1, "left Signal Strength"
    return 0, ""


def line_position(last, trade, trend):
    """Which of its Trade / Trend lines a price is above; None = no price data."""
    if None in (last, trade, trend):
        return None
    if last > trade:
        return "both" if last > trend else "trade"
    return "trend" if last > trend else "none"


def _sss_members(s, d: date):
    snap = s.execute(text("SELECT MAX(snapshot_date) FROM hist_sss WHERE snapshot_date <= :d"),
                     {"d": d}).scalar()
    if snap is None:
        return None
    return {r[0] for r in s.execute(text(
        "SELECT tos_symbol FROM hist_sss WHERE snapshot_date = :d"), {"d": snap})}


def _held(s, d: date) -> set:
    out: set = set()
    for tbl, acct in (("hist_cs", "account"), ("hist_f", "account_number")):
        out |= {r[0] for r in s.execute(text(
            f"SELECT DISTINCT tos_symbol FROM {tbl} WHERE qty > 0 "
            f"AND snapshot_date = (SELECT MAX(snapshot_date) FROM {tbl} WHERE snapshot_date <= :d) "
            f"AND {acct} NOT IN (SELECT account_number FROM ref_accounts WHERE is_active = FALSE)"),
            {"d": d})}
    return out


def group_turns(s, d: date, weeks: int) -> dict:
    start = d - timedelta(weeks=weeks)
    calls: dict = {}
    for sym, day, mod in s.execute(text(
            "SELECT tos_symbol, snapshot_date, LOWER(outlook_modifier) FROM hist_call "
            "WHERE snapshot_date <= :d ORDER BY snapshot_date, loaded_at"), {"d": d}):
        if mod in LADDER:
            calls.setdefault(sym, []).append((day, LADDER[mod]))
    now, then = _sss_members(s, d), _sss_members(s, start)
    if now is None or then is None:   # no list on one side -> no joins / leaves
        now = then = set()
    fresh = d - timedelta(days=CALL_FRESH_DAYS)
    universe = {k for k, v in calls.items() if v[-1][0] >= fresh} | now | then
    industry = dict(s.execute(text(
        "SELECT tos_symbol, y_industry FROM cache_yahoo_quote "
        "WHERE COALESCE(y_industry, '') <> ''")).fetchall())
    lines = {r[0]: line_position(r[1], r[2], r[3]) for r in s.execute(text(
        "SELECT tos_symbol, last_price, a_trade_value, a_trend_value FROM drv_ma "
        "WHERE as_of_date = :d"), {"d": d})}
    held = _held(s, d)

    groups: dict = {}
    unclassified = 0
    for sym in sorted(x for x in universe if x):
        if sym not in industry:
            unclassified += 1
            continue
        name = GROUP_NAME.get(industry[sym], industry[sym])
        g = groups.setdefault(name, {"name": name, "stocks": 0, "up": [], "down": [], "same": [],
                                     "above": 0, "priced": 0, "held": []})
        g["stocks"] += 1
        move, path = stock_move(calls.get(sym, []), start, sym in then, sym in now)
        pos = lines.get(sym)
        g["up" if move > 0 else "down" if move < 0 else "same"].append(
            {"symbol": sym, "path": path, "held": sym in held, "lines": pos})
        if pos:
            g["priced"] += 1
            g["above"] += int(pos == "both")
        if sym in held:
            g["held"].append(sym)

    out = []
    for g in groups.values():
        up, down = len(g["up"]), len(g["down"])
        if not up + down:
            continue
        g["read"] = group_read(up, down)
        share = g["above"] / g["priced"] if g["priced"] else None
        # prices disagree with what Hedgeye is saying
        g["unconfirmed"] = bool(share is not None and (
            (g["read"] == "up" and share < 0.5) or (g["read"] == "down" and share > 0.5)))
        out.append(g)
    out.sort(key=lambda g: (-abs(len(g["up"]) - len(g["down"])) / g["stocks"], g["name"]))
    return {"as_of": d.isoformat(), "weeks": weeks, "groups": out, "unclassified": unclassified}
