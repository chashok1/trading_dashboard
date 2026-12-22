"""Portfolio Builder API. Thin layer over etl/builder_*.py.

The Builder never trades and never changes the Actionable Final Call. Every endpoint tolerates empty or
missing builder tables and says so under `problems` instead of failing.
"""
from __future__ import annotations

import logging
from typing import Optional

from fastapi import APIRouter, Body, HTTPException, Query
from sqlalchemy import text

from api._helpers import _resolve_date, expected_market_close_date
from etl import builder_data as bd
from etl.builder_engine import build_positions
from etl.db import session_scope
from etl.derive_model_portfolio import (
    BUCKETS, FLAVOURS, PB_PARAMS, STANDARD_FUND,
)

router = APIRouter()
log = logging.getLogger("api.builder")


def _stale(d) -> bool:
    try:
        return d < expected_market_close_date()
    except Exception:
        return False


@router.get("/api/builder/accounts")
def get_accounts(date: Optional[str] = Query(None)):
    d = _resolve_date(date)
    with session_scope() as s:
        out = bd.list_accounts(s, d)
    out["as_of"] = d.isoformat()
    out["data_stale"] = _stale(d)
    return out


@router.get("/api/builder/presets")
def get_presets():
    with session_scope() as s:
        problems: list = []
        pr = bd.presets(s, problems)
    return {"presets": pr, "problems": problems, "buckets": BUCKETS, "standard_funds": STANDARD_FUND,
            "horizons": list(PB_PARAMS["horizon_months"]), "flavours": {k: v for k, v in FLAVOURS.items()}}


# 2026-11-17, user: the outlook (drv_rr.outlook: Hedgeye risk range, else the Bollinger-band fill) of each sector's ETF and of a
# proxy for each asset class, for the coloured left edge on the Builder grids. Display only. Style / Quad / Risk rows have no proxy.
_SECTOR_ETF = {"Communication Services": "XLC", "Consumer Discretionary": "XLY", "Consumer Staples": "XLP", "Energy": "XLE",
               "Financials": "XLF", "Health Care": "XLV", "Industrials": "XLI", "Information Technology": "XLK",
               "Materials": "XLB", "Real Estate": "XLRE", "Utilities": "XLU"}
_ASSET_PROXY = {"Equities": "SPX", "Gold": "/GC", "Crypto": "/BTC", "Currency": "$DXY"}


def _group_outlooks(s, d) -> dict:
    try:
        want = list(_SECTOR_ETF.values()) + list(_ASSET_PROXY.values())
        got = {r[0]: r[1] for r in s.execute(text(
            "SELECT tos_symbol, outlook FROM drv_rr WHERE as_of_date = :d AND tos_symbol = ANY(:syms)"), {"d": d, "syms": want}).all()}
        return {"sector": {k: got.get(v) for k, v in _SECTOR_ETF.items() if got.get(v)},
                "asset": {k: got.get(v) for k, v in _ASSET_PROXY.items() if got.get(v)},
                "proxy": {**{k: v for k, v in _SECTOR_ETF.items()}, **_ASSET_PROXY}}
    except Exception:
        return {}


