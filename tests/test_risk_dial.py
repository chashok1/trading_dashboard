"""
tests/test_risk_dial.py -- TASK_133 Phase 8.2.

Pure-Python, no DB. Covers etl/derive_risk_dial.py::compute_budget /
_risk_label: weight arithmetic, None gauges excluded from both numerator and
denominator, and every budget->label boundary (29/30, 54/55, 79/80).
"""
from etl.derive_risk_dial import _g_futures_down, compute_budget, _risk_label, _g_oil_shock, _g_credit_stress


def _g(key, fired, weight):
    return {"key": key, "label": key, "fired": fired, "weight": weight, "value": None, "detail": None}


def test_weight_arithmetic_basic():
    gauges = [_g("a", True, 3), _g("b", False, 1), _g("c", True, 2)]
    summary = compute_budget(gauges)
    # evaluable = 6, fired = 5 -> budget = round(100*(1-5/6)) = 17
    assert summary["evaluable_weight"] == 6
    assert summary["fired_weight"] == 5
    assert summary["risk_budget"] == round(100 * (1 - 5 / 6))


def test_none_gauges_excluded_from_numerator_and_denominator():
    """A gauge that can't be evaluated (fired=None, e.g. missing data) must
    not count toward evaluable_weight OR fired_weight (spec 3.5)."""
    gauges = [_g("a", True, 3), _g("b", None, 100), _g("c", False, 2)]
    summary = compute_budget(gauges)
    assert summary["evaluable_weight"] == 5   # the weight=100 None gauge excluded
    assert summary["fired_weight"] == 3
    assert summary["risk_budget"] == round(100 * (1 - 3 / 5))


def test_all_gauges_none_yields_none_budget():
    gauges = [_g("a", None, 3), _g("b", None, 2)]
    summary = compute_budget(gauges)
    assert summary["evaluable_weight"] == 0
    assert summary["risk_budget"] is None
    assert summary["risk_label"] is None


def test_no_gauges_fired_yields_full_budget():
    gauges = [_g("a", False, 3), _g("b", False, 2)]
    summary = compute_budget(gauges)
    assert summary["risk_budget"] == 100
    assert summary["risk_label"] == "CLEAR"


def test_risk_label_boundaries():
    assert _risk_label(80) == "CLEAR"
    assert _risk_label(79) == "CAUTION"
    assert _risk_label(55) == "CAUTION"
    assert _risk_label(54) == "DEFENSIVE"
    assert _risk_label(30) == "DEFENSIVE"
    assert _risk_label(29) == "NOT INVESTABLE"
    assert _risk_label(0) == "NOT INVESTABLE"
    assert _risk_label(None) is None


# ---------------------------------------------------------------------------
# TASK_134 B.1 -- multi-leg gauge detail must lead with the leg that fired.
# ---------------------------------------------------------------------------

def test_oil_shock_fires_on_ovx_leg_only_does_not_mention_wti():
    """WTI at 39% of range is mid-range and does not fire; OVX at 63 (above
    the 50 threshold) does. The bug reported "WTI 39% of range; OVX 63" --
    leading with the leg that never fired. Fixed detail must mention only
    OVX."""
    ctx = {
        "rr": {"/CL": {"lrr": 100.0, "trr": 200.0, "outlook": None}},
        "quote": {"/CL": 139.0, "OVX:CGI": 63.0},
        "vol": {"OVX:CGI": {"low": 20.0, "high": 50.0}},
    }
    fired, value, detail = _g_oil_shock(ctx)
    assert fired is True
    assert "OVX" in detail
    assert "WTI" not in detail


def test_oil_at_range_edge_alone_does_not_fire():
    ctx = {
        "rr": {"/CL": {"lrr": 100.0, "trr": 200.0, "outlook": None}},
        "quote": {"/CL": 191.0, "OVX:CGI": 30.0},
        "vol": {"OVX:CGI": {"low": 20.0, "high": 50.0}},
    }
    assert _g_oil_shock(ctx)[0] is False


def test_credit_stress_ignores_hyg_range():
    ctx = {
        "rr": {"HYG": {"lrr": 100.0, "trr": 200.0, "outlook": None}},
        "quote": {"HYG": 110.0},
        "vol": {},
        "hy_oas": None,
    }
    assert _g_credit_stress(ctx)[0] is None


