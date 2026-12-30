"""
Folder watcher for the 17 source directories listed in ref_load_files.

For every .xlsx file event (created or modified) in a watched folder,
we call etl.etl_load.load_one_file() which:
  - copies source to ETL_WORKING_DIR (NEVER deletes)
  - inserts into the right hist_* table (skipping duplicates)
  - rebuilds drv_* for the snapshot date

In addition, the scheduler fires a nightly job once per local day:
  - etl.compute_outcomes — score logged user actions against forward returns
The hour is configurable via ref_settings.outcomes_compute_hour (default 22).

Usage:
    python -m etl.scheduler            # watch all enabled dirs from ref_load_files
    python -m etl.scheduler --dirs C:\\path1 C:\\path2  # override
    python -m etl.scheduler --no-nightly                # disable nightly job
"""
from __future__ import annotations

import argparse
import faulthandler
import logging
import os
import sys
import time
import traceback
from datetime import date, datetime, timedelta
from pathlib import Path

# Enable faulthandler EARLY so segfaults / fatal Python errors leave a stack
# trace on stderr (which the launcher redirects to scheduler_crash.log).
# Without this a C-extension crash (pandas/psycopg/watchdog) just exits the
# process silently — leaving an orphan heartbeat behind.
try:
    faulthandler.enable()
except Exception:
    pass

# Force stderr/stdout to be unbuffered so a hard crash doesn't lose the last
# few log lines. The launcher captures both streams to scheduler_crash.log.
try:
    sys.stdout.reconfigure(line_buffering=True)
    sys.stderr.reconfigure(line_buffering=True)
except Exception:
    pass

from sqlalchemy import text
from watchdog.events import FileSystemEventHandler, FileSystemEvent
from watchdog.observers import Observer

from config.settings import settings
from etl.db import session_scope
from etl.etl_load import infer_file_type, load_one_file, run_recalc
from etl.market_date import after_close, close_time, is_past_close, is_trading_day
from etl.warnings import add_warning
from etl import recalc_pending
from etl.job_log import Steps, beat, close_interrupted, job_run

from etl._logging import setup_logging
setup_logging()
log = logging.getLogger("scheduler")

# ─────────────────────────────────────────────────────────────────────────────
# Lifecycle log — writes EVERY major step to a separate plain-text file. The
# log/db pipeline can be slow or fail; this file has no dependencies and is
# the absolute last-chance breadcrumb when the scheduler dies for any reason
# (external SIGTERM, OOM kill, Windows process termination, segfault, etc.).
# ─────────────────────────────────────────────────────────────────────────────
def _lifecycle(msg: str) -> None:
    try:
        wdir = Path(settings.etl_working_dir)
        wdir.mkdir(parents=True, exist_ok=True)
        with open(wdir / "scheduler_lifecycle.log", "a", encoding="utf-8") as fh:
            fh.write(f"{datetime.utcnow().isoformat()} pid={os.getpid()} {msg}\n")
            fh.flush()
            try:
                os.fsync(fh.fileno())
            except Exception:
                pass
    except Exception:
        pass


_lifecycle("=== scheduler.py module imported ===")


# ─────────────────────────────────────────────────────────────────────────────
# Signal handlers — distinguish "we got killed externally" from "we crashed
# inside Python". On Windows, SIGBREAK comes from Ctrl-Break / job-object kill;
# SIGTERM from taskkill/another process; SIGINT from Ctrl-C.
# ─────────────────────────────────────────────────────────────────────────────
def _install_signal_handlers() -> None:
    import signal

    def _handler(signum, frame):
        try:
            sig_name = signal.Signals(signum).name
        except Exception:
            sig_name = str(signum)
        _lifecycle(f"!!! received signal {sig_name} ({signum}) — exiting")
        try:
            log.warning("scheduler received signal %s — exiting", sig_name)
        except Exception:
            pass
        # Drop the heartbeat so the UI shows the process as stopped immediately.
        try:
            release_lock(Path(settings.etl_working_dir) / "scheduler.lock")
        except Exception:
            pass
        # legacy cleanup of old heartbeat file (no longer used)
        try:
            (Path(settings.etl_working_dir) / "scheduler_heartbeat.txt").unlink(missing_ok=True)
        except Exception:
            pass
        # Don't raise — just exit cleanly.
        os._exit(0)

    # NOTE: SIGABRT intentionally NOT handled here — leave it for faulthandler
    # so a native abort() in a C extension produces a Python stack trace
    # instead of being silently swallowed by our handler.
    for sig_name in ("SIGINT", "SIGTERM", "SIGBREAK"):
        try:
            s = getattr(signal, sig_name)
            signal.signal(s, _handler)
            _lifecycle(f"installed handler for {sig_name}")
        except Exception:
            pass


try:
    _install_signal_handlers()
except Exception:
    pass

# Register an atexit hook so we know Python itself initiated the shutdown
# (vs. an external kill, which bypasses atexit).
import atexit
@atexit.register
def _atexit_marker():
    _lifecycle("<<< Python atexit fired (interpreter shutting down normally)")


# Debounce: same file may fire many events as it's being written.
# We track {abs_path: last_seen} and ignore events for the same file within
# DEBOUNCE_SECS. Windows commonly emits a redundant on_modified a few seconds
# after the file is loaded, so 30 s avoids re-processing the same file twice.
_LAST_SEEN: dict[str, float] = {}
DEBOUNCE_SECS = 30.0
QUIESCE_SECS = 2.0   # wait this long after last write before processing

# ─────────────────────────────────────────────────────────────────────────────
# OS-level file lock — sole source of truth for "is the scheduler running?".
# The handle is opened at startup, byte 0 is locked exclusively, the handle
# is kept open in this module variable for the scheduler's entire lifetime.
# On clean exit we unlock + close; on hard crash the OS releases the lock
# automatically. Readers (API) try to acquire the same lock — if they can,
# scheduler is NOT running; if they can't, it IS.
# ─────────────────────────────────────────────────────────────────────────────
_LOCK_FP = None  # type: ignore


# ─────────────────────────────────────────────────────────────────────────────
# Single-instance lock — prevents two schedulers from racing on the same file
# ─────────────────────────────────────────────────────────────────────────────

def _is_pid_alive(pid: int) -> bool:
    """Cross-platform liveness check for a PID.

    On Windows: os.kill(pid, 0) raises if the process doesn't exist; raises
    PermissionError for processes we can't signal (returns True in that case,
    because something *is* there using that PID).
    On Unix: same semantics via signal 0.
    """
    if pid is None or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        # PID exists but belongs to another user/elevated process — still alive
        return True
    except OSError:
        return False




def acquire_lock(lock_path: Path, force: bool = False) -> int | None:
    """Acquire an exclusive byte-range lock on `lock_path`.

    On success: the file handle is stored in module-level `_LOCK_FP` so the
    lock stays held for the scheduler's entire lifetime. The OS releases it
    automatically when the process exits, even on a hard crash.

    On failure (another process holds it): returns -1 to signal "blocked"
    so main() exits with non-zero. The legacy PID return type is dropped.

    `force` is accepted but unused — the OS lock is the only truth here.
    """
    global _LOCK_FP
    try:
        lock_path.parent.mkdir(parents=True, exist_ok=True)
    except Exception:
        pass
    try:
        _LOCK_FP = open(lock_path, "ab+")   # create if missing, keep existing bytes
        _try_lock(_LOCK_FP)
        return None
    except OSError as e:
        log.error("Another scheduler holds the lock on %s (%s) — exiting",
                  lock_path, e)
        try:
            if _LOCK_FP is not None:
                _LOCK_FP.close()
        except Exception:
            pass
        _LOCK_FP = None
        return -1


def release_lock(lock_path: Path) -> None:
    """Release the exclusive lock and close the file handle. Idempotent —
    safe to call from atexit + finally + signal handlers."""
    global _LOCK_FP
    fp = _LOCK_FP
    _LOCK_FP = None
    if fp is None:
        return
    try:
        _try_unlock(fp)
    except Exception:
        pass
    try:
        fp.close()
    except Exception:
        pass