@router.post("/api/builder/preview")
def post_preview(body: dict = Body(...), date: Optional[str] = Query(None)):
    d = _resolve_date(date)
    account = body.get("account") or "ALL"
    horizon = body.get("horizon") or "3M"
    with session_scope() as s:
        ctx = bd.load_context(s, d, account, horizon, sources=(None if body.get("manual") else body.get("sources")), **bd.manual_kwargs(body))
        if body.get("manual") and account != "ALL":
            # 2026-12-05, user: a pick with a blank Target starts at its Min and never goes above its Max (held between the two is kept)
            try:
                from etl import plan_check as _pc
                _pk = [x for x in (body.get("picks") or []) if x.get("sym")]
                _syms = [str(x["sym"]).upper() for x in _pk]
                _hold = ctx["account"].get("holdings") or {}
                _bk = {str(x["sym"]).upper(): (_hold.get(str(x["sym"]).upper()) or {}).get("bucket") or x.get("bucket") for x in _pk}
                _b = _pc.size_bounds(body.get("plan") or {}, _bk, ps.sizes_for(s, d, account, _syms), ps.account_default_size(s, d, account))
                body = dict(body, size_bounds={k: list(v) for k, v in _b.items()})
            except Exception:       # never break the preview over the size rules
                pass
        res = build_positions(ctx, body)
        acct = ctx["account"]
        stale = _stale(d)
        res["account"] = {"name": account, "type": acct["type"], "value": acct["value"], "snap_date": acct["snap_date"],
                          "positions_stale": acct["stale"], "kept": ctx["kept"],
                          "cash": acct["cash"], "mmf_by": acct.get("mmf_by") or {},
                          "holdings": [{"sym": k, "value": h["value"], "qty": h.get("qty"), "price": h.get("price"), "bucket": h["bucket"], "area": h["area"],
                                        "kept": k in set(ctx["kept"])} for k, h in sorted(acct["holdings"].items(), key=lambda kv: -kv[1]["value"])]}
        res["as_of"] = d.isoformat()
        res["data_stale"] = stale
        res["horizon"] = horizon
        res["problems"] = ctx["problems"]
        res["risk_label"] = ctx.get("risk_label")
        from etl.builder_engine import vs_account
        res["vs_account"] = vs_account([{"sym": x["sym"], "value": x["value"], "price": x["price"], "area": x["area"], "bucket": x["bucket"]}
                                        for x in res["positions"]], acct["holdings"], set(ctx["kept"]), acct["type"]) if account != "ALL" else None
        # presets with the live fund list size, so the UI can grey out empty buckets
        res["funds_available"] = sum(1 for f in ctx["funds"].values() if f["eligible"])
        # factor exposure of what was picked vs what the account holds now (percent of each side's invested money)
        pvals = {x["sym"]: float(x["value"]) for x in res["positions"]}
        hvals = {k: float(h["value"]) for k, h in acct["holdings"].items() if h.get("value")} if account != "ALL" else {}
        info = bd.name_info(s, d, sorted(set(pvals) | set(hvals)), ctx["problems"])
        for k, h in acct["holdings"].items():       # held names take the class the account side already resolved
            if k in info and h.get("bucket") in BUCKETS:
                info[k]["bucket"] = h["bucket"]
        for x in res["positions"]:      # the asset class you gave a name wins
            if x["sym"] in info and x.get("bucket") in BUCKETS:
                info[x["sym"]]["bucket"] = x["bucket"]
        res["outlooks"] = {k: v.get("outlook") for k, v in info.items() if v.get("outlook")}
        res["group_outlooks"] = _group_outlooks(s, d)
        # 2026-11-17, user: the Actionable screen's Final Call for every picked / held name (a column in the picked list)
        try:
            _prefs = ps.pref_syms(s, account)       # 2026-12-21: the starred names show in the Equities grid, so their Final Call is needed too
            want = sorted(set(pvals) | set(hvals) | _prefs | {str(x.get("sym") or "").upper() for x in ((body.get("plan") or {}).get("picks") or []) if x.get("sym")})
            try:
                res["pref_info"] = {k: {"bucket": v.get("bucket"), "company": v.get("company")} for k, v in (bd.name_info(s, d, sorted(_prefs)) or {}).items()} if _prefs else {}
            except Exception:
                res["pref_info"] = {}
            res["final_calls"] = {r[0]: {"label": r[1], "code": r[2], "side": r[3]} for r in s.execute(text(
                "SELECT tos_symbol, final_action, final_code, final_side FROM drv_actionable WHERE as_of_date = :d AND tos_symbol = ANY(:s)"),
                {"d": d, "s": want}).all()} if want else {}
        except Exception:
            s.rollback()
            res["final_calls"] = {}
        # percent of the WHOLE account (one basis, same as the plan check); no base for the whole-book preview
        base = float(acct.get("value") or 0.0) if account != "ALL" else None
        res["exposure"] = {"picked": bd.exposure(pvals, info, float(res.get("amount") or 0.0) or base), "held": bd.exposure(hvals, info, base)}
        # 2026-11-17: Max $ per stock (room left under every limit, warn-only) and a starting Buy $ for picks with a Buy call
        if account != "ALL" and body.get("plan"):
            try:
                from etl import plan_check as pc
                plan_picks = [x for x in (body["plan"].get("picks") or []) if x.get("sym")]
                picked = {str(x["sym"]).upper() for x in plan_picks}
                # 2026-11-21, user: a pick with a typed Picks % uses up that share of its class (% of the class target less what is held),
                # so a stock added later only gets what is really left
                def _pct_amt(x):
                    amt = float(x.get("amt") or 0.0)
                    if amt <= 0 and x.get("pct") is None and not x.get("grp"):
                        # 2026-11-18: a blank % takes an equal share of the class target left unfilled; that fill is its planned buy
                        hv0 = float(((acct["holdings"].get(str(x["sym"]).upper()) or {}).get("value")) or 0.0)
                        return max(0.0, pvals.get(str(x["sym"]).upper(), 0.0) - hv0)
                    if amt > 0 or x.get("pct") is None:
                        return amt
                    cp = ((body["plan"].get("cls") or {}).get(x.get("bucket")))
                    if cp is None:
                        return 0.0
                    held_v = float(((acct["holdings"].get(str(x["sym"]).upper()) or {}).get("value")) or 0.0)
                    return max(0.0, float(cp) / 100.0 * float(acct["value"]) * float(x["pct"]) / 100.0 - held_v)
                cands = [{"sym": str(x["sym"]).upper(), "bucket": x.get("bucket"), "amt": _pct_amt(x), "pick": True} for x in plan_picks]
                cands += [{"sym": k, "bucket": h.get("bucket"), "amt": 0.0, "pick": False} for k, h in acct["holdings"].items() if k not in picked and h.get("value")]
                # 2026-11-18: every name in the names list also gets a Max $ (info comes from the screen, no extra lookups)
                known = {c["sym"] for c in cands}
                for nm in (body.get("names") or [])[:800]:
                    sym = str(nm.get("sym") or "").upper()
                    if not sym or sym in known:
                        continue
                    known.add(sym)
                    if sym not in info:
                        info[sym] = {"bucket": nm.get("bucket"), "sector": nm.get("sector"), "beta": nm.get("beta"),
                                     "styles": nm.get("styles") or [], "quad": nm.get("quad") or []}
                    cands.append({"sym": sym, "bucket": nm.get("bucket"), "amt": 0.0, "pick": False})
                syms = [c["sym"] for c in cands]
                missing = [x for x in syms if x not in info]
                if missing:
                    info.update(bd.name_info(s, d, missing, ctx["problems"]))
                holder = {"value": acct["value"], "cash": acct.get("cash") or 0.0, "holdings": acct["holdings"]}
                # 2026-11-30, user: the sales the picks grid shows count as cash and come off every group limit
                zero = {str(x["sym"]).upper() for x in plan_picks if x.get("pct") is not None and float(x["pct"]) == 0}
                sells = pc.grid_sells((res.get("vs_account") or {}).get("rows"), picked, zero)
                res["room"] = pc.room_for(body["plan"], holder, cands, info, ps.style_groups(), ps.sizes_for(s, d, account, syms), None,
                                          ps.account_default_size(s, d, account), sells, prefs=ps.pref_syms(s, account))
                res["room_default"] = ps.account_default_size(s, d, account)
                after, sold = pc.after_sales(holder, sells)
                meta = pc.cash_summary(body["plan"], after, info, ps.style_groups())
                res["room_meta"] = dict(meta, cash=holder["cash"], sells=meta["sells"] + sold)
            except Exception as e:      # never break the preview over the Max $ column
                res["room"] = {}
                res["problems"].append("Max $ could not be worked out: %s" % e)
    return res