def test_gamma_points_follow_the_throttle():
    from etl.derive_risk_dial import _gamma_share
    assert [_gamma_share({"gamma_throttle": v}) for v in (-20.0, -10.0, -3.0)] == [1.0, 0.5, 0.0]
    assert _gamma_share({"gamma_throttle": -1.0, "spx_flip": {"side": "below"}}) == 0.5
    bear = [_gamma_share({"gamma_throttle": v, "flow_light": "Bearish"}) for v in (-20.0, -10.0, -3.0)]
    assert bear == [1.5, 1.0, 0.0]


def test_weak_week_points_follow_the_flows():
    from datetime import date
    from etl.derive_risk_dial import _g_weak_week_gamma, _weak_week_share
    assert [3 * _weak_week_share({"flow_light": f}) for f in ("Bearish", "Neutral", None, "Bullish")] == [3, 2, 2, 1]
    view = {"date": date(2027, 1, 19), "tags": ["WINDOW_OF_WEAKNESS"]}
    assert _g_weak_week_gamma({"window_view": view, "gamma_throttle": -10.0})[0] is True
    assert _g_weak_week_gamma({"window_view": view, "gamma_throttle": -3.0})[0] is False
    assert _g_weak_week_gamma({"window_view": {**view, "tags": []}, "gamma_throttle": -10.0})[0] is False


# ---- hedge-cycle gauges (2026-11-05) ----
from etl.derive_risk_dial import _g_event_hedging, _g_hedge_removal_rally, _g_rally_fuel_spent

_TH = {"rd_hedge_event_days": 5.0, "rd_hedge_9d_rise_pct": 40.0, "rd_hedge_event_rise_pct": 10.0, "rd_hedge_vix_drop_pct": 15.0, "rd_hedge_fuel_days": 5.0}


def _hctx(hist, **kw):
    c = {"hedge_th": _TH, "hedge_hist": hist, "vix9d_hist": [], "quote": {}, "event_next": None, "event_always": ["Fed Meeting"]}
    c.update(kw)
    return c


def test_removal_rally_fires_on_vix_drop_with_spx_up():
    f, _, _ = _g_hedge_removal_rally(_hctx([{"vix": 16.7, "spx": 7689}, {"vix": 20.8, "spx": 7569}]))
    assert f is True


def test_removal_rally_not_when_spx_down_or_vix_drop_small():
    assert _g_hedge_removal_rally(_hctx([{"vix": 16.0, "spx": 7500}, {"vix": 20.0, "spx": 7569}]))[0] is False
    assert _g_hedge_removal_rally(_hctx([{"vix": 19.0, "spx": 7700}, {"vix": 20.0, "spx": 7569}]))[0] is False


def test_removal_rally_unavailable_without_history():
    assert _g_hedge_removal_rally(_hctx([]))[0] is None


def test_event_hedging_fires_on_9d_rise_without_event():
    c = _hctx([], vix9d_hist=[22.0, 20, 18, 17, 16, 15.6], vix9d_day_vix=24.0)
    assert _g_event_hedging(c)[0] is True


def test_event_hedging_fires_on_event_and_inverted_curve():
    c = _hctx([], vix9d_hist=[22.0, 21, 20, 20, 20, 19.0], vix9d_day_vix=18.0, event_next=("Fed Meeting", "2026-11-08"))
    assert _g_event_hedging(c)[0] is True


def test_event_hedging_non_fed_event_and_inverted_but_no_rise_does_not_fire():
    c = _hctx([], vix9d_hist=[20.0, 20, 20, 20, 20, 20.0], vix9d_day_vix=18.0, event_next=("NFP", "2026-11-08"))
    assert _g_event_hedging(c)[0] is False


def test_event_hedging_fed_fires_without_rise_when_inverted():
    c = _hctx([], vix9d_hist=[20.0, 20, 20, 20, 20, 20.0], vix9d_day_vix=18.0, event_next=("Fed Meeting", "2026-11-08"))
    assert _g_event_hedging(c)[0] is True


def test_event_hedging_quiet():
    c = _hctx([], vix9d_hist=[15.0, 15, 15, 15, 15, 15.0], vix9d_day_vix=17.0)
    assert _g_event_hedging(c)[0] is False


