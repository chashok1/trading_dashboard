"""One recalculation per batch of files, without losing it.

The scheduler loads files without recalculating and notes on disk that a
recalculation is owed. The note is written BEFORE a load starts and removed only
after a recalculation succeeds, so a crash, stop or failure leaves it behind and
the next run picks it up.
"""
from __future__ import annotations

import json
import logging
import os
import threading
import time
from pathlib import Path
from typing import Callable, Optional

log = logging.getLogger("scheduler")

QUIET_SEC = 30            # recalculate once no file has finished for this long
MAX_WAIT_SEC = 300        # ... or this long after the first one, if files keep coming
RETRY_SEC = 300           # wait after a failure, growing to RETRY_MAX_SEC
RETRY_MAX_SEC = 1800
PARTIAL_TRIES = 3         # a non-critical step that keeps failing is given up after this

# Held while a file loads and while recalculating, so the two never overlap.
LOCK = threading.Lock()


def _empty(now: float) -> dict:
    return {"types": [], "had_rows": False, "inflight": {}, "first": now,
            "last": now, "fails": 0, "retry_after": 0}


class Pending:
    def __init__(self, path: Path):
        self.path = Path(path)

    def read(self) -> Optional[dict]:
        """The owed work, or None. An unreadable note still counts as owed."""
        try:
            return {**_empty(0), **json.loads(self.path.read_text(encoding="utf-8"))}
        except FileNotFoundError:
            return None
        except Exception:
            log.warning("recalc note %s unreadable: recalculating to be safe", self.path)
            return {**_empty(0), "had_rows": True}

    def _write(self, state: dict) -> None:
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(state), encoding="utf-8")
        os.replace(tmp, self.path)

    def clear(self) -> None:
        self.path.unlink(missing_ok=True)

    def begin(self, name: str, file_type: Optional[str], now: Optional[float] = None) -> None:
        now = time.time() if now is None else now
        state = self.read() or _empty(now)
        state["inflight"][name] = (file_type or "").upper()
        self._write(state)

    def end(self, name: str, result: Optional[dict], now: Optional[float] = None) -> None:
        """`result` is load_one_file's answer; None means it raised, so assume rows landed."""
        now = time.time() if now is None else now
        state = self.read() or _empty(now)
        file_type = state["inflight"].pop(name, "")
        if result is None or result.get("recalc"):
            file_type = ((result or {}).get("file_type") or file_type).upper()
            if file_type and file_type not in state["types"]:
                state["types"].append(file_type)
            state["had_rows"] = state["had_rows"] or result is None or bool(result.get("rows_inserted"))
            state.update(last=now, fails=0, retry_after=0)
        elif not state["types"] and not state["inflight"] and not state["had_rows"]:
            self.clear()           # skipped or rejected file, nothing else owed
            return
        self._write(state)


def is_due(state: dict, now: float) -> bool:
    if now < state["retry_after"]:
        return False
    return now - state["last"] >= QUIET_SEC or now - state["first"] >= MAX_WAIT_SEC


def run_if_due(pending: Pending, recalc: Callable[[set, bool], Optional[str]],
               warn: Callable[[Optional[str]], None], force: bool = False,
               now: Optional[float] = None) -> bool:
    """Recalculate if owed and due (`force`: now). True when a recalculation ran.

    `recalc(types, had_rows)` returns None, "partial" or "failed". `warn(message)`
    sets the status-bar warning; warn(None) clears it.
    """
    now = time.time() if now is None else now
    state = pending.read()
    if state is None or not (force or is_due(state, now)):
        return False
    overdue = now - state["first"] >= MAX_WAIT_SEC
    if not LOCK.acquire(blocking=force or overdue):
        return False               # a file is loading: try again next tick
    try:
        state = pending.read()
        if state is None:
            return False
        # A load that never finished (crash) left its name in `inflight`.
        types = set(state["types"]) | {t for t in state["inflight"].values() if t}
        try:
            problem = recalc(types, state["had_rows"] or bool(state["inflight"]))
        except BaseException:
            log.exception("recalculation crashed")
            problem = "failed"
        if problem is None:
            pending.clear()
            warn(None)
            return True
        fails = state["fails"] + 1
        if problem == "partial" and fails >= PARTIAL_TRIES:
            pending.clear()
            warn(f"Recalculation finished with a failed step after {fails} tries. See the scheduler log.")
            return True
        wait = min(RETRY_SEC * fails, RETRY_MAX_SEC)
        state.update(fails=fails, retry_after=now + wait)
        pending._write(state)
        warn(f"Recalculation did not complete; trying again in {wait // 60} minutes.")
        return True
    finally:
        LOCK.release()