@router.post("/api/builder/asset-class")
def post_asset_class(body: dict = Body(...)):
    """Remember the asset class you chose for a name that had none (ref_sector). A class already on file is never overwritten."""
    sym = (body.get("sym") or "").strip().upper()
    bucket = body.get("bucket")
    if not sym or bucket not in BUCKETS:
        raise HTTPException(status_code=400, detail="Give a symbol and one of the asset classes.")
    label = {"Currency": "FX"}.get(bucket, bucket)      # the label ref_sector uses for that class
    with session_scope() as s:
        s.execute(text("INSERT INTO ref_sector (ticker, asset_class) VALUES (:t, :a) "
                       "ON CONFLICT (ticker) DO UPDATE SET asset_class = EXCLUDED.asset_class "
                       "WHERE ref_sector.asset_class IS NULL"), {"t": sym, "a": label})
    return {"sym": sym, "bucket": bucket}


# 2026-11-17, user: show when each list was last imported (mm/dd). The file-load log first, else the newest snapshot of its raw history table.
_SRC_HIST = {"PS": "hist_ps", "GOANY": "hist_goany", "II": "hist_ii", "CALL": "hist_call", "ETF": "hist_etf", "SSS": "hist_sss", "RR": "hist_rr"}


def _source_imported() -> dict:
    out: dict = {}
    try:
        with session_scope() as s:
            try:
                for ft, dt in s.execute(text("SELECT upper(file_type), max(processed_at) FROM meta_file_processed WHERE file_type IS NOT NULL GROUP BY 1")).all():
                    if ft in _SRC_HIST and dt:
                        out[ft] = dt.date().isoformat()
            except Exception:
                s.rollback()
            for code, tbl in _SRC_HIST.items():
                if code in out:
                    continue
                try:
                    dt = s.execute(text("SELECT max(snapshot_date) FROM %s" % tbl)).scalar()
                    if dt:
                        out[code] = dt.isoformat()
                except Exception:
                    s.rollback()
    except Exception:
        pass
    return out