def test_fuel_spent_after_rally_when_vix_flat_and_no_new_high():
    # newest first: today VIX up, SPX below the rally-day close; rally was 2 sessions ago
    h = [{"vix": 17.5, "spx": 7600}, {"vix": 17.0, "spx": 7650}, {"vix": 16.7, "spx": 7689}, {"vix": 20.8, "spx": 7569}]
    assert _g_rally_fuel_spent(_hctx(h))[0] is True


def test_fuel_not_spent_when_spx_makes_new_high():
    h = [{"vix": 16.0, "spx": 7720}, {"vix": 17.0, "spx": 7650}, {"vix": 16.7, "spx": 7689}, {"vix": 20.8, "spx": 7569}]
    assert _g_rally_fuel_spent(_hctx(h))[0] is False


def test_fuel_false_with_no_recent_rally():
    h = [{"vix": 17.0, "spx": 7600}, {"vix": 17.0, "spx": 7610}, {"vix": 17.0, "spx": 7620}]
    assert _g_rally_fuel_spent(_hctx(h))[0] is False


def test_event_hedging_cpi_and_nfp_fire_without_rise_when_inverted():
    for cat in ("CPI MoM", "NFP"):
        c = _hctx([], vix9d_hist=[20.0, 20, 20, 20, 20, 20.0], vix9d_day_vix=18.0, event_next=(cat, "2026-11-08"),
                  event_always=["Fed Meeting", "CPI MoM", "NFP"])
        assert _g_event_hedging(c)[0] is True


def test_event_hedging_pce_needs_rise_unless_listed():
    c = _hctx([], vix9d_hist=[20.0, 20, 20, 20, 20, 20.0], vix9d_day_vix=18.0, event_next=("PCE", "2026-11-08"),
              event_always=["Fed Meeting", "CPI MoM", "NFP"])
    assert _g_event_hedging(c)[0] is False
    c["event_always"] = ["PCE"]
    assert _g_event_hedging(c)[0] is True


def test_event_hedging_compares_same_day_closes():
    # today's VIX (18) is below the 9-day reading, but the same-day VIX (21) is above it -> not inverted
    c = _hctx([], vix9d_hist=[20.0, 20, 20, 20, 20, 20.0], quote={"VIX": 18.0}, vix9d_day_vix=21.0,
              event_next=("Fed Meeting", "2026-11-08"))
    assert _g_event_hedging(c)[0] is False


# --- 2026-11-30: short-dated volatility spike (first reading above the level) ------------------------------------------
def _sctx(now, before, vix_before, **kw):
    from datetime import date
    c = {"vix9d_hist": [now, before], "spike_level": 20.0, "vix9d_date": date(2026, 11, 16),
         "vix9d_prev_date": date(2026, 11, 13), "vix9d_prev_vix": vix_before, "vix9d_oldest_ok": date(2026, 11, 13),
         "vol": {"VIX": {"low": 19.0, "high": 30.0}}}
    c.update(kw)
    return c


def test_spike_message_follows_vix_the_day_before():
    from etl.derive_risk_dial import _g_short_vol_spike
    for vix, words in ((17.0, "fade it, buy stocks"), (24.0, "in chop: don't buy"), (33.0, "too high: don't buy")):
        fired, _, detail = _g_short_vol_spike(_sctx(23.0, 18.0, vix))
        assert fired is True and words in detail


def test_spike_only_on_the_first_day_above_the_level():
    from etl.derive_risk_dial import _g_short_vol_spike
    assert _g_short_vol_spike(_sctx(26.0, 23.0, 24.0))[0] is False
    assert _g_short_vol_spike(_sctx(20.0, 18.0, 17.0))[0] is False
    assert _g_short_vol_spike(_sctx(21.0, 20.0, 17.0))[0] is True


def test_spike_unavailable_when_stale_or_vix_missing():
    from datetime import date
    from etl.derive_risk_dial import _g_short_vol_spike
    assert _g_short_vol_spike(_sctx(23.0, 18.0, 17.0, vix9d_oldest_ok=date(2026, 11, 17)))[0] is None
    assert _g_short_vol_spike(_sctx(23.0, 18.0, None))[0] is None


