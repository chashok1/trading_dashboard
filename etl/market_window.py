"""Market windows (2026-12-05) -- "how careful to be" on a given trading day.

Date rules (expiry, weak week, Santa rally...), a 0-100 caution score with the user's forced rules, the editable notes
(ref_window_playbook) and the daily record (drv_market_window). Full logic: docs/market_window_logic.md.

The date rules are pure: they take an `is_open(date)` callable, so the same code runs on the saved holiday list (future
dates) and on the S&P price history (the look-back check). Inputs for date D use only what was known before D's open:
the market report dated D or earlier, and prices BEFORE D.
"""
from __future__ import annotations

import json
import logging
import math
import re
from bisect import bisect_left
from datetime import date, datetime, time, timedelta
from typing import Callable, Optional
from zoneinfo import ZoneInfo

from sqlalchemy import text

from etl.market_date import close_time

log = logging.getLogger(__name__)

# tag -> short label. Order = display order.
TAGS = {
    "EVENT_RISK": "Major event", "EVENT_EVE": "Day before major event", "TRIPLE_WITCHING": "Triple witching",
    "MONTHLY_EXPIRY": "Monthly expiry", "VIX_EXPIRY": "VIX expiry", "QUARTER_END_EXPIRY": "Quarter-end expiry",
    "PRE_EXPIRY_SUPPORT": "Expiry-week support", "WINDOW_OF_WEAKNESS": "Weak week", "SANTA_RALLY": "Santa rally",
    "NEW_YEAR_MONEY": "New-year money",
}
LEVELS = {"NORMAL": "Normal", "CAREFUL": "Careful", "VERY": "Be very careful"}
CAREFUL_FROM, VERY_FROM = 30, 61          # user 2026-12-05: negative gamma alone (30) already says Careful
# 2026-12-24, user: for the rules that hold the Risk Dial, gamma counts as negative only when the throttle is below this.
# Between it and zero the S&P has moved no more than on positive readings.
DEEP_GAMMA = -5.0


def deep_negative(gamma: Optional[str], throttle: Optional[float]) -> bool:
    """Negative gamma strong enough for a hold. No throttle figure: the gamma reading alone decides."""
    return gamma == "negative" and (throttle is None or throttle < DEEP_GAMMA)
QUARTER_MONTHS = (3, 6, 9, 12)

# The Calendar's "MAJOR EVENT" rule -- the one definition both screens use.
MAJOR_ONE = {"Fed Meeting", "NFP"}        # CPI (any CPI line) counts on its own too
MAJOR_PAIR = {"GDP", "PCE", "FMOC Minutes", "Monthly Exp", "Qtly Exp", "PPI", "Retail Sales"}
CAT_NAME = {"NFP": "Jobs report", "Fed Meeting": "Fed meeting", "FMOC Minutes": "Fed minutes",
            "Monthly Exp": "monthly expiry", "Qtly Exp": "quarter-end expiry", "Retail Sales": "retail sales"}


def is_major(cats) -> bool:
    cats = set(cats or ())
    return (bool(cats & MAJOR_ONE) or any(c.upper().startswith("CPI") for c in cats)
            or len(cats & MAJOR_PAIR) >= 2)


def major_names(cats) -> str:
    cats = set(cats or ())
    out = ["Inflation report (CPI)"] if any(c.upper().startswith("CPI") for c in cats) else []
    out += [CAT_NAME.get(c, c) for c in sorted(cats & (MAJOR_ONE | MAJOR_PAIR))]
    return ", ".join(out)


# ---------------------------------------------------------------------------
# Date rules (pure)
# ---------------------------------------------------------------------------

def third_friday(y: int, m: int) -> date:
    first = date(y, m, 1)
    return first + timedelta(days=(4 - first.weekday()) % 7 + 14)


def next_open(d: date, is_open: Callable) -> date:
    """First trading day on or after d."""
    for _ in range(15):
        if is_open(d):
            return d
        d += timedelta(days=1)
    return d


def prev_open(d: date, is_open: Callable) -> date:
    """Last trading day on or before d."""
    for _ in range(15):
        if is_open(d):
            return d
        d -= timedelta(days=1)
    return d


def expiry_day(y: int, m: int, is_open: Callable) -> date:
    """Monthly options expiry: third Friday, the trading day before when that Friday is a holiday."""
    return prev_open(third_friday(y, m), is_open)


def vix_expiry(y: int, m: int, is_open: Callable) -> date:
    """VIX expiry in month m: the Wednesday 30 days before next month's third Friday; one day earlier when either is closed."""
    f = third_friday(y + (m == 12), m % 12 + 1)
    w = f - timedelta(days=30)
    if not is_open(w) or not is_open(f):
        w = prev_open(w - timedelta(days=1), is_open)
    return w


def _year_edge_days(y: int, is_open: Callable) -> tuple[list, list]:
    """(last five trading days of year y, first two trading days of year y+1)."""
    last, d = [], date(y, 12, 31)
    while len(last) < 5 and d.month == 12:
        if is_open(d):
            last.append(d)
        d -= timedelta(days=1)
    first, d = [], date(y + 1, 1, 1)
    while len(first) < 2 and d.day < 15:
        if is_open(d):
            first.append(d)
        d += timedelta(days=1)
    return sorted(last), first


