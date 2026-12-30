"""Buy / sell amounts are judged one account at a time (etl/account_sizing.py)."""
from etl.account_sizing import account_trade, stock_suppression

MIN, MAX, UNIT = 4000, 12000, 4000


def trade(code, consolidated, held):
    return account_trade(code, consolidated, held, MIN, MAX, UNIT)


def test_sell_some_leaves_a_whole_level():
    assert trade("SS", "REDUCE", 7038)[:2] == (0.0, 3038)        # down to the minimum
    assert trade("SS", "REDUCE", 11000)[:2] == (0.0, 3000)       # leaves the middle
    assert trade("SS", "REDUCE", 12600)[:2] == (0.0, 4600)
    assert trade("SS", "REDUCE", 13600)[:2] == (0.0, 5600)
    assert trade("SS", "REDUCE", 30000)[:2] == (0.0, 2000)       # far over the maximum: still about one unit


def test_sell_some_below_minimum_sells_nothing():
    assert trade("SS", "REDUCE", 1078) == (0.0, 0.0, "at or below minimum")
    assert trade("SS", "REDUCE", 0) == (0.0, 0.0, "not held")


def test_sell_all_and_sell_to_minimum():
    assert trade("SA", "REMOVE", 1078)[:2] == (0.0, 1078)
    assert trade("STM", "REDUCE", 11000)[:2] == (0.0, 7000)


def test_buys_follow_the_account_limits():
    assert trade("BS", "INCREASE", 0)[:2] == (4000, 0.0)          # not held in this account: minimum only
    assert trade("BM", "INCREASE", 10000)[:2] == (2000, 0.0)      # never past the maximum
    assert trade("BM", "INCREASE", 13000) == (0.0, 0.0, "at maximum")
    assert trade("BMN", "ADD", 1000)[:2] == (3000, 0.0)           # fill to minimum
    assert trade("BM", "ADD", 3602.25)[:2] == (8397.75, 0.0)      # 2026-12-15: Buy More goes to the maximum for an ADD too (held account)
    assert trade("BM", "ADD", 0)[:2] == (4000, 0.0)               # ...but an account that does not hold it only fills to the minimum


def test_a_buy_call_over_a_winning_hold_is_an_add_when_another_list_says_add():
    from etl.account_sizing import account_trade
    buy = lambda held, adds: account_trade("BM", "HOLD", held, 8000, 24000, 8000, adds)[0]
    assert buy(8300, True) == 15700       # held: Buy More fills to the maximum
    assert buy(8300, False) == 0          # no list says add
    assert buy(0, True) == 0              # not held: unchanged


def test_hold_has_no_amount():
    assert trade("HOLD", "REDUCE", 9000) == (0.0, 0.0, None)


def _accts(*held):
    return [{"held": h, "min": MIN, "max": MAX} for h in held]


def test_suppressed_only_when_every_account_has_nothing_to_do():
    # 13k in one account is under any added-up maximum, but the other account still has room
    assert stock_suppression("INCREASE", True, _accts(13000, 0)) is None
    assert stock_suppression("INCREASE", True, _accts(13000, 12000)).startswith("AT CEILING")
    assert stock_suppression("ADD", True, _accts(5000, 0)) is None
    assert stock_suppression("ADD", True, _accts(5000, 4000)) is None          # room left up to the maximum
    assert stock_suppression("ADD", True, _accts(13000, 12000)).startswith("AT CEILING")
    assert stock_suppression("REDUCE", True, _accts(3000, 3000)).startswith("AT FLOOR")
    assert stock_suppression("REDUCE", True, _accts(3000, 9000)) is None


def test_buy_codes_aim_for_total_positions():
    # MIN 4000, MAX 12000 -> middle 8000
    assert trade("BMN", "INCREASE", 0)[:2] == (4000, 0.0)
    assert trade("BS", "INCREASE", 0)[:2] == (4000, 0.0)          # not held: every buy code stops at the minimum
    assert trade("BM", "INCREASE", 0)[:2] == (4000, 0.0)
    assert trade("BS", "INCREASE", 4000)[:2] == (4000, 0.0)       # top up to the middle
    assert trade("BM", "INCREASE", 4000)[:2] == (8000, 0.0)       # top up to the max
    assert trade("BS", "INCREASE", 9000) == (0.0, 0.0, "no amount")   # already above the middle
    assert trade("BM", "INCREASE", 12000) == (0.0, 0.0, "at maximum")


def test_add_and_increase_buy_the_same_amount():
    for code in ("BMN", "BS", "BM"):
        for held in (0, 1000, 5000, 9000, 12000):
            assert trade(code, "ADD", held)[:2] == trade(code, "INCREASE", held)[:2]
    assert trade("BS", "ADD", 5000)[:2] == (3000, 0.0)


def test_sizing_base_rounds_down_to_100k():
    from decimal import Decimal as D
    from etl.derive_account_size import sizing_base
    assert sizing_base(D("416067")) == sizing_base(D("444568")) == 400000
    assert sizing_base(D("341351")) == 300000
    assert sizing_base(D("400000")) == 400000 and sizing_base(D("399999")) == 300000
    assert sizing_base(D("57000")) == 57000            # below 100k: the value itself


def test_max_is_min_plus_two_steps():
    from decimal import Decimal as D
    from etl.derive_account_size import limits
    assert limits(D("4000"), D("12000"), D("4000")) == (4000, 12000, 4000)
    assert limits(D("1500"), D("4500"), D("1500")) == (1500, 4500, 1500)     # $500 amounts are kept
    assert limits(D("0"), D("444568"), D("0")) == (0, 444000, 0)             # Cash: no steps
    assert limits(D("0"), D("0"), D("556")) == (0, 0, 1000)                  # Other: no steps


def test_max_never_exceeds_the_max_percent():
    from decimal import Decimal as D
    from etl.derive_account_size import limits, sizing_base
    assert limits(D("4000"), D("12000"), D("9000")) == (4000, 12000, 4000)   # a bigger unit cannot push max over
    for value in (900, 3000, 57000, 171000, 444568, 1000000):
        b = sizing_base(D(value))
        for lo, hi, unit in (("0.01", "0.03", "0.01"), ("0.005", "0.015", "0.05"), ("0.04", "0.08", "0.02")):
            mn, mx, _ = limits(b * D(lo), b * D(hi), b * D(unit))
            assert mn <= mx <= D(value) * D(hi)
