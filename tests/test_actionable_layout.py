"""Order of the Actionable grid (web/actionable_layout.js): per account its sells and buys then its holds, then new adds
followed by the other unowned stocks. Runs the real JS with node; skipped when node is absent."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

LAYOUT = Path(__file__).resolve().parent.parent / "web" / "actionable_layout.js"
pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")


def _row(sym, code, accounts=(), **kw):
    base = {"tos_symbol": sym, "code": code, "ok": True,
            "held_by_account": [{"name": a, "qty": 1} for a in accounts]}
    base.update(kw)
    return base


ROWS = [
    _row("HLD", "HOLD", ["B", "A"]),
    _row("BUY", "BS", ["A"]),
    _row("SEL", "SA", ["A", "B"]),
    _row("CSH", "SS", ["A"], is_cash_like=True),
    _row("WRN", "HOLD", ["B"]),
    _row("MIN", "BMN"),
    _row("MORE", "BM"),
    _row("/FUT", "BM"),
    _row("NOPE", "BM", ok=False),
]
ENTRIES = {"WRN": {"text": "TRIM WRN", "lines": [{"account": "B", "side": "sell", "signal": "TRIM"}]}}


def _raw(**opts):
    script = f"""
const L = require({json.dumps(str(LAYOUT))});
const o = {json.dumps({"show": {}, "picked": "", "entries": ENTRIES,
                       "unrated": [{"account": "A", "symbol": "FUND", "value": 5}], **opts})};
o.codeOf = r => r.code; o.qualifies = r => r.ok;
if (o.done) {{ o.doneIn = (r, a) => o.done.includes(a + ":" + r.tos_symbol); o.doneAccounts = r => o.done.filter(d => d.endsWith(":" + r.tos_symbol)).map(d => d.split(":")[0]); }}
if (o.shown) o.inline = a => o.shown.includes(a);
if (o.snz) o.snoozed = (r, a) => o.snz.includes(a + ":" + r.tos_symbol);
if (o.full) o.noRoom = (r, a) => o.full.includes(a + ":" + r.tos_symbol);
const out = L.build({json.dumps(ROWS)}.concat(o.extra || []), o).map(s => [s.key, s.groups.map(g =>
  [g.key, g.items.map(i => i.row.tos_symbol).concat(g.unrated.map(u => u.symbol))])]);