def date_tags(d: date, is_open: Callable) -> list[str]:
    """Windows that follow from the date alone (no event list). Empty for a closed day."""
    if not is_open(d):
        return []
    tags = set()
    exp = expiry_day(d.year, d.month, is_open)
    monday = d - timedelta(days=d.weekday())
    if d == exp:
        tags.add("MONTHLY_EXPIRY")
        if d.month in QUARTER_MONTHS:
            tags.add("TRIPLE_WITCHING")
    if d == vix_expiry(d.year, d.month, is_open):
        tags.add("VIX_EXPIRY")
    tf = third_friday(d.year, d.month)
    if monday == tf - timedelta(days=4) and d < exp:
        tags.add("PRE_EXPIRY_SUPPORT")
    # user 2026-12-05: weak days = the whole week after expiry week
    prior = monday - timedelta(days=3)                    # the Friday of last week
    if prior == third_friday(prior.year, prior.month):
        tags.add("WINDOW_OF_WEAKNESS")
    if d.month in QUARTER_MONTHS and next_open(d + timedelta(days=1), is_open).month != d.month:
        tags.add("QUARTER_END_EXPIRY")
    if d.month in (12, 1):
        y = d.year if d.month == 12 else d.year - 1
        last, first = _year_edge_days(y, is_open)
        if d in last or d in first:
            tags.add("SANTA_RALLY")
        if d in first:
            tags.add("NEW_YEAR_MONEY")
    return [t for t in TAGS if t in tags]


def window_tags(d: date, is_open: Callable, events: dict) -> list[str]:
    """date_tags plus EVENT_RISK / EVENT_EVE from {date: set(categories)}."""
    if not is_open(d):
        return []
    tags = set(date_tags(d, is_open))
    if is_major(events.get(d)):
        tags.add("EVENT_RISK")
    if is_major(events.get(next_open(d + timedelta(days=1), is_open))):
        tags.add("EVENT_EVE")
    return [t for t in TAGS if t in tags]


# ---------------------------------------------------------------------------
# Score and level (pure)
# ---------------------------------------------------------------------------

# 2026-12-05, user-directed: VIX buckets. Tested on S&P since 1991 (docs/market_window_logic.md): a jump into a worse bucket
# raises the odds of a 1%+ fall, but no more than already being there, so the points follow the bucket and stay while in it.
VIX_POINTS = {"chop": ("VIX in Chop bucket", 10), "elevated": ("VIX in F bucket", 30)}


def evaluate(tags: list, gamma: Optional[str], jumpy: Optional[bool], vix_zone: Optional[str] = None,
             throttle: Optional[float] = None) -> dict:
    """gamma: 'negative' | 'neutral' | 'positive' | None. vix_zone: 'investable' | 'chop' | 'elevated' | None.
    Date-window and gamma weights are untested starting values from the spec."""
    t = set(tags)
    pts = []
    if gamma == "negative":
        pts.append(("Negative gamma", 30))
    # 2026-12-25, user: "jumpy lately" takes no points (it added little beyond the VIX bucket); it is a Risk Dial warning.
    if vix_zone in VIX_POINTS:
        pts.append(VIX_POINTS[vix_zone])
    if "EVENT_RISK" in t:
        pts.append(("Major event day", 25))
    if "EVENT_EVE" in t:
        pts.append(("Day before a major event", 10))
    if "WINDOW_OF_WEAKNESS" in t:
        pts.append(("Weak week", 15))
    if t & {"TRIPLE_WITCHING", "VIX_EXPIRY", "QUARTER_END_EXPIRY"}:
        pts.append(("Expiry noise", 10))
    if "PRE_EXPIRY_SUPPORT" in t and gamma == "positive":
        pts.append(("Expiry-week support", -10))
    if "SANTA_RALLY" in t and gamma == "positive":
        pts.append(("Santa rally", -5))
    score = max(0, min(100, sum(p for _n, p in pts)))
    # shallow negative gamma (between DEEP_GAMMA and zero) still says Careful but never lifts the day to Very careful
    very = score - (30 if gamma == "negative" and not deep_negative(gamma, throttle) else 0) >= VERY_FROM
    level = "VERY" if very else "CAREFUL" if score >= CAREFUL_FROM else "NORMAL"
    forced = []
    if "EVENT_RISK" in t:
        forced.append("major event day")
    if "WINDOW_OF_WEAKNESS" in t and deep_negative(gamma, throttle):
        forced.append("weak week in negative gamma")
    if forced:
        level = "VERY"
    quiet_lean = bool(t & {"EVENT_RISK", "TRIPLE_WITCHING", "VIX_EXPIRY", "WINDOW_OF_WEAKNESS"})
    up = bool(t & {"PRE_EXPIRY_SUPPORT", "SANTA_RALLY", "NEW_YEAR_MONEY"})
    lean = "Slightly up" if (up and gamma == "positive" and not quiet_lean) else "None"
    warnings = []
    if gamma == "negative":
        if "PRE_EXPIRY_SUPPORT" in t:
            warnings.append("Expiry-week support is unreliable today (negative gamma).")
        if t & {"SANTA_RALLY", "NEW_YEAR_MONEY"}:
            warnings.append("No upward lean while gamma is negative.")
    return {"score": score, "level": level, "level_label": LEVELS[level], "points": pts, "forced": forced,
            "lean": lean, "warnings": warnings}


