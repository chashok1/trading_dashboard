"""Signs line: higher lows / lower highs of the range and Trade / Trend crosses (etl/range_signs.py). No database needed."""
from etl.range_signs import build, line_sign, range_run, side_of, verdict


def test_outlook_side():
    assert side_of("Mild Bullish") == "bull"
    assert side_of("BEARISH") == "bear"
    assert side_of("Neutral") is None
    assert side_of(None) is None


def test_range_run_counts_days_in_a_row():
    lows = [(14, 20, "BB"), (13, 20, "BB"), (12, 20, "BB"), (13, 20, "BB")]
    assert range_run(lows, "bull") == 2
    tops = [(1, 17, "BB"), (1, 18, "BB"), (1, 19, "BB")]
    assert range_run(tops, "bear") == 2


def test_range_run_never_compares_two_sources():
    assert range_run([(14, 20, "RR"), (10, 20, "BB")], "bull") == 0


def test_cross_today_and_a_few_days_ago():
    today = [(11, 10), (9, 10), (9, 10), (9, 10)]
    assert line_sign(today, 0) == {"cross": "up", "ago": 0, "now": "above"}
    earlier = [(8, 10), (8, 10), (8, 10), (11, 10), (11, 10), (11, 10)]
    assert line_sign(earlier, 0) == {"cross": "down", "ago": 2, "now": "below"}


def test_cross_that_was_undone_or_is_old_is_not_shown():
    undone = [(11, 10), (9, 10), (11, 10), (9, 10), (9, 10), (9, 10)]
    assert line_sign(undone, 0)["cross"] is None
    old = [(11, 10)] * 6 + [(9, 10)] * 3
    assert line_sign(old, 0) == {"cross": None, "ago": None, "now": "above"}


def test_a_hair_over_the_line_is_not_a_cross():
    days = [(100.01, 100), (99, 100), (99, 100), (99, 100)]
    assert line_sign(days, 0.3)["cross"] is None


def test_missing_line_says_nothing():
    assert line_sign([(10, None)], 0) == {"cross": None, "ago": None, "now": None}


def test_one_word_for_the_signs():
    assert verdict("up", None, "up") == "Bullish"
    assert verdict("down", None, None) == "Bearish"
    assert verdict("up", "down", None) == "Mixed"
    assert verdict(None, None, None) is None


def test_build_mixed_bullish_stock_crossing_down():
    ranges = [(12, 20, "RR"), (11, 20, "RR")]
    trade = [(9, 10), (11, 10), (11, 10), (11, 10)]
    out = build("bull", ranges, trade, [(9, 5)], 0)
    assert out["source"] == "HE" and out["low"]["days"] == 1 and out["high"]["days"] == 0
    assert out["warning"] is True
    assert out["trade"]["cross"] == "down" and out["trend"] == {"cross": None, "ago": None, "now": "above"}
    assert out["verdict"] == "Mixed"


def test_lower_high_is_a_warning_only_on_a_bullish_stock():
    narrowing = [(12, 19, "BB"), (11, 20, "BB")]           # higher low and lower high together
    bull = build("bull", narrowing, [None], [None], 0)
    assert bull["low"]["days"] == 1 and bull["high"]["days"] == 1
    assert bull["verdict"] == "Mixed" and bull["warning"] is True
    falling_top = [(10, 19, "BB"), (11, 20, "BB")]          # lower high only
    assert build("bull", falling_top, [None], [None], 0)["warning"] is True
    bear = build("bear", falling_top, [None], [None], 0)
    assert bear["verdict"] == "Bearish" and bear["warning"] is False


def _lows(*values):
    return [(v, 200, "BB") for v in values]


def test_one_small_dip_does_not_restart_the_count():
    lows = _lows(133.71, 133.17, 133.45, 132.78, 132.67, 132.25, 132.77)        # PEP, newest first
    assert range_run(lows, "bull", 0.51) == 5
    assert range_run(lows, "bull") == 1                                          # no allowance: the dip restarts it


def test_today_must_be_above_every_earlier_day_counted():
    assert range_run(_lows(133.17, 133.45, 132.78, 132.67, 132.25), "bull", 0.51) == 0


def test_a_big_dip_or_two_off_days_end_the_count():
    assert range_run(_lows(15, 13, 14, 12), "bull", 0.5) == 1                    # one dip of 1 is too big
    assert range_run(_lows(15, 13.8, 13.9, 14, 12), "bull", 0.5) == 1            # two off days in a row
