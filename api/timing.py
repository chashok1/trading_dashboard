"""Per-endpoint timing for the API (2026-12-15, user: the Actionable screen is slow; track every endpoint).

install(app) adds:
  * a middleware that times every /api request (total ms, DB ms, DB query count) and adds a Server-Timing header;
  * a SQLAlchemy listener that logs any single query slower than SLOW_QUERY_MS (with its first 300 characters);
  * GET /api/timing  -> per-endpoint count / avg / p95 / max since the server started, slowest first
    (add ?reset=1 to start over, ?slow_queries=1 for the slowest queries seen).
Slow requests / queries are also appended to logs/api_timing.log. Nothing here changes any response body.
"""
from __future__ import annotations

import contextvars
import logging
import threading
import time
from collections import deque
from pathlib import Path

_log = logging.getLogger("timing")
SLOW_REQUEST_MS = 500
SLOW_QUERY_MS = 300
_LOG_FILE = Path(__file__).resolve().parent.parent / "logs" / "api_timing.log"

_cur: contextvars.ContextVar = contextvars.ContextVar("api_timing_cur", default=None)
_lock = threading.Lock()
_stats: dict = {}                       # "GET /api/actionable" -> {n, total, max, db_total, q_total, samples}
_slow_queries: deque = deque(maxlen=200)


def _append(line: str) -> None:
    try:
        _LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
        with open(_LOG_FILE, "a", encoding="utf-8", newline="\n") as f:
            f.write(line + "\n")
    except Exception:
        pass


def _record(key: str, ms: float, db_ms: float, nq: int) -> None:
    with _lock:
        s = _stats.setdefault(key, {"n": 0, "total": 0.0, "max": 0.0, "db_total": 0.0, "q_total": 0,
                                    "samples": deque(maxlen=200)})
        s["n"] += 1
        s["total"] += ms
        s["db_total"] += db_ms
        s["q_total"] += nq
        s["max"] = max(s["max"], ms)
        s["samples"].append(ms)


def _p95(samples) -> float:
    xs = sorted(samples)
    return xs[min(len(xs) - 1, int(len(xs) * 0.95))] if xs else 0.0


def install(app) -> None:
    from fastapi import Request
    from sqlalchemy import event

    try:
        from etl.db import get_engine
        eng = get_engine()

        @event.listens_for(eng, "before_cursor_execute")
        def _q_start(conn, cursor, statement, params, context, executemany):
            conn.info.setdefault("_qt", []).append(time.perf_counter())

        @event.listens_for(eng, "after_cursor_execute")
        def _q_end(conn, cursor, statement, params, context, executemany):
            ms = (time.perf_counter() - conn.info["_qt"].pop()) * 1000.0
            c = _cur.get()
            if c is not None:
                c["db_ms"] += ms
                c["nq"] += 1
            if ms >= SLOW_QUERY_MS:
                snippet = " ".join(str(statement).split())[:300]
                with _lock:
                    _slow_queries.append({"ms": round(ms, 1), "path": (c or {}).get("path", ""), "sql": snippet})
                _append(f"{time.strftime('%Y-%m-%d %H:%M:%S')} SLOW QUERY {ms:8.1f} ms  [{(c or {}).get('path', '')}]  {snippet}")
    except Exception:
        _log.exception("timing: could not attach the query listener")

    @app.middleware("http")
    async def _time_requests(request: Request, call_next):
        path = request.url.path
        if not path.startswith("/api/") or path == "/api/timing":
            return await call_next(request)
        c = {"db_ms": 0.0, "nq": 0, "path": path}
        tok = _cur.set(c)
        t0 = time.perf_counter()
        try:
            resp = await call_next(request)
        finally:
            _cur.reset(tok)
        ms = (time.perf_counter() - t0) * 1000.0
        route = request.scope.get("route")
        key = request.method + " " + (getattr(route, "path", None) or path)
        _record(key, ms, c["db_ms"], c["nq"])
        resp.headers["Server-Timing"] = f"total;dur={ms:.0f}, db;dur={c['db_ms']:.0f}"
        if ms >= SLOW_REQUEST_MS:
            _append(f"{time.strftime('%Y-%m-%d %H:%M:%S')} SLOW REQUEST {ms:8.1f} ms (db {c['db_ms']:.0f} ms, {c['nq']} queries)  {request.method} {path}?{request.url.query}")
        return resp

    @app.get("/api/timing")
    def api_timing(reset: bool = False, slow_queries: bool = False):
        with _lock:
            if slow_queries:
                return sorted(_slow_queries, key=lambda q: -q["ms"])
            rows = [{"endpoint": k, "calls": s["n"], "avg_ms": round(s["total"] / s["n"], 1),
                     "p95_ms": round(_p95(s["samples"]), 1), "max_ms": round(s["max"], 1),
                     "db_avg_ms": round(s["db_total"] / s["n"], 1), "queries_avg": round(s["q_total"] / s["n"], 1)}
                    for k, s in _stats.items()]
            if reset:
                _stats.clear()
                _slow_queries.clear()
        return sorted(rows, key=lambda r: -r["p95_ms"])
