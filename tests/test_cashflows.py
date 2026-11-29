"""Deposits / withdrawals never count as gain. Pure behaviour, no DB."""
from datetime import date

from etl.cashflows import AccountFlows, drop_recorded, is_money_move, merge_sources, place


def _d(day):
    return date(2026, 11, day)


# value jumps by 40,000 on the 27th (no market move)
SNAPS = [(_d(24), 1.0, 0.0), (_d(25), 1.0, 0.0), (_d(27), 40001.0, 0.0)]


def test_money_move_rows_are_recognised():
    for action in ("Journal", "MoneyLink Transfer", "Wire Received",
                   "ELECTRONIC FUNDS TRANSFER RECEIVED (Cash)", "Contributions",
                   "CASH CONTRIBUTION CURRENT YEAR (Cash)", "DIRECT DEPOSIT (Cash)"):
        assert is_money_move(action, ""), action


def test_trading_and_income_rows_are_not_money_moves():
    for action in ("Buy", "Sell", "Cash Dividend", "Bank Interest", "Change in Market Value",
                   "Exchange In", "PURCHASE INTO CORE ACCOUNT FIDELITY GOVERNMENT MONEY MARKET",
                   "REDEMPTION FROM CORE ACCOUNT", "Wire Fee"):
        assert not is_money_move(action, ""), action
    assert not is_money_move("TRANSFER OF ASSETS", "AAPL")


def test_file_row_is_placed_on_the_position_file_that_jumped():
    assert place(_d(30), 40000.0, SNAPS) == _d(27)      # posted after pending money already showed
    assert place(_d(25), 40000.0, SNAPS) == _d(27)      # bank date before the file shows it
    assert place(_d(24), 1.0, SNAPS) == _d(24)          # opening money stays on the first file


def test_flow_with_no_matching_jump_uses_the_next_file():
    assert place(_d(26), 500.0, SNAPS) == _d(27)


def test_saved_row_and_file_row_count_once():
    saved = [("I", _d(27), 40000.0)]
    files = [("I", _d(30), 40000.0), ("I", _d(30), 250.0)]
    assert drop_recorded(files, saved) == [("I", _d(30), 250.0)]
    flows = AccountFlows(saved, files[:1], {"I": SNAPS})
    assert flows.between("I", _d(25), _d(27)) == 40000.0


def test_overlapping_exports_do_not_double():
    a = [("401K", _d(5), 362.05), ("401K", _d(5), 1448.21)]
    b = [("401K", _d(5), 1448.21), ("401K", _d(19), 362.05)]
    assert sorted(merge_sources(a, b)) == sorted(a + [("401K", _d(19), 362.05)])


def test_between_excludes_the_starting_file_and_keeps_withdrawals_negative():
    snaps = [(_d(2), 1000.0, 0.0), (_d(3), 600.0, 0.0)]
    flows = AccountFlows([], [("X", _d(3), -400.0)], {"X": snaps})
    assert flows.between("X", _d(2), _d(3)) == -400.0
    assert flows.between("X", _d(3), _d(4)) == 0.0
    assert flows.between("X", None, _d(3)) == 0.0


def test_history_is_complete_only_when_a_saved_row_reaches_the_first_file():
    full = AccountFlows([("I", _d(24), 1.0)], [], {"I": SNAPS})
    partial = AccountFlows([("I", _d(27), 40000.0)], [("I", _d(24), 1.0)], {"I": SNAPS})
    assert full.covers("I")
    assert not partial.covers("I")


def test_screen_label_resolves_to_the_account():
    flows = AccountFlows([("I", _d(27), 40000.0)], [], {"I": SNAPS}, {"Individual - TOD (I)": "I"})
    assert flows.between("Individual - TOD (I)", _d(25), _d(27)) == 40000.0
