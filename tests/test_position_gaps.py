"""Changes a positions file shows after the last loaded trade are added to the trade history (no DB)."""
from datetime import date

from etl.position_gaps import gap_changes, money_for, not_yet_in_files


def _d(n):
    return date(2026, 12, n)


def test_lfst_case():
    snaps = [(_d(9), 200), (_d(10), 500), (_d(11), 600), (_d(14), 600), (_d(15), 300)]
    assert gap_changes(snaps, _d(10), 300) == [(_d(11), 100), (_d(15), -300)]


def test_nothing_when_trades_are_current():
    assert gap_changes([(_d(9), 200), (_d(10), 500)], _d(10), 300) == []
    assert gap_changes([(_d(10), 500)], None) == []


def test_positions_file_one_day_behind_is_not_a_new_trade():
    assert gap_changes([(_d(9), 200), (_d(10), 200), (_d(11), 500)], _d(10), 300) == []


def test_buy_amount_from_cost_basis_and_sale_estimated():
    assert money_for(100, 7173.0, 8614.5, 14.44) == (14.415, 1441.5, False)
    assert money_for(-300, 8614.5, 4315.5, 14.70) == (14.70, 4410.0, True)


def test_done_shows_until_a_file_includes_it():
    assert not_yet_in_files(9, "SELL", 10, 10, 0) == 9          # positions unchanged: show it
    assert not_yet_in_files(9, "SELL", 10, 1, 0) == 0           # positions show it
    assert not_yet_in_files(9, "SELL", 10, 10, 9) == 0          # transaction file shows it
    assert not_yet_in_files(100, "BUY", 0, 40, 0) == 60         # part filled
