"""Daily brief email: grouping, new-buy selection, Today's-actions warning, morning send window. Pure Python."""
from datetime import date, datetime

import etl.daily_brief as b
import etl.scheduler as sch

D = date(2026, 11, 27)


def _row(sym, code, **kw):
    base = {"tos_symbol": sym, "final_code": code, "final_action": code, "held_today": False, "fc_feasible": True,
            "winning_source": "RTA", "asset_class": "Stocks", "is_macro_instrument": False, "account_sizes": []}
    base.update(kw)
    return base


def _pos(sym, account="A1"):
    return {"account": account, "sym": sym, "qty": 10, "value": 1000.0}


def test_accounts_list_every_holding_sells_first():
    rows = {"AAA": _row("AAA", "HOLD"), "BBB": _row("BBB", "BS"), "CCC": _row("CCC", "SA")}
    positions = [_pos(s) for s in ("AAA", "BBB", "CCC", "FUND")]
    [(account, lines)] = b.account_blocks(positions, rows, {}, D, set())
    assert account == "A1"
    assert [(x["symbol"], x["top"]) for x in lines] == [("CCC", "sell"), ("BBB", "buy"), ("AAA", ""), ("FUND", "")]
    assert "FUND $1K (no call)" in b.holds_text([x for x in lines if not x["top"]])


def test_cash_like_funds_stay_with_the_holds_and_warned_holds_move_up():
    rows = {"CSH": _row("CSH", "SS", is_cash_like=True), "WRN": _row("WRN", "HOLD")}
    today = {"WRN": _entry("sell", "TRIM")}
    [(_, lines)] = b.account_blocks([_pos("CSH"), _pos("WRN")], rows, today, D, set())
    assert [(x["symbol"], x["top"]) for x in lines] == [("WRN", "sell"), ("CSH", "")]


def test_sell_all_without_a_size_says_all_shares():
    line = b.held_line(_pos("CCC"), _row("CCC", "SA"), None, D, set())
    assert line["act"] == "All 10 sh"


def test_new_buys_order_buy_more_before_buy_to_min_and_skip_futures_held_and_macro_sells():
    rows = [_row("MORE", "BM"), _row("MIN", "BMN"), _row("/NG", "BMN"), _row("MINE", "BMN", held_today=True),
            _row("MAC", "BMN", macro_value="SA"), _row("SELL", "SA"),
            _row("BOND", "BM", real_asset_class="Domestic Fixed Income")]
    assert [x["symbol"] for x in b.new_buys(rows, D, set())] == ["MORE", "MIN"]


def _entry(side, signal):
    return {"text": "SELL ALL X", "label": "Today's actions",
            "lines": [{"account": "A1", "side": side, "signal": signal}]}


def test_warning_only_when_todays_actions_differs_from_final_call():
    assert "SELL ALL X" in b.disagreement(_entry("sell", "SELL_ALL"), "A1", "BS")
    assert b.disagreement(_entry("sell", "SELL_ALL"), "A1", "SA") == ""
    assert b.disagreement(_entry("sell", "TRIM"), "A1", "SS") == ""
    assert b.disagreement(_entry("sell", "TRIM"), "A1", "HOLD") != ""
    assert b.disagreement(_entry("sell", "SELL_ALL"), "A2", "BS") == ""


def _morning(monkeypatch, tmp_path, now, sent=True):
    calls = []
    monkeypatch.setattr(sch, "_yahoo_fetch_et_now", lambda: now)
    monkeypatch.setattr(sch, "is_trading_day", lambda d: d.weekday() < 5)
    monkeypatch.setattr(sch, "_get_morning_brief_time", lambda: (8, 30))
    monkeypatch.setattr(b, "run", lambda mode: calls.append(mode) or sent)
    sch.maybe_send_morning_brief(tmp_path / "state.txt")
    sch.maybe_send_morning_brief(tmp_path / "state.txt")
    return calls


def test_morning_brief_sends_once_inside_its_window(monkeypatch, tmp_path):
    assert _morning(monkeypatch, tmp_path, datetime(2026, 11, 30, 8, 31)) == ["morning"]


def test_morning_brief_retries_a_failed_send(monkeypatch, tmp_path):
    assert _morning(monkeypatch, tmp_path, datetime(2026, 11, 30, 8, 31), sent=False) == ["morning", "morning"]


def test_morning_brief_silent_outside_window_and_on_closed_days(monkeypatch, tmp_path):
    for now in (datetime(2026, 11, 30, 8, 29), datetime(2026, 11, 30, 9, 30), datetime(2026, 11, 29, 8, 45)):
        assert _morning(monkeypatch, tmp_path, now) == []


def test_a_stock_marked_done_for_an_account_is_listed_last_under_nothing_to_do_for_that_account_only():
    done = {"last_user_action": "DONE", "done_today": True, "done_accounts": ["A1"]}
    rows = {"DDD": _row("DDD", "SA", **done), "EEE": _row("EEE", "SA")}
    blocks = dict(b.account_blocks([_pos("DDD"), _pos("EEE"), _pos("DDD", "A2")], rows, {}, D, set()))
    assert [(x["symbol"], x["top"], x["action"]) for x in blocks["A1"]] == [("EEE", "sell", b.action_label(rows["EEE"])), ("DDD", "zero", "Done")]
    assert [(x["symbol"], x["top"]) for x in blocks["A2"]] == [("DDD", "sell")]       # not done for A2
