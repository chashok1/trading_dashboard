"""Order of the Actionable grid (web/actionable_layout.js): sells and buys by account, new adds followed by the other
unowned stocks, holds by account. Runs the real JS with node; skipped when node is absent."""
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


def _build(**opts):
    script = f"""
const L = require({json.dumps(str(LAYOUT))});
const o = {json.dumps({"show": {}, "picked": "", "entries": ENTRIES,
                       "unrated": [{"account": "A", "symbol": "FUND", "value": 5}], **opts})};
o.codeOf = r => r.code; o.qualifies = r => r.ok;
const out = L.build({json.dumps(ROWS)}, o).map(s => [s.key, s.groups.map(g =>
  [g.key, g.items.map(i => i.row.tos_symbol).concat(g.unrated.map(u => u.symbol))])]);
console.log(JSON.stringify(out));
"""
    run = subprocess.run(["node", "-e", script], capture_output=True, text=True, check=True)
    return {key: dict(groups) for key, groups in json.loads(run.stdout)}


def test_sections_come_in_order_and_by_account():
    out = _build()
    assert list(out) == ["act", "new", "hold"]
    assert out["act"] == {"act:A": ["SEL", "BUY"], "act:B": ["SEL", "WRN"]}
    assert out["new"] == {"new": ["MORE", "MIN", "/FUT", "NOPE"]}
    assert out["hold"] == {"hold:A": ["HLD", "CSH", "FUND"], "hold:B": ["HLD"]}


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
    assert out["new"] == {"new": ["MORE", "MIN", "/FUT", "NOPE"]}