def _try_lock(fp) -> None:
    """Acquire exclusive non-blocking lock on byte 0 of fp."""
    if sys.platform == "win32":
        import msvcrt
        # Seek to 0 — locking is byte-range from current position.
        fp.seek(0)
        msvcrt.locking(fp.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl
        fcntl.flock(fp.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)


def _try_unlock(fp) -> None:
    """Release the byte-range lock acquired via _try_lock."""
    if sys.platform == "win32":
        import msvcrt
        try:
            fp.seek(0)
            msvcrt.locking(fp.fileno(), msvcrt.LK_UNLCK, 1)
        except Exception:
            pass
    else:
        import fcntl
        try:
            fcntl.flock(fp.fileno(), fcntl.LOCK_UN)
        except Exception:
            pass


def get_watch_dirs() -> list[str]:
    """Read distinct enabled source dirs from ref_load_files."""
    with session_scope() as s:
        rows = s.execute(text("""
            SELECT DISTINCT source_dir FROM ref_load_files
            WHERE enabled = TRUE AND source_dir IS NOT NULL
        """)).fetchall()
    return [r[0] for r in rows]


def is_target(path: Path) -> bool:
    """Only .xlsx/.xlsm/.csv files matter; skip Excel lock files (~$*)."""
    if not path.is_file():
        return False
    if path.name.startswith("~$"):
        return False
    if path.suffix.lower() not in (".xlsx", ".xlsm", ".csv"):
        return False
    return True


def _wait_until_readable(path: Path, max_wait: float = 60.0) -> bool:
    """Probe-open the file until Windows actually releases its sharing lock."""
    try:
        deadline = time.time() + max_wait
        backoff = 1.0
        while time.time() < deadline:
            try:
                with open(path, 'rb') as fh:
                    fh.read(1)
                return True
            except PermissionError as e:
                try:
                    log.info("waiting for lock release on %s (errno=%s): %s",
                             path.name, getattr(e, 'errno', '?'), e,
                             extra={'file_name': path.name})
                except Exception:
                    pass
                try:
                    time.sleep(backoff)
                except Exception:
                    pass
                backoff = min(backoff * 1.5, 5.0)
            except FileNotFoundError:
                return False
            except Exception:
                return True
        return False
    except BaseException:
        try:
            log.exception("_wait_until_readable failed unexpectedly for %s",
                          getattr(path, 'name', path))
        except Exception:
            pass
        return False


def _pending() -> recalc_pending.Pending:
    return recalc_pending.Pending(Path(settings.etl_working_dir) / "scheduler_recalc_pending.json")


def _load_deferred(abs_path: str, name: str) -> dict:
    """Load one file without recalculating, noting that a recalculation is owed."""
    with recalc_pending.LOCK:
        pending = _pending()
        pending.begin(name, infer_file_type(name))
        result = None
        try:
            result = load_one_file(abs_path, defer_recalc=True)
        finally:
            pending.end(name, result)
    return result


def _recalc_warning(message: str | None) -> None:
    try:
        with session_scope() as s:
            s.execute(text("DELETE FROM meta_warning WHERE screen = 'ingest' AND code = 'recalc_pending'"))
            if message:
                add_warning(s, "ingest", message, code="recalc_pending")
    except Exception:
        log.exception("could not update the recalculation warning")


def maybe_run_recalc(force: bool = False) -> None:
    """One recalculation for all the files loaded since the last successful one."""
    def recalc(types, had_rows):
        with job_run("recalc") as run:
            problem = run_recalc(types, had_rows, "batch")
            run.note(f"Recalculated after {', '.join(sorted(types)) or 'loads'}")
            if problem:
                run.error = f"Recalculation {problem}"
        return problem

    recalc_pending.run_if_due(_pending(), recalc, _recalc_warning, force=force)


def quiesce_then_load(path: Path) -> None:
    """Wait for the file to stop changing, then process it. Bulletproofed —
    no error in any sub-step can take down the scheduler."""
    _lifecycle(f"qtl: ENTER {getattr(path, 'name', path)}")
    try:
        try:
            abs_path = str(path.resolve())
        except Exception:
            abs_path = str(path)
        _lifecycle(f"qtl: resolved -> {abs_path}")
        try:
            log.info("queued: %s", abs_path, extra={'file_name': path.name})
        except Exception:
            pass
        _lifecycle("qtl: log.info(queued) done")

        _lifecycle("qtl: starting quiesce loop")
        last_mtime = -1.0
        last_size = -1
        stable_since = None
        deadline = time.time() + 60
        _qtl_iter = 0
        while time.time() < deadline:
            _qtl_iter += 1
            _lifecycle(f"qtl: quiesce iter {_qtl_iter} (last_mtime={last_mtime}, last_size={last_size})")
            try:
                stat = path.stat()
                _lifecycle(f"qtl: stat ok mtime={stat.st_mtime} size={stat.st_size}")
            except FileNotFoundError:
                try:
                    log.warning("file disappeared before load: %s", abs_path,
                                extra={'file_name': path.name})
                except Exception:
                    pass
                return
            except Exception as e:
                try:
                    log.warning("stat failed on %s (%s); skipping", abs_path, e,
                                extra={'file_name': path.name})
                except Exception:
                    pass
                return
            if stat.st_mtime == last_mtime and stat.st_size == last_size:
                if stable_since is None:
                    stable_since = time.time()
                elif (time.time() - stable_since) >= QUIESCE_SECS:
                    break
            else:
                stable_since = None
                last_mtime = stat.st_mtime
                last_size = stat.st_size
            try:
                time.sleep(0.5)
            except Exception:
                pass
            _lifecycle(f"qtl: after sleep, iter {_qtl_iter} done")

        _lifecycle("qtl: quiesce loop done, about to _wait_until_readable")
        try:
            ready = _wait_until_readable(path)
        except Exception:
            try:
                log.exception("_wait_until_readable threw for %s — skipping", path.name)
            except Exception:
                pass
            return
        if not ready:
            try:
                log.error("gave up waiting for lock release on %s; deferring",
                          path.name, extra={'file_name': path.name})
            except Exception:
                pass
            return

        _lifecycle(f"qtl: about to call load_one_file({path.name})")
        try:
            result = _load_deferred(abs_path, path.name)
            _lifecycle(f"qtl: load_one_file returned: status={result.get('status') if isinstance(result, dict) else type(result).__name__}")
            try:
                if isinstance(result, dict) and result.get("status") == "error":
                    log.error("loaded %s -> %s", path.name, result, extra={'file_name': path.name})
                else:
                    log.info("loaded %s -> %s", path.name, result, extra={'file_name': path.name})
            except Exception:
                pass
        except Exception:
            try:
                log.exception("load_one_file failed for %s", abs_path)
            except Exception:
                pass
    except BaseException as _qtl_exc:
        _lifecycle(f"qtl: BaseException {_qtl_exc!r}")
        try:
            log.exception("quiesce_then_load: unexpected failure on %s",
                          getattr(path, 'name', path))
        except Exception:
            pass
    _lifecycle(f"qtl: EXIT {getattr(path, 'name', path)}")


class XlsxHandler(FileSystemEventHandler):
    """Watchdog handler: debounces events and dispatches to quiesce_then_load."""

    def _maybe_handle(self, event: FileSystemEvent) -> None:
        if event.is_directory:
            return
        path = Path(event.src_path)
        if not is_target(path):
            return
        now = time.time()
        last = _LAST_SEEN.get(str(path), 0.0)
        if now - last < DEBOUNCE_SECS:
            return
        _LAST_SEEN[str(path)] = now
        try:
            quiesce_then_load(path)
        except Exception:
            log.exception("XlsxHandler: error processing %s (continuing)", path.name)

    def on_created(self, event):
        self._maybe_handle(event)

    def on_modified(self, event):
        self._maybe_handle(event)


def _get_nightly_hour(default: int = 22) -> int:
    """Read scheduled hour for nightly compute_outcomes from ref_settings.

    2026-08-25 bugfix: was querying columns `key`/`value`, but ref_settings'
    real columns are `setting_name`/`setting_value` (every other reader in
    this codebase uses those) -- the old query always threw and silently
    fell back to `default`, so this was never actually configurable despite
    the docstring. Column names fixed; behavior otherwise unchanged (still
    falls back to `default` if no row is set)."""
    try:
        with session_scope() as s:
            row = s.execute(text(
                "SELECT setting_value FROM ref_settings WHERE setting_name = 'outcomes_compute_hour'"
            )).first()
            return int(row[0]) if row and row[0] else default
    except Exception:
        return default


def _nightly_derive_rr(today: date) -> None:
    """Risk ranges for `today`, trading days only (2026-11-27): on a closed day
    the rows were mostly blank yet became the newest ones screens read."""
    if not is_trading_day(today):
        log.info("nightly: derive_rr skipped -- market closed on %s", today)
        return
    log.info("nightly: derive_rr for today starting")
    try:
        from etl.db import session_scope
        from etl.derive import derive_rr, _derive_rr_outlook_from_qe
        with session_scope() as s:
            n = derive_rr(s, today)
            # derive_rr leaves outlook NULL on BB-fallback rows; derive_all fills it from QE
            # in a second pass. Without this, the nightly rebuild wiped ~950 outlooks a night
            # (grey symbols, PVV reading NULL) until the next full derive.
            filled = _derive_rr_outlook_from_qe(s, today, 0)
        log.info("nightly: derive_rr done: %d rows for %s (%d outlooks refilled)", n, today, filled)
    except Exception:
        log.exception("nightly: derive_rr crashed")


def run_nightly_outcomes() -> None:
    """Fire compute_outcomes + derive_rr for today + the drv_actionable stale-heal."""
    steps = Steps("nightly")
    steps.begin("outcomes")
    log.info("nightly: compute_outcomes starting")
    try:
        from etl.compute_outcomes import compute_outcomes
        result = compute_outcomes(dry_run=False)
        steps.current.record.note(result)
        log.info("nightly: compute_outcomes done: %s", result)
    except Exception:
        log.exception("nightly: compute_outcomes crashed")

    steps.begin("risk_ranges")
    _nightly_derive_rr(date.today())

    steps.begin("stale_heal")
    log.info("nightly: stale-heal starting")
    try:
        from etl.derive_freshness import run_stale_heal
        heal = run_stale_heal()
        log.info("nightly: stale-heal done: %s", heal)
    except Exception:
        log.exception("nightly: stale-heal crashed")

    # 2026-09-20 (TASK_138): etl/compute_firing_outcomes.py was never scheduled
    # anywhere -- drv_rule_outcome (every edge number on screen, including the
    # default sort, plus the weak-buy-sources recompute right below, which
    # reads this table) was last refreshed by hand on 2026-07-12. Runs before
    # "weak-buy-sources recompute" so that step reads tonight's numbers, not
    # last night's. `--since` caps the recompute to the tail of history
    # (anchor - 45 days, well past the 20-trading-day forward-return
    # maturation lag) -- without it, compute_firing_outcomes rescans the FULL
    # table every call even without --truncate (upsert-idempotent but not
    # cheap; see the module docstring). A full rebuild stays manual/weekly
    # (`python -m etl.backfill_full`) -- never add --truncate here.
    steps.begin("rule_outcomes")
    log.info("nightly: outcome ETL refresh starting")
    try:
        import time as _time
        from datetime import timedelta as _timedelta
        from etl.db import session_scope
        from etl.derive import get_anchor_date
        from etl.backfill_derives import _missing_dates as _outcome_missing_dates
        from etl.derive import derive_all as _outcome_derive_all
        from etl.compute_firing_outcomes import run_incremental as _run_outcomes

        _t0 = _time.monotonic()
        with session_scope() as s:
            _anchor = get_anchor_date(s)
            _missing = _outcome_missing_dates(s) if _anchor else []
        if _missing:
            log.info("nightly: outcome ETL — backfilling %d date(s) missing "
                      "drv_trig before recompute: %s .. %s",
                      len(_missing), _missing[0], _missing[-1])
            for _d in _missing:
                try:
                    with session_scope() as s:
                        _outcome_derive_all(s, _d)
                except Exception:
                    log.exception("nightly: outcome ETL — derive_all backfill "
                                   "failed for %s (continuing)", _d)
        else:
            log.info("nightly: outcome ETL — no missing drv_trig dates to backfill")

        _since = (_anchor - _timedelta(days=45)) if _anchor else None
        _result = _run_outcomes(since=_since)
        _elapsed = _time.monotonic() - _t0
        log.info("nightly: outcome ETL refresh done: rows_written=%s "
                  "total_rows=%s since=%s elapsed=%.1fs",
                  _result["rows_written"], _result["total_rows"], _since, _elapsed)
    except Exception:
        log.exception("nightly: outcome ETL refresh crashed")

    steps.begin("source_edge")
    log.info("nightly: weak-buy-sources recompute starting")
    try:
        from etl.db import session_scope
        from etl.derive_source_edge import recompute_weak_buy_sources
        with session_scope() as s:
            weak = recompute_weak_buy_sources(s)
        log.info("nightly: weak-buy-sources recompute done: %s", weak or "(none)")
    except Exception:
        log.exception("nightly: weak-buy-sources recompute crashed")

    # TASK_140 (2026-09-21): source_precedence.measured_rank -- only consumed
    # when ref_settings.source_order_mode='measured' (default 'static', a
    # no-op path). Recomputed unconditionally so the numbers are ready and
    # auditable the moment a user flips the switch, not stale from whenever
    # they happened to flip it.
    log.info("nightly: source precedence recompute starting")
    try:
        from etl.db import session_scope
        from etl.derive_source_edge import recompute_source_precedence
        with session_scope() as s:
            prec = recompute_source_precedence(s)
        log.info("nightly: source precedence recompute done: %s", prec)
    except Exception:
        log.exception("nightly: source precedence recompute crashed")

    steps.begin("factor_outcomes")
    log.info("nightly: factor outcomes refresh starting")
    try:
        from etl.compute_factor_outcomes import refresh_factor_outcomes
        result = refresh_factor_outcomes(truncate=False)
        log.info("nightly: factor outcomes refresh done: %s", result)
    except Exception:
        log.exception("nightly: factor outcomes refresh crashed")

    # 2026-09-13 fix: your own inferred BUY/SELL trades (drv_inferred_action)
    # only ever got their 20-day "did it work out" score computed once, right
    # when the trade was first inferred -- before enough time had passed to
    # know the answer. Nothing revisited older trades once they matured,
    # so scoring silently stalled (found stale for 3+ months) until someone
    # manually re-ran `derive_inferred_actions --full`. This sweep catches
    # up every night instead.
    steps.begin("trade_scores")
    log.info("nightly: inferred-action forward-return backfill starting")
    try:
        from etl.db import session_scope
        from etl.derive_inferred_actions import backfill_maturing_forward_returns
        with session_scope() as s:
            n = backfill_maturing_forward_returns(s)
        log.info("nightly: inferred-action forward-return backfill done: "
                 "%d date(s) swept", n)
    except Exception:
        log.exception("nightly: inferred-action forward-return backfill crashed")

    # 2026-08-15: was a manual "python -m etl.derive_vlm_intraday_curve" step
    # the user had to remember to re-run periodically. User: "you have to
    # schedule it or do something. i forget to run it." Now rides the
    # existing once-a-day nightly job instead — cheap (a few seconds over
    # ~55k rows), and the curve can only get more accurate as more trading
    # days land in hist_tl, so refreshing it daily is free upside.
    steps.begin("volume_curve")
    log.info("nightly: vlm intraday curve refresh starting")
    try:
        from etl.db import session_scope
        from etl.derive_vlm_intraday_curve import refresh_vlm_intraday_curve
        with session_scope() as s:
            n = refresh_vlm_intraday_curve(s)
        log.info("nightly: vlm intraday curve refresh done: %d buckets", n)
    except Exception:
        log.exception("nightly: vlm intraday curve refresh crashed")

    # TASK_154 (2026-10-25): per-step "win %" track record shown in the Action popup (display only).
    # History statistic, replaced wholesale, so it rides the nightly job rather than every load.
    steps.begin("win_rates")
    log.info("nightly: signal winrate refresh starting")
    try:
        from etl.derive_signal_winrate import run as run_signal_winrate
        log.info("nightly: signal winrate refresh done: %s", run_signal_winrate())
    except Exception:
        log.exception("nightly: signal winrate refresh crashed")

    # TASK_147 (2026-09-21): Market Read validation views (v_theme_stance_
    # scorecard, v_sss_sector_scorecard, v_source_breadth_scorecard) are
    # plain SQL views over drv_theme_stance/drv_sss_breadth/drv_source_
    # breadth/drv_ma -- always live, nothing to materialize -- but their
    # UNDERLYING tables only stay current via derive_all (already running
    # on every load). This step is the "same pattern as TASK_138" refresh
    # touchpoint: it re-derives today's drv_source_breadth/drv_theme_stance/
    # drv_sss_breadth explicitly (covers a day where those 3 steps failed
    # non-fatally inside a derive_all run without a full re-derive) and logs
    # a sample count from each scorecard view so a silent break in any of
    # them shows up in the nightly log, same as every other step here.
    steps.begin("market_read")
    log.info("nightly: market read refresh starting")
    try:
        from etl.db import session_scope
        from etl.derive import get_anchor_date
        from etl.derive_market_read import derive_market_read
        from etl.derive_sss_breadth import derive_sss_breadth
        with session_scope() as s:
            _anchor = get_anchor_date(s)
            if _anchor:
                mr = derive_market_read(s, _anchor, None)
                n_sss = derive_sss_breadth(s, _anchor, None)
                s.commit()
            else:
                mr, n_sss = {}, 0
        with session_scope() as s:
            n_theme_sc = s.execute(text("SELECT COUNT(*) FROM v_theme_stance_scorecard")).scalar()
            n_sector_sc = s.execute(text("SELECT COUNT(*) FROM v_sss_sector_scorecard")).scalar()
            n_breadth_sc = s.execute(text("SELECT COUNT(*) FROM v_source_breadth_scorecard")).scalar()
        log.info("nightly: market read refresh done: source_breadth=%s theme_stance=%s "
                  "sss_breadth=%s | scorecards: theme=%s sector=%s breadth=%s",
                  mr.get("drv_source_breadth"), mr.get("drv_theme_stance"), n_sss,
                  n_theme_sc, n_sector_sc, n_breadth_sc)
    except Exception:
        log.exception("nightly: market read refresh crashed")

    # 2026-09-23, user-directed: the FRED macro feed (etl/fetch_macro.py) was
    # a pull, not a watched file drop, so it was never wired into anything --
    # "run it manually or via Windows Task Scheduler" per its own docstring,
    # and neither ever actually happened (every series sat stale for 5+
    # weeks, discovered this session). User: "schedule to pull them as part
    # of jobs (with catch up when i open and didn't fetch) not windows
    # schedular" -- rides this same once/day nightly job + its existing
    # catch-up-if-overdue behavior (_due_or_overdue/maybe_run_nightly above)
    # instead of a second, separate OS-level scheduled task. fetch_macro()
    # has its own internal throttle (ref_settings.macro_fetch_min_interval_min,
    # default 6h) on top of this, so calling it here is always safe even if
    # the nightly job somehow fires more than once in a stretch. Missing
    # FRED_API_KEY raises inside fetch_macro() -- caught here like every
    # other step, so a never-configured key doesn't break the rest of the
    # nightly run, just this one step.
    steps.begin("macro_feed")
    log.info("nightly: FRED macro feed fetch starting")
    try:
        from etl.fetch_macro import fetch_macro
        result = fetch_macro(trigger="nightly")
        steps.current.record.result(result)
        log.info("nightly: FRED macro feed fetch done: %s", result)
    except Exception:
        log.exception("nightly: FRED macro feed fetch crashed")

    # 2026-11-08, user-directed: the VIX9D daily close (Risk Dial short_vol_disc
    # gauge) used to need its own Windows Task Scheduler entry
    # (fetch_vix9d.bat). Now rides this nightly job like the FRED feed above.
    # Incremental + ON CONFLICT DO NOTHING, so repeat runs are harmless.
    steps.begin("vix_closes")
    log.info("nightly: VIX9D fetch starting")
    try:
        from etl.fetch_vix9d import refresh_vol_closes
        result = refresh_vol_closes()
        log.info("nightly: VIX9D fetch done: %s", result)
    except Exception:
        log.exception("nightly: VIX9D fetch crashed")

    # 2026-09-21, user-directed: TASK_142's stale-analytics check was only
    # ever run manually (`python -m etl.daily_health_check`) -- wiring it in
    # here so a breach gets caught (and its meta_warning raised) automatically
    # every night instead of only when someone remembers to run the command.
    steps.begin("health_check")
    log.info("nightly: daily health check starting")
    try:
        from etl.daily_health_check import main as run_daily_health_check
        code = run_daily_health_check()
        log.info("nightly: daily health check done: exit code %d", code)
    except Exception:
        log.exception("nightly: daily health check crashed")

    # Daily brief email (2026-11-29, replaced the Trade Mode export) -- last step, since by
    # the scheduled nightly hour today's TOS/periodic/Hedgeye loads have all landed. Skips
    # itself on closed days, before today's TOSD load, or with NOTIFY_EMAIL off.
    steps.begin("daily_brief")
    log.info("nightly: daily brief email starting")
    try:
        from etl.daily_brief import run as run_daily_brief
        sent = "sent" if run_daily_brief("night") else "skipped"
        steps.current.record.note(f"Email {sent}")
        log.info("nightly: daily brief email done: %s", sent)
    except Exception:
        log.exception("nightly: daily brief email crashed")
    steps.close()

    # 2026-08-18/19: TOS watchlist file generation moved OUT of this nightly
    # job -- was clock-hour-gated here (mode="daily", Tier 1 only), but user:
    # "i load TOS EOD exports only once a day, why can't we run this after
    # loading all TOS uploads?" -- now fires event-driven from
    # etl/etl_load.py::load_one_file() right after a TOSD/TOSL/TOSW load
    # derives successfully, instead of guessing a safe clock hour here.
    # _run_watchlist_housekeeping_reminders() lives below, still shared by
    # that call site (etl_load.py imports it from this module).


def _run_watchlist_housekeeping_reminders(result: dict) -> None:
    """2026-08-18, user-directed: surface pending additions/removals via the
    existing warning-badge system (meta_warning -> /api/warnings ->
    web/warning_badge.js, already loaded on every page) instead of a new
    notification mechanism. User: "if i don't add them remind me in the
    house keeping" (additions -- refreshed every night, this job already
    only fires once/day via maybe_run_nightly) / "if i don't remove them
    remind me in house keeping once a month" (removals -- gated
    separately below, lower urgency). Both auto-clear the moment their
    underlying condition resolves (see generate_watchlist_files.py
    "REMOVAL TRACKING" for how ref_pending_tos_removal itself clears) --
    nothing here requires a /ref visit.

    Cleared/re-added by `code`, not by clearing the whole screen, so the
    monthly removals reminder isn't wiped by every night's additions
    refresh in between its own monthly checks.
    """
    from etl.db import session_scope
    from etl.warnings import add_warning
    SCREEN = "watchlist_housekeeping"
    with job_run("cleanup_reminders"):
        _housekeeping(result, SCREEN, session_scope, add_warning)


def _housekeeping(result: dict, SCREEN: str, session_scope, add_warning) -> None:
    try:
        with session_scope() as s:
            s.execute(text(
                "DELETE FROM meta_warning WHERE screen=:s AND code='pending_additions' AND as_of_date IS NULL"
            ), {"s": SCREEN})
            n_add = result.get("additions", 0)
            if n_add:
                add_warning(
                    s, SCREEN,
                    f"{n_add} Tier 1 symbol(s) need adding to a TOS watchlist -- "
                    f"see additions.csv (TOSDownloads\\ImportAdditions.py).",
                    severity="info", code="pending_additions",
                )
    except Exception:
        log.exception("nightly: additions housekeeping reminder crashed")

    try:
        month_state_path = Path(settings.etl_working_dir) / "scheduler_housekeeping_last_month.txt"
        this_month = datetime.now().strftime("%Y-%m")
        last_month = (month_state_path.read_text(encoding="utf-8").strip()
                      if month_state_path.exists() else None)
        if last_month == this_month:
            return  # already checked removals this calendar month
        with session_scope() as s:
            s.execute(text(
                "DELETE FROM meta_warning WHERE screen=:s AND code='pending_removals' AND as_of_date IS NULL"
            ), {"s": SCREEN})
            removal_toggle = s.execute(text(
                "SELECT setting_value FROM ref_settings WHERE setting_name = 'tos_removal_list_enabled'"
            )).scalar()
            if (removal_toggle or "").strip().lower() == "true":
                n_remove = s.execute(text("SELECT COUNT(*) FROM ref_pending_tos_removal")).scalar() or 0
                if n_remove:
                    add_warning(
                        s, SCREEN,
                        f"{n_remove} symbol(s) still need manual removal from a TOS "
                        f"watchlist -- see removals.csv.",
                        severity="info", code="pending_removals",
                    )
        month_state_path.parent.mkdir(parents=True, exist_ok=True)
        month_state_path.write_text(this_month, encoding="utf-8")
    except Exception:
        log.exception("nightly: removals housekeeping reminder crashed")


def _read_nightly_state(state_path: Path):
    """Return the ISO date in the state file, or None if missing/invalid.

    The file just contains a single line like '2026-05-18'. Used so the
    nightly job only fires once per day even if the scheduler restarts.
    """
    try:
        if not state_path.exists():
            return None
        raw = state_path.read_text(encoding="utf-8").strip()
        if not raw:
            return None
        from datetime import date as _date
        return _date.fromisoformat(raw)
    except Exception:
        return None


def _write_nightly_state(state_path: Path, day) -> None:
    """Record today's date so maybe_run_nightly won't re-fire today."""
    try:
        state_path.parent.mkdir(parents=True, exist_ok=True)
        state_path.write_text(day.isoformat(), encoding="utf-8")
    except Exception:
        log.exception("nightly: failed to write state file %s", state_path)


def _due_or_overdue(state_path: Path, sched_hour: int) -> bool:
    """True if a once/day job gated by `state_path` should fire now.

    Normal case: only once we're at/after `sched_hour` today. 2026-09-21,
    user-directed: if the machine was off through a whole scheduled slot
    (last successful run is not today or yesterday), catch up immediately
    once the scheduler is back up instead of waiting for `sched_hour` to
    come around again -- "it should run if the scheduler is up and didn't
    run last night because i am not running my computer."
    """
    now = datetime.now()
    today = now.date()
    last_run = _read_nightly_state(state_path)
    if last_run == today:
        return False
    overdue = last_run is None or last_run < today - timedelta(days=1)
    return overdue or now.hour >= sched_hour


# 2026-12-24, user: from 8:05 PM ET the nightly job (and its email) goes as soon as the day's files are in, instead of waiting
# for the nightly hour; without them it runs at that hour as before. Anything loaded after the run misses that email.
_EARLY_NIGHTLY = (20, 5)


def _day_files_in(day) -> bool:
    """The day's TOS daily file and both broker position files are loaded, and no file has loaded for 5 minutes (the
    other TOS files follow the daily one)."""
    try:
        with session_scope() as s:
            row = s.execute(text(
                "SELECT EXISTS (SELECT 1 FROM hist_td WHERE export_date = :d), "
                "EXISTS (SELECT 1 FROM hist_cs WHERE snapshot_date = :d), "
                "EXISTS (SELECT 1 FROM hist_f WHERE snapshot_date = :d), "
                "NOT EXISTS (SELECT 1 FROM meta_file_processed WHERE processed_at > localtimestamp - interval '5 minutes')"
            ), {"d": day}).first()
        return all(row)
    except Exception:
        log.exception("nightly: could not check the day's files")
        return False


def _early_nightly_due(state_path: Path) -> bool:
    now_et = _yahoo_fetch_et_now()
    today = now_et.date()
    if (now_et.hour, now_et.minute) < _EARLY_NIGHTLY or not is_trading_day(today):
        return False
    return _read_nightly_state(state_path) != today and _day_files_in(today)


def maybe_run_nightly(state_path: Path) -> None:
    """Fire the nightly job once a day: early when the day's files are in (_early_nightly_due), else when due
    (_due_or_overdue)."""
    sched_hour = _get_nightly_hour()
    early = _early_nightly_due(state_path)
    if not early and not _due_or_overdue(state_path, sched_hour):
        return
    started = datetime.now()
    if early:
        log.info("nightly: the day's files are in -- running now, not waiting for %s:00", sched_hour)
    with job_run("nightly") as run:
        run.note("Run early: the day's files were in" if early else f"Run at the {sched_hour}:00 slot or catching up")
        run_nightly_outcomes()
    # 2026-12-05: a catch-up run that STARTS before tonight's hour belongs to yesterday. Stamping it as today (as before)
    # made that evening's run skip itself, so the next day's closes stayed missing.
    day = started.date() if early or started.hour >= sched_hour else started.date() - timedelta(days=1)
    _write_nightly_state(state_path, day)


_risk_feed_last_try = None


def maybe_refresh_risk_feeds() -> None:
    """2026-12-05: hourly self-check, independent of the nightly job. (1) VIX / VIX9D / VIX3M closes: fetch when behind,
    which also recalculates the Risk Dial. (2) Release calendar from FRED (its own 24h throttle)."""
    global _risk_feed_last_try
    now = datetime.now()
    if _risk_feed_last_try and now - _risk_feed_last_try < timedelta(hours=1):
        return
    _risk_feed_last_try = now          # set first: no retry storm on failure
    with job_run("risk_feeds", history=False) as run:
        _refresh_risk_feeds(run)


def _refresh_risk_feeds(run) -> None:
    try:
        from etl.db import session_scope
        from etl.fetch_vix9d import refresh_vol_closes, stale_symbols
        with session_scope() as s:
            stale = stale_symbols(s)
        if stale:
            log.info("scheduler: volatility closes behind for %s -- fetching", stale)
            log.info("scheduler: volatility close fetch: %s", refresh_vol_closes())
            run.note(f"Fetched missing closes for {', '.join(stale)}")
            run.keep = True
    except Exception:
        log.exception("scheduler: volatility close refresh failed")
    try:
        from etl.fetch_econ_calendar import fetch_econ_calendar
        result = fetch_econ_calendar(trigger="scheduler")
        if not result.get("skipped"):
            log.info("scheduler: release calendar refresh: %s", result)
    except Exception:
        log.exception("scheduler: release calendar refresh failed")


_MORNING_BRIEF_LAST = (9, 30)   # ET: after the open a "morning" copy is stale, so it is not sent


def _get_morning_brief_time(default: tuple = (8, 30)) -> tuple:
    """(hour, minute) ET from ref_settings.brief_morning_time ('HH:MM')."""
    try:
        with session_scope() as s:
            value = s.execute(text(
                "SELECT setting_value FROM ref_settings WHERE setting_name = 'brief_morning_time'"
            )).scalar()
        hour, minute = str(value).split(":")
        return (int(hour), int(minute))
    except Exception:
        return default


def maybe_send_morning_brief(state_path: Path) -> None:
    """Morning copy of the daily brief: trading days, from the set time until 9:30 ET, once.
    A failed send is retried on the next pass inside that window."""
    now_et = _yahoo_fetch_et_now()
    today, now_hm = now_et.date(), (now_et.hour, now_et.minute)
    if now_hm >= _MORNING_BRIEF_LAST or not is_trading_day(today):
        return
    if _read_nightly_state(state_path) == today or now_hm < _get_morning_brief_time():
        return
    from etl.daily_brief import run as run_daily_brief
    with job_run("morning_brief", history=False) as run:
        if run_daily_brief("morning"):
            _write_nightly_state(state_path, today)
            run.note("Email sent")
            run.keep = True
        else:
            run.discard()


_calendar_tried = None


def maybe_run_market_calendar_fetch() -> None:
    """2026-12-24, user: read the NYSE holiday / early-close list once a year (etl/fetch_market_calendar.py).
    A failed read is tried again the next day."""
    global _calendar_tried
    from etl.fetch_market_calendar import fetch_due, fetch_market_calendar
    today = _yahoo_fetch_et_now().date()
    if _calendar_tried == today:
        return
    _calendar_tried = today
    if fetch_due(today):
        with job_run("market_calendar") as run:
            result = fetch_market_calendar()
            run.result(result)
        log.info("scheduler: NYSE calendar: %s", result)


def maybe_check_watches() -> None:
    """Every tick this is called (main loop: every ~minute) -- evaluate
    ref_watch trigger conditions against the latest price/LRR/TRR/Trade/
    Trend reading. Idempotent (only touches rows still un-triggered), so
    unlike the nightly/digest jobs below this has no once-per-day gate."""
    from etl.derive_watch import check_watches, send_watch_digest
    with job_run("watch_check", history=False) as run:
        fired = check_watches()
        run.note(f"{fired} newly fired")
        run.keep = bool(fired)
    with job_run("watch_email", history=False) as run:
        if send_watch_digest(fired_only=True):   # 2026-12-24: email as soon as a watch fires
            run.note("Email sent")
            run.keep = True
        else:
            run.discard()


def maybe_send_watch_digest(state_path: Path) -> None:
    """Once/day, at/after ref_settings.watch_digest_hour (default 15 =
    3pm local, same clock outcomes_compute_hour uses) -- send the combined
    watch-trigger email if anything still qualifies. Same once-per-day
    dedupe + catch-up pattern as maybe_run_nightly (_due_or_overdue,
    state_path is a separate file so the two jobs' dedupe doesn't collide)."""
    from etl.derive_watch import _get_digest_hour, send_watch_digest
    if not _due_or_overdue(state_path, _get_digest_hour()):
        return
    with job_run("watch_digest") as run:
        run.note("Email sent" if send_watch_digest() else "Nothing to send")
    _write_nightly_state(state_path, datetime.now().date())


# ─────────────────────────────────────────────────────────────────────────────
# After-market Yahoo Y load — fires at 4:15 PM ET Mon–Fri.
# Writes a DB flag at start so the FastAPI fallback (4:30 PM ET) skips it.
# Runs in a daemon thread — the 20+ min download must not block the scheduler.
# ─────────────────────────────────────────────────────────────────────────────

_yahoo_fetch_thread: "threading.Thread | None" = None


def _yahoo_fetch_et_now():
    """Return current datetime in US/Eastern (falls back to local if zoneinfo missing)."""
    try:
        from zoneinfo import ZoneInfo
        return datetime.now(ZoneInfo("America/New_York"))
    except Exception:
        return datetime.now()


def maybe_run_yahoo_fetch() -> None:
    """Fire the Y load 15 minutes after the close (4:15 PM ET, 1:15 PM on an early close), once per trading day.
    Delegates entirely to fetch_y_smart() which enforces all rules."""
    global _yahoo_fetch_thread
    import threading

    now_et = _yahoo_fetch_et_now()
    # Only run on trading days (not weekends/holidays), once the close is 15 minutes old
    if not is_trading_day(now_et.date()):
        return
    if not is_past_close(now_et, 15):
        return

    # Thread still running from a previous trigger — don't spawn another
    if _yahoo_fetch_thread is not None and _yahoo_fetch_thread.is_alive():
        return

    from etl.yahoo_fetch import fetch_y_smart, _is_eod_done_today
    if _is_eod_done_today():
        return

    log.info("scheduler: triggering Yahoo Y load at %s ET", now_et.strftime("%H:%M"))

    def _run():
        try:
            with job_run("yahoo_eod") as run:
                result = fetch_y_smart()
                run.result(result)
            log.info("scheduler: Yahoo Y load complete: %s", result)
        except Exception:
            log.exception("scheduler: Yahoo Y load crashed")

    _yahoo_fetch_thread = threading.Thread(target=_run, name="yahoo-y-load", daemon=True)
    _yahoo_fetch_thread.start()


# ─────────────────────────────────────────────────────────────────────────────
# Intraday Yahoo price-only refresh — fires at two fixed times, 10:00 AM and
# 3:00 PM ET, Mon-Fri (2026-09-19, down from once per clock hour -- ~83s and
# a ~555-symbol Yahoo pull every hour wasn't worth it for the price freshness
# gained; a manual "Fetch now" button covers anything in between, see
# api/routers/dash.py::yahoo_fetch_quotes_now). Runs INLINE (not a background
# thread) since it's a quick cache-only batch pull, shares the EOD job's
# running-lock (etl/yahoo_fetch.py::fetch_hourly_quotes) so the two can never
# overlap.
# ─────────────────────────────────────────────────────────────────────────────

_INTRADAY_QUOTE_TIMES = [(10, 0), (15, 0)]  # (hour, minute) ET

_hourly_quote_done_today: set = set()  # {(date, (hour, minute)), ...}


def _intraday_slots(close) -> list:
    """The day's fetch times. A slot at/after an early close moves to 15 minutes
    after that close, so a 1:00 PM day picks up closing prices at 1:15 PM."""
    c = (close.hour, close.minute)
    return [t if t < c else (c[0], c[1] + 15) for t in _INTRADAY_QUOTE_TIMES]


def _intraday_stop(close):
    """The fetches stop at the close; on an early close not before the moved slot has had its turn."""
    h, m = max(_intraday_slots(close))
    return max((close.hour, close.minute), divmod(h * 60 + m + 15, 60))


_quote_hist_done_date = None


def maybe_run_quote_history_fetch() -> None:
    """2026-09-30: nightly Yahoo daily-CLOSE pull (etl/fetch_quotes.py) for the
    USD-correlation panel, then re-derive the correlation for the anchor date.
    Trading days from 30 minutes after the close, once per day. Independent of whether any
    TOS export was loaded that day, and the 45d pull window heals missed days."""
    global _quote_hist_done_date
    now_et = _yahoo_fetch_et_now()
    if not is_trading_day(now_et.date()) or not is_past_close(now_et, 30):
        return
    if _quote_hist_done_date == now_et.date():
        return
    _quote_hist_done_date = now_et.date()   # set first: no retry storm on failure
    from etl.fetch_quotes import fetch_quotes
    from etl.db import session_scope
    from etl.derive import get_anchor_date
    from etl.derive_usd_correlation import derive_usd_correlation
    with job_run("quote_history") as run:
        result = fetch_quotes()
        run.result(result)
        log.info("scheduler: Yahoo close history pull: %s", result)
        with session_scope() as s:
            anchor = get_anchor_date(s)
            if anchor:
                derive_usd_correlation(s, anchor)


def _market_vol_slots(day) -> list:
    """8:00 AM, 30 minutes after the close, 8:05 PM (Yahoo often has NYSE late: the last and the next morning pick it up)."""
    c = after_close(day, 30)
    return [(8, 0), (c.hour, c.minute), (20, 5)]
_market_vol_done: set = set()             # {(date, slot)}


def maybe_run_market_volume_fetch() -> None:
    """2026-12-23: NYSE / Nasdaq volume for the Today panel (etl/market_volume.py), three times each trading day, two requests each."""
    global _market_vol_done
    now_et = _yahoo_fetch_et_now()
    today = now_et.date()
    if not is_trading_day(today):
        return
    _market_vol_done = {k for k in _market_vol_done if k[0] == today}
    due = [t for t in _market_vol_slots(today) if (now_et.hour, now_et.minute) >= t and (today, t) not in _market_vol_done]
    if not due:
        return
    _market_vol_done.update((today, t) for t in due)   # mark first: no retry storm on failure
    from etl.market_volume import fetch_market_volume
    with job_run("market_volume") as run:
        result = fetch_market_volume()
        run.result(result)
    log.info("scheduler: market volume pull: %s", result)


_ex_div_done: date | None = None


def maybe_run_ex_dividend_fetch() -> None:
    """2026-12-26: ex-dividend dates for held / watched symbols (etl/ex_dividend.py), once each trading day from 8 AM ET."""
    global _ex_div_done
    now_et = _yahoo_fetch_et_now()
    today = now_et.date()
    if _ex_div_done == today or now_et.hour < 8 or not is_trading_day(today):
        return
    _ex_div_done = today   # mark first: no retry storm on failure
    from etl.ex_dividend import fetch_ex_dividends
    with job_run("ex_dividends") as run:
        result = fetch_ex_dividends()
        run.result(result)
    log.info("scheduler: ex-dividend pull: %s", result)


def maybe_run_perf_base_fetch() -> None:
    """2026-10-15: monthly Yahoo pull of period-start closes (etl/fetch_perf_base.py)
    behind the Macro Rail MTD/QTD/YTD columns. Once per calendar month (state file),
    so a scheduler that was off on the 1st catches up on its next pass."""
    state = Path(settings.etl_working_dir) / "scheduler_perf_base_last_month.txt"
    this_month = datetime.now().strftime("%Y-%m")
    try:
        if state.exists() and state.read_text(encoding="utf-8").strip() == this_month:
            return
    except Exception:
        pass
    from etl.fetch_perf_base import fetch_perf_base
    with job_run("perf_base") as run:
        result = fetch_perf_base()
        run.result(result)
    log.info("scheduler: perf-base (MTD/QTD/YTD) Yahoo pull: %s", result)
    if not result.get("errors"):      # retry next pass if any ticker failed
        state.parent.mkdir(parents=True, exist_ok=True)
        state.write_text(this_month, encoding="utf-8")


# 2026-11-10, user-directed: pre-market / after-hours prices (display only, cache_ext_quote). Five fetches on trading days:
# 8:00, 9:00 and 9:15 AM ET (pre-market, which also bring the index futures for the market chips and the Risk Dial) and 5:00 PM ET (after-hours). A missed slot is caught up inside its own window only.
# 2026-11-21, user-directed: a fourth fetch at 8:05 PM ET, just after Yahoo's after-hours session closes, for the final after-hours price.
_EXT_QUOTE_SLOTS = [((8, 0), (9, 30)), ((9, 0), (9, 30)), ((9, 15), (9, 30)), ((17, 0), (20, 0)), ((20, 5), (22, 0))]   # (start, last time it may still run)
_ext_quote_done_today: set = set()
_am_futures_tried_at = None


def maybe_catch_up_morning_futures() -> None:
    """2026-12-28, user: a scheduler started after the 8:00 / 9:00 / 9:15 fetches still reads this morning's futures
    (the 5-minute bars go back far enough). Retries every 30 minutes while there is no reading."""
    global _am_futures_tried_at
    now_et = _yahoo_fetch_et_now()
    if not is_trading_day(now_et.date()) or (now_et.hour, now_et.minute) < (8, 0):
        return
    if _am_futures_tried_at and (now_et - _am_futures_tried_at).total_seconds() < 1800:
        return
    from etl.db import session_scope
    from sqlalchemy import text
    with session_scope() as s:
        if s.execute(text("SELECT 1 FROM cache_futures_quote WHERE am_date = :t AND am_low_pct IS NOT NULL"),
                     {"t": now_et.date()}).first():
            return
    _am_futures_tried_at = now_et
    from etl.yahoo_fetch import refresh_futures_and_dial
    log.info("scheduler: reading this morning's futures: %s", refresh_futures_and_dial())


def maybe_run_ext_quote_refresh() -> None:
    global _ext_quote_done_today
    now_et = _yahoo_fetch_et_now()
    today, now_hm = now_et.date(), (now_et.hour, now_et.minute)
    _ext_quote_done_today = {k for k in _ext_quote_done_today if k[0] == today}
    if not is_trading_day(today):
        # 2026-11-21, user-directed: weekends (2026-11-26: and holidays) run only if the last trading day's 8:05 PM fetch did not happen.
        if (today, "wkend") in _ext_quote_done_today:
            return
        from etl.db import session_scope
        from sqlalchemy import text
        from etl.yahoo_fetch import ext_weekend_catchup_due, fetch_ext_quotes
        with session_scope() as s:
            last = s.execute(text("SELECT max(fetched_at) FROM cache_ext_quote")).scalar()
        if not ext_weekend_catchup_due(now_et, last):
            return
        _ext_quote_done_today.add((today, "wkend"))   # mark first: no retry storm on failure
        log.info("scheduler: market-closed catch-up of the after-hours price (last fetch %s, now %s ET)", last, now_et.strftime("%a %H:%M"))
        try:
            with job_run("ext_quotes") as run:
                result = fetch_ext_quotes()
                run.result(result)
            log.info("scheduler: market-closed after-hours price refresh complete: %s", result)
        except Exception:
            log.exception("scheduler: market-closed after-hours price refresh crashed")
        return
    due = [st for st, end in _EXT_QUOTE_SLOTS if st <= now_hm < end and (today, st) not in _ext_quote_done_today]
    if not due:
        return
    _ext_quote_done_today.update((today, st) for st in due)   # mark first: no retry storm on failure
    from etl.yahoo_fetch import fetch_ext_quotes
    log.info("scheduler: pre/post-market price refresh (slot %s, now %s ET)", due, now_et.strftime("%H:%M"))
    try:
        with job_run("ext_quotes") as run:
            result = fetch_ext_quotes()
            run.result(result)
        log.info("scheduler: pre/post-market price refresh complete: %s", result)
    except Exception:
        log.exception("scheduler: pre/post-market price refresh crashed")


def maybe_run_hourly_quote_refresh() -> None:
    """Fire the lightweight intraday quote refresh at each fixed ET time in
    _INTRADAY_QUOTE_TIMES. Delegates entirely to fetch_hourly_quotes().

    2026-09-21, user-directed: this used to require an exact-minute match,
    so a scheduler restart near :00 could skip a whole slot for the day
    with no recovery. Now it catches up on any slot whose time has passed
    and hasn't run yet today -- but only while the market is still open
    (past _intraday_stop there's no point, that's the EOD job's job).
    Multiple overdue slots in one catch-up collapse into a single fetch
    (the data fetched would be identical either way)."""
    global _hourly_quote_done_today

    now_et = _yahoo_fetch_et_now()
    today = now_et.date()
    if not is_trading_day(today):
        return

    now_hm = (now_et.hour, now_et.minute)
    if now_hm >= _intraday_stop(close_time(today)):
        return

    # Drop any stale entries from a previous day.
    _hourly_quote_done_today = {k for k in _hourly_quote_done_today if k[0] == today}

    overdue = [t for t in _intraday_slots(close_time(today))
               if now_hm >= t and (today, t) not in _hourly_quote_done_today]
    if not overdue:
        return

    # 2026-10-01, user: this should only run if the UI didn't already refresh.
    # Fallback only: skip when the newest quote (Yahoo pull from any source,
    # or a TOSL load -- same prices) is under 30 min old, same threshold the
    # dashboard's own stale check uses. Slots are still marked done.
    try:
        with session_scope() as s:
            age_s = s.execute(text(
                "SELECT EXTRACT(EPOCH FROM (now() - GREATEST("
                " (SELECT MAX(fetched_at) FROM cache_yahoo_quote),"
                " (SELECT MAX(processed_at) FROM meta_file_processed"
                "   WHERE file_type = 'TOSL'))))"
            )).scalar()
        if age_s is not None and float(age_s) < 30 * 60:
            log.info("scheduler: intraday Yahoo price refresh skipped -- quotes already fresh (%.0f min old)",
                     float(age_s) / 60)
            _hourly_quote_done_today.update((today, t) for t in overdue)
            with job_run("intraday_quotes") as run:
                run.note("Skipped: prices were already fresh")
            return
    except Exception:
        log.exception("scheduler: freshness check failed; refreshing anyway")

    from etl.yahoo_fetch import fetch_hourly_quotes
    log.info("scheduler: triggering intraday Yahoo price refresh (catching up %s, now %s ET)",
              ",".join("%02d:%02d" % t for t in overdue), now_et.strftime("%H:%M"))
    try:
        with job_run("intraday_quotes") as run:
            result = fetch_hourly_quotes()
            run.result(result)
        log.info("scheduler: intraday Yahoo price refresh complete: %s", result)
    except Exception:
        log.exception("scheduler: intraday Yahoo price refresh crashed")
    _hourly_quote_done_today.update((today, t) for t in overdue)


# ─────────────────────────────────────────────────────────────────────────────
# Hedgeye email poll — fires on the configurable interval (default 240 s).
# Only runs when hedgeye_enabled=true in ref_settings.
# Runs in a daemon thread so the main file-watch loop is never blocked.
# ─────────────────────────────────────────────────────────────────────────────

_hedgeye_last_run: float = 0.0
_hedgeye_thread: "threading.Thread | None" = None


def maybe_run_hedgeye_poll() -> None:
    """Poll the Hedgeye inbox if enabled and the configured interval has elapsed."""
    global _hedgeye_last_run, _hedgeye_thread
    import threading as _threading

    # Don't spawn a second thread if the previous one is still running.
    if _hedgeye_thread is not None and _hedgeye_thread.is_alive():
        return

    try:
        from etl.hedgeye import config as _hcfg
        enabled = (_hcfg.get("enabled") or "false").lower() == "true"
        if not enabled:
            return
        _now = datetime.now()
        _minute_of_day = _now.hour * 60 + _now.minute
        _morning_start = int(_hcfg.get("poll_morning_start_min") or 360)   # 06:00
        _morning_end = int(_hcfg.get("poll_morning_end_min") or 630)      # 10:30
        _close = close_time(_now.date())
        # the setting is minutes after midnight on a normal day (close-ok); it moves with an early close
        _biz_end = int(_hcfg.get("poll_biz_end_min") or 960) - 960 + _close.hour * 60 + _close.minute   # close-ok
        _trading = is_trading_day(_now.date())
        if _trading and _morning_start <= _minute_of_day < _morning_end:
            interval = int(_hcfg.get("poll_morning_sec") or 300)
        elif _trading and _morning_end <= _minute_of_day < _biz_end:
            interval = int(_hcfg.get("poll_biz_sec") or 900)
        else:
            interval = int(_hcfg.get("poll_off_sec") or 3600)
    except Exception:
        return

    if (time.time() - _hedgeye_last_run) < interval:
        return

    _hedgeye_last_run = time.time()

    def _run():
        try:
            from etl.hedgeye_fetch import _process_pass, resume_since
            from etl.hedgeye import config as _cfg_mod
            cfg = _cfg_mod.load()
            since = resume_since()
            with job_run("hedgeye_poll", history=False) as run:
                n = _process_pass(cfg, since, dry_run=False)
                run.note(f"{n or 0} email(s) processed")
                run.keep = bool(n)
            if n:
                log.info("hedgeye: poll done — %d emails processed", n)
            else:
                log.debug("hedgeye: poll done — 0 emails processed")
        except Exception:
            log.exception("hedgeye: poll crashed")

    _hedgeye_thread = _threading.Thread(target=_run, name="hedgeye-poll", daemon=True)
    _hedgeye_thread.start()


def get_latest_processed_time() -> float:
    """Get the most recent processed_at timestamp from meta_file_processed.
    Returns 0 if no files have been processed yet (process all files).
    """
    with session_scope() as s:
        row = s.execute(text("""
            SELECT EXTRACT(EPOCH FROM MAX(processed_at)) FROM meta_file_processed
        """)).first()
    return float(row[0]) if row and row[0] else 0.0


def scan_initial(dirs: list[Path], handler: XlsxHandler) -> None:
    """
    On startup, scan each watched directory and queue files that need processing.

    We use a STRICT per-file check against meta_file_processed (file_path +
    file_mtime). A file is queued only if it has no record OR its mtime has
    changed since the last successful load. This replaces the older "global
    MAX(processed_at)" heuristic, which let recently-downloaded files leak
    through and be re-processed every restart even though they were already
    in meta_file_processed.
    """
    log.info("initial scan of %d dirs", len(dirs))

    # Pull the entire meta_file_processed table once (cheap — < 1k rows) so
    # the per-file check is a dict lookup, not a roundtrip per file.
    processed: dict[str, float] = {}
    processed_ci: dict[str, float] = {}
    try:
        with session_scope() as s:
            rows = s.execute(text("""
                SELECT file_path, file_mtime FROM meta_file_processed
                WHERE file_mtime IS NOT NULL
            """)).all()
            processed = {r[0]: float(r[1]) for r in rows}
            processed_ci = {r[0].lower(): float(r[1]) for r in rows}
    except Exception:
        log.exception("scan_initial: failed to load meta_file_processed; "
                      "falling back to per-file query path")

    log.info("scan_initial: %d files already in meta_file_processed", len(processed))

    skipped_count = 0
    queued_count = 0
    for d in dirs:
        if not d.exists():
            log.warning("watched dir missing: %s", d)
            continue
        for pattern in ["*.xlsx", "*.csv"]:
            for child in sorted(d.glob(pattern)):
                if not is_target(child):
                    continue
                try:
                    file_mtime = child.stat().st_mtime
                except Exception as e:
                    log.warning("could not stat %s: %s", child, e)
                    continue
                # Try both the raw path and the resolved path so a stored
                # canonical form still matches a glob result (Windows
                # case-insensitive paths, .resolve() normalization, etc.).
                try:
                    resolved = str(child.resolve())
                except Exception:
                    resolved = str(child)
                # Path lookup is case-insensitive on Windows. Build a
                # lowercase index of the processed dict so casing differences
                # between meta_file_processed and glob() don't cause re-loads.
                pcs = processed_ci.get(str(child).lower()) or processed_ci.get(resolved.lower())
                # CRITICAL: meta_file_processed.file_mtime is stored as REAL
                # (single-precision float, ~7 digits). Unix epoch timestamps
                # have 10+ digits so REAL loses ~30s of precision. Compare
                # as integer seconds with a 2-second tolerance to be safe.
                if pcs is not None and abs(int(pcs) - int(file_mtime)) <= 2:
                    skipped_count += 1
                    continue
                queued_count += 1
                _lifecycle(f"scan: about to process {child.name}")
                try:
                    quiesce_then_load(child)
                except Exception:
                    log.exception("scan_initial: error processing %s (continuing)",
                                  child.name)
                except BaseException:
                    _lifecycle(f"scan: BaseException from {child.name} — continuing")
                _lifecycle(f"scan: finished {child.name}")
                # Aggressively reclaim memory / handles between files to
                # delay native-extension leaks (psycopg, pandas, openpyxl)
                # that accumulate over many files and eventually crash.
                try:
                    import gc
                    gc.collect()
                except Exception:
                    pass
                try:
                    from etl.db import get_engine
                    get_engine().dispose()
                except Exception:
                    pass

    log.info("scan_initial: queued %d, skipped %d already-processed files",
             queued_count, skipped_count)


def main() -> int:
    _lifecycle(">>> main() entered")
    parser = argparse.ArgumentParser()
    parser.add_argument("--dirs", nargs="*", default=None,
                        help="Override watch dirs (otherwise read from ref_load_files)")
    parser.add_argument("--no-initial-scan", action="store_true",
                        help="Skip the startup scan of existing files")
    parser.add_argument("--no-nightly", action="store_true",
                        help="Disable the nightly compute_outcomes job")
    parser.add_argument("--force", action="store_true",
                        help="Override the single-instance lock (use only if "
                             "a previous scheduler crashed without cleaning up)")
    args = parser.parse_args()

    if not settings.pg_password:
        log.error("PG_PASSWORD is empty in .env.")
        return 2

    # Single-instance check — refuse to start if another scheduler is alive.
    heartbeat_path = Path(settings.etl_working_dir) / "scheduler.lock"
    blocked = acquire_lock(heartbeat_path, force=args.force)
    if blocked is not None:
        return 3

    # A previous scheduler that hung or died mid-fetch leaves the DB "fetch running"
    # flag behind, which blocks every Yahoo fetch for up to 60 min. We now hold the
    # single-instance lock, so clear it on startup.
    try:
        from etl.yahoo_fetch import _mark_fetch_running
        _mark_fetch_running(False)
        log.info("startup: cleared leftover Yahoo 'fetch running' flag")
    except Exception:
        log.exception("startup: could not clear Yahoo 'fetch running' flag (continuing)")

    src_dirs = args.dirs or get_watch_dirs()
    if not src_dirs:
        log.error("No source dirs found. Run tickers_initial_load.py first to populate ref_load_files.")
        return 2

    paths = [Path(d) for d in src_dirs]
    _lifecycle(f"watching {len(paths)} directories")
    # Per-directory listing demoted to debug (was noisy on every restart).
    # Missing dirs are still flagged at WARNING level so they don't go silent.
    missing = [p for p in paths if not p.exists()]
    log.info("watching %d directories (%d missing)", len(paths), len(missing))
    for p in paths:
        if p.exists():
            log.debug("  [exists]  %s", p)
        else:
            log.warning("  [MISSING] %s", p)

    # Write the heartbeat FIRST — before scan_initial — so the File Monitor
    # UI sees the scheduler as Running immediately. Otherwise scan_initial
    # can process several files synchronously (each waiting up to QUIESCE_SECS
    # + the actual load time) before main() ever gets to write the heartbeat,
    # leaving the UI's "Starting…" button hanging.
    log.info("scheduler lock acquired: %s (PID %d)", heartbeat_path, os.getpid())

    handler = XlsxHandler()

    try:
        observer = Observer()
    except Exception:
        log.exception("Observer() construction failed — running without watchdog")
        observer = None
    nightly_state_path = Path(settings.etl_working_dir) / "scheduler_nightly_last.txt"
    watch_digest_state_path = Path(settings.etl_working_dir) / "scheduler_watch_digest_last.txt"
    stop_flag_path = Path(settings.etl_working_dir) / "scheduler_stop.txt"
    morning_brief_state_path = Path(settings.etl_working_dir) / "scheduler_morning_brief_last.txt"
    if not args.no_nightly:
        log.info("nightly compute_outcomes scheduled (hour=%d, state=%s)",
                 _get_nightly_hour(), nightly_state_path)

    # Run scan_initial FIRST, single-threaded, BEFORE starting the watchdog.
    # Otherwise the watchdog Observer's C-extension worker thread runs in
    # parallel with our scan — any kernel error in ReadDirectoryChangesW
    # (and there are several on Windows when watched dirs see file churn)
    # can take down the whole process WITHOUT a Python exception.
    if not args.no_initial_scan:
        _lifecycle("about to call scan_initial() (BEFORE observer.start)")
        try:
            scan_initial(paths, handler)
            _lifecycle("scan_initial() returned cleanly")
        except Exception:
            try:
                log.exception("scan_initial failed — continuing to startup")
            except Exception:
                pass
        except BaseException:
            _lifecycle("scan_initial raised BaseException — continuing anyway")

    # One recalculation for the whole scan, plus any left owed by the last run.
    try:
        maybe_run_recalc(force=True)
    except Exception:
        log.exception("recalculation after startup scan failed (continuing)")

    # NOW it is safe to start the watchdog.
    if observer is not None:
        for p in paths:
            try:
                if p.exists():
                    observer.schedule(handler, str(p), recursive=False)
            except Exception:
                log.exception("observer.schedule failed for %s (continuing)", p)

    if observer is not None:
        _lifecycle("about to call observer.start()")
        try:
            observer.start()
        except Exception:
            log.exception("observer.start failed — running without watchdog")
            observer = None
    _lifecycle("observer.start() returned; entering main loop")
    log.info("scheduler running. Ctrl+C to stop.")
    try:
        _lifecycle("entering main while-loop")
        started_note = f"Running since {datetime.now():%m/%d %I:%M %p} (process {os.getpid()})"
        close_interrupted(("recalc", "nightly", "yahoo_eod", "intraday_quotes", "ext_quotes", "quote_history",
                           "market_volume", "risk_feeds", "perf_base", "market_calendar", "watch_digest",
                           "cleanup_reminders", "watchlists"))
        beat("scheduler", started_note)
        tick = 0
        while True:
            time.sleep(1)
            tick += 1
            if tick <= 5 or tick % 10 == 0:
                _lifecycle(f"tick {tick}")
            if stop_flag_path.exists():
                log.info("stop flag detected - shutting down gracefully")
                stop_flag_path.unlink(missing_ok=True)
                observer.stop()
                break
            try:
                maybe_run_recalc()
            except Exception:
                log.exception("maybe_run_recalc failed (continuing)")
            if tick % 60 == 0:
                beat("scheduler", started_note)
            if not args.no_nightly and tick % 60 == 0:
                try:
                    maybe_run_nightly(nightly_state_path)
                except Exception:
                    try:
                        log.exception("maybe_run_nightly failed (continuing)")
                    except Exception:
                        pass
            if tick % 60 == 0:
                try:
                    maybe_run_yahoo_fetch()
                except Exception:
                    try:
                        log.exception("maybe_run_yahoo_fetch failed (continuing)")
                    except Exception:
                        pass
            if tick % 60 == 0:
                try:
                    maybe_run_quote_history_fetch()
                except Exception:
                    try:
                        log.exception("maybe_run_quote_history_fetch failed (continuing)")
                    except Exception:
                        pass
            if tick % 60 == 0:
                try:
                    maybe_refresh_risk_feeds()
                except Exception:
                    try:
                        log.exception("maybe_refresh_risk_feeds failed (continuing)")
                    except Exception:
                        pass
            if tick % 60 == 0:
                try:
                    from etl.window_morning import run as run_window_morning
                    with job_run("morning_record", history=False) as run:
                        done = run_window_morning()
                        if done:
                            run.note(done)
                            run.keep = True
                        else:
                            run.discard()
                except Exception:
                    try:
                        log.exception("morning record failed (continuing)")
                    except Exception:
                        pass
            if tick % 60 == 0:
                try:
                    maybe_run_market_volume_fetch()
                except Exception:
                    try:
                        log.exception("maybe_run_market_volume_fetch failed (continuing)")
                    except Exception:
                        pass
            if tick % 60 == 0:
                try:
                    maybe_run_ex_dividend_fetch()
                except Exception:
                    try:
                        log.exception("maybe_run_ex_dividend_fetch failed (continuing)")
                    except Exception:
                        pass
            if tick % 60 == 0:
                try:
                    maybe_run_perf_base_fetch()
                except Exception:
                    try:
                        log.exception("maybe_run_perf_base_fetch failed (continuing)")
                    except Exception:
                        pass
            if tick % 60 == 0:
                try:
                    maybe_catch_up_morning_futures()
                except Exception:
                    try:
                        log.exception("maybe_catch_up_morning_futures failed (continuing)")
                    except Exception:
                        pass
            if tick % 60 == 0:
                try:
                    maybe_run_ext_quote_refresh()
                except Exception:
                    try:
                        log.exception("maybe_run_ext_quote_refresh failed (continuing)")
                    except Exception:
                        pass
            if tick % 60 == 0:
                try:
                    maybe_run_hourly_quote_refresh()
                except Exception:
                    try:
                        log.exception("maybe_run_hourly_quote_refresh failed (continuing)")
                    except Exception:
                        pass
            if tick % 60 == 0:
                try:
                    maybe_run_hedgeye_poll()
                except Exception:
                    try:
                        log.exception("maybe_run_hedgeye_poll failed (continuing)")
                    except Exception:
                        pass
            if tick % 60 == 0:
                try:
                    maybe_run_market_calendar_fetch()
                except Exception:
                    try:
                        log.exception("maybe_run_market_calendar_fetch failed (continuing)")
                    except Exception:
                        pass
            if tick % 60 == 0:
                try:
                    maybe_check_watches()
                except Exception:
                    try:
                        log.exception("maybe_check_watches failed (continuing)")
                    except Exception:
                        pass
            if tick % 60 == 0:
                try:
                    from etl.sector_warning import check_and_notify
                    check_and_notify(Path(settings.etl_working_dir) / "scheduler_sector_warn_last.txt")
                except Exception:
                    try:
                        log.exception("sector warning failed (continuing)")
                    except Exception:
                        pass
            if not args.no_nightly and tick % 60 == 0:
                try:
                    maybe_send_morning_brief(morning_brief_state_path)
                except Exception:
                    try:
                        log.exception("maybe_send_morning_brief failed (continuing)")
                    except Exception:
                        pass
            if tick % 60 == 0:
                try:
                    maybe_send_watch_digest(watch_digest_state_path)
                except Exception:
                    try:
                        log.exception("maybe_send_watch_digest failed (continuing)")
                    except Exception:
                        pass
    except KeyboardInterrupt:
        _lifecycle("KeyboardInterrupt caught in main")
        try:
            log.info("shutting down...")
        except Exception:
            pass
        try:
            if observer is not None:
                observer.stop()
        except Exception:
            pass
    except Exception as e:
        _lifecycle(f"Exception caught in main: {e!r}")
        try:
            log.exception("scheduler encountered unexpected error: %s", e)
        except Exception:
            pass
        try:
            if observer is not None:
                observer.stop()
        except Exception:
            pass
    finally:
        _lifecycle("main() finally block — releasing lock")
        try:
            release_lock(heartbeat_path)
        except Exception:
            pass
    try:
        if observer is not None:
            observer.join(timeout=5)
    except Exception:
        pass
    return 0


def _safe_main() -> int:
    _lifecycle("_safe_main() entered")
    """Wrap main() so a crash leaves a readable traceback in the crash log
    AND in meta_scheduler_log, instead of dying silently behind DETACHED_PROCESS.
    Also releases the heartbeat lock so the UI does not show a phantom scheduler."""
    try:
        return main()
    except SystemExit:
        raise
    except KeyboardInterrupt:
        log.info("KeyboardInterrupt at module level - exiting")
        return 130
    except BaseException as exc:
        _lifecycle(f"_safe_main caught BaseException: {exc!r}")
        tb = traceback.format_exc()
        try:
            log.error("FATAL scheduler crash: %s\n%s", exc, tb)
        except Exception:
            pass
        try:
            sys.stderr.write(f"\nFATAL scheduler crash: {exc!r}\n{tb}\n")
            sys.stderr.flush()
        except Exception:
            pass
        try:
            from config.settings import settings as _s
            hb = Path(_s.etl_working_dir) / "scheduler_heartbeat.txt"
            hb.unlink(missing_ok=True)
        except Exception:
            pass
        return 1


if __name__ == "__main__":
    _lifecycle("=== __main__ entry ===")
    raise SystemExit(_safe_main())
