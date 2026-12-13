"""Plain-English Technical reason (etl/technical_why.py, TASK_155 rules). Pure, no DB."""
from etl.technical_rules import STEP_SIDE
from etl.technical_why import RULE_HELP, explain_technical, technical_trail


def _plain(t):
    """Text without the {r}/{g}/{/} highlight markers."""
    return t.replace("{r}", "").replace("{g}", "").replace("{/}", "")


def base(**kw):
    d = dict(trend_trade_rule=4, bb_rng_strk_rule=1, bb_desc="Early Buy",
             td_tn_bb_rr_action=-9, step1_id="1a", step3_id=None, rr_zone_score=None,
             lrr_idx=0, last=330.32, high=332.0, low=325.81, lrr=328.0, trr=340.0,
             trade_line=316.51, trend_line=307.0)
    d.update(kw)
    return d


def test_returns_why_and_verdict_on_two_lines():
    why, verdict = explain_technical(base(trend_trade_rule=-2, step1_id="S1-b", td_tn_bb_rr_action=-10)).split("\n")
    assert "below Trade" in _plain(why) and verdict.startswith("Below both lines") and "Sell All" in verdict


def test_no_signal_returns_none():
    assert explain_technical(base(td_tn_bb_rr_action=None)) is None


def test_broken_support_is_named_with_both_prices():
    txt = explain_technical(base(step3_id="3a", rr_zone_score=-9, last=326.0))
    assert "below LRR" in _plain(txt) and "326.00" in txt and "328.00" in txt
    assert "Support broken" in txt and "Sell to Min" in txt


def test_below_flag_support_break_is_sell_all():
    txt = explain_technical(base(trend_trade_rule=2, step1_id="1e", step3_id="3a", rr_zone_score=-10, td_tn_bb_rr_action=-10, last=326.0))
    assert "below Trade or Trend" in txt and "Sell All" in txt


def test_s1a_names_the_lowest_of_the_last_5_trade_lines():
    txt = explain_technical(base(trend_trade_rule=1, step1_id="S1-a", td_tn_bb_rr_action=-10, last=300.0, min_trade5_prev=305.5))
    why, verdict = txt.split("\n")
    assert "lowest of the last 5 Trade lines" in why and "305.50" in why and verdict.startswith("Below the lowest of the last 5 Trade lines")


def test_s1c_names_the_fresh_fall_and_sell_some():
    txt = explain_technical(base(trend_trade_rule=1, step1_id="S1-c", td_tn_bb_rr_action=-8, last=300.0, trade_line=316.51))
    assert "within the last 3 days" in txt and "Sell Some" in txt


def test_step1_sell_decides_and_step3_is_shown_as_not_used():
    d = base(trend_trade_rule=1, step1_id="S1-c", step3_id="3x", rr_zone_score=8, td_tn_bb_rr_action=-8, tech_flag="below")
    verdict = explain_technical(d).split("\n")[1]
    assert "Sell Some" in verdict and "beats" not in verdict
    stages = technical_trail(d)["stages"]
    assert stages[-1]["unused"] and "not used" in stages[-1]["text"]


def test_step1_sell_with_step3_do_nothing_says_so():
    d = base(trend_trade_rule=1, step1_id="S1-a", step3_id="3f", rr_zone_score=None, td_tn_bb_rr_action=-10, tech_flag="below")
    verdict = explain_technical(d).split("\n")[1]
    assert verdict.startswith("Below the lowest of the last 5 Trade lines") and "do nothing" in verdict


def test_3f_is_buy_some_and_3h_stays_buy_min():
    d = base(step3_id="3f", rr_zone_score=9, td_tn_bb_rr_action=9, low=329.0, last=330.0)
    assert "Buy Some" in explain_technical(d)
    d = base(step3_id="3h", rr_zone_score=8, td_tn_bb_rr_action=8, trr=340.0, trr_5d_ago=330.0)
    assert "Buy Min" in explain_technical(d)


