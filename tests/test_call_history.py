"""One entry per change of the Final Call, newest first (no DB)."""
from datetime import date

from api.call_history import call_runs


def test_repeats_merge_and_newest_is_first():
    d = lambda n: date(2026, 12, n)
    days = [(d(21), "BS", 1), (d(22), "BM", 2), (d(23), "BM", 3), (d(24), "SS", None)]
    runs = call_runs(days, {d(23)})
    assert [r["code"] for r in runs] == ["SS", "BM", "BS"]
    assert runs[1] == {"code": "BM", "date": "2026-12-22", "price": 2.0, "acted": True}
    assert len(call_runs(days, set(), limit=2)) == 2
