from datetime import date

from etl.ex_dividend import ex_div_note

ANNUAL = [(date(2023, 12, 18), 1.0), (date(2024, 12, 23), 1.1), (date(2025, 12, 22), 0.9)]


def test_estimates_the_next_annual_date_before_it_happens():
    n = ex_div_note(ANNUAL, date(2026, 12, 17), 28.0)
    assert n["estimated"] and n["ex_date"] == "2026-12-21" and n["days"] == 4


def test_real_date_replaces_the_estimate_and_stays_a_few_days():
    n = ex_div_note(ANNUAL + [(date(2026, 12, 21), 0.71)], date(2026, 12, 24), 28.0)
    assert not n["estimated"] and n["days"] == -3 and n["pct"] == 2.5


def test_announced_date_without_amount_uses_the_last_one():
    assert ex_div_note(ANNUAL + [(date(2026, 12, 21), None)], date(2026, 12, 21), 28.0)["amount"] == 0.9


def test_quiet_outside_the_window_and_for_tiny_dividends():
    assert ex_div_note(ANNUAL, date(2026, 6, 1), 28.0) is None
    assert ex_div_note([(date(2026, 12, 21), 0.05)], date(2026, 12, 21), 100.0) is None
    assert ex_div_note([], date(2026, 12, 21), 28.0) is None