@router.get("/api/builder/sources")
def get_sources():
    """Hedgeye source lists the pick pool can be built from, and the validation checks."""
    from etl.builder_engine import CHECKS
    imported = _source_imported()
    return {"sources": [{"code": "HELD", "label": "Your holdings"}, {"code": "PREF", "label": "Preferred buys"}, {"code": "MINE", "label": "My stocks"}, {"code": "ACT", "label": "Actionable actions"},
                        {"code": "LT", "label": "Long-term notes"}, {"code": "WATCH", "label": "Watching"}] +
                       [{"code": k, "label": v} for k, v in bd.SOURCE_LABELS.items()],
            "imported": imported,
            "checks": [{"key": k, "label": v} for k, v in CHECKS.items()]}


# 2026-11-18, user: show the min-max % next to each asset class name. Source = Ref Data's ref_asset_allocation (the allowed size of ONE position
# in that category, as a share of the account). Only classes with a matching category are shown (no Gold / Crypto / Cash row there).
_CLASS_CATEGORY = {"Equities": "Stocks", "Fixed Income": "Fixed Income", "Commodities": "Commodities", "Currency": "Foreign Currency"}


@router.get("/api/builder/class-bands")
def get_class_bands():
    out: dict = {}
    try:
        with session_scope() as s:
            rows = {c: (lo, hi) for c, lo, hi in s.execute(text("SELECT category, min_pct, max_pct FROM ref_asset_allocation")).fetchall()}
        for cls, cat in _CLASS_CATEGORY.items():
            if cat in rows and rows[cat][0] is not None and rows[cat][1] is not None:
                out[cls] = {"min": round(float(rows[cat][0]) * 100, 2), "max": round(float(rows[cat][1]) * 100, 2), "category": cat}
    except Exception:
        pass
    return {"bands": out}