def gamma_regime(throttle: Optional[float], flip: Optional[float], prior_close: Optional[float]) -> Optional[str]:
    below = flip is not None and prior_close is not None and prior_close < flip
    if below or (throttle is not None and throttle < 0):
        return "negative"
    if throttle is None:
        return None
    return "positive" if throttle > 2 else "neutral"


def realized_vol(closes: list, n: int = 10) -> list:
    """Annualized % volatility of the last n daily log returns, one value per close from the n-th on."""
    rets = [math.log(b / a) for a, b in zip(closes, closes[1:])]
    out = []
    for i in range(n, len(rets) + 1):
        w = rets[i - n:i]
        mean = sum(w) / n
        out.append(math.sqrt(sum((x - mean) ** 2 for x in w) / (n - 1) * 252) * 100)
    return out


def percentile_rank(series: list, year: int = 252) -> Optional[float]:
    """Where the newest value sits within the past year (0-100). None with under half a year of history."""
    w = series[-year:]
    if len(w) < year // 2:
        return None
    return 100.0 * sum(x < w[-1] for x in w) / len(w)


# ---------------------------------------------------------------------------
# Volatility-control funds (pure). 2026-12-05, user-directed; from the Market Situation Report: they size stock holdings
# on the HIGHER of 1-month and 3-month realized volatility, so that figure falling = buying. Shown only, no points.
# ---------------------------------------------------------------------------

FUNDS_FLAT_PTS = 0.5


def vol_fund_state(rv1: float, rv3: float, rv1_prior: float, rv3_prior: float) -> tuple[str, float]:
    """('buying' | 'selling' | 'flat', change in the higher figure over 5 sessions, points)."""
    chg = max(rv1, rv3) - max(rv1_prior, rv3_prior)
    if chg <= -FUNDS_FLAT_PTS:
        return "buying", chg
    if chg >= FUNDS_FLAT_PTS or (rv1 > rv3 and rv1 > rv1_prior):      # second leg = the vol_funds_selling gauge
        return "selling", chg
    return "flat", chg


def cross_date(rets: list, start: date, is_open: Callable, move: float, horizon: int = 30) -> Optional[date]:
    """First trading day from `start` at whose close 1-month volatility is below 3-month, if every coming day moves
    `move` (a log return), up and down in turn. None when it does not happen within `horizon` trading days."""
    from etl.derive_market_stat import _close_to_close
    r, d = list(rets), next_open(start, is_open)
    for i in range(horizon):
        r.append(move if i % 2 == 0 else -move)
        r1, r3 = _close_to_close(r, 21), _close_to_close(r, 63)
        if r1 is not None and r3 is not None and r1 < r3:
            return d
        d = next_open(d + timedelta(days=1), is_open)
    return None


# ---------------------------------------------------------------------------
# Database side
# ---------------------------------------------------------------------------

def _setting(session, name: str, default: float) -> float:
    v = session.execute(text("SELECT setting_value FROM ref_settings WHERE setting_name = :n"), {"n": name}).scalar()
    try:
        return float(v) if v is not None else default
    except (TypeError, ValueError):
        return default


def _open_fn() -> Callable:
    from etl.market_date import market_calendar
    hol = market_calendar()[0]
    return lambda d: d.weekday() < 5 and d not in hol


def load_events(session, a: date, b: date) -> dict:
    out: dict = {}
    for d, c in session.execute(text(
            "SELECT event_date, category FROM ref_calendar_event WHERE event_date BETWEEN :a AND :b"), {"a": a, "b": b}):
        out.setdefault(d, set()).add(c)
    return out


def _closes(session, symbol: str, before: date, n: int = 600) -> list:
    """[(date, close)] ascending, strictly before `before`. S&P days missing from Yahoo are filled from the TOS export."""
    got = {r[0]: float(r[1]) for r in session.execute(text(
        "SELECT obs_date, close FROM hist_quote_daily WHERE source = 'yfinance' AND symbol = :s AND obs_date < :d "
        "AND close IS NOT NULL ORDER BY obs_date DESC LIMIT :n"), {"s": symbol, "d": before, "n": n})}
    tos = {"^SPX": "SPX", "^VIX": "VIX"}[symbol]
    for d, v in session.execute(text(
            "SELECT DISTINCT ON (export_date) export_date, last_price FROM hist_td WHERE tos_symbol = :s AND export_date < :d "
            "AND last_price IS NOT NULL AND export_date > :since ORDER BY export_date, sequence DESC"),
            {"s": tos, "d": before, "since": max(got) if got else before - timedelta(days=900)}):
        if d.weekday() < 5:
            got[d] = float(v)
    return sorted(got.items())


