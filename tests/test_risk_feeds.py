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