@router.get("/api/builder/sym-flags")
def get_sym_flags():
    """2026-11-18: the 🔭 long-term note, 🔔 watch and My-stocks note per symbol, for the badges in the Builder's first column.
    The notes are the SAME rows the Actionable screen uses (ref_conviction_hold, ref_watch): one note per stock on both screens."""
    out: dict = {}
    with session_scope() as s:
        for sid, sym, note, direction, tgt in s.execute(text(
                "SELECT id, tos_symbol, thesis_note, direction, target_date FROM ref_conviction_hold WHERE status = 'ACTIVE'")).fetchall():
            out.setdefault(sym, {})["lt"] = {"id": sid, "note": note, "dir": direction or "HOLD", "target": tgt.isoformat() if tgt else None}
        for r in s.execute(text(
                "SELECT id, tos_symbol, note, trigger_pct, trigger_pct_dir, trigger_lrr, trigger_trr, trigger_trade, trigger_trend, trigger_price, trigger_call, "
                "triggered_at FROM ref_watch WHERE status = 'ACTIVE'")).mappings().all():
            out.setdefault(r["tos_symbol"], {})["w"] = {
                "id": r["id"], "note": r["note"], "pct": r["trigger_pct"], "dir": r["trigger_pct_dir"], "lrr": r["trigger_lrr"], "trr": r["trigger_trr"],
                "trade": r["trigger_trade"], "trend": r["trigger_trend"], "price": float(r["trigger_price"]) if r["trigger_price"] is not None else None,
                "call": r["trigger_call"], "triggered": bool(r["triggered_at"])}
            if out[r["tos_symbol"]]["w"]["pct"] is not None:
                out[r["tos_symbol"]]["w"]["pct"] = float(out[r["tos_symbol"]]["w"]["pct"])
        try:
            for sym, note in s.execute(text("SELECT tos_symbol, note FROM user_my_stock WHERE moved_on IS NULL AND note IS NOT NULL AND note <> ''")).fetchall():
                out.setdefault(sym, {})["mine"] = note
        except Exception:
            s.rollback()
    return {"flags": out}


@router.get("/api/builder/source-names")
def get_source_names(sources: str = Query(""), account: Optional[str] = Query(None), date: Optional[str] = Query(None),
                     call_days: Optional[int] = Query(None, ge=1, le=365, description="Calls list = names with a Bullish call in the last N days")):
    """Every name on the ticked Hedgeye lists, with asset class and a Usable / reason status (information only)."""
    d = _resolve_date(date)
    problems: list = []
    codes = [c for c in sources.split(",") if c]
    with session_scope() as s:
        ps.pref_list(s, d, account)           # 2026-12-02: deletes starred names no Hedgeye list is bullish on any more
        names = bd.source_names(s, d, codes, problems, account, call_days)
    return {"names": names, "problems": problems}


@router.get("/api/builder/lookup")
def get_lookup(sym: str = Query(..., min_length=1, max_length=20), account: Optional[str] = Query(None), date: Optional[str] = Query(None)):
    """One typed symbol as a names-list row, on any list or none."""
    d = _resolve_date(date)
    code = sym.strip().upper()
    problems: list = []
    with session_scope() as s:
        names = bd.source_names(s, d, [], problems, account, extra=[code] if code else [])
    return {"name": names[0] if names else None, "problems": problems}


# ---------------------------------------------------------------------------
# Plan per account, picks and the To do list. The Builder never trades.
# ---------------------------------------------------------------------------
from etl import plan_store as ps  # noqa: E402


def _plan_call(fn, *a, **kw):
    try:
        return fn(*a, **kw)
    except ps.PlanError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.get("/api/builder/plan/saved")
def get_plan_saved(account: str = Query(...)):
    """The account's saved draft and active plan (cheap: no positions read). Used by the account box on the Build screen."""
    with session_scope() as s:
        row = ps.get_plan_row(s, account)
    state = "active" if row["active"] else ("draft" if row["draft"] else "none")
    return dict(row, state=state)


@router.post("/api/builder/plan/save-check")
def post_plan_save_check(body: dict = Body(...)):
    """Save & check: saves the named version and makes it the checked plan; returns where the account stands."""
    if not body.get("account"):
        raise HTTPException(status_code=400, detail="Choose an account.")
    d = _resolve_date(body.get("date"))
    with session_scope() as s:
        return _plan_call(ps.save_and_check, s, d, body["account"], body.get("plan") or {}, body.get("name"))


