"""Market windows: date rules and level rules (pure, no DB). The December 2026 table is the spec's own worked example,
with the user's 2026-12-05 decision that weak days last the whole week after expiry week."""
from datetime import date, datetime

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
    assert evaluate(["WINDOW_OF_WEAKNESS"], "negative", False, throttle=-1.0)["level"] == "CAREFUL"   # shallow: no hold
    assert evaluate(["WINDOW_OF_WEAKNESS"], "negative", True, throttle=-1.0)["level"] == "CAREFUL"    # shallow gamma, still no hold
    assert evaluate(["TRIPLE_WITCHING", "MONTHLY_EXPIRY"], "negative", True)["level"] == "CAREFUL"


def test_lean_and_warnings():
    assert evaluate(["SANTA_RALLY"], "positive", False)["lean"] == "Slightly up"
    r = evaluate(["SANTA_RALLY"], "negative", False)
    assert r["lean"] == "None" and r["warnings"]


def test_parse_dates():
    got, bad = parse_dates("2028-01-26\n3/15/2028\nApr 26, 2028\nnot a date")
    assert got == [date(2028, 1, 26), date(2028, 3, 15), date(2028, 4, 26)] and bad == ["not a date"]


def test_vol_fund_state_uses_the_higher_figure():
    from etl.market_window import vol_fund_state
    assert vol_fund_state(28.0, 20.0, 33.0, 20.0)[0] == "buying"
    assert vol_fund_state(15.0, 20.0, 25.0, 20.0)[0] == "buying"     # 25 -> 20
    assert vol_fund_state(10.0, 20.0, 15.0, 20.0)[0] == "flat"
    assert vol_fund_state(24.0, 20.0, 22.0, 20.0)[0] == "selling"


def test_cross_date_when_old_big_days_drop_out():
    from datetime import date
    from etl.market_window import cross_date
    rets = [0.005, -0.005] * 21 + [0.04, -0.04] * 3 + [0.005, -0.005] * 8
    weekday = lambda d: d.weekday() < 5
    assert cross_date(rets, date(2026, 12, 7), weekday, 0.005) is not None
    assert cross_date(rets, date(2026, 12, 7), weekday, 0.05) is None


def test_vix_line_text_buckets_and_jumps():
    from datetime import date, timedelta
    from etl.market_window import vix_line_text
    series = lambda v: [(date(2026, 11, 20) + timedelta(days=i), x) for i, x in enumerate(v)]
    t = vix_line_text(series([30.5, 28, 25, 22, 20, 18.4]), 19, 30)
    assert "Fell from Chop into Investable on the last close: calmer, no extra push" in t
    t = vix_line_text(series([40, 38, 36, 33, 31, 27]), 19, 30)
    assert "Fell from F bucket into Chop on the last close: historically a push up" in t
    t = vix_line_text(series([22, 20, 18.4, 18.5, 18.4, 21.7]), 19, 30)
    assert "Chop (19 to 30)" in t and "Jumped from Investable" in t
    t = vix_line_text(series([40, 38, 36, 35, 33, 31]), 19, 30)
    assert "F bucket" in t and "Heading toward 30" in t and "Jumped" not in t


def test_vix_bucket_points():
    from etl.market_window import evaluate
    assert evaluate([], "negative", True, "chop")["score"] == 40     # jumpy takes no points (2026-12-25)
    assert evaluate([], "positive", False, "chop")["level"] == "NORMAL"
    assert evaluate([], "positive", False, "elevated")["level"] == "CAREFUL"
    assert evaluate([], "positive", False, "investable")["score"] == 0
    assert evaluate(["EVENT_EVE"], "negative", True, "elevated")["level"] == "VERY"


def test_reading_waiting_and_vix_today():
    from etl.market_window import reading, vix_move, waiting_note
    assert reading("negative", "Bearish") == "Fast drops, the most dangerous mix"
    assert "No clear mix" in reading("neutral", "Bullish") and "Unknown" in reading("negative", None)
    mon, fri = date(2026, 12, 7), date(2026, 12, 4)
    assert waiting_note(mon, fri, mon).startswith("Waiting for the Mon Dec 07")
    assert waiting_note(mon, fri, date(2026, 12, 5)) is None          # weekend: no report is due
    assert waiting_note(mon, mon, mon) is None and waiting_note(fri, None, mon) is None
    assert waiting_note(mon, fri, mon, datetime(2026, 12, 7, 0, 15)) is None        # quiet until 5 AM ET
    assert waiting_note(mon, fri, mon, datetime(2026, 12, 7, 5, 0))
    fast, t = vix_move(28.0, 31.0, 19, 30, 7)
    assert fast and "historically a push up" in t
    fast, t = vix_move(18.9, 19.2, 19, 30, 7)
    assert not fast and "into Investable: calmer" in t
    assert vix_move(20.0, 22.0, 19, 30, 7)[0] and not vix_move(21.5, 22.0, 19, 30, 7)[0]
    assert "Jumped above 19" in vix_move(20.0, 18.5, 19, 30, 7)[1]


def test_gamma_flow_danger_holds_dial_at_defensive():
    from etl.derive_risk_dial import _g_gamma_flow_danger, compute_budget
    mon = date(2026, 12, 7)
    view = lambda g, f: {"window_view": {"date": mon, "inputs": {"gamma": g, "flow": f, "report_date": mon}}}
    assert _g_gamma_flow_danger(view("negative", "Bearish"))[0] is True
    assert _g_gamma_flow_danger(view("negative", "Bullish"))[0] is False
    assert _g_gamma_flow_danger(view(None, None))[0] is None
    out = compute_budget([{"key": "x", "fired": False, "weight": 10},
                          {"key": "gamma_flow_danger", "fired": True, "weight": 0}])
    assert out["risk_label"] == "DEFENSIVE" and out["risk_budget"] == 54


def test_morning_record_only_before_the_close_of_a_trading_day():
    from datetime import datetime
    from zoneinfo import ZoneInfo
    from etl.window_morning import capture_due
    et = ZoneInfo("America/New_York")
    assert capture_due(datetime(2026, 12, 7, 8, 30, tzinfo=et))
    assert not capture_due(datetime(2026, 12, 7, 16, 5, tzinfo=et))      # after the close: hindsight
    assert not capture_due(datetime(2026, 12, 5, 9, 0, tzinfo=et))       # Saturday
