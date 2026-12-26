"""Every background job: what it does, when it runs, and whether it is healthy (docs/jobs_logic.md).

The single list behind the Jobs screen and the Dashboard panel -- add a job here when you add one to the scheduler or
the app, and wrap it in job_log.job_run(<key>). Schedules below mirror the gates in etl/scheduler.py. All times ET.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
from typing import Callable, Optional

from etl.market_date import after_close, close_time, is_trading_day

GROUPS = ["Data loading", "Market data", "Alerts and email", "Nightly", "Housekeeping", "App server"]
STUCK_AFTER = timedelta(hours=3)


@dataclass(frozen=True)
class Job:
    key: str
    name: str
    group: str
    what: str
    when: str                                   # the schedule in words
    host: str = "scheduler"                     # scheduler | app
    slots: Optional[Callable] = None            # (day, cfg) -> [time] : clock jobs
    every: Optional[Callable] = None            # (now, cfg) -> seconds : repeating jobs
    period: Optional[str] = None                # "month" | "year"
    grace: timedelta = timedelta(minutes=30)    # how long after a slot before it counts as late
    early: timedelta = timedelta(minutes=2)     # a run this much before its slot covers it
    parent: Optional[str] = None
    off: Optional[Callable] = None              # cfg -> reason, when switched off


# ── schedules ────────────────────────────────────────────────────────────────

def _trading(fn):
    return lambda d, cfg: fn(d, cfg) if is_trading_day(d) else []


def _hhmm(value, default: time) -> time:
    try:
        h, m = str(value).split(":")[:2]
        return time(int(h), int(m))
    except Exception:
        return default


def _hour(value, default: int) -> time:
    try:
        return time(int(value) % 24)
    except Exception:
        return time(default)


def _intraday(d, cfg):
    c = close_time(d)
    return [t if t < c else after_close(d, 15) for t in (time(10, 0), time(15, 0))]


def _volume(d, cfg):
    return [time(8, 0), after_close(d, 30), time(20, 5)]


def _hedgeye_every(now: datetime, cfg) -> int:
    minute = now.hour * 60 + now.minute
    c = close_time(now.date())
    start = int(cfg.get("hedgeye_poll_morning_start_min") or 360)
    morning_end = int(cfg.get("hedgeye_poll_morning_end_min") or 630)
    day_end = int(cfg.get("hedgeye_poll_biz_end_min") or 960) - 960 + c.hour * 60 + c.minute  # close-ok: normal-day setting
    if is_trading_day(now.date()) and start <= minute < morning_end:
        return int(cfg.get("hedgeye_poll_interval_morning_sec") or 300)
    if is_trading_day(now.date()) and morning_end <= minute < day_end:
        return int(cfg.get("hedgeye_poll_interval_biz_sec") or 900)
    return int(cfg.get("hedgeye_poll_interval_off_sec") or 3600)


def _hedgeye_off(cfg):
    return None if str(cfg.get("hedgeye_enabled", "")).lower() == "true" else "Hedgeye email is switched off"


def _fixed(seconds: int):
    return lambda now, cfg: seconds


def _step(key: str, name: str, what: str) -> Job:
    return Job(f"nightly.{key}", name, "Nightly", what, "Part of the nightly job", parent="nightly")


JOBS: list[Job] = [
    Job("file_watcher", "File watcher", "Data loading",
        "Watches the source folders and loads each new file as it arrives, then recalculates the screens.",
        "Continuously"),
    Job("recalc", "Recalculation after loads", "Data loading",
        "One combined recalculation for a batch of newly loaded files.", "When loaded files are waiting"),
    Job("hedgeye_poll", "Hedgeye email check", "Data loading",
        "Reads new Hedgeye research emails from the inbox and imports them.",
        "Every 5 min in the morning, 15 min in market hours, hourly otherwise", every=_hedgeye_every, off=_hedgeye_off),
    Job("watchlists", "Watchlist files", "Data loading",
        "Writes the TOS and Yahoo watchlist files (by tier, account and source).", "After a TOS file is loaded"),

    Job("yahoo_eod", "Yahoo end-of-day load", "Market data",
        "Closing prices and price history for every symbol.", "Trading days, 15 min after the close",
        slots=_trading(lambda d, c: [after_close(d, 15)]), grace=timedelta(hours=2)),
    Job("intraday_quotes", "Intraday price refresh", "Market data",
        "Quick price-only refresh. Skipped when prices are already under 30 minutes old.",
        "Trading days, 10:00 AM and 3:00 PM (moves on early closes)", slots=_trading(_intraday)),
    Job("ext_quotes", "Pre-market and after-hours prices", "Market data",
        "Prices outside market hours, and index futures before the open.",
        "Trading days, 8:00, 9:00, 9:15 AM, 5:00 and 8:05 PM",
        slots=_trading(lambda d, c: [time(8), time(9), time(9, 15), time(17), time(20, 5)]), grace=timedelta(hours=2)),
    Job("quote_history", "Daily close history", "Market data",
        "Daily closes used by the US Dollar correlation panel.", "Trading days, 30 min after the close",
        slots=_trading(lambda d, c: [after_close(d, 30)])),
    Job("market_volume", "Exchange volume", "Market data",
        "NYSE and Nasdaq total volume for the Today panel.", "Trading days, 8:00 AM, 30 min after the close, 8:05 PM",
        slots=_trading(_volume), grace=timedelta(hours=1)),
    Job("ex_dividends", "Ex-dividend dates", "Market data",
        "Dividend dates for held and watched symbols, for the Ex-div warning on Actionable.", "Trading days, from 8:00 AM",
        slots=_trading(lambda d, c: [time(8)]), grace=timedelta(hours=2)),
    Job("risk_feeds", "Volatility closes and release calendar", "Market data",
        "Keeps the VIX closes (used by the Risk Dial) and the economic release calendar up to date.",
        "Checks every hour", every=_fixed(3600)),
    Job("perf_base", "Period start prices", "Market data",
        "Opening prices for the month, quarter and year-to-date columns.", "Once a month", period="month"),
    Job("market_calendar", "NYSE holiday calendar", "Market data",
        "Reads the NYSE list of holidays and early closes.", "Once a year", period="year"),

    Job("watch_check", "Watch alert check", "Alerts and email",
        "Checks your watches against the latest prices and lines.", "Every minute", every=_fixed(60)),
    Job("watch_email", "Watch alert email", "Alerts and email",
        "Emails you as soon as a watch fires (at most once a day for each watch).", "When a watch fires"),
    Job("watch_digest", "Watch summary email", "Alerts and email",
        "One email of fired watches not yet emailed, including plain reminders.", "Daily, afternoon",
        slots=lambda d, c: [_hour(c.get("watch_digest_hour"), 15)]),
    Job("morning_brief", "Morning brief email", "Alerts and email",
        "Short morning copy of the daily brief.", "Trading days, before the open",
        slots=_trading(lambda d, c: [_hhmm(c.get("brief_morning_time"), time(8, 30))]), grace=timedelta(hours=1)),
    Job("morning_record", "Morning caution record", "Alerts and email",
        "Locks the morning 'How careful' reading, then records what the day actually did.",
        "Trading mornings once the report is in; results after the close"),

    Job("nightly", "Nightly job", "Nightly",
        "Scores past signals, refreshes statistics and economic data, checks data health and sends the daily brief.",
        "8:05 PM if the day's files are in, otherwise at the nightly hour",
        slots=lambda d, c: [_hour(c.get("outcomes_compute_hour"), 22)], grace=timedelta(hours=1), early=timedelta(hours=4)),
    _step("outcomes", "Score your actions", "Scores your logged actions against what prices did next."),
    _step("risk_ranges", "Today's risk ranges", "Builds risk ranges for the day."),
    _step("stale_heal", "Repair out-of-date days", "Recalculates days whose results are older than their data."),
    _step("rule_outcomes", "Rule results", "Updates how each rule's past signals worked out."),
    _step("source_edge", "Source ranking", "Recomputes which buy sources are weak and their order."),
    _step("factor_outcomes", "Factor scorecard", "Updates which factors predicted returns."),
    _step("trade_scores", "Your past trades", "Scores trades that are now old enough to judge."),
    _step("volume_curve", "Volume curve", "Updates the typical share of volume done by each time of day."),
    _step("win_rates", "Signal win rates", "Updates the win percentages shown in the Action popup."),
    _step("market_read", "Market read", "Refreshes theme and sector breadth."),
    _step("macro_feed", "Economic data (FRED)", "Rates, inflation, jobs and credit figures."),
    _step("vix_closes", "Volatility closes", "Daily VIX-family closes."),
    _step("health_check", "Data health check", "Warns about statistics that have gone out of date."),
    _step("daily_brief", "Daily brief email", "The evening summary email."),

    Job("cleanup_reminders", "Watchlist reminders", "Housekeeping",
        "Flags symbols to add to or remove from TOS watchlists.", "After watchlist files are written"),

    Job("app_stale_heal", "Repair on start", "App server",
        "Recalculates out-of-date days when the app starts.", "Each time the app starts", host="app"),
    Job("app_scorecards", "Scorecard warm-up", "App server",
        "Keeps the slow scorecards ready so screens open quickly.", "Every 9 minutes", host="app", every=_fixed(540)),
    Job("app_yahoo_backup", "Yahoo load (backup)", "App server",
        "Runs the end-of-day load if the scheduler did not.", "Trading days, 30 min after the close, only if needed",
        host="app"),
]
BY_KEY = {j.key: j for j in JOBS}


# ── health ───────────────────────────────────────────────────────────────────

def _slot_times(job: Job, cfg: dict, first: date, days: int, step: int):
    for i in range(days):
        d = first + timedelta(days=i * step)
        for t in sorted(job.slots(d, cfg), reverse=step < 0):
            yield datetime.combine(d, t)


def last_due(job: Job, now: datetime, cfg: dict) -> Optional[datetime]:
    """The latest slot at or before `now` (naive ET)."""
    return next((t for t in _slot_times(job, cfg, now.date(), 14, -1) if t <= now), None)


def next_due(job: Job, now: datetime, cfg: dict) -> Optional[datetime]:
    if job.slots:
        return next((t for t in _slot_times(job, cfg, now.date(), 14, 1) if t > now), None)
    if job.period == "month":
        return datetime(now.year + (now.month == 12), now.month % 12 + 1, 1)
    if job.period == "year":
        return datetime(now.year + 1, 1, 1)
    return None


@dataclass
class Seen:
    """What is known about a job: its latest recorded run, and the latest sign of it in the data."""
    last_run: Optional[datetime] = None
    status: Optional[str] = None            # running | ok | failed
    evidence: Optional[datetime] = None
    recording_since: Optional[datetime] = None
    notes: str = ""

    @property
    def latest(self) -> Optional[datetime]:
        return max((t for t in (self.last_run, self.evidence) if t), default=None)


def health(job: Job, seen: Seen, now: datetime, cfg: dict, host_up: bool) -> tuple[str, str]:
    """(status, reason). status: ok | running | late | failed | off | stopped | waiting. Times are naive ET."""
    reason = job.off(cfg) if job.off else None
    if reason:
        return "off", reason
    if seen.status == "running" and seen.last_run:
        if now - seen.last_run <= STUCK_AFTER:
            return "running", ""
        return "failed", "Started but never finished"
    if seen.status == "failed":
        return "failed", "The last run failed"
    if not host_up:
        return "stopped", "The scheduler is not running" if job.host == "scheduler" else "The app is not running"
    latest = seen.latest
    if job.slots:
        due = last_due(job, now - job.grace, cfg)
        if due and (latest is None or latest < due - job.early):
            # Without any earlier sign of the job, a slot from before recording started proves nothing.
            if latest is None and (seen.recording_since is None or seen.recording_since > due):
                return "waiting", "Not run since recording started"
            return "late", f"Expected {due:%a %m/%d %I:%M %p}"
        due = last_due(job, now, cfg)
        if due and latest and latest < due - job.early:      # inside the grace period
            return "waiting", f"Due {due:%I:%M %p}, not run yet"
    elif job.every:
        if latest and now - latest > timedelta(seconds=max(3 * job.every(now, cfg), 600)):
            return "late", "No run for longer than expected"
    elif job.period:
        start = datetime(now.year, now.month if job.period == "month" else 1, 1)
        if latest and latest < start and now - start > timedelta(days=2):
            return "late", f"Not run yet this {job.period}"
    if latest is None:
        return ("ok", "Runs when needed") if not (job.slots or job.every or job.period) and not job.parent \
            else ("waiting", "No run recorded yet")
    return "ok", ""
