"""Market windows: date rules and level rules (pure, no DB). The December 2026 table is the spec's own worked example,
with the user's 2026-12-05 decision that weak days last the whole week after expiry week."""
from datetime import date

from etl.market_window import (date_tags, evaluate, expiry_day, is_major, parse_dates, vix_expiry, window_tags)

HOLIDAYS = {date(2026, 6, 19), date(2026, 12, 25), date(2027, 1, 1), date(2027, 6, 18)}


def is_open(d):
    return d.weekday() < 5 and d not in HOLIDAYS


EVENTS = {date(2026, 12, 9): {"Fed Meeting", "PPI"}, date(2026, 12, 10): {"CPI MoM", "CPI YOY"}}


def tags(m, day, y=2026):
    return set(window_tags(date(y, m, day), is_open, EVENTS))


def test_december_2026_table():
    assert tags(12, 8) == {"EVENT_EVE"}
    assert tags(12, 9) == {"EVENT_RISK", "EVENT_EVE"}
    assert tags(12, 10) == {"EVENT_RISK"}
    assert tags(12, 14) == tags(12, 15) == tags(12, 17) == {"PRE_EXPIRY_SUPPORT"}
    assert tags(12, 16) == {"PRE_EXPIRY_SUPPORT", "VIX_EXPIRY"}
    assert tags(12, 18) == {"MONTHLY_EXPIRY", "TRIPLE_WITCHING"}
    assert tags(12, 21) == tags(12, 23) == {"WINDOW_OF_WEAKNESS"}
    assert tags(12, 24) == {"WINDOW_OF_WEAKNESS", "SANTA_RALLY"}
    assert tags(12, 25) == set()
    assert tags(12, 28) == tags(12, 30) == {"SANTA_RALLY"}
    assert tags(12, 31) == {"SANTA_RALLY", "QUARTER_END_EXPIRY"}
    assert tags(1, 4, 2027) == tags(1, 5, 2027) == {"SANTA_RALLY", "NEW_YEAR_MONEY"}
    assert tags(1, 6, 2027) == set()


def test_holiday_moves_expiry():
    assert expiry_day(2027, 6, is_open) == date(2027, 6, 17)
    assert "TRIPLE_WITCHING" in date_tags(date(2027, 6, 17), is_open)
    assert "WINDOW_OF_WEAKNESS" in date_tags(date(2027, 6, 21), is_open)
    assert vix_expiry(2026, 5, is_open) == date(2026, 5, 19)    # Friday 30 days later is Juneteenth
    assert vix_expiry(2026, 12, is_open) == date(2026, 12, 16)


def test_major_rule():
    assert is_major({"Fed Meeting"}) and is_major({"NFP"}) and is_major({"CPI Core MoM"})
    assert is_major({"GDP", "PCE"}) and not is_major({"GDP"}) and not is_major({"FMOC Minutes"})


def test_levels_agreed_with_user():
    assert evaluate([], "negative", False)["level"] == "CAREFUL"          # negative gamma alone
    assert evaluate([], "positive", True)["level"] == "NORMAL"
    assert evaluate(["EVENT_RISK"], "positive", False)["level"] == "VERY"  # major day always
    assert evaluate(["WINDOW_OF_WEAKNESS"], "negative", False)["level"] == "VERY"
    assert evaluate(["WINDOW_OF_WEAKNESS"], "positive", False)["level"] == "NORMAL"
    assert evaluate(["TRIPLE_WITCHING", "MONTHLY_EXPIRY"], "negative", True)["level"] == "CAREFUL"


def test_lean_and_warnings():
    assert evaluate(["SANTA_RALLY"], "positive", False)["lean"] == "Slightly up"
    r = evaluate(["SANTA_RALLY"], "negative", False)
    assert r["lean"] == "None" and r["warnings"]


def test_parse_dates():
    got, bad = parse_dates("2028-01-26\n3/15/2028\nApr 26, 2028\nnot a date")
    assert got == [date(2028, 1, 26), date(2028, 3, 15), date(2028, 4, 26)] and bad == ["not a date"]
