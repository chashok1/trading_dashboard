"""Remembered HOLD on list-drop sells and the information-only sell notes (etl/sell_hold.py). Pure Python."""
from datetime import date

from etl import sell_hold as sh

D1, D2, D3 = date(2026, 11, 24), date(2026, 11, 25), date(2026, 11, 27)


def test_flag_is_remembered():
    assert sh.flag_in_force([(D1, True, True, 0.8), (D2, True, False, 2.0)], 4.0) == D1


def test_flag_cleared_by_fall_or_sale():
    assert sh.flag_in_force([(D1, True, True, 0.8), (D2, True, False, -4.0)], 4.0) is None
    assert sh.flag_in_force([(D1, True, True, 0.8), (D2, False, False, None)], 4.0) is None


def test_new_flag_after_fall_counts():
    hist = [(D1, True, True, 5.0), (D2, True, False, -6.0), (D3, True, True, 4.5)]
    assert sh.flag_in_force(hist, 4.0) == D3


def test_sell_stands_without_a_flag():
    assert sh.decide("SSSCHG", False, 2.0, None, "SS", False, 4.0) is None


def test_remembered_hold_and_technical_size():
    assert sh.decide("SSSCHG", False, 2.0, D1, None, False, 4.0) == ("HOLD", "remembered")
    assert sh.decide("SSSCHG", False, 2.0, D1, "BS", False, 4.0) == ("HOLD", "remembered")
    for tech in ("SS", "STM", "SA"):
        assert sh.decide("PS", False, 2.0, D1, tech, False, 4.0) == (tech, "technical")
    assert sh.decide("PS", True, 5.0, None, "STM", False, 4.0) == ("STM", "technical")


def test_stop_and_fall_limit_keep_the_sell():
    assert sh.decide("RR", True, 5.0, D1, None, True, 4.0) is None
    assert sh.decide("RR", False, -4.2, D1, None, False, 4.0) is None


def test_real_time_alert_unchanged():
    assert sh.decide("RTA", True, 2.4, None, "SS", False, 4.0) == ("HOLD", "price")
    assert sh.decide("RTA", False, 1.0, D1, None, False, 4.0) is None


def test_drop_history_matches_one_drop_only():
    entry = {"source": "SSSCHG", "action": "REMOVE", "snapshot_date": "2026-11-24", "drop_conflict": True,
             "pct_since_drop": 0.8}
    days = [(D1, True, [entry])]
    assert sh.drop_history(days, "SSSCHG", "2026-11-24") == [(D1, True, True, 0.8)]
    assert sh.drop_history(days, "SSSCHG", "2026-11-30") == [(D1, True, False, None)]


def test_note_text():
    line = sh.note_line("Removed from Signal Strength", date(2026, 10, 20), date(2026, 11, 27), 100.0, 110.0)
    assert line == "Removed from Signal Strength 10/20 (38 days ago), price +10.0% since. Information only."


def test_rta_note_window_is_trading_days_after_the_alert_stops_counting():
    oldest, active_from = sh.rta_note_window(date(2026, 11, 18), 5)   # a Wednesday, no holiday nearby
    assert active_from == date(2026, 11, 17)
    assert oldest == date(2026, 11, 10)


def _e(src, act, day, reason=""):
    return {"source": src, "action": act, "snapshot_date": day, "reason": reason}


def test_past_signal_stays_once_the_source_stops_showing():
    days = [(D1, True, [_e("TOP5", "INCREASE", "2026-11-20")]),
            (D2, True, [_e("TOP5", "HOLD", "2026-11-20", "OUTDATED: past 3 days")])]
    assert sh.past_signals(days, []) == [("TOP5", "buy", "2026-11-20")]
    assert sh.past_signals(days, [_e("TOP5", "HOLD", "2026-11-20", "OUTDATED: x")]) == []


def test_past_signal_replaced_by_newer_and_cleared_by_sale():
    days = [(D1, True, [_e("CALL", "ADD", "2026-11-03")]), (D2, True, [_e("CALL", "REMOVE", "2026-11-24")])]
    assert sh.past_signals(days, []) == [("CALL", "sell", "2026-11-24")]
    assert sh.past_signals(days + [(D3, False, [])], []) == []
    bought_after = [(D1, False, [_e("CALL", "ADD", "2026-11-03")]), (D2, True, [])]
    assert sh.past_signals(bought_after, []) == [("CALL", "buy", "2026-11-03")]


def test_partial_sells_and_warnings_leave_no_note():
    assert sh.signal_kind(_e("RTA", "REDUCE", "2026-11-24", "RTA Sell-SOME signal")) is None
    assert sh.signal_kind({**_e("SSS", "REDUCE", "2026-11-24"), "warning_only": True}) is None
    assert sh.signal_kind(_e("II", "REDUCE", "2026-11-24", "dropped from list")) == "drop"


def test_rta_note_zero_days_means_no_limit():
    assert sh.rta_note_window(date(2026, 11, 18), 0) == (date.min, date(2026, 11, 17))
