"""A Yahoo price's change comes from Yahoo or the previous saved close, never another day's change."""
import pytest

from etl.derive import _yahoo_change


def test_yahoo_own_change_kept():
    assert _yahoo_change(10, 1, 11.1, 5) == (1, 11.1)


def test_missing_change_uses_previous_close():
    chg, pct = _yahoo_change(240.44, None, None, 234)
    assert chg == pytest.approx(6.44)
    assert pct == pytest.approx(2.752, abs=0.001)


def test_no_previous_close_is_blank():
    assert _yahoo_change(240.44, None, None, None) == (None, None)