@router.post("/api/builder/plan/save-as")
def post_plan_save_as(body: dict = Body(...)):
    """Keep a named version without checking it."""
    if not body.get("account"):
        raise HTTPException(status_code=400, detail="Choose an account.")
    with session_scope() as s:
        return {"name": ps.save_version(s, body["account"], body.get("name"), body.get("plan") or {})}


@router.get("/api/builder/plan/versions")
def get_plan_versions(account: str = Query(...)):
    with session_scope() as s:
        return ps.list_versions(s, account)


@router.get("/api/builder/plan/version")
def get_plan_version(account: str = Query(...), name: str = Query(...)):
    with session_scope() as s:
        p = ps.get_version(s, account, name)
    if p is None:
        raise HTTPException(status_code=404, detail="No such saved plan.")
    return {"name": name, "plan": p}


@router.delete("/api/builder/plan")
def delete_plan(account: str = Query(...), name: Optional[str] = Query(None)):
    with session_scope() as s:
        ps.delete_plan(s, account, name)
    return {"ok": True}


@router.post("/api/builder/todo-preview")
def post_todo_preview(body: dict = Body(...), date: Optional[str] = Query(None)):
    """The To do list for the plan on the screen, unsaved changes included. Nothing is saved."""
    if not body.get("account"):
        raise HTTPException(status_code=400, detail="Choose an account.")
    d = _resolve_date(date)
    with session_scope() as s:
        out = ps.todo_page(s, d, body["account"], plan=body.get("plan") or {})
    out["as_of"] = d.isoformat()
    out["data_stale"] = _stale(d)
    return out


@router.get("/api/builder/todo")
def get_todo(account: str = Query(...), date: Optional[str] = Query(None)):
    d = _resolve_date(date)
    with session_scope() as s:
        out = ps.todo_page(s, d, account)
    out["as_of"] = d.isoformat()
    out["data_stale"] = _stale(d)
    return out


@router.get("/api/builder/todo-all")
def get_todo_all(account: Optional[str] = Query(None), date: Optional[str] = Query(None)):
    """Actionable 'Plan to do' panel: the buys and sells of every account's ACTIVE plan in one flat list (or just `account`)."""
    d = _resolve_date(date)
    lines, skipped, in_plan = [], [], []
    with session_scope() as s:
        states = ps.account_states(s)
        names = [account] if account else sorted(a for a, st in states.items() if st == "active")
        for a in names:
            try:
                t = ps.todo_page(s, d, a)
            except Exception as e:      # one broken account must not hide the others
                skipped.append({"account": a, "why": str(e)[:120]})
                continue
            if t.get("state") != "active":
                skipped.append({"account": a, "why": "no active plan"})
                continue
            in_plan += [{"account": a, "sym": str(p["sym"]).upper()} for p in (t.get("plan") or {}).get("picks") or [] if p.get("sym")]
            for n in t.get("sells") or []:
                for h in n.get("holdings") or []:
                    if float(h.get("sell") or 0) > 0:
                        lines.append({"account": a, "side": "SELL", "sym": h["sym"], "amount": float(h["sell"]), "shares": h.get("shares"),
                                      "cls": n.get("cls"), "call": h.get("call"), "result": "", "why": ""})
            for b in t.get("buys") or []:
                amt = float(b.get("allowed") or b.get("amount") or 0)
                if amt <= 0:
                    continue
                sym = b.get("buy_member") or b.get("count_sym") or (b.get("members") or [""])[0]
                lines.append({"account": a, "side": "BUY", "sym": sym, "amount": amt, "members": b.get("members") or [],
                              "call": (b.get("calls") or {}).get(sym), "result": b.get("result"), "why": b.get("why") or ""})
    return {"as_of": d.isoformat(), "lines": lines, "skipped": skipped, "in_plan": in_plan}


