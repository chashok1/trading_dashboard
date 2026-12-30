"""Sector warning levels and the once-a-day notification (no database, nothing really sent)."""
from contextlib import nullcontext

import etl.derive
import etl.notify
from etl import sector_warning as sw


def _v(n):
    return {"fired": n == 11, "n_down": n, "text": f"{n} of 11 sectors down"}


def test_levels():
    assert [sw.level(_v(n)) for n in (9, 10, 11)] == [None, "warn", "all"]
    assert sw.level(None) is None
    assert sw.warning(_v(10))["title"] == "10 of 11 sectors down"
    assert sw.warning(_v(11)) is None


def test_each_level_is_sent_once_a_day(monkeypatch, tmp_path):
    sent, down = [], [10]
    monkeypatch.setattr(etl.notify, "notify", lambda title, message, level="info": sent.append(title))
    monkeypatch.setattr(etl.derive, "get_anchor_date", lambda s: "d")
    monkeypatch.setattr(sw, "session_scope", lambda: nullcontext())
    monkeypatch.setattr(sw, "sectors_live", lambda s, d: _v(down[0]))
    state = tmp_path / "state.txt"
    for n in (10, 10, 11, 10, 11):
        down[0] = n
        sw.check_and_notify(state)
    assert sent == ["Warning: 10 of 11 sectors down", "All 11 sectors down"]