console.log(JSON.stringify(out));
"""
    run = subprocess.run(["node", "-e", script], capture_output=True, text=True, check=True)
    return json.loads(run.stdout)


def _build(**opts):
    out = {}
    for key, groups in _raw(**opts):          # one 'act' and one 'hold' section per account: merge by key
        out.setdefault(key, {}).update(dict(groups))
    return out


def _group_order(**opts):
    return [g[0] for _, groups in _raw(**opts) for g in groups]


def test_sections_come_in_order_and_by_account():
    out = _build()
    assert list(out) == ["act", "hold", "new"]
    assert out["act"] == {"act:A": ["SEL", "BUY"], "act:B": ["SEL", "WRN"]}
    assert out["new"] == {"new": ["MORE", "MIN", "/FUT", "NOPE"]}
    assert out["hold"] == {"hold:A": ["HLD", "CSH", "FUND"], "hold:B": ["HLD"]}


def test_each_account_shows_its_actions_then_its_holds_and_new_adds_come_last():
    assert _group_order() == ["act:A", "hold:A", "act:B", "hold:B", "new"]
    assert _group_order(picked="B") == ["act:B", "hold:B", "new"]


def _only(*ticked):
    return {k: k in ticked for k in ("sell", "buy", "neu", "hold")}


def test_unticked_boxes_hide_their_part():
    assert _build(show=_only("sell", "buy", "neu", "hold")) == _build()
    assert _build(show=_only("sell")) == {"act": {"act:A": ["SEL"], "act:B": ["SEL", "WRN"]}}
    assert _build(show=_only("buy")) == {"act": {"act:A": ["BUY"]}}
    assert _build(show=_only("neu")) == {"new": {"new": ["MORE", "MIN", "/FUT", "NOPE"]}}
    assert _build(show=_only("hold")) == {"hold": {"hold:A": ["HLD", "CSH", "FUND"], "hold:B": ["HLD"]}}
    assert list(_build(show=_only("sell", "hold"))) == ["act", "hold"]
    assert _build(show=_only()) == {}


def test_picked_account_limits_the_account_sections_but_not_new_adds():
    out = _build(picked="B")
    assert list(out["act"]) == ["act:B"]
    assert list(out["hold"]) == ["hold:B"]
    # BUY and CSH are held by A only: for B they are not held, so they are listed with the new adds (the stub qualifies all)
    assert out["new"] == {"new": ["MORE", "BUY", "MIN", "CSH", "/FUT", "NOPE"]}


def test_a_stock_held_only_in_another_account_comes_in_only_as_a_buy():
    out = _build(picked="B", extra=[_row("OTHSELL", "SA", ["A"], ok=False)])
    assert "OTHSELL" not in out["new"]["new"]
    assert "OTHSELL" in _build(extra=[_row("OTHSELL", "SA", ["A"], ok=False)])["act"]["act:A"]


def test_a_stock_held_elsewhere_with_nothing_to_buy_here_is_not_a_new_add():
    other = [_row("OTHBUY", "BS", ["A"])]
    assert "OTHBUY" in _build(picked="B", extra=other)["new"]["new"]
    assert "OTHBUY" not in _build(picked="B", extra=other, full=["B:OTHBUY"])["new"]["new"]


def test_a_snooze_hides_only_that_accounts_line():
    out = _build(snz=["A:SEL"])
    assert out["act"] == {"act:A": ["BUY"], "act:B": ["SEL", "WRN"]}


def test_zero_amount_rows_get_their_own_section_per_account_unless_todays_actions_differs():
    out = _build(full=["A:SEL", "B:WRN"])
    assert out["act"] == {"act:A": ["BUY"], "act:B": ["SEL", "WRN"]}       # WRN has a warning, so it stays
    assert out["zero"] == {"zero:A": ["SEL"]}                             # SEL is full in A only
    assert _group_order(full=["A:SEL"]) == ["act:A", "zero:A", "hold:A", "act:B", "hold:B", "new"]


def test_a_stock_marked_done_for_an_account_goes_to_that_accounts_actioned_section():
    out = _build(full=["A:SEL"], done=["A:BUY"])
    assert out["done"] == {"done:A": ["BUY"]}
    assert out["zero"] == {"zero:A": ["SEL"]}
    assert out["act"] == {"act:B": ["SEL", "WRN"]}            # BUY was A's only open row left in the main list besides none
    assert _group_order(done=["A:BUY"]) == ["act:A", "done:A", "hold:A", "act:B", "hold:B", "new"]


def test_shown_actioned_rows_go_back_to_the_main_list_and_the_actioned_header_stays():
    out = _build(done=["A:BUY"], shown=["A"], full=["A:BUY"])
    assert "BUY" in out["act"]["act:A"]
    assert out["done"] == {"done:A": []}


def test_done_in_one_account_leaves_the_same_stock_open_in_the_other():
    out = _build(done=["A:SEL"])
    assert out["done"] == {"done:A": ["SEL"]}
    assert "SEL" in out["act"]["act:B"]


def test_a_done_new_add_moves_to_the_actioned_section_of_its_account():
    out = _build(done=["B:MORE"])
    assert out["done"] == {"done:B": ["MORE"]}
    assert "MORE" not in out["new"]["new"]


def test_a_planned_buy_of_an_unowned_stock_is_a_buy_once_the_call_is_a_buy_else_it_waits_with_the_holds():
    out = _build(planned={"B": ["MORE", "WAIT"]}, extra=[_row("WAIT", "SA")])
    assert out["act"]["act:B"] == ["SEL", "WRN", "MORE"]        # MORE: the call is a buy, so it is one of B's buys
    assert out["hold"]["hold:B"] == ["HLD", "WAIT"]             # WAIT: not a buy yet, so it waits with B's holds
    assert "MORE" in out["new"]["new"]                          # still a new add as well