def _plan_lines(t: dict) -> list:
    """The buys and sells still to do in one account's To do page: [{side, sym, amount, ...}]."""
    lines = []
    for n in t.get("sells") or []:
        for h in n.get("holdings") or []:
            if float(h.get("sell") or 0) > 0:
                lines.append({"side": "SELL", "sym": h["sym"], "amount": float(h["sell"])})
    for b in t.get("buys") or []:
        amt = float(b.get("allowed") or b.get("amount") or 0)
        if amt > 0:
            sym = b.get("buy_member") or b.get("count_sym") or (b.get("members") or [""])[0]
            lines.append({"side": "BUY", "sym": sym, "amount": amt})
    return lines


@router.get("/api/builder/header")
def get_account_header(date: Optional[str] = Query(None)):
    """Actionable account header lines: per account its cash, and for an account with an active plan the planned trades
    still to do, plan vs held by asset class, planned cash, and every sector limit. Read only."""
    d = _resolve_date(date)
    out: dict = {}
    with session_scope() as s:
        names = [r[0] for r in s.execute(text(
            "SELECT DISTINCT COALESCE(short_name, account_number) FROM ref_accounts WHERE is_active")).fetchall()]
        states = ps.account_states(s)
        for a in sorted(names):
            try:
                if states.get(a) != "active":
                    snap = ps.snapshot(s, d, a, [])       # value = holdings + cash
                    out[a] = {"state": states.get(a, "none"), "cash": snap["cash"], "lines": [],
                              "held": float(snap["value"] or 0) - float(snap["cash"] or 0)}
                    continue
                t = ps.todo_page(s, d, a)
                limits = [x for x in t.get("lines") or [] if (x.get("plan_pct") or 0) > 0]
                out[a] = {"state": "active", "cash": t.get("cash"), "lines": _plan_lines(t), "stale": bool(t.get("stale")),
                          "held": float(t.get("value") or 0) - float(t.get("cash") or 0),
                          "cash_plan": next((x["plan"] for x in limits if x.get("key") == "Cash"), None),
                          # held = today's holdings; the lines' own "now" already has the planned sells taken off
                          "assets": [{"cls": x["key"], "plan": x["plan"], "held": t["now"]["cls"].get(x["key"], 0.0),
                                      "planned": x.get("used") or 0.0,                      # planned = buys still to do
                                      "selling": max(0.0, t["now"]["cls"].get(x["key"], 0.0) - (x.get("now") or 0.0))} for x in limits
                                     if x.get("kind") == "cls" and x.get("key") != "Cash"],
                          # every sector the plan limits (2026-11-30, user); selling = planned sales still to do
                          "sectors": [{"name": x["key"], "plan": x["plan"], "held": t["now"]["sector"].get(x["key"], 0.0),
                                       "planned": x.get("used") or 0.0,
                                       "selling": max(0.0, t["now"]["sector"].get(x["key"], 0.0) - (x.get("now") or 0.0))}
                                      for x in t.get("lines") or [] if x.get("kind") == "sector"]}
            except Exception as e:      # one broken account must not hide the others
                log.warning("account header %s: %s", a, e)
                s.rollback()
    return out


@router.get("/api/builder/acct-room")
def get_acct_room(account: str = Query(...), date: Optional[str] = Query(None)):
    """Actionable screen, one account: held $, Max $, Bucket $ and planned buy per symbol (see plan_store.acct_room_page)."""
    d = _resolve_date(date)
    with session_scope() as s:
        return ps.acct_room_page(s, d, account)


@router.get("/api/builder/sector-rules")
def get_sector_rules(account: Optional[str] = Query(None)):
    """Sector risk rules (max stocks at Max, invested floor, cash buffer units, auto-rank) and, with an account, its waiting-list drag order."""
    with session_scope() as s:
        out = {"rules": ps.rules_get(s)}
        if account:
            out["rank"] = ps.wait_rank_get(s, account)
        return out


@router.put("/api/builder/sector-rules")
def put_sector_rules(body: dict = Body(...)):
    with session_scope() as s:
        return {"rules": ps.rules_put(s, body or {})}


@router.put("/api/builder/wait-rank")
def put_wait_rank(body: dict = Body(...)):
    """Waiting-list order for one account: {account, order: [sym, ...]} first = top."""
    if not body.get("account"):
        raise HTTPException(400, "account required")
    with session_scope() as s:
        return {"rank": ps.wait_rank_put(s, body["account"], body.get("order") or [])}