def year_flags(d: date, closes: list) -> list[dict]:
    """YTD_UP/DOWN in December and the first week of January (for the year just ending); NOV_NEGATIVE in December."""
    if not (d.month == 12 or (d.month == 1 and d.day <= 8)):
        return []
    y = d.year if d.month == 12 else d.year - 1
    days = [x[0] for x in closes]

    def last_before(limit):
        i = bisect_left(days, limit)
        return closes[i - 1] if i else None

    base, now = last_before(date(y, 1, 1)), last_before(min(d, date(y + 1, 1, 1)))
    out = []
    if base and now and base[0].year == y - 1 and now[0].year == y:
        chg = (now[1] / base[1] - 1) * 100
        out.append({"flag": "YTD_UP" if chg >= 0 else "YTD_DOWN", "pct": round(chg, 1),
                    "text": f"Year {'up' if chg >= 0 else 'down'} {abs(chg):.1f}%"})
    if d.month == 12:
        oct_c, nov_c = last_before(date(y, 11, 1)), last_before(date(y, 12, 1))
        if oct_c and nov_c and nov_c[0].month == 11 and nov_c[1] < oct_c[1]:
            chg = (nov_c[1] / oct_c[1] - 1) * 100
            out.append({"flag": "NOV_NEGATIVE", "pct": round(chg, 1), "text": f"November fell {abs(chg):.1f}%"})
    return out


def _vix_levels(session):
    return session.execute(text("SELECT low, high FROM ref_vol_threshold WHERE tos_symbol = 'VIX'")).first()


def _vix_zone(session, last: float) -> Optional[str]:
    from api._helpers import vol_zone
    th = _vix_levels(session)
    return None if th is None else vol_zone(last, th[0], th[1])


def load_inputs(session, d: date, is_open: Optional[Callable] = None) -> dict:
    is_open = is_open or _open_fn()
    prior_day = prev_open(d - timedelta(days=1), is_open)
    spx = _closes(session, "^SPX", d)
    vix = _closes(session, "^VIX", d)
    rep = session.execute(text(
        "SELECT snapshot_date, gamma_throttle, spx_flip_line, flow_light FROM hist_msr WHERE snapshot_date <= :d "
        "AND gamma_throttle IS NOT NULL ORDER BY snapshot_date DESC LIMIT 1"), {"d": d}).first()
    fresh = rep is not None and rep[0] >= prior_day
    throttle = float(rep[1]) if fresh else None
    flip = float(rep[2]) if fresh and rep[2] is not None else None
    flow = rep[3] if fresh else None
    cut = _setting(session, "mw_jumpy_pct", 70.0)
    rv = realized_vol([c for _x, c in spx])
    rv_rank = percentile_rank(rv)
    jumpy = None if rv_rank is None else rv_rank >= cut      # S&P movement only: VIX has its own bucket points
    gaps = []
    if not fresh:
        gaps.append("Market report is missing or old" + (f" (last {rep[0]:%b %d})" if rep else "") + ": positive or negative gamma is unknown.")
    if not spx or spx[-1][0] < prior_day or not vix or vix[-1][0] < prior_day:
        gaps.append("S&P or VIX closes are behind: 'jumpy lately' and the VIX bucket may be out of date.")
    return {"gamma": gamma_regime(throttle, flip, spx[-1][1] if spx else None), "throttle": throttle, "flip": flip,
            "flow": flow, "report_date": rep[0] if fresh else None, "jumpy": jumpy, "rv10": rv[-1] if rv else None,
            "rv_rank": rv_rank, "vix": vix[-1][1] if vix else None, "jumpy_cut": cut,
            "vix_zone": _vix_zone(session, vix[-1][1]) if vix else None,
            "flags": year_flags(d, spx), "gaps": gaps}


def import_warnings(session, d: date) -> list[str]:
    """Event dates are typed in or fetched: say so when a list is about to run out, instead of showing no events."""
    out = []
    checked = session.execute(text(
        "SELECT MAX(started_at) FROM meta_econ_calendar_fetch WHERE status IN ('ok', 'partial')")).scalar()
    if checked is None or (datetime.now() - checked).days >= 7:
        out.append("Release dates have not been checked against FRED " +
                   (f"since {checked:%b %d}." if checked else "yet."))
    for cat, name in (("Fed Meeting", "Fed meeting"), ("CPI MoM", "Inflation report (CPI)"), ("NFP", "Jobs report")):
        last = session.execute(text("SELECT MAX(event_date) FROM ref_calendar_event WHERE category = :c"), {"c": cat}).scalar()
        if last is None:
            out.append(f"{name} dates are missing.")
        elif (last - d).days < 120:
            out.append(f"{name} dates end {last:%b %d, %Y}: add the next ones (Reference screen, ref_calendar_event).")
    return out


