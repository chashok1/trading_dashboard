"""On-screen reminders (table ref_reminder). Logic: docs/reminders_logic.md.

Display only. Reminders follow the real calendar (New York date), not the data anchor date: they are about things the
person has to do, including on days with no market data.
"""
from __future__ import annotations

import calendar
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import text

NY = ZoneInfo("America/New_York")
PERIODS = ("once", "daily", "weekly", "monthly", "yearly", "after_done")
SHIFTS = ("same", "before", "after", "skip")
# The first of these a table has is the column that says when it last changed.
_DATE_COLS = ("loaded_at", "updated_at", "snapshot_date", "export_date", "obs_date", "created_at")
_LOOK_BACK = 800   # days; covers yearly and "every 2 years"


def today_ny() -> date:
    return datetime.now(NY).date()


def _as_date(v):
    if v is None:
        return None
    if isinstance(v, datetime):
        return (v.astimezone(NY) if v.tzinfo else v).date()
    return v


def check_tables(session) -> dict:
    """{table: date column} for every table a reminder can watch."""
    rows = session.execute(text(
        "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'"
        " AND (table_name LIKE 'ref\\_%' OR table_name LIKE 'hist\\_%') AND table_name <> 'ref_reminder'")).all()
    cols: dict = {}
    for t, c in rows:
        cols.setdefault(t, set()).add(c)
    out = {}
    for t in sorted(cols):
        hit = next((c for c in _DATE_COLS if c in cols[t]), None)
        if hit:
            out[t] = hit
    return out


def _data_date(session, table, tables):
    col = tables.get(table)
    if not col:          # unknown names never reach the SQL below
        return None
    return _as_date(session.execute(text(f'SELECT MAX("{col}") FROM "{table}"')).scalar())


def _is_open(d: date, holidays: set) -> bool:
    return d.weekday() < 5 and d not in holidays


def _shifted(d: date, shift: str, holidays: set):
    """The day a scheduled date actually shows: unchanged, moved to the market day before / after, or dropped."""
    if shift == "same" or _is_open(d, holidays):
        return d
    if shift == "skip":
        return None
    step = timedelta(days=-1 if shift == "before" else 1)
    while not _is_open(d, holidays):
        d += step
    return d


def _weekdays(r) -> set:
    return {int(x) for x in (r.get("weekdays") or "").split(",") if x.strip() != ""}


def _matches(r, d: date) -> bool:
    """Is calendar date d one of the reminder's scheduled dates?"""
    period, every = r["period"], max(int(r.get("every") or 1), 1)
    start = r["start_date"]
    if period == "once":
        return d == start
    if d < start - timedelta(days=_LOOK_BACK):
        return False
    if period == "daily":
        return (d - start).days % every == 0
    if period == "weekly":
        weeks = ((d - timedelta(days=d.weekday())) - (start - timedelta(days=start.weekday()))).days // 7
        return weeks % every == 0 and d.weekday() in (_weekdays(r) or {start.weekday()})
    if period == "monthly":
        if ((d.year - start.year) * 12 + d.month - start.month) % every:
            return False
        last = calendar.monthrange(d.year, d.month)[1]
        nth = r.get("nth")
        if nth:          # first / second / ... / last (-1) named weekday of the month
            if d.weekday() not in (_weekdays(r) or {0}):
                return False
            return d.day + 7 > last if nth == -1 else (d.day - 1) // 7 + 1 == nth
        want = r.get("month_day") or start.day
        return d.day == (last if want == -1 else min(want, last))
    if period == "yearly":
        last = calendar.monthrange(d.year, start.month)[1]
        return d.month == start.month and d.day == min(start.day, last) and (d.year - start.year) % every == 0
    return False


def _occurrences(r, days, holidays):
    """Scheduled dates (after the weekend / holiday shift) among the given calendar dates, in the order given."""
    for d in days:
        if _matches(r, d):
            s = _shifted(d, r.get("shift") or "same", holidays)
            if s:
                yield s


def evaluate(r: dict, today: date, holidays: set, data_date=None) -> dict:
    """{due, due_since, next_due, last_done_shown} for one reminder row."""
    done = [x for x in (r.get("last_done"), data_date) if x]
    last = max(done) if done else None
    created = _as_date(r.get("created_at")) or today
    due_since, next_due = None, None
    if r["period"] == "after_done":
        when = (last or created) + timedelta(days=max(int(r.get("every") or 1), 1))
        if today >= when:
            due_since = when
        else:
            next_due = when
    else:
        # A one-off with a past date is still due; a repeating one never fires for dates before it was added.
        floor = last or (date.min if r["period"] == "once" else created - timedelta(days=1))
        if r["period"] == "once":
            when = next(_occurrences(r, [r["start_date"]], holidays), None)
            latest = when if when and when <= today else None
            next_due = when if when and when > today else None
        else:
            back = (today + timedelta(days=10 - i) for i in range(_LOOK_BACK))
            latest = next((s for s in _occurrences(r, back, holidays) if s <= today), None)
            ahead = (today + timedelta(days=i - 10) for i in range(_LOOK_BACK))
            next_due = next((s for s in _occurrences(r, ahead, holidays) if s > today), None)
        if latest and latest > floor:
            due_since = latest
    snoozed = r.get("snooze_until")
    active = r.get("active", True)
    return {"due": bool(active and due_since and not (snoozed and snoozed > today)),
            "due_since": due_since, "next_due": next_due, "last_done_shown": last}


def list_reminders(session, today=None) -> list:
    """All reminders (not deleted) with their state, due ones first."""
    today = today or today_ny()
    holidays = {r[0] for r in session.execute(text("SELECT holiday_date FROM ref_holiday")).all()}
    tables = check_tables(session)
    out = []
    for row in session.execute(text("SELECT * FROM ref_reminder WHERE NOT deleted ORDER BY id")).mappings().all():
        r = dict(row)
        data = _data_date(session, r["check_table"], tables) if r.get("check_table") else None
        r.update(evaluate(r, today, holidays, data))
        r["days_since_done"] = (today - r["last_done_shown"]).days if r["last_done_shown"] else None
        out.append(r)
    out.sort(key=lambda r: (not r["due"], not r["active"], r["next_due"] or date.max, r["id"]))
    return out


def mark_table_checked(session, table: str) -> None:
    """The data behind these reminders was just confirmed (e.g. a paste that changed nothing): count it as done."""
    session.execute(text("UPDATE ref_reminder SET last_done = :d, snooze_until = NULL WHERE check_table = :t"),
                    {"d": today_ny(), "t": table})