@router.post("/api/builder/done")
def post_done(body: dict = Body(...), date: Optional[str] = Query(None)):
    """Actionable Done with an amount: {account, symbol, side BUY|SELL, amount}. Counts today only, until the positions file shows it."""
    d = _resolve_date(date)
    with session_scope() as s:
        return _plan_call(ps.record_done, s, d, body.get("account"), body.get("symbol"), body.get("side"), body.get("amount"), body.get("suggested"),
                          body.get("price"), body.get("shares"))


@router.delete("/api/builder/done")
def delete_done(account: str = Query(...), symbol: str = Query(...), date: Optional[str] = Query(None)):
    d = _resolve_date(date)
    with session_scope() as s:
        ps.clear_done(s, d, account, symbol)
    return {"ok": True}


@router.get("/api/builder/plan-check")
def get_plan_check(date: Optional[str] = Query(None)):
    """Actionable screen: what each account's ACTIVE plan says about each symbol (pick, group, sell, over plan). Reads only."""
    d = _resolve_date(date)
    with session_scope() as s:
        return ps.plan_check_page(s, d)


@router.post("/api/builder/pick")
def post_pick(body: dict = Body(...)):
    with session_scope() as s:
        pid = _plan_call(ps.add_pick, s, body.get("account"), body.get("side"), body.get("members") or [],
                         body.get("amount") or 0, bool(body.get("ticked")))
    return {"id": pid}


@router.patch("/api/builder/pick/{pid}")
def patch_pick_ep(pid: int, body: dict = Body(...)):
    with session_scope() as s:
        ps.patch_pick(s, pid, body)
    return {"ok": True}


@router.delete("/api/builder/pick/{pid}")
def delete_pick_ep(pid: int):
    with session_scope() as s:
        ps.delete_pick(s, pid)
    return {"ok": True}


@router.get("/api/builder/my-stocks")
def get_my_stocks(date: Optional[str] = Query(None)):
    d = _resolve_date(date)
    with session_scope() as s:
        rows = ps.my_stocks(s, d)
        live = [r["sym"] for r in rows if not r["moved_on"]]
        info = bd.name_info(s, d, live) if live else {}
        for r in rows:
            r["info"] = info.get(r["sym"])
        return {"stocks": rows}


@router.get("/api/builder/pref-buys")
def get_pref_buys(date: Optional[str] = Query(None), account: Optional[str] = Query(None)):
    """Preferred buys (stars) of one account (none / ALL = every account's). Stars no Hedgeye list, My stocks or buy / holding backs any more
    are deleted here and returned in `removed`."""
    d = _resolve_date(date)
    with session_scope() as s:
        out = ps.pref_list(s, d, account)
        live = [r["sym"] for r in out["stocks"]]
        info = bd.name_info(s, d, live) if live else {}
        for r in out["stocks"]:
            r["info"] = info.get(r["sym"])
        return out


@router.put("/api/builder/pref-buys/{sym}")
def put_pref_buy(sym: str, body: Optional[dict] = Body(None), date: Optional[str] = Query(None), account: Optional[str] = Query(None)):
    d = _resolve_date(date)
    with session_scope() as s:
        return _plan_call(ps.add_pref, s, d, sym, (body or {}).get("note"), account)


@router.delete("/api/builder/pref-buys/{sym}")
def delete_pref_buy(sym: str, account: Optional[str] = Query(None)):
    with session_scope() as s:
        ps.remove_pref(s, sym, account)
    return {"ok": True}


@router.put("/api/builder/my-stocks/{sym}")
def put_my_stock(sym: str, body: Optional[dict] = Body(None), date: Optional[str] = Query(None)):
    d = _resolve_date(date)
    with session_scope() as s:
        return _plan_call(ps.add_my_stock, s, d, sym, (body or {}).get("note"))


@router.delete("/api/builder/my-stocks/{sym}")
def delete_my_stock(sym: str):
    with session_scope() as s:
        ps.remove_my_stock(s, sym)
    return {"ok": True}