def test_3h_why_shows_the_trr_change_over_5_days():
    d = base(step3_id="3h", rr_zone_score=8, td_tn_bb_rr_action=8, trr=340.0, trr_5d_ago=330.0)
    assert "+3.0%" in explain_technical(d)


def test_top_of_range_sell_names_the_days_high_when_price_is_lower():
    d = base(step3_id="3k", rr_zone_score=-8, td_tn_bb_rr_action=-8, last=335.0, high=339.0)
    assert "day's high" in explain_technical(d) and "Sell Some" in explain_technical(d)


def test_rising_dip_is_buy_some_and_broken_support_overrides_it():
    buy = explain_technical(base(trend_trade_rule=0, step1_id="1b", td_tn_bb_rr_action=9))
    assert "rising dip" in buy
    sell = explain_technical(base(trend_trade_rule=0, step1_id="1b", td_tn_bb_rr_action=-9, last=320.0))
    assert "overrides" in sell and "below LRR" in _plain(sell)


def test_rows_saved_without_rule_ids_still_get_a_step1_reason():
    d = base(trend_trade_rule=-2, td_tn_bb_rr_action=-10)
    d.pop("step1_id")
    assert explain_technical(d).split("\n")[1].startswith("Below both lines")


def test_every_rule_the_classifier_can_produce_has_help_text():
    for sid in STEP_SIDE:
        assert sid in RULE_HELP, sid
        assert RULE_HELP[sid]["when"] and RULE_HELP[sid]["above"] and RULE_HELP[sid]["below"], sid


def test_between_lines_step1_shows_atr_distance():
    d = base(trend_trade_rule=2, step1_id="1e", last=28.57, trade_line=26.74, trend_line=35.35, atr14=0.91)
    txt = technical_trail(d)["stages"][0]["text"]
    assert "2.0 ATRs above Trade" in txt and "under 2" in txt


def inverted(**kw):
    d = dict(trend_trade_rule=-1, bb_rng_strk_rule=-4, step1_id="1f", step3_id=None, rr_zone_score=None, td_tn_bb_rr_action=None,
             tech_flag="above", last=30.18, high=30.27, low=29.14, lrr=27.33, trr=31.26, trade_line=28.80, trend_line=29.50, atr14=1.61)
    d.update(kw)
    return base(**d)


def test_inverted_stock_away_from_the_top_holds_with_no_buy_hint():
    d = inverted()
    assert explain_technical(d) is None
    trail = technical_trail(d)
    shown = _plain(" ".join(s["text"] for s in trail["stages"]))
    assert "above both lines" in shown and "Hold" in shown and "Sell All" not in shown and trail["flip"] == []


def test_inverted_stock_near_the_top_says_sell_some_and_never_below_a_line():
    d = inverted(step3_id="3t", rr_zone_score=-8, td_tn_bb_rr_action=-8, last=31.0, high=31.1)
    why, verdict = explain_technical(d).split(chr(10))
    assert "top 10%" in why and verdict.startswith("Near the top, Trade under Trend") and "Sell Some" in verdict
    assert "below Trade or Trend" not in why + verdict
    assert technical_trail(d)["stages"][-1]["flag_text"] == "above both lines, Trade under Trend"


def test_stock_between_inverted_lines_is_still_sell_all():
    d = base(trend_trade_rule=-1, bb_rng_strk_rule=-4, step1_id="S1-b", step3_id="tr", rr_zone_score=-10, td_tn_bb_rr_action=-10,
             tech_flag="below", last=29.00, lrr=27.33, trr=31.26, trade_line=28.80, trend_line=29.50)
    why, verdict = explain_technical(d).split(chr(10))
    assert "under the Trend line" in why and "Sell All" in verdict
    last_stage = technical_trail(d)["stages"][-1]
    assert "below Trade or Trend" in last_stage["text"] and "flag_text" not in last_stage
