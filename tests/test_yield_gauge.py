"""Risk Dial yields gauge: on only at (or within 0.05 points of) a 6-month high."""
from etl.derive_risk_dial import _g_yield_level_watch


def _ctx(last, high, n=100):
    return {"quote": {"TNX:CGI": last}, "yield_hist": {"TNX:CGI": [45.0] * n + [high]}}


def test_on_at_or_just_under_the_high():
    assert _g_yield_level_watch(_ctx(53.1, 53.1))[0] is True
    assert _g_yield_level_watch(_ctx(5.27, 53.1))[0] is True   # percent-scale quote


def test_off_below_the_high():
    assert _g_yield_level_watch(_ctx(50.2, 53.1))[0] is False


def test_too_little_history_is_not_read():
    assert _g_yield_level_watch(_ctx(53.1, 53.1, n=10))[0] is None
