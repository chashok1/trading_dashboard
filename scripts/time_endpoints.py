"""Time every GET endpoint the Actionable screen loads (read-only, in-process, no server needed).

  python scripts/time_endpoints.py [runs]      # default 2 runs: first is cold, second warm
Prints one line per endpoint (ms, bytes) and then the slowest queries seen (>= 300 ms).
Does NOT start the app's startup tasks (no stale-heal, no Yahoo loop).
"""
import sys
import time

sys.path.insert(0, ".")
from fastapi.testclient import TestClient  # noqa: E402
from api.main import app  # noqa: E402

c = TestClient(app)          # not used as a context manager -> startup events do not run
runs = int(sys.argv[1]) if len(sys.argv) > 1 else 2
dates = c.get("/api/actionable/dates").json()
D = dates[0]
q = f"?date={D}"
EPS = [
    "/api/actionable/dates", f"/api/actionable?date={D}&show_suppressed=true", f"/api/actionable/accounts{q}",
    f"/api/portfolio/beta-map{q}", f"/api/portfolio{q}", f"/api/portfolio/asset-class-map{q}", f"/api/portfolio/sector-map{q}",
    f"/api/macro-areas{q}", f"/api/actionable/unrated{q}", "/api/actionable/sources", "/api/ref/ref_my_stocks?limit=5000",
    "/api/rules/scorecard?min_fires=0&limit=2000", "/api/ref/buysell", "/api/actionable/settings", "/api/cockpit/risk-dial",
    "/api/actionable/source-scorecard", "/api/actionable/signal-winrate", "/api/rules/agreement-scorecard",
    "/api/rules/factor-scorecard?min_n=30", "/api/actionable/live", f"/api/builder/header{q}", f"/api/builder/plan-check{q}",
    f"/api/builder/pref-buys{q}", f"/api/builder/todo-all{q}", f"/api/actionable/freshness{q}", f"/api/eod-feed-status{q}",
    "/api/data-status", "/api/portfolio/summary?latest_prices=true", "/api/cockpit/ext-quotes", "/api/actionable/hedgeye",
    "/api/cockpit/today-strip", "/api/marketbar", "/api/rr-bar", "/api/macro", "/api/ext-links", "/api/anchor-status",
]
for r in range(runs):
    print(f"--- run {r + 1} ({'cold' if r == 0 else 'warm'}) ---")
    for u in EPS:
        t = time.perf_counter()
        try:
            resp = c.get(u)
            ms = (time.perf_counter() - t) * 1000
            print(f"{ms:9.0f} ms {len(resp.content):>10,} B  {resp.status_code}  {u}")
        except Exception as e:
            print(f"{'ERR':>9}  {u}  {e}")
print("--- slow queries ---")
for s in c.get("/api/timing?slow_queries=true").json()[:25]:
    print(f"{s['ms']:9.0f} ms  [{s['path']}]  {s['sql'][:200]}")
