"""Small suggested trades are hidden: 5% of the stock's Max, $500 without a Max, never a full exit (no DB)."""
from api.routers.dash import drop_small_trades, take_off_done
from etl.plan_check import done_pending


def _a(buy=0.0, sell=0.0, mx=16000.0, held=5000.0):
    a = {"buy": buy, "sell": sell, "max": mx, "held": held, "note": None}
    drop_small_trades(a)
    return a


def test_five_percent_of_max():
    assert _a(buy=800)["buy"] == 0 and _a(buy=801)["buy"] == 801
    assert _a(sell=800)["sell"] == 0 and _a(sell=900)["sell"] == 900


def test_no_max_uses_500():
    assert _a(buy=500, mx=0)["buy"] == 0 and _a(buy=501, mx=0)["buy"] == 501


def test_hidden_amount_is_kept():
    a = _a(buy=300)
    assert a["note"] == "small amount" and a["small"] == 300 and a["small_side"] == "buy"


def test_full_exit_is_kept():
    assert _a(sell=300, held=300)["sell"] == 300


def _d(done, side="BUY", buy=4255.0, held=11745.0):
    a = {"buy": buy, "sell": 0.0, "max": 16000.0, "held": held, "note": None}
    take_off_done(a, {side: done})
    return a


def test_done_comes_off_the_suggestion():
    assert _d(4255)["buy"] == 0 and _d(4255)["note"] == "at maximum"
    assert _d(2000)["buy"] == 2255
    assert _d(1000, buy=1200, held=5000)["note"] == "done today"
    assert _d(4255, side="SELL")["buy"] == 4255


def test_sale_done_clears_over_max():
    a = {"buy": 0.0, "sell": 2594.0, "max": 12000.0, "held": 14594.0, "over": True, "note": None}
    take_off_done(a, {"BUY": 2000.0, "SELL": 16481.0})
    assert not a["over"] and a["sell"] == 0


def test_done_counts_shares_not_dollars():
    row = {"sym": "RKT", "side": "SELL", "amount": 7262.0, "qty_at_done": 515, "shares": 515, "price": 14.10}
    held = {"RKT": {"qty": 515, "price": 14.21}}
    assert round(done_pending([row], held)["RKT"]["SELL"], 2) == round(515 * 14.21, 2)
    assert done_pending([dict(row, shares=0, price=0)], held)["RKT"]["SELL"] == 7262
