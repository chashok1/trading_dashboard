"""Run records for background jobs (the Jobs screen reads them; docs/jobs_logic.md).

    with job_run("yahoo_eod") as run:
        run.result(fetch_y_smart())

A run is failed when it raises, when anything is logged at ERROR in its thread (most jobs catch their own errors and
log them), or when its result says so. Recording never breaks the job: every database write is best-effort.
meta_job_state holds the latest run per job; meta_job_run keeps history (frequent checks only add a row on failure).
"""
from __future__ import annotations

import logging
import threading
from contextlib import contextmanager

from sqlalchemy import text

log = logging.getLogger(__name__)
DETAIL_MAX = 600


class _ErrorCatch(logging.Handler):
    """First ERROR logged by this thread while the job runs."""

    def __init__(self):
        super().__init__(logging.ERROR)
        self.thread = threading.get_ident()
        self.message = None

    def emit(self, record):
        if record.thread != self.thread or self.message:
            return
        msg = record.getMessage()
        if record.exc_info and record.exc_info[1] is not None:
            msg += f" -- {type(record.exc_info[1]).__name__}: {record.exc_info[1]}"
        self.message = msg


class JobRecord:
    def __init__(self):
        self.detail = None
        self.error = None
        self.discarded = False
        self.keep = False       # ask for a history row although the job records none by default

    def note(self, detail) -> None:
        self.detail = str(detail)

    def result(self, value) -> None:
        """Note a job's return value; a dict saying it failed marks the run failed."""
        self.detail = summarize(value)
        if isinstance(value, dict) and (value.get("ok") is False or value.get("error") or value.get("errors")):
            self.error = self.detail

    def discard(self) -> None:
        """Nothing happened this time: keep no record (a failure is still recorded)."""
        self.discarded = True


def summarize(value) -> str:
    """{'added': 2, 'years': [2026]} -> "added: 2, years: [2026]"."""
    if isinstance(value, dict):
        return ", ".join(f"{k.replace('_', ' ')}: {v}" for k, v in value.items() if v not in (None, "", [], {}))
    return "" if value is None else str(value)


def _write(sql: str, params: dict):
    try:
        from etl.db import session_scope
        with session_scope() as s:
            res = s.execute(text(sql), params)
            return res.scalar() if res.returns_rows else None
    except Exception:
        log.debug("job record not written", exc_info=True)
        return None


_UPSERT = """INSERT INTO meta_job_state AS t (job_key, last_started_at, last_finished_at, last_status, last_detail, last_ok_at, fail_streak)
VALUES (:k, now() - make_interval(secs => :secs), CASE WHEN :st = 'running' THEN NULL ELSE now() END, :st, :d,
        CASE WHEN :st = 'ok' THEN now() END, CASE WHEN :st = 'failed' THEN 1 ELSE 0 END)
ON CONFLICT (job_key) DO UPDATE SET last_started_at = EXCLUDED.last_started_at, last_finished_at = EXCLUDED.last_finished_at,
  last_status = EXCLUDED.last_status, last_detail = EXCLUDED.last_detail, last_ok_at = COALESCE(EXCLUDED.last_ok_at, t.last_ok_at),
  fail_streak = CASE EXCLUDED.last_status WHEN 'ok' THEN 0 WHEN 'failed' THEN t.fail_streak + 1 ELSE t.fail_streak END"""


def _state(key: str, status: str, detail, secs: float = 0.0) -> None:
    _write(_UPSERT, {"k": key, "st": status, "d": (detail or "")[:DETAIL_MAX] or None, "secs": float(secs)})


class Run:
    """A started run; call finish() once. Use job_run() unless the start and end are in different places."""

    def __init__(self, key: str, history: bool = True):
        self.key, self.history = key, history
        self.record = JobRecord()
        self.catch = _ErrorCatch()
        logging.getLogger().addHandler(self.catch)
        self.began = _monotonic()
        self.run_id = None
        if history:   # frequent checks skip the "running" mark: they finish in well under a second
            _state(key, "running", None)
            self.run_id = _write("INSERT INTO meta_job_run (job_key, status) VALUES (:k, 'running') RETURNING run_id",
                                 {"k": key})

    def finish(self, error: str | None = None) -> None:
        logging.getLogger().removeHandler(self.catch)
        rec = self.record
        error = error or rec.error or self.catch.message
        status = "failed" if error else "ok"
        detail = (error or rec.detail or "")[:DETAIL_MAX] or None
        secs = _monotonic() - self.began
        if rec.discarded and not error:
            if self.run_id:
                _write("DELETE FROM meta_job_run WHERE run_id = :i", {"i": self.run_id})
            return
        _state(self.key, status, detail, secs)
        if self.run_id:
            _write("UPDATE meta_job_run SET finished_at = now(), status = :st, detail = :d WHERE run_id = :i",
                   {"st": status, "d": detail, "i": self.run_id})
        elif error or rec.keep:
            _write("INSERT INTO meta_job_run (job_key, started_at, finished_at, status, detail) "
                   "VALUES (:k, now() - make_interval(secs => :secs), now(), :st, :d)",
                   {"k": self.key, "secs": float(secs), "st": status, "d": detail})


def _monotonic() -> float:
    from time import monotonic
    return monotonic()


@contextmanager
def job_run(key: str, history: bool = True):
    run = Run(key, history)
    try:
        yield run.record
    except BaseException as e:
        run.finish(f"{type(e).__name__}: {e}")
        raise
    else:
        run.finish()


class Steps:
    """A job made of ordered steps: begin() ends the step before it, so errors land on the step that logged them."""

    def __init__(self, parent: str):
        self.parent, self.current = parent, None

    def begin(self, name: str) -> None:
        self.close()
        self.current = Run(f"{self.parent}.{name}")

    def close(self) -> None:
        if self.current:
            self.current.finish()
            self.current = None


def beat(key: str, detail: str | None = None) -> None:
    """Heartbeat of a long-running process."""
    _state(key, "ok", detail)


def close_interrupted(prefix_keys: tuple) -> None:
    """At process start: runs of these jobs still marked running were cut off."""
    for table, cols in (("meta_job_run", "status = 'failed', finished_at = now(), detail"),
                        ("meta_job_state", "last_status = 'failed', last_finished_at = now(), last_detail")):
        where = "status" if table == "meta_job_run" else "last_status"
        _write(f"UPDATE {table} SET {cols} = 'Stopped before it finished' "
               f"WHERE {where} = 'running' AND split_part(job_key, '.', 1) = ANY(:k)", {"k": list(prefix_keys)})