# --- 2026-11-09: "Markets at records" (pure, no DB) -------------------------------------------------------------------
def _rec(key, price, high, near=2.0, use_low=False, low=None):
    return {"key": key, "label": key.upper(), "price": price, "high": high, "high_date": "2026-10-06",
            "low": low, "low_date": "2020-01-01", "near_pct": near, "use_low": use_low}


def test_markets_at_records_fires_only_within_distance():
    from etl.derive_risk_dial import _g_markets_at_records
    far = _g_markets_at_records({"records": [_rec("spx", 95.0, 100.0)]})
    near = _g_markets_at_records({"records": [_rec("spx", 99.0, 100.0)]})
    past = _g_markets_at_records({"records": [_rec("spx", 101.0, 100.0)]})
    assert far[0] is False and near[0] is True and past[0] is True


def test_markets_at_records_low_side_only_when_enabled_and_no_data_is_none():
    from etl.derive_risk_dial import _g_markets_at_records
    off = _g_markets_at_records({"records": [_rec("vix", 9.2, 80.0, near=10, use_low=False, low=9.0)]})
    on = _g_markets_at_records({"records": [_rec("vix", 9.2, 80.0, near=10, use_low=True, low=9.0)]})
    assert off[0] is False and on[0] is True
    assert _g_markets_at_records({"records": []})[0] is None


# ---- calendar gauges (2026-11-21): options expiration + chosen economic events, informational ----
from datetime import date as _d
from etl.derive_risk_dial import _g_opex_monthly, _g_opex_quarterly, _g_econ_events

_CT = {"rd_opex_monthly_days": 3.0, "rd_opex_qtly_days": 5.0, "rd_events_days": 5.0}


def _cctx(events, start=_d(2026, 12, 14), selected=("CPI MoM", "NFP")):
    return {"cal_start": start, "cal_events": events, "cal_th": _CT, "cal_selected": list(selected)}


def test_opex_monthly_fires_within_3_days_only():
    ev = [("Monthly Exp", _d(2026, 11, 20))]
    assert _g_opex_monthly(_cctx(ev, start=_d(2026, 11, 17)))[0] is True
    assert _g_opex_monthly(_cctx(ev, start=_d(2026, 11, 16)))[0] is False


def test_opex_monthly_ignores_quarter_months_and_quarterly_uses_5_days():
    ev = [("Monthly Exp", _d(2026, 12, 18))]
    assert _g_opex_monthly(_cctx(ev))[0] is False
    assert _g_opex_quarterly(_cctx(ev))[0] is True                      # 4 days away
    assert _g_opex_quarterly(_cctx(ev, start=_d(2026, 12, 12)))[0] is False  # 6 days away


def test_opex_gauges_unavailable_without_calendar():
    assert _g_opex_monthly({"cal_start": None, "cal_th": _CT})[0] is None


def test_econ_events_lists_only_chosen_types_in_window():
    ev = [("CPI MoM", _d(2026, 12, 15)), ("PPI", _d(2026, 12, 16)), ("Monthly Exp", _d(2026, 12, 18)), ("NFP", _d(2026, 12, 30))]
    f, _, detail = _g_econ_events(_cctx(ev))
    assert f is True and "CPI MoM" in detail and "PPI" not in detail and "NFP" not in detail and "Monthly" not in detail
    assert _g_econ_events(_cctx([("PPI", _d(2026, 12, 16))]))[0] is False


# ---- Quad transition gauge (2026-11-21) ----
from etl.derive_risk_dial import _g_quad_transition


def test_quad_transition_fires_on_confirmed_transition_label():
    f, v, d = _g_quad_transition({"quad_check_hist": [{"ref_quad": 2, "risk": 100, "label_shown": "TRANSITION"}]})
    assert f is True and v == 100.0 and "Quad 2" in d


def test_quad_transition_quiet_when_watch_or_unconfirmed():
    assert _g_quad_transition({"quad_check_hist": [{"ref_quad": 2, "risk": 72, "label_shown": "WATCH"}]})[0] is False


def test_quad_transition_unavailable_without_check():
    assert _g_quad_transition({"quad_check_hist": []})[0] is None


