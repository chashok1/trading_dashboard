"""Small suggested trades are hidden: 5% of the stock's Max, $500 without a Max, never a full exit (no DB)."""
from api.routers.dash import drop_small_trades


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