def vol_funds(session, d: date, is_open: Callable) -> dict:
    """The box lines for day d, from closes before d: what vol funds are doing, when 1M should drop below 3M, VIX line."""
    from etl.derive_market_stat import _close_to_close
    out = {"state": None, "funds": "Unknown (not enough S&P history)", "funds_tip": "", "cross": None, "vix_line": None}
    # Same closes as the Positives panel (Yahoo, TOS fill).
    px = [c for _x, c in _closes(session, "^SPX", d)]
    rets = [math.log(b / a) for a, b in zip(px, px[1:])]
    if len(rets) >= 68:
        rv1, rv3 = _close_to_close(rets, 21), _close_to_close(rets, 63)
        state, chg = vol_fund_state(rv1, rv3, _close_to_close(rets[:-5], 21), _close_to_close(rets[:-5], 63))
        which = "1-month" if rv1 > rv3 else "3-month"
        moved = "fell" if chg < 0 else "rose"
        out["state"] = state
        out["funds"] = {"buying": "Buying", "selling": "Selling", "flat": "Little change"}[state] + \
            f": 1M {rv1:.1f}% vs 3M {rv3:.1f}%"
        out["funds_tip"] = "\n".join([
            "Volatility-control funds size stock holdings on the higher of the two:",
            f"\u2022 Higher now: {which}, {max(rv1, rv3):.1f}%",
            f"\u2022 It {moved} {abs(chg):.1f} points over 5 sessions",
            "\u2022 Falling = buying, rising = selling",
            "\u2022 Trend-following funds also watch price trend, not covered here"])
        if rv1 > rv3:
            tail = sorted(abs(x) for x in rets[-252:])
            move = tail[len(tail) // 2]
            when = cross_date(rets, d, is_open, move)
            size = f"{move * 100:.1f}% a day"
            out["cross"] = (f"1M should drop below 3M around the {when:%b %d} close" if when
                            else "1M is not expected to drop below 3M within 6 weeks") + f" (if moves stay near {size})"
        else:
            out["cross"] = "1M is below 3M: the 3-month figure now sets fund size"
    vix = _closes(session, "^VIX", d)
    th = _vix_levels(session)
    if len(vix) >= 6 and th is not None:
        out["vix_line"] = vix_line_text(vix, float(th[0]), float(th[1]))
    return out


VIX_BUCKETS = {"investable": "Investable", "chop": "Chop", "elevated": "F bucket"}


def vix_line_text(vix: list, low: float, high: float) -> str:
    """vix = [(date, close)] oldest first (at least 6). Bucket, the last move between buckets, and the direction.
    A drop's note shows for 10 sessions; wording from the S&P study in docs/market_window_logic.md."""
    from api._helpers import vol_zone
    zones = [vol_zone(c, low, high) for _d, c in vix]
    (day, now), prev, week = vix[-1], vix[-2][1], vix[-6][1]
    rng = {"investable": f"{low:.0f} or lower", "chop": f"{low:.0f} to {high:.0f}", "elevated": f"above {high:.0f}"}[zones[-1]]
    out = f"VIX {now:.1f}: {VIX_BUCKETS[zones[-1]]} ({rng})"
    i = len(zones) - 1
    while i > 0 and zones[i - 1] == zones[-1]:
        i -= 1
    if i > 0:
        when = "on the last close" if i == len(zones) - 1 else f"on {vix[i][0]:%b %d}"
        was, into = zones[i - 1], zones[-1]
        if list(VIX_BUCKETS).index(into) > list(VIX_BUCKETS).index(was):
            out += f". Jumped from {VIX_BUCKETS[was]} {when}"
        else:
            out += f". Fell from {VIX_BUCKETS[was]} into {VIX_BUCKETS[into]} {when}"
            if len(zones) - i <= 10:
                out += (": historically a push up over the next 1-2 weeks" if (was, into) == ("elevated", "chop")
                        else ": calmer, no extra push in history" if (was, into) == ("chop", "investable") else "")
    if zones[-1] != "investable":
        target = low if zones[-1] == "chop" else high
        out += f". {'Heading toward' if now < week else 'Moving away from'} {target:.0f}"
    return out + f" (5 sessions ago {week:.1f}, last day {now - prev:+.1f})"


# 2026-12-05, user-directed: dealer gamma x the report's fund-flow rating. Reading only, no points; negative + Bearish
# also holds the Risk Dial at Caution (derive_risk_dial gamma_flow_danger).
READINGS = {("negative", "Bullish"): "Sharp rallies possible, still jumpy",
            ("negative", "Bearish"): "Fast drops, the most dangerous mix",
            ("positive", "Bullish"): "Calmer, steadier rise, the best mix",
            ("positive", "Bearish"): "Slow grind lower, small daily moves"}


def reading(gamma: Optional[str], flow: Optional[str]) -> str:
    if gamma is None or flow is None:
        return "Unknown (no current market report)"
    return READINGS.get((gamma, flow), f"No clear mix (gamma {gamma}, fund flows {flow})")


REPORT_WAIT_FROM = time(5, 0)  # ET; 2026-12-30, user: do not say "waiting for the report" overnight


def report_wait_started(day: date, now_et: Optional[datetime] = None) -> bool:
    """True from 5 AM Eastern on `day`."""
    now_et = now_et or datetime.now(ZoneInfo("America/New_York"))
    return (now_et.date(), now_et.time().replace(tzinfo=None)) >= (day, REPORT_WAIT_FROM)


def waiting_note(day: date, report: Optional[date], today: date, now_et: Optional[datetime] = None) -> Optional[str]:
    """Said on a trading day from 5 AM ET while that day's own report has not arrived (2026-12-25, user: not on weekends
    or holidays)."""
    if day != today or (report is not None and report >= day) or not report_wait_started(day, now_et):
        return None
    using = f" Gamma and fund flows are from {report:%b %d}." if report else ""
    return f"Waiting for the {day:%a %b %d} market report.{using}"


def vix_move(price: float, prev: float, low: float, high: float, fast_pct: float) -> tuple[bool, str]:
    """(falling fast, text) for VIX now against the prior close. Fast = down fast_pct or more, or out of the F bucket."""
    chg = (price / prev - 1) * 100
    out = f"VIX {price:.1f} ({chg:+.1f}% from the prior close)"
    left_f, left_chop = prev > high >= price, prev > low >= price
    fast = chg <= -fast_pct or left_f
    if fast:
        out += ": falling fast, funds that size on volatility can add stocks"
    if left_f:
        out += f". Below {high:.0f}, F bucket into Chop: historically a push up over the next 1-2 weeks"
    elif left_chop:
        out += f". Below {low:.0f}, into Investable: calmer"
    elif prev <= high < price or prev <= low < price:
        out += f". Jumped above {high if price > high else low:.0f}"
    return fast, out


def vix_live(session, d: date, now_et: Optional[datetime] = None) -> Optional[dict]:
    """VIX now, on the latest data date, from a price loaded after today's 9:30 open (drv_quote keeps today's live price
    under the last export date). None otherwise."""
    from etl.derive import get_anchor_date
    now_et = now_et or datetime.now(ZoneInfo("America/New_York"))
    if d < (get_anchor_date(session) or d) or not _open_fn()(now_et.date()) or (now_et.hour, now_et.minute) < (9, 30):
        return None
    r = session.execute(text(
        "SELECT last_price, net_chng, loaded_at FROM drv_quote WHERE tos_symbol = 'VIX' AND as_of_date = :d "
        "AND loaded_at >= :since"), {"d": d, "since": datetime.combine(now_et.date(), time(9, 30))}).first()
    th = _vix_levels(session)
    if r is None or r[0] is None or r[1] is None or th is None:
        return None
    price, prev = float(r[0]), float(r[0]) - float(r[1])
    if prev <= 0:
        return None
    cut = _setting(session, "mw_vix_fast_fall_pct", 7.0)
    fast, txt = vix_move(price, prev, float(th[0]), float(th[1]), cut)
    chg = (price / prev - 1) * 100
    return {"price": price, "chg_pct": chg, "fast": fast, "rising_fast": chg >= cut, "fast_pct": cut,
            "text": f"{txt}. Price as of {r[2]:%H:%M}"}


SECTOR_ETFS = ["XLK", "XLF", "XLE", "XLV", "XLY", "XLP", "XLU", "XLI", "XLB", "XLRE", "XLC"]
DEFENSIVE_ETFS = ["XLU", "XLP", "XLV"]


def sectors_live(session, d: date, now_et: Optional[datetime] = None) -> Optional[dict]:
    """2026-12-11, user: all 11 sectors down today, defensives included = nowhere to hide: wait and watch, do not buy.
    Market hours only (9:30 ET to the close) on the latest data date, from prices loaded after today's open. None otherwise
    (also when any of the 11 has no fresh price)."""
    from etl.derive import get_anchor_date
    now_et = now_et or datetime.now(ZoneInfo("America/New_York"))
    hm = (now_et.hour, now_et.minute)
    if d < (get_anchor_date(session) or d) or not _open_fn()(now_et.date()) or hm < (9, 30) or now_et.time().replace(tzinfo=None) >= close_time(now_et.date()):
        return None
    rows = session.execute(text(
        "SELECT tos_symbol, pct_change, loaded_at FROM drv_quote WHERE as_of_date = :d AND tos_symbol = ANY(:s) "
        "AND loaded_at >= :since AND pct_change IS NOT NULL"),
        {"d": d, "s": SECTOR_ETFS, "since": datetime.combine(now_et.date(), time(9, 30))}).all()
    pct = {r[0]: float(r[1]) for r in rows}
    if len(pct) < len(SECTOR_ETFS):
        return None
    down = [k for k in SECTOR_ETFS if pct[k] < 0]
    fired = len(down) == len(SECTOR_ETFS)
    at = max(r[2] for r in rows)
    dfn = ", ".join(f"{k} {pct[k]:+.1f}%" for k in DEFENSIVE_ETFS)
    txt = (f"All 11 sectors are down, even the defensives ({dfn}): nowhere to hide. Wait and watch, don't buy"
           if fired else f"{len(down)} of 11 sectors down (defensives {dfn})")
    return {"fired": fired, "n_down": len(down), "text": f"{txt}. Price as of {at:%H:%M}"}


def day_view(session, d: date) -> dict:
    """Tags, inputs and verdict for trading day d (no notes)."""
    is_open = _open_fn()
    events = load_events(session, d, d + timedelta(days=15))
    tags = window_tags(d, is_open, events)
    inp = load_inputs(session, d, is_open)
    res = evaluate(tags, inp["gamma"], inp["jumpy"], inp["vix_zone"], inp.get("throttle"))
    return {"date": d, "tags": tags, "inputs": inp, "major": major_names(events.get(d)) if "EVENT_RISK" in tags else "", **res}


def target_day(session, d: date, today: Optional[date] = None) -> date:
    """The day the dashboard box describes: on the latest data, today (or the next trading day); else the date picked."""
    from etl.derive import get_anchor_date
    today = today or date.today()
    start = today if d >= (get_anchor_date(session) or d) and today > d else d
    return next_open(start, _open_fn())


def playbook(session) -> dict:
    return {r["tag"]: dict(r) for r in session.execute(text(
        "SELECT tag, title, usual_lean, note, neg_gamma_note, calm_note, flow_note, reliability FROM ref_window_playbook"
    )).mappings()}


_SWING = {"negative": "Bigger than usual, up or down (negative gamma)", "positive": "Smaller than usual (positive gamma)",
          "neutral": "About normal", None: "Unknown (no current market report)"}
_FLOW = {"Bullish": "Funds have room to buy if prices turn up", "Bearish": "Funds may keep selling if prices fall",
         "Neutral": "No clear push from funds either way", None: "No current fund reading"}


def card(session, d: date, today: Optional[date] = None, now_et: Optional[datetime] = None) -> dict:
    """Everything the dashboard box shows for date picker value d."""
    today = today or date.today()
    t = target_day(session, d, today)
    v = day_view(session, t)
    inp, tags = v["inputs"], v["tags"]
    book = playbook(session)
    flags = {f["flag"] for f in inp["flags"]}
    keys = tags if tags else (["NEG_GAMMA_DAY"] if inp["gamma"] == "negative" else [])
    notes = []
    for k in keys:
        p = book.get(k)
        if not p:
            continue
        lines = [p["note"]]
        extra = p["neg_gamma_note"] if inp["gamma"] == "negative" else p["calm_note"] if inp["gamma"] == "positive" else None
        if extra:
            lines.append(extra)
        if p["flow_note"]:
            lines.append("Funds: " + p["flow_note"])
        if k in ("SANTA_RALLY", "NEW_YEAR_MONEY"):
            if "YTD_UP" in flags:
                lines.append("Up year: reinvestment buying around year end adds to this.")
            if "YTD_DOWN" in flags:
                lines.append("Down year: this effect is weaker.")
            if "NOV_NEGATIVE" in flags and k == "SANTA_RALLY":
                lines.append("November fell: December has more often than not risen after that.")
        notes.append({"tag": k, "title": p["title"], "reliability": p["reliability"], "lines": [x for x in lines if x]})
    is_open = _open_fn()
    events = load_events(session, t + timedelta(days=1), t + timedelta(days=60))
    nxt = next(((k, major_names(events[k])) for k in sorted(events) if is_open(k) and is_major(events[k])), None)
    live = vix_live(session, d, now_et)
    sec = sectors_live(session, d, now_et)
    return {
        "sectors_today": sec["text"] if sec else None, "sectors_all_down": bool(sec and sec["fired"]),
        "reading": reading(inp["gamma"], inp["flow"]), "waiting": waiting_note(t, inp["report_date"], today),
        "vix_today": live["text"] if live else None,
        "vol_funds": vol_funds(session, t, is_open),
        "date": t.isoformat(), "level": v["level"], "level_label": v["level_label"], "score": v["score"],
        "points": v["points"], "forced": v["forced"], "lean": v["lean"],
        "tags": [{"tag": k, "label": TAGS[k]} for k in tags], "major": v["major"],
        "swing": _SWING[inp["gamma"]], "gamma": inp["gamma"], "flow": inp["flow"], "follow": _FLOW.get(inp["flow"], _FLOW[None]),
        "jumpy": inp["jumpy"], "rv10": inp["rv10"], "rv_rank": inp["rv_rank"], "vix": inp["vix"],
        "jumpy_cut": inp["jumpy_cut"], "report_date": inp["report_date"].isoformat() if inp["report_date"] else None,
        "flags": inp["flags"], "notes": notes, "warnings": v["warnings"],
        "gaps": inp["gaps"] + import_warnings(session, t),
        "next_major": {"date": nxt[0].isoformat(), "name": nxt[1]} if nxt else None,
    }


# ---------------------------------------------------------------------------
# Daily record + look-back check
# ---------------------------------------------------------------------------

def derive_market_window(session, d: date, parent_run_id=None) -> int:
    """One row per trading day: what the box said, and what the S&P then did. Idempotent."""
    session.execute(text("DELETE FROM drv_market_window WHERE as_of_date = :d"), {"d": d})
    if not _open_fn()(d):
        return 0
    v = day_view(session, d)
    inp = v["inputs"]
    row = session.execute(text(
        "SELECT high_price, low_price, last_price FROM hist_td WHERE tos_symbol = 'SPX' AND export_date = :d "
        "AND last_price IS NOT NULL ORDER BY sequence DESC LIMIT 1"), {"d": d}).first()
    before = _closes(session, "^SPX", d, 5)
    chg = rng = None
    if row and before:
        p = before[-1][1]
        chg = (float(row[2]) / p - 1) * 100
        if row[0] is not None and row[1] is not None:
            rng = (float(row[0]) - float(row[1])) / p * 100
    session.execute(text(
        "INSERT INTO drv_market_window (as_of_date, tags, gamma, gamma_throttle, flip_line, flow, jumpy, score, level, lean, "
        "flags, spx_chg_pct, spx_range_pct) VALUES (:d, CAST(:tags AS JSONB), :g, :th, :fl, :flow, :j, :s, :lv, :ln, "
        "CAST(:flags AS JSONB), :chg, :rng)"),
        {"d": d, "tags": json.dumps(v["tags"]), "g": inp["gamma"], "th": inp["throttle"], "fl": inp["flip"],
         "flow": inp["flow"], "j": inp["jumpy"], "s": v["score"], "lv": v["level"], "ln": v["lean"],
         "flags": json.dumps([f["flag"] for f in inp["flags"]]), "chg": chg, "rng": rng})
    return 1


def _summary(label: str, rows: list) -> dict:
    """rows = [(day change %, high-low range % or None)]."""
    n = len(rows)
    rngs = [r for _c, r in rows if r is not None]
    return {"label": label, "days": n,
            "up_pct": round(100 * sum(c > 0 for c, _r in rows) / n, 1) if n else None,
            "avg_chg": round(sum(c for c, _r in rows) / n, 3) if n else None,
            "avg_size": round(sum(abs(c) for c, _r in rows) / n, 2) if n else None,
            "big_fall_pct": round(100 * sum(c <= -1 for c, _r in rows) / n, 1) if n else None,
            "avg_range": round(sum(rngs) / len(rngs), 2) if rngs else None}


def history_check(session, start_year: int = 1990) -> dict:
    """Date windows tested on S&P closes since start_year. Trading days come from the price history itself."""
    rows = session.execute(text(
        "SELECT obs_date, close FROM hist_quote_daily WHERE source = 'yfinance' AND symbol = '^SPX' AND close IS NOT NULL "
        "AND obs_date >= :d ORDER BY obs_date"), {"d": date(start_year - 1, 12, 1)}).all()
    if len(rows) < 2:
        return {"since": start_year, "rows": []}
    days = {r[0] for r in rows}
    last = rows[-1][0]
    fallback = _open_fn()
    is_open = lambda d: d in days if d <= last else fallback(d)
    buckets: dict = {}
    every = []
    for (_p, pc), (d, c) in zip(rows, rows[1:]):
        if d.year < start_year:
            continue
        item = ((float(c) / float(pc) - 1) * 100, None)
        every.append(item)
        for t in date_tags(d, is_open):
            buckets.setdefault(t, []).append(item)
    out = [_summary("Any day", every)]
    out += [_summary(TAGS[t], buckets[t]) for t in TAGS if t in buckets]
    return {"since": start_year, "to": last.isoformat(), "rows": out}


def log_check(session) -> dict:
    """The daily record grouped by what the box said, by window and by negative gamma / not."""
    recs = session.execute(text(
        "SELECT as_of_date, tags, gamma, level, spx_chg_pct, spx_range_pct FROM drv_market_window "
        "WHERE spx_chg_pct IS NOT NULL ORDER BY as_of_date")).all()
    if not recs:
        return {"from": None, "to": None, "by_level": [], "by_tag": []}

    def grp(label, keep):
        return _summary(label, [(float(r[4]), None if r[5] is None else float(r[5])) for r in recs if keep(r)])

    by_level = [grp(f"{LEVELS[k]}", lambda r, k=k: r[3] == k) for k in LEVELS]
    by_tag = []
    for t, name in TAGS.items():
        for g, gname in (("negative", "negative gamma"), (None, "not negative gamma")):
            s = grp(f"{name} ({gname})", lambda r, t=t, g=g: t in (r[1] or []) and ((r[2] == "negative") == (g == "negative")))
            if s["days"]:
                by_tag.append(s)
    return {"from": recs[0][0].isoformat(), "to": recs[-1][0].isoformat(),
            "by_level": [x for x in by_level if x["days"]], "by_tag": by_tag}


def backfill(start: date) -> int:
    from etl.db import session_scope
    with session_scope() as s:
        days = [r[0] for r in s.execute(text(
            "SELECT DISTINCT export_date FROM hist_td WHERE export_date >= :d ORDER BY 1"), {"d": start})]
    n = 0
    for d in days:
        with session_scope() as s:
            n += derive_market_window(s, d)
    return n


# ---------------------------------------------------------------------------
# Paste-in event dates (Fed meeting, CPI, jobs ...)
# ---------------------------------------------------------------------------

EVENT_CATEGORIES = ("Fed Meeting", "CPI MoM", "NFP", "FMOC Minutes", "PCE", "GDP", "PPI", "Retail Sales")
_MONTHS = {m: i for i, m in enumerate(
    ("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"), 1)}
_DATE_RE = re.compile(r"(\d{4})-(\d{1,2})-(\d{1,2})|(\d{1,2})/(\d{1,2})/(\d{4})|([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})")


def parse_dates(raw: str) -> tuple[list, list]:
    """One or more dates per line: 2028-01-26, 1/26/2028 or Jan 26, 2028. Returns (dates, lines not understood)."""
    out, bad = set(), []
    for line in (raw or "").splitlines():
        if not line.strip():
            continue
        found = False
        for m in _DATE_RE.finditer(line):
            try:
                if m.group(1):
                    d = date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
                elif m.group(4):
                    d = date(int(m.group(6)), int(m.group(4)), int(m.group(5)))
                else:
                    d = date(int(m.group(9)), _MONTHS[m.group(7)[:3].lower()], int(m.group(8)))
            except (ValueError, KeyError):
                continue
            out.add(d)
            found = True
        if not found:
            bad.append(line.strip())
    return sorted(out), bad


if __name__ == "__main__":
    import sys
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    start = datetime.strptime(sys.argv[1], "%Y-%m-%d").date() if len(sys.argv) > 1 else date(2026, 6, 29)
    print(f"daily record: wrote {backfill(start)} day(s) from {start}")
