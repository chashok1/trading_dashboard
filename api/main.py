"""
FastAPI app for Trading Dashboard.

Thin shell: builds the app, wires CORS, includes routers, and mounts /static.
Route handlers live in api/routers/{health,dash,ref,rules,trace,pages}.py;
shared helpers in api/_helpers.py.

Run from project root:
  .venv\\Scripts\\activate
  uvicorn api.main:app --reload --host 127.0.0.1 --port 8000
"""
from __future__ import annotations

import logging
import sys
import traceback

logging.basicConfig(
    level=logging.DEBUG,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    stream=sys.stdout,
)
_log = logging.getLogger("main")
_log.info("main.py loading — Python %s", sys.version)

try:
    from fastapi import FastAPI
    from fastapi.middleware.cors import CORSMiddleware
    _log.info("FastAPI imported OK")
except Exception:
    _log.critical("Failed to import FastAPI:\n%s", traceback.format_exc())
    raise

_routers: dict = {}
for _name in ("dash", "health", "macro", "macro_areas", "marketbar", "monitor", "pages", "ref", "rules", "trace", "correlations", "hedgeye", "cockpit", "universe", "builder", "jobs", "reminders"):
    try:
        import importlib
        _routers[_name] = importlib.import_module(f"api.routers.{_name}")
        _log.info("router loaded: %s", _name)
    except Exception:
        _log.critical("FATAL: failed to load router '%s':\n%s", _name, traceback.format_exc())
        raise

dash         = _routers["dash"]
health       = _routers["health"]
macro        = _routers["macro"]
macro_areas  = _routers["macro_areas"]
marketbar    = _routers["marketbar"]
monitor      = _routers["monitor"]
pages        = _routers["pages"]
ref          = _routers["ref"]
rules        = _routers["rules"]
trace        = _routers["trace"]
correlations = _routers["correlations"]
hedgeye      = _routers["hedgeye"]
cockpit      = _routers["cockpit"]
universe     = _routers["universe"]
builder      = _routers["builder"]
jobs         = _routers["jobs"]
reminders    = _routers["reminders"]


app = FastAPI(
    title="Trading Dashboard API",
    description="Replaces the Tickers Excel workbook. Snapshot-date aware.",
    version="0.1.0",
)

# Permissive CORS for local dev. Tighten in production.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# Per-endpoint timing + slow-query log (GET /api/timing); see api/timing.py.
try:
    from api.timing import install as _install_timing
    _install_timing(app)
except Exception:
    _log.error("timing install FAILED:\n%s", traceback.format_exc())


@app.on_event("startup")
async def _startup():
    _log.info("=== Trading Dashboard startup ===")
    try:
        from etl.db import session_scope
        from sqlalchemy import text
        with session_scope() as s:
            s.execute(text("SELECT 1"))
        _log.info("DB connection OK")
    except Exception:
        _log.error("DB connection FAILED:\n%s", traceback.format_exc())

    # Auto-heal stale drv_actionable dates in a background thread so the
    # Actionable screen reflects the latest ingested data. Non-blocking:
    # startup is not delayed by the re-derive.
    def _stale_heal() -> None:
        try:
            from etl.derive_freshness import run_stale_heal
            from etl.job_log import close_interrupted, job_run
            close_interrupted(("app_stale_heal", "app_scorecards", "app_yahoo_backup"))
            with job_run("app_stale_heal") as run:
                result = run_stale_heal()
                run.result(result)
            _log.info("startup stale-heal: %s", result)
        except Exception:
            _log.error("startup stale-heal FAILED:\n%s", traceback.format_exc())

    try:
        import threading
        threading.Thread(target=_stale_heal, name="stale-heal",
                         daemon=True).start()
    except Exception:
        _log.error("startup stale-heal thread FAILED:\n%s",
                   traceback.format_exc())

    # 2026-12-15: keep the slow scorecard answers (3-7 s each to compute) warm, so the Actionable screen never pays for them.
    # Computed at startup, then refreshed every 9 minutes (the cache keeps them for 10).
    def _warm_scorecards() -> None:
        import time
        from fastapi import Response
        from api import _cache
        from api.routers import dash as _dash, rules as _rules
        calls = (
            lambda: _rules.get_rule_scorecard(Response(), 0, 2000),
            lambda: _rules.get_factor_scorecard(Response(), 30, 500),
            lambda: _dash.get_actionable_source_scorecard(),
        )
        while True:
            from etl.job_log import job_run
            _cache.refreshing(True)
            try:
                with job_run("app_scorecards", history=False):
                    for fn in calls:
                        try:
                            fn()
                        except Exception:
                            _log.error("scorecard warm-up FAILED:\n%s", traceback.format_exc())
            finally:
                _cache.refreshing(False)
            time.sleep(540)

    try:
        import threading as _th
        _th.Thread(target=_warm_scorecards, name="scorecard-warm", daemon=True).start()
    except Exception:
        _log.error("scorecard warm-up thread FAILED:\n%s", traceback.format_exc())

    # Start auto-fetch loop: triggers after-market Y load + detail at 4:30 PM ET
    # on trading days (Mon-Fri), once per day, no external scheduler needed.
    try:
        import asyncio
        from etl.yahoo_fetch import auto_fetch_loop
        asyncio.create_task(auto_fetch_loop())
        _log.info("Auto-fetch loop started")
    except Exception:
        _log.error("Auto-fetch loop FAILED:\n%s", traceback.format_exc())


@app.on_event("shutdown")
async def _shutdown():
    _log.info("=== Trading Dashboard shutdown ===")


# API routers
app.include_router(health.router)
app.include_router(dash.router)
app.include_router(macro.router)
app.include_router(macro_areas.router)
app.include_router(correlations.router)
app.include_router(marketbar.router)
app.include_router(monitor.router)
app.include_router(jobs.router)
app.include_router(ref.router)
app.include_router(rules.router)
app.include_router(trace.router)
app.include_router(hedgeye.router)
app.include_router(cockpit.router)
app.include_router(universe.router)
app.include_router(builder.router)
app.include_router(reminders.router)

# Pages router MUST be included LAST so its explicit page routes
# (and its trailing /static mount registered below) take precedence
# correctly relative to the API routes above.
app.include_router(pages.router)

# Static asset mount — registered AFTER all routers so the named page routes
# in pages.router take precedence. Serves web/*.css, web/*.js, etc. under
# /static/<file>.
app.mount("/static", pages.static_files, name="static")
_log.info("app configured — %d routes registered", len(app.routes))
