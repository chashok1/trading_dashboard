"""
etl/export_trade_mode.py -- the server-side copy of the Actionable screen's Trade buy rule.

Used by the daily brief email (etl/daily_brief.py) and live advice
(etl/derive_live_advice.py). The old Trade Mode email that lived here was
replaced by the daily brief on 2026-11-29.

If you change any of these in web/actionable.js, mirror the change here:
  _isTradeModeQualifyingBuy / _isTradeModeQualifyingBuyLoose /
  _ENTRY_RIPE_TECH / _TECH_GATE_EXEMPT_SRC
"""
from __future__ import annotations

import json
import urllib.request

from config.settings import settings

# Mirrors web/actionable.js's _ENTRY_RIPE_TECH / _TECH_GATE_EXEMPT_SRC / _PVV_BUY_SIDE.
_ENTRY_RIPE_TECH = ("BS", "BM", "BMN")
_TECH_GATE_EXEMPT_SRC = ("RTA",)  # SSSCHG/TOP5 lost this exemption 2026-09-12
_PVV_BUY_SIDE = ("BUY_LRR", "BUY_DIP", "BUY_WATCH")


def _api_base() -> str:
    return f"http://{settings.api_host}:{settings.api_port}"


def _get_json(path: str):
    url = _api_base() + path
    with urllib.request.urlopen(url, timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _is_true(v) -> bool:
    return v is True or v == "true"


def _is_qualifying_buy(row, strict):
    # 2026-10-28, user: Trade rules reset -- mirrors web/actionable.js::_isTradeModeQualifyingBuy(Loose).
    # BM / BMN / BS, feasible, Technical ripe (RTA skips), MACRO not SA/STM unless held; macro instruments and
    # Fixed Income excluded; strict=True also needs a PVV buy for a BMN; strict=False (daily brief new buys) keeps every BMN.
    code = str(row.get("final_code") or "").upper()
    if code not in ("BM", "BMN", "BS"):
        return False
    if _is_true(row.get("is_macro_instrument")) or str(row.get("asset_class") or "").lower() == "fixed income":
        return False
    if not _is_true(row.get("fc_feasible")):
        return False
    src = str(row.get("winning_source") or "").upper()
    tech = str(row.get("rr_action") or "").upper()
    if src not in _TECH_GATE_EXEMPT_SRC and tech not in _ENTRY_RIPE_TECH:
        return False
    mv = str(row.get("macro_value") or "").upper()
    if mv in ("SA", "STM") and not row.get("held_today"):
        return False
    if strict:
        # 2026-08-27, 4th Strict-only tightening pass -- mirrors
        # web/actionable.js's own _isTradeModeQualifyingBuy change (see
        # module docstring). User: "Also remove PVV -> AVOID from strict
        # mode."
        # 2026-11-08 (Spec 12 B4): the PVV AVOID veto is gone, same as web/actionable.js.
        # 2026-10-28, user: every Buy To Min (BMN) moves to Trade2 -- Trade keeps Buy More and Buy Some only.
        # (The "BMN only above the Trade line" test stays removed.) Mirrors web/actionable.js.
        # 2026-10-29, user: except a Buy To Min that PVV or the Tradability icon positively flags as a buy (stays in Trade; PVV AVOID was
        # rejected above). LIVE is not applied here (it needs the intraday live check), so only the screen applies that part.
        if code == "BMN":
            # 2026-11-08 (Spec 12 B1): the Tradability icon leg is gone -- only a PVV buy rescues a Buy To Min here.
            if str(row.get("pvv_decision") or "").upper() not in _PVV_BUY_SIDE:
                return False
    return True
