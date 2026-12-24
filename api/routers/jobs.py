"""Jobs screen: every background job with its health and run history (read-only). docs/jobs_logic.md."""
from __future__ import annotations

import logging
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Query
from sqlalchemy import text

from config.settings import settings
from etl.db import session_scope
from etl.jobs_catalog import BY_KEY, GROUPS, JOBS, Seen, health, next_due
from etl.jobs_info import INFO

log = logging.getLogger(__name__)
router = APIRouter()

ET = ZoneInfo("America/New_York")
_STATE_FILES = {"nightly": "scheduler_nightly_last.txt", "watch_digest": "scheduler_watch_digest_last.txt",
                "morning_brief": "scheduler_morning_brief_last.txt", "perf_base": "scheduler_perf_base_last_month.txt",
                "cleanup_reminders": "scheduler_housekeeping_last_month.txt"}
# The latest sign of a job in the data it writes, so the screen is not empty for runs from before recording began.
_EVIDENCE_SQL = {
    "file_watcher": "SELECT max(started_at) FROM meta_etl_run",
    "hedgeye_poll": "SELECT max(processed_at) FROM meta_hedgeye_msg",
    "yahoo_eod": "SELECT max(loaded_at) FROM hist_y",
    "intraday_quotes": "SELECT max(fetched_at) FROM cache_yahoo_quote",
    "ext_quotes": "SELECT max(fetched_at) FROM cache_ext_quote",
    "nightly.macro_feed": "SELECT max(finished_at) FROM meta_macro_fetch WHERE trigger = 'nightly'",
    "morning_record": "SELECT max(snapshot_date)::timestamp FROM hist_window_morning",
}
_SCHEDULER_SILENT = timedelta(minutes=5)


def _et(value):
    """Any saved time -> naive ET (naive values are already local ET)."""
    if value is None:
        return None
    return value.astimezone(ET).replace(tzinfo=None) if value.tzinfo else value


def _now() -> datetime:
    return datetime.now(ET).replace(tzinfo=None)


def _evidence(key: str):
    path = _STATE_FILES.get(key)
    if path:
        f = Path(settings.etl_working_dir) / path
        return datetime.fromtimestamp(f.stat().st_mtime, ET).replace(tzinfo=None) if f.exists() else None
    sql = _EVIDENCE_SQL.get(key)
    if not sql:
        return None
    try:
        with session_scope() as s:
            return _et(s.execute(text(sql)).scalar())
    except Exception:
        log.warning("jobs: no evidence for %s", key, exc_info=True)
        return None


def _eod_load_running(today) -> bool:
    """The end-of-day Yahoo load marks itself in ref_settings; this shows it even without a run record."""
    from etl.yahoo_fetch import _is_any_fetch_running, _is_eod_done_today
    with session_scope() as s:
        started = s.execute(text("SELECT setting_value FROM ref_settings WHERE setting_name = 'yahoo_auto_fetch_date'")).scalar()
    return started == today.isoformat() and not _is_eod_done_today() and _is_any_fetch_running()


def _scheduler_running() -> bool:
    from api.routers.monitor import _check_running
    return bool(_check_running().get("running"))


@router.get("/api/jobs")
def list_jobs():
    now = _now()
    running = _scheduler_running()
    with session_scope() as s:
        state = {r["job_key"]: r for r in s.execute(text("SELECT * FROM meta_job_state")).mappings()}
        since = _et(s.execute(text("SELECT min(started_at) FROM meta_job_run")).scalar())
        took = {r[0]: float(r[1]) for r in s.execute(text(
            "SELECT DISTINCT ON (job_key) job_key, EXTRACT(EPOCH FROM finished_at - started_at) FROM meta_job_run "
            "WHERE finished_at IS NOT NULL ORDER BY job_key, started_at DESC"))}
        cfg = dict(s.execute(text("SELECT setting_name, setting_value FROM ref_settings WHERE setting_name IN "
                                  "('hedgeye_enabled','hedgeye_poll_morning_start_min','hedgeye_poll_morning_end_min',"
                                  "'hedgeye_poll_biz_end_min','hedgeye_poll_interval_morning_sec',"
                                  "'hedgeye_poll_interval_biz_sec','hedgeye_poll_interval_off_sec',"
                                  "'watch_digest_hour','brief_morning_time','outcomes_compute_hour')")).all())
        files = s.execute(text("SELECT count(*), count(*) FILTER (WHERE status = 'error') FROM meta_etl_run "
                               "WHERE started_at::date = :d"), {"d": now.date()}).first()
    beat = state.get("scheduler")
    # A scheduler started before recording existed holds the lock but never writes its heartbeat.
    recording = bool(beat and beat["last_finished_at"] and now - _et(beat["last_finished_at"]) < _SCHEDULER_SILENT)

    jobs, counts = [], {}
    for job in JOBS:
        row = state.get(job.key) or {}
        seen = Seen(last_run=_et(row.get("last_started_at")), status=row.get("last_status"),
                    evidence=_evidence(job.key), recording_since=since)
        status, reason = health(job, seen, now, cfg, host_up=running if job.host == "scheduler" else True)
        if job.host == "scheduler" and running and not recording and status in ("late", "waiting"):
            status, reason = "waiting", "Restart the scheduler to start recording"
        detail = row.get("last_detail") or ""
        if job.key == "file_watcher":
            detail = f"{files[0]} files today, {files[1]} with errors"
            if status == "ok" and files[1]:
                status, reason = "failed", f"{files[1]} file load(s) failed today"
        if job.key == "yahoo_eod" and status != "ok" and _eod_load_running(now.date()):
            status, reason = "running", "Today's load is in progress"
        counts[status] = counts.get(status, 0) + 1
        nxt = next_due(job, now, cfg)
        jobs.append({
            "key": job.key, "info": INFO[job.key], "name": job.name, "group": job.group, "what": job.what, "when": job.when,
            "host": job.host, "parent": job.parent, "status": status, "reason": reason,
            "last_run": seen.latest.isoformat() if seen.latest else None,
            "from_data": bool(seen.latest and seen.latest != seen.last_run),
            "last_ok": _et(row.get("last_ok_at")).isoformat() if row.get("last_ok_at") else None,
            "seconds": took.get(job.key), "detail": detail, "fail_streak": row.get("fail_streak") or 0,
            "next_run": nxt.isoformat() if nxt and status != "off" else None,
        })
    return {"now": now.isoformat(), "scheduler": {"running": running, "recording": recording,
                                                  "detail": beat["last_detail"] if beat else None},
            "groups": GROUPS, "counts": counts, "jobs": jobs}


@router.get("/api/jobs/{key}/runs")
def job_runs(key: str, limit: int = Query(20, ge=1, le=200)):
    if key not in BY_KEY:
        raise HTTPException(404, "unknown job")
    with session_scope() as s:
        rows = s.execute(text(
            "SELECT started_at, EXTRACT(EPOCH FROM finished_at - started_at) AS seconds, status, detail "
            "FROM meta_job_run WHERE job_key = :k ORDER BY started_at DESC LIMIT :n"), {"k": key, "n": limit}).mappings().all()
    return [{"started_at": _et(r["started_at"]).isoformat(), "seconds": None if r["seconds"] is None else float(r["seconds"]),
             "status": r["status"], "detail": r["detail"]} for r in rows]
