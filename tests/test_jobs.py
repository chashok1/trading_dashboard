"""Jobs screen: every job is described and wired, and the health rules (no database needed)."""
import re
from datetime import datetime, timedelta
from pathlib import Path

from etl.jobs_catalog import BY_KEY, GROUPS, JOBS, Seen, health, last_due, next_due
from etl.jobs_info import INFO

ROOT = Path(__file__).resolve().parents[1]
CFG = {"outcomes_compute_hour": "23", "hedgeye_enabled": "true"}
WED = datetime(2026, 12, 23, 18, 30)     # a normal trading day, past every grace period
REC = datetime(2026, 12, 1)


def test_every_job_is_described():
    assert set(INFO) == set(BY_KEY)
    assert all(i[k] for i in INFO.values() for k in i)
    assert {j.group for j in JOBS} <= set(GROUPS)


def test_every_recorded_key_is_in_the_catalogue():
    src = "".join((ROOT / f).read_text(encoding="utf-8") for f in
                  ("etl/scheduler.py", "etl/etl_load.py", "etl/yahoo_fetch.py", "api/main.py"))
    used = set(re.findall(r'(?:job_run|Run)\("([a-z_]+)"', src)) | {f"nightly.{k}" for k in re.findall(r'steps\.begin\("(\w+)"', src)}
    assert used and used <= set(BY_KEY)
    assert {j.key for j in JOBS if j.parent} <= used          # no listed step without a record


def test_health_of_a_clock_job():
    job = BY_KEY["yahoo_eod"]
    assert last_due(job, WED, CFG) == datetime(2026, 12, 23, 16, 15)
    assert health(job, Seen(last_run=datetime(2026, 12, 23, 16, 16), status="ok", recording_since=REC), WED, CFG, True)[0] == "ok"
    assert health(job, Seen(last_run=datetime(2026, 12, 22, 16, 16), status="ok", recording_since=REC), WED, CFG, True)[0] == "late"
    assert health(job, Seen(status="failed", last_run=WED), WED, CFG, True)[0] == "failed"
    assert health(job, Seen(recording_since=REC), WED, CFG, False)[0] == "stopped"
    assert health(job, Seen(recording_since=WED), WED, CFG, True)[0] == "waiting"      # nothing proven yet


def test_inside_the_grace_period_says_not_run_yet():
    job = BY_KEY["yahoo_eod"]
    status, reason = health(job, Seen(last_run=datetime(2026, 12, 23, 16, 16), status="ok", recording_since=REC),
                            datetime(2026, 12, 24, 13, 30), CFG, True)
    assert status == "waiting" and reason.startswith("Due 01:15 PM")


def test_early_close_and_holiday_move_the_schedule():
    job = BY_KEY["yahoo_eod"]
    assert next_due(job, datetime(2026, 12, 24, 9, 0), CFG) == datetime(2026, 12, 24, 13, 15)
    assert next_due(job, datetime(2026, 12, 24, 14, 0), CFG).date() != datetime(2026, 12, 25).date()


def test_early_nightly_run_counts_and_stuck_runs_fail():
    job = BY_KEY["nightly"]
    now = datetime(2026, 12, 24, 1, 0)
    assert health(job, Seen(last_run=datetime(2026, 12, 23, 20, 6), status="ok", recording_since=REC), now, CFG, True)[0] == "ok"
    assert health(job, Seen(last_run=now - timedelta(hours=5), status="running"), now, CFG, True)[0] == "failed"


def test_switched_off_and_repeating_jobs():
    assert health(BY_KEY["hedgeye_poll"], Seen(), WED, {"hedgeye_enabled": "false"}, True)[0] == "off"
    check = BY_KEY["watch_check"]
    assert health(check, Seen(last_run=WED - timedelta(minutes=1), status="ok"), WED, CFG, True)[0] == "ok"
    assert health(check, Seen(last_run=WED - timedelta(hours=1), status="ok"), WED, CFG, True)[0] == "late"
