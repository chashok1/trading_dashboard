"""Tiny in-process TTL cache for slow, rarely-changing API reads (2026-12-15: the scorecard views take 3-7 s per call).

cached(key, ttl_seconds, fn) -> fn() once per ttl per key. The data behind these only changes in the nightly jobs,
so a few minutes of staleness is invisible. clear() empties it (the server restart does too).
"""
import threading
import time

_lock = threading.Lock()
_store: dict = {}
_tl = threading.local()      # set by the background warm-up: recompute and replace instead of reusing


def cached(key, ttl, fn):
    now = time.monotonic()
    with _lock:
        hit = _store.get(key)
        if hit and now - hit[0] < ttl and not getattr(_tl, "refresh", False):
            return hit[1]
    val = fn()
    with _lock:
        _store[key] = (time.monotonic(), val)
    return val


def clear() -> None:
    with _lock:
        _store.clear()


def refreshing(on: bool) -> None:
    """Called by the warm-up thread: while on, cached() recomputes and replaces (readers keep the old value meanwhile)."""
    _tl.refresh = on
