"""Buy-back note: fires only on a down day, from the first trading day after it was made (no DB)."""
from datetime import date, time

from etl import derive_watch

MADE = date(2026, 12, 23)
NEXT = date(2026, 12, 24)


def _state(monkeypatch, today=NEXT, price_day=NEXT, now=time(11, 0), chg=-1.5, trading=True):
    monkeypatch.setattr(derive_watch, "is_trading_day", lambda d: trading)
    return derive_watch.down_day_state(MADE, price_day, today, now, chg)


def test_down_and_up_days(monkeypatch):
    assert _state(monkeypatch) is True
    assert _state(monkeypatch, chg=0.4) is False
    assert _state(monkeypatch, chg=0) is False


def test_minimum_drop(monkeypatch):
    monkeypatch.setattr(derive_watch, "is_trading_day", lambda d: True)
    state = lambda pct: derive_watch.down_day_state(MADE, NEXT, NEXT, time(11, 0), -1.0, pct, 2)
    assert state(-2.5) is True
    assert state(-2.0) is True
    assert state(-1.0) is False
    assert state(None) is None


def test_no_answer_without_a_price_for_today(monkeypatch):
    assert _state(monkeypatch, today=MADE, price_day=MADE) is None      # same day as the trim
    assert _state(monkeypatch, price_day=MADE) is None                  # yesterday's price
    assert _state(monkeypatch, now=time(8, 0)) is None                  # before the open
    assert _state(monkeypatch, chg=None) is None
    assert _state(monkeypatch, trading=False) is None


def test_crossing_follows_direction():
    fell, rose = (110, 100, 90, 100), (90, 100, 110, 100)
    assert derive_watch._crossed(*fell, "DOWN") and not derive_watch._crossed(*fell, "UP")
    assert derive_watch._crossed(*rose, "UP") and not derive_watch._crossed(*rose, "DOWN")
    assert derive_watch._crossed(*fell) and derive_watch._crossed(*rose)