# ---- month-end window gauge (2026-12-01), informational ----
from etl.derive_risk_dial import _g_month_end_window


def _mctx(start, holidays=(_d(2026, 12, 25),)):
    return {"cal_start": start, "cal_th": {"rd_month_end_days": 4.0}, "holidays": set(holidays)}


def test_month_end_window_covers_last_4_trading_days():
    assert _g_month_end_window(_mctx(_d(2026, 12, 24)))[0] is False
    assert _g_month_end_window(_mctx(_d(2026, 12, 28)))[:2] == (True, 4.0)
    assert _g_month_end_window(_mctx(_d(2026, 12, 31)))[:2] == (True, 1.0)
    assert _g_month_end_window(_mctx(_d(2026, 12, 1)))[0] is False


def test_month_end_window_quarter_line_only_in_quarter_months():
    assert "Quarter-end" in _g_month_end_window(_mctx(_d(2026, 12, 30)))[2]
    assert "Quarter-end" not in _g_month_end_window(_mctx(_d(2026, 11, 30)))[2]


def test_month_end_window_weekend_uses_next_trading_day():
    assert _g_month_end_window(_mctx(_d(2026, 11, 28)))[0] is True     # Saturday before Mon 11/30
    assert _g_month_end_window(_mctx(_d(2026, 10, 31)))[0] is False    # Saturday, next session is November


def test_month_end_window_unavailable_without_calendar():
    assert _g_month_end_window({"cal_start": None})[0] is None


# --- vol_funds_buying: the higher of 1M/3M realized vol is falling (informational) ---
def test_vol_funds_buying_fires_while_1m_falls_toward_3m():
    from etl.derive_risk_dial import _g_vol_funds_buying
    h = [(28.0, 20.0)] + [(31.0, 20.0)] * 4 + [(33.0, 20.0)]     # newest first
    fired, _, detail = _g_vol_funds_buying({"rv_hist": h, "rv_tomorrow": {"cross": False, "max_move": None}})
    assert fired is True and "will not drop below 3M" in detail


def test_vol_funds_buying_quiet_when_flat_or_rising():
    from etl.derive_risk_dial import _g_vol_funds_buying
    assert _g_vol_funds_buying({"rv_hist": [(10.0, 20.0)] * 6})[0] is False      # 3M sets size and is flat
    assert _g_vol_funds_buying({"rv_hist": [(30.0, 20.0)] + [(25.0, 20.0)] * 5})[0] is False
    assert _g_vol_funds_buying({"rv_hist": [(30.0, 20.0)]})[0] is None


def test_cross_tomorrow_flat_and_calm_history():
    from etl.derive_market_stat import cross_tomorrow
    big = [0.04, -0.04] * 5 + [0.001] * 60              # old big days still in 1M window? gap decides
    t = cross_tomorrow(big)
    assert t is not None and set(t) >= {"gap", "cross", "already", "max_move"}
    assert cross_tomorrow([0.001] * 10) is None          # too little history


def test_below_20_day_average_holds_dial_at_caution():
    summary = compute_budget([{"key": "x", "fired": False, "weight": 10},
                              {"key": "spx_below_20d", "fired": True, "weight": 0}])
    assert summary["risk_budget"] == 79 and summary["risk_label"] == "CAUTION"


def test_caution_hold_never_raises_a_weaker_dial():
    summary = compute_budget([{"key": "x", "fired": True, "weight": 5}, {"key": "y", "fired": False, "weight": 5},
                              {"key": "spx_below_20d", "fired": True, "weight": 0}])
    assert summary["risk_budget"] == 50 and summary["risk_label"] == "DEFENSIVE"


def test_futures_down_holds_only_on_a_current_price():
    ctx = {"futures": {"items": [("S&P", -0.4), ("Nasdaq", -1.2)], "fresh": True, "down_pct": 1.0}}
    assert _g_futures_down(ctx)[0] is True
    assert _g_futures_down({"futures": dict(ctx["futures"], kind="Market")})[2].startswith("market ")
    assert _g_futures_down({"futures": dict(ctx["futures"], fresh=False)})[0] is None
    assert compute_budget([{"key": "futures_down", "fired": True, "weight": 0},
                           {"key": "x", "fired": False, "weight": 4}])["risk_label"] == "CAUTION"
