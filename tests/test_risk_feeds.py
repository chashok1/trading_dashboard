"""Release-calendar clean-up, expected volatility close date, nightly day stamp (pure Python)."""
from datetime import date, datetime
from zoneinfo import ZoneInfo

from etl import scheduler
from etl.fetch_econ_calendar import stale_dates
from etl.fetch_vix9d import expected_close_date

ET = ZoneInfo("America/New_York")


def test_fred_wins_within_a_month_and_leaves_other_months_alone():
    saved = [date(2026, 12, 9), date(2026, 12, 15), date(2027, 1, 13)]
    assert stale_dates(saved, [date(2026, 11, 13), date(2026, 12, 15)], date(2026, 11, 1), date(2027, 6, 1)) == [date(2026, 12, 9)]


def test_expected_close_date():
    assert expected_close_date(datetime(2026, 12, 4, 12, 0, tzinfo=ET)) == date(2026, 12, 3)
    assert expected_close_date(datetime(2026, 12, 4, 17, 0, tzinfo=ET)) == date(2026, 12, 4)
    assert expected_close_date(datetime(2026, 12, 5, 10, 0, tzinfo=ET)) == date(2026, 12, 4)


def test_morning_catch_up_does_not_use_up_tonights_run(tmp_path, monkeypatch):
    class Morning(datetime):
        @classmethod
        def now(cls, tz=None):
            return cls(2026, 12, 3, 8, 0)
    monkeypatch.setattr(scheduler, "datetime", Morning)
    monkeypatch.setattr(scheduler, "_get_nightly_hour", lambda default=22: 23)
    monkeypatch.setattr(scheduler, "run_nightly_outcomes", lambda: None)
    state = tmp_path / "state.txt"
    scheduler.maybe_run_nightly(state)
    assert state.read_text() == "2026-12-02"


def _at(monkeypatch, hour, minute, files_in):
    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return cls(2026, 12, 3, hour, minute, tzinfo=tz)

    class Quiet:                      # the real logger also writes to the database
        def info(self, *a, **k):
            pass
        exception = info
    ran = []
    monkeypatch.setattr(scheduler, "datetime", Clock)
    monkeypatch.setattr(scheduler, "log", Quiet())
    monkeypatch.setattr(scheduler, "_get_nightly_hour", lambda default=22: 23)
    monkeypatch.setattr(scheduler, "is_trading_day", lambda d=None: True)
    monkeypatch.setattr(scheduler, "_day_files_in", lambda day: files_in)
    monkeypatch.setattr(scheduler, "run_nightly_outcomes", lambda: ran.append(1))
    return ran


def test_nightly_runs_at_805_when_the_days_files_are_in(tmp_path, monkeypatch):
    state = tmp_path / "state.txt"
    state.write_text("2026-12-02")
    ran = _at(monkeypatch, 20, 5, files_in=True)
    scheduler.maybe_run_nightly(state)
    scheduler.maybe_run_nightly(state)
    assert ran == [1] and state.read_text() == "2026-12-03"


def test_nightly_waits_for_its_hour_without_the_files_or_before_805(tmp_path, monkeypatch):
    state = tmp_path / "state.txt"
    state.write_text("2026-12-02")
    for hour, minute, files_in in ((21, 0, False), (20, 4, True)):
        ran = _at(monkeypatch, hour, minute, files_in)
        scheduler.maybe_run_nightly(state)
        assert ran == []
    ran = _at(monkeypatch, 23, 0, files_in=False)
    scheduler.maybe_run_nightly(state)
    assert ran == [1] and state.read_text() == "2026-12-03"
