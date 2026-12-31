"""Builder plan storage and the To do assembly (per-account plans).

One plan per account: a draft (edit any day) and an active copy (taken at Activate). Picks are the stocks the user
chose for an account ("buy one of these" when several); ticked picks and ticked sells are counted in the To do tally.
The Builder never trades and never changes the Actionable Final Call. Pure math is in etl/plan_check.py.
"""
from __future__ import annotations

import json
import logging
from datetime import date
from typing import Optional

from sqlalchemy import text

from etl import builder_data as bd
from etl import plan_check as pc
from etl import sector_gate as sg
from etl.derive_model_portfolio import FLAVOURS, final_call_side

log = logging.getLogger(__name__)


class PlanError(Exception):
    """A user-facing refusal (shown as a plain message)."""


def _j(v):
    if v is None or isinstance(v, (dict, list)):
        return v
    return json.loads(v)


def style_groups() -> dict:
    return {k: list(v) for k, v in FLAVOURS.items() if v}


# ---------------------------------------------------------------- account snapshot
def snapshot(session, d: date, account: str, problems: Optional[list] = None) -> dict:
    """Value, cash, holdings (with asset class) and name info for one account."""
    problems = problems if problems is not None else []
    ctx = bd.load_context(session, d, account, "3M", problems)
    a = ctx["account"]
    return {"account": account, "value": a["value"], "cash": a["cash"], "holdings": a["holdings"], "mmf": a.get("mmf", 0.0),
            "snap_date": a["snap_date"], "stale": a["stale"], "problems": problems}


# ---------------------------------------------------------------- plans
def get_plan_row(session, account: str) -> dict:
    r = session.execute(text("SELECT draft, active, active_at FROM user_plan WHERE account_short = :a"), {"a": account}).fetchone()
    if not r:
        return {"draft": None, "active": None, "active_at": None}
    return {"draft": _j(r[0]) or None, "active": _j(r[1]), "active_at": r[2].isoformat() if r[2] else None}


def save_draft(session, account: str, plan: dict) -> dict:
    p = pc.clean_plan(plan)
    session.execute(text("INSERT INTO user_plan (account_short, draft) VALUES (:a, CAST(:p AS JSONB)) "
                         "ON CONFLICT (account_short) DO UPDATE SET draft = EXCLUDED.draft, updated_at = now()"),
                    {"a": account, "p": json.dumps(p)})
    sync_buy_picks(session, account, p.get("picks") or [])
    session.commit()
    return p


def activate(session, account: str, plan: dict, dry_run: bool = False) -> dict:
    errs = pc.validate_plan(plan)
    if errs:
        raise PlanError(" ".join(errs))
    row = get_plan_row(session, account)
    p = pc.clean_plan(plan)
    changes = pc.plan_diff(row["active"], p)
    if dry_run:
        return {"changes": changes}
    session.execute(text("INSERT INTO user_plan (account_short, draft, active, active_at) VALUES (:a, CAST(:p AS JSONB), CAST(:p AS JSONB), now()) "
                         "ON CONFLICT (account_short) DO UPDATE SET draft = EXCLUDED.draft, active = EXCLUDED.active, "
                         "active_at = now(), updated_at = now()"), {"a": account, "p": json.dumps(p)})
    sync_buy_picks(session, account, p.get("picks") or [])
    session.commit()
    return {"changes": changes, "active": p}


def turn_off(session, account: str) -> None:
    session.execute(text("UPDATE user_plan SET active = NULL, active_at = NULL, updated_at = now() WHERE account_short = :a"), {"a": account})
    session.commit()


def account_states(session) -> dict:
    """{account: 'active' | 'draft' | 'none'} for the account box."""
    out = {}
    for a, draft, active in session.execute(text("SELECT account_short, draft, active FROM user_plan")).fetchall():
        out[a] = "active" if active else ("draft" if draft else "none")
    return out


# ---------------------------------------------------------------- picks
def list_picks(session, account: str) -> list:
    rows = session.execute(text("SELECT pick_id, side, members, amount_usd, ticked FROM user_plan_pick "
                                "WHERE account_short = :a ORDER BY made_at, pick_id"), {"a": account}).fetchall()
    return [{"id": r[0], "side": r[1], "members": _j(r[2]) or [], "amount": float(r[3] or 0), "ticked": bool(r[4])} for r in rows]


def add_pick(session, account: str, side: str, members: list, amount: float = 0.0, ticked: bool = False) -> int:
    side = (side or "").upper()
    if side not in ("BUY", "SELL"):
        raise PlanError("side must be BUY or SELL.")
    members = [str(m).strip().upper() for m in (members or []) if str(m).strip()]
    if not members:
        raise PlanError("Choose at least one stock.")
    if side == "BUY":
        for pk in list_picks(session, account):
            if pk["side"] == "BUY" and set(pk["members"]) & set(members):
                dup = sorted(set(pk["members"]) & set(members))[0]
                raise PlanError("%s is already in a pick for %s." % (dup, account))
    elif side == "SELL":           # a sell tick is one holding: replace any earlier tick on it
        session.execute(text("DELETE FROM user_plan_pick WHERE account_short = :a AND side = 'SELL' AND members = CAST(:m AS JSONB)"),
                        {"a": account, "m": json.dumps(members)})
    r = session.execute(text("INSERT INTO user_plan_pick (account_short, side, members, amount_usd, ticked) "
                             "VALUES (:a, :s, CAST(:m AS JSONB), :amt, :t) RETURNING pick_id"),
                        {"a": account, "s": side, "m": json.dumps(members), "amt": max(0.0, float(amount or 0)), "t": bool(ticked)}).fetchone()
    session.commit()
    return r[0]


def patch_pick(session, pick_id: int, body: dict) -> None:
    sets, par = [], {"i": pick_id}
    if "amount" in body:
        sets.append("amount_usd = :amt")
        par["amt"] = max(0.0, float(body["amount"] or 0))
    if "ticked" in body:
        sets.append("ticked = :t")
        par["t"] = bool(body["ticked"])
    if not sets:
        return
    session.execute(text("UPDATE user_plan_pick SET %s WHERE pick_id = :i" % ", ".join(sets)), par)
    session.commit()


def delete_pick(session, pick_id: int) -> None:
    session.execute(text("DELETE FROM user_plan_pick WHERE pick_id = :i"), {"i": pick_id})
    session.commit()


def clear_sell_ticks(session, account: str) -> None:
    session.execute(text("DELETE FROM user_plan_pick WHERE account_short = :a AND side = 'SELL'"), {"a": account})
    session.commit()


def sync_buy_picks(session, account: str, picks: list) -> None:
    """The grid's picks that have an amount become this account's BUY picks: one row per 'buy one of' group (same group
    letter) or per single stock, amount = the group's amount. Ticks are kept for rows that did not change; rows no longer
    in the grid are removed. Does not commit."""
    groups, order = {}, []
    for pk in picks or []:
        g = pk.get("grp") or ""
        key = ("g", g) if g else ("s", pk["sym"])
        if key not in groups:
            groups[key] = {"members": [], "amount": 0.0}
            order.append(key)
        groups[key]["members"].append(pk["sym"])
        groups[key]["amount"] = max(groups[key]["amount"], float(pk.get("amt") or 0.0))
    items = [groups[k] for k in order if groups[k]["amount"] > 0]
    existing = {frozenset(p["members"]): p for p in list_picks(session, account) if p["side"] == "BUY"}
    keep = set()
    for it in items:
        ex = existing.get(frozenset(it["members"]))
        if ex:
            session.execute(text("UPDATE user_plan_pick SET amount_usd = :amt WHERE pick_id = :i"), {"amt": it["amount"], "i": ex["id"]})
            keep.add(ex["id"])
        else:
            session.execute(text("INSERT INTO user_plan_pick (account_short, side, members, amount_usd, ticked) "
                                 "VALUES (:a, 'BUY', CAST(:m AS JSONB), :amt, FALSE)"),
                            {"a": account, "m": json.dumps(it["members"]), "amt": it["amount"]})
    for p in existing.values():
        if p["id"] not in keep:
            session.execute(text("DELETE FROM user_plan_pick WHERE pick_id = :i"), {"i": p["id"]})
    session.flush()


# ---------------------------------------------------------------- my stocks
def hedgeye_names(session, d: date, problems: Optional[list] = None) -> set:
    """Every name any Hedgeye list is bullish on today."""
    return bd.hedgeye_bullish(session, d, problems)


def my_stocks(session, d: date) -> list:
    """The user's own stocks. 2026-12-02, user: they stay until removed, even when Hedgeye lists them (also_hedgeye says so)."""
    rows = session.execute(text("SELECT tos_symbol, note FROM user_my_stock ORDER BY tos_symbol")).fetchall()
    if not rows:
        return []
    hed = hedgeye_names(session, d)
    return [{"sym": r[0], "note": r[1], "moved_on": None, "also_hedgeye": r[0] in hed} for r in rows]


def add_my_stock(session, d: date, sym: str, note: Optional[str] = None) -> dict:
    sym = (sym or "").strip().upper()
    if not sym:
        raise PlanError("Type a symbol.")
    session.execute(text("INSERT INTO user_my_stock (tos_symbol, note, moved_on) VALUES (:s, :n, NULL) "
                         "ON CONFLICT (tos_symbol) DO UPDATE SET note = COALESCE(EXCLUDED.note, user_my_stock.note), moved_on = NULL"),
                    {"s": sym, "n": note})
    session.commit()
    return {"sym": sym}


# ---------------------------------------------------------------- preferred buys
def _all_acct(account) -> bool:
    return not account or str(account).upper() == "ALL"


def pref_syms(session, account: Optional[str] = None) -> set:
    """The starred names as saved (no Hedgeye check) for one account; no account / ALL = every account's stars. Use pref_list for the checked list."""
    try:
        if _all_acct(account):
            return {r[0] for r in session.execute(text("SELECT tos_symbol FROM user_pref_buy")).fetchall()}
        return {r[0] for r in session.execute(text("SELECT tos_symbol FROM user_pref_buy WHERE account_short = :a"), {"a": account}).fetchall()}
    except Exception as e:      # table missing on a fresh DB
        log.warning("pref_syms: %s", e)
        session.rollback()
        return set()


def sync_held_stars(session, d: date) -> list:
    """2026-12-22, user: a stock you hold is a stock you bought, so every equity an account holds is starred FOR THAT ACCOUNT the first time it shows
    up in its positions file (this also stars what it holds today). user_pref_seen remembers what was already seen per account, so a star
    you removed stays removed. Returns [(account, symbol)] starred now."""
    new: list = []
    try:
        seen = {(r[0], r[1]) for r in session.execute(text("SELECT account_short, tos_symbol FROM user_pref_seen")).fetchall()}
        for acct in bd.account_groups(session, None):
            for sym, h in (snapshot(session, d, acct, []).get("holdings") or {}).items():
                if h.get("bucket") == "Equities" and float(h.get("value") or 0) > 0 and not h.get("is_cash") and (acct, sym) not in seen:
                    new.append((acct, sym))
        for acct, sym in new:
            session.execute(text("INSERT INTO user_pref_seen (account_short, tos_symbol) VALUES (:a, :s) ON CONFLICT DO NOTHING"), {"a": acct, "s": sym})
            session.execute(text("INSERT INTO user_pref_buy (account_short, tos_symbol, auto) VALUES (:a, :s, TRUE) ON CONFLICT DO NOTHING"), {"a": acct, "s": sym})
        if new:
            session.commit()
        return new
    except Exception as e:      # tables missing on an old DB, or no positions: never break the list over it
        log.warning("sync_held_stars: %s", e)
        session.rollback()
        return []


def mark_bought(session, account: str, sym: str) -> None:
    """A buy was marked Done in an account: the stock is starred for that account (and stays starred after it is sold, until the user removes it)."""
    sym = (sym or "").strip().upper()
    if not sym or _all_acct(account):
        return
    try:
        session.execute(text("INSERT INTO user_pref_seen (account_short, tos_symbol) VALUES (:a, :s) ON CONFLICT DO NOTHING"), {"a": account, "s": sym})
        session.execute(text("INSERT INTO user_pref_buy (account_short, tos_symbol, auto) VALUES (:a, :s, TRUE) ON CONFLICT (account_short, tos_symbol) DO UPDATE SET auto = TRUE"),
                        {"a": account, "s": sym})
        session.commit()
    except Exception as e:
        log.warning("mark_bought: %s", e)
        session.rollback()


def pref_list(session, d: date, account: Optional[str] = None) -> dict:
    """Preferred buys, per account (none / ALL = every account's stars, one row per stock with `accounts`). 2026-12-22, user: a star stays while a
    Hedgeye list is bullish on it, OR it is in My stocks, OR it was starred by a buy / a holding (auto). Only a star with none of these is
    DELETED (reported in `removed`). {stocks: [{sym, note, added_at, on_hedgeye, mine, auto, accounts}], removed: [sym]}."""
    sync_held_stars(session, d)
    rows = session.execute(text("SELECT account_short, tos_symbol, note, added_at, auto FROM user_pref_buy ORDER BY tos_symbol, account_short")).fetchall()
    if not rows:
        return {"stocks": [], "removed": []}
    hed = hedgeye_names(session, d)
    mine = {r[0] for r in session.execute(text("SELECT tos_symbol FROM user_my_stock")).fetchall()}
    gone = [(r[0], r[1]) for r in rows if r[1] not in hed and r[1] not in mine and not r[4]]
    for a, sym in gone:
        session.execute(text("DELETE FROM user_pref_buy WHERE account_short = :a AND tos_symbol = :s"), {"a": a, "s": sym})
    if gone:
        session.commit()
    gone_set = set(gone)
    out: dict = {}
    for a, sym, note, added, auto in rows:
        if (a, sym) in gone_set or (not _all_acct(account) and a != account):
            continue
        o = out.setdefault(sym, {"sym": sym, "note": note, "added_at": added.isoformat() if added else None, "on_hedgeye": sym in hed,
                                 "mine": sym in mine, "auto": False, "accounts": []})
        o["auto"] = o["auto"] or bool(auto)
        if a and a not in o["accounts"]:
            o["accounts"].append(a)
    return {"stocks": sorted(out.values(), key=lambda x: x["sym"]), "removed": sorted({g[1] for g in gone})}


def add_pref(session, d: date, sym: str, note: Optional[str] = None, account: Optional[str] = None) -> dict:
    sym = (sym or "").strip().upper()
    if not sym:
        raise PlanError("Type a symbol.")
    if _all_acct(account):
        raise PlanError("Choose an account first: the stars are kept per account.")
    mine = session.execute(text("SELECT 1 FROM user_my_stock WHERE tos_symbol = :s"), {"s": sym}).first()
    if sym not in hedgeye_names(session, d) and not mine:
        raise PlanError("%s is not bullish on any Hedgeye list today and is not in My stocks, so it cannot be a preferred buy. Add it to My stocks first." % sym)
    session.execute(text("INSERT INTO user_pref_buy (account_short, tos_symbol, note) VALUES (:a, :s, :n) "
                         "ON CONFLICT (account_short, tos_symbol) DO UPDATE SET note = COALESCE(EXCLUDED.note, user_pref_buy.note)"), {"a": account, "s": sym, "n": note})
    session.commit()
    return {"sym": sym}


def remove_pref(session, sym: str, account: Optional[str] = None) -> None:
    sym = (sym or "").strip().upper()
    if _all_acct(account):
        session.execute(text("DELETE FROM user_pref_buy WHERE tos_symbol = :s"), {"s": sym})
    else:
        session.execute(text("DELETE FROM user_pref_buy WHERE tos_symbol = :s AND account_short = :a"), {"s": sym, "a": account})
    session.commit()


def remove_my_stock(session, sym: str) -> None:
    session.execute(text("DELETE FROM user_my_stock WHERE tos_symbol = :s"), {"s": (sym or "").strip().upper()})
    session.commit()


# ---------------------------------------------------------------- calls
def sizes_for(session, d: date, account: str, syms: list) -> dict:
    """The existing amount rules per stock in this account (drv_account_size): {sym: {min, max, unit}} dollars."""
    if not syms:
        return {}
    try:
        rows = session.execute(text("SELECT tos_symbol, min_dollar, max_dollar, unit_dollar FROM drv_account_size "
                                    "WHERE as_of_date = :d AND account_short = :a AND tos_symbol = ANY(:s)"),
                               {"d": d, "a": account, "s": list(syms)}).fetchall()
    except Exception as e:      # table missing on a fresh DB
        log.warning("plan_store.sizes_for: %s", e)
        session.rollback()
        return {}
    f = lambda v: float(v) if v is not None else None
    return {r[0]: {"min": f(r[1]), "max": f(r[2]), "unit": f(r[3])} for r in rows}


def account_default_size(session, d: date, account: str) -> dict:
    """The account's usual per-stock rule (the most common Min / Max / Unit among its amount rules). A stock or ETF with no rule of its own uses it."""
    try:
        rows = session.execute(text("SELECT min_dollar, max_dollar, unit_dollar, COUNT(*) AS n FROM drv_account_size "
                                    "WHERE as_of_date = :d AND account_short = :a AND max_dollar IS NOT NULL "
                                    "GROUP BY 1, 2, 3 ORDER BY n DESC, max_dollar DESC LIMIT 1"), {"d": d, "a": account}).fetchall()
    except Exception as e:      # table missing on a fresh DB
        log.warning("plan_store.account_default_size: %s", e)
        session.rollback()
        return {}
    if not rows:
        return {}
    f = lambda v: float(v) if v is not None else None
    return {"min": f(rows[0][0]), "max": f(rows[0][1]), "unit": f(rows[0][2])}


def calls_for(session, d: date, syms: list) -> dict:
    if not syms:
        return {}
    try:
        rows = session.execute(text("SELECT tos_symbol, final_code FROM drv_actionable WHERE as_of_date = :d AND tos_symbol = ANY(:s)"),
                               {"d": d, "s": list(syms)}).fetchall()
    except Exception as e:      # table missing on a fresh DB
        log.warning("plan_store.calls_for: %s", e)
        session.rollback()
        return {}
    return {r[0]: r[1] for r in rows}


# ---------------------------------------------------------------- page data
def plan_page(session, d: date, account: str) -> dict:
    """Everything the Plan tab needs for one account."""
    problems: list = []
    snap = snapshot(session, d, account, problems)
    row = get_plan_row(session, account)
    syms = list(snap["holdings"].keys())
    info = bd.name_info(session, d, syms, problems) if syms else {}
    now = pc.now_lines(snap["holdings"], info, snap["cash"], style_groups())
    state = "active" if row["active"] else ("draft" if row["draft"] else "none")
    return {"account": account, "state": state, "draft": row["draft"], "active": row["active"], "active_at": row["active_at"],
            "value": snap["value"], "cash": snap["cash"], "snap_date": snap["snap_date"].isoformat() if snap["snap_date"] else None,
            "stale": snap["stale"], "now": now, "classes": pc.CLASSES,
            "sectors": sorted(now["sector"].keys()), "styles": sorted(style_groups().keys()),
            "picks": list_picks(session, account), "problems": problems}


_PC_CACHE: dict = {}


def done_rows(session, d: date, account: str) -> list:
    """Today's Done marks for an account (empty if the table does not exist yet: run `python -m db.init_db`)."""
    try:
        rs = session.execute(text("SELECT p.tos_symbol, p.side, p.amount_usd, p.qty_at_done, p.shares, p.price, "
                                  "(SELECT q.last_price FROM drv_quote q WHERE q.tos_symbol = p.tos_symbol AND q.as_of_date <= :d ORDER BY q.as_of_date DESC LIMIT 1) "
                                  "FROM user_plan_done p WHERE p.account_short = :a AND p.as_of_date = :d ORDER BY p.id"),
                             {"a": account, "d": d}).fetchall()
    except Exception as e:      # table not created yet
        log.warning("plan_store.done_rows: %s", e)
        session.rollback()
        return []
    return [{"sym": r[0], "side": r[1], "amount": float(r[2] or 0.0), "qty_at_done": float(r[3] or 0.0),
             "shares": float(r[4] or 0.0), "price": float(r[5] or 0.0), "now_price": float(r[6] or 0.0)} for r in rs]


def record_done(session, d: date, account: str, sym: str, side: str, amount: float, suggested: Optional[float] = None,
                price: Optional[float] = None, shares: Optional[float] = None) -> dict:
    """The user marked a planned buy / sell Done for `amount` dollars (maybe part of it). Remembers the shares held now."""
    sym = str(sym or "").upper()
    side = "SELL" if str(side).upper() == "SELL" else "BUY"
    if amount is None or float(amount) <= 0:
        raise PlanError("Give the amount that was done.")
    snap = snapshot(session, d, account, [])
    q0 = float((snap["holdings"].get(sym) or {}).get("qty") or 0.0)
    try:
        sg = float(suggested) if suggested not in (None, "") and float(suggested) > 0 else None     # what Actionable suggested, kept to see how often it is followed
        def _pos(v):
            try:
                return float(v) if v not in (None, "") and float(v) > 0 else None
            except (TypeError, ValueError):
                return None
        session.execute(text("INSERT INTO user_plan_done (account_short, tos_symbol, as_of_date, side, amount_usd, qty_at_done, suggested_usd, price, shares) "
                             "VALUES (:a, :s, :d, :sd, :amt, :q, :sg, :px, :sh)"),
                        {"a": account, "s": sym, "d": d, "sd": side, "amt": float(amount), "q": q0, "sg": sg, "px": _pos(price), "sh": _pos(shares)})
        session.commit()
    except Exception as e:      # table not created yet
        session.rollback()
        raise PlanError("The Done table is missing: run  python -m db.init_db  once. (%s)" % str(e).splitlines()[0])
    if side == "BUY":
        mark_bought(session, account, sym)
    _PC_CACHE.clear()
    return {"ok": True, "sym": sym, "side": side, "amount": float(amount)}


def clear_done(session, d: date, account: str, sym: str) -> None:
    try:
        session.execute(text("DELETE FROM user_plan_done WHERE account_short = :a AND as_of_date = :d AND tos_symbol = :s"), {"a": account, "d": d, "s": str(sym).upper()})
        session.commit()
    except Exception as e:
        session.rollback()
        log.warning("plan_store.clear_done: %s", e)
    _PC_CACHE.clear()


# ---- sector rules, waiting-list order, money market fund (2026-12-06, user) -------------------------------------------------------------
_RULE_KEYS = {"cap": "sector_max_at_max", "buffer_units": "cash_buffer_units"}


def rules_get(session) -> dict:
    """{cap, buffer_units, mmf_symbols} from ref_settings (defaults when a key is missing)."""
    out = dict(sg.DEFAULT_RULES)
    out["mmf_symbols"] = list(bd.MMF_DEFAULT)
    try:
        rows = {r[0]: r[1] for r in session.execute(text("SELECT setting_name, setting_value FROM ref_settings WHERE setting_name = ANY(:k)"),
                                                     {"k": list(_RULE_KEYS.values()) + ["mmf_symbols"]}).fetchall()}
    except Exception as e:
        log.warning("rules_get: %s", e)
        session.rollback()
        return out
    for k, name in _RULE_KEYS.items():
        v = rows.get(name)
        if v is None:
            continue
        try:
            out[k] = int(float(v))
        except ValueError:
            pass
    if rows.get("mmf_symbols"):
        out["mmf_symbols"] = [x.strip().upper() for x in str(rows["mmf_symbols"]).split(",") if x.strip()]
    return out


def rules_put(session, body: dict) -> dict:
    for k, name in _RULE_KEYS.items():
        if k not in (body or {}) or body[k] is None:
            continue
        v = body[k]
        if k == "cap":
            v = max(1, int(float(v)))
        else:
            v = max(0, int(float(v)))
        session.execute(text("INSERT INTO ref_settings (setting_name, setting_value, description) VALUES (:n, :v, 'Builder sector rules (2026-12-06)') "
                             "ON CONFLICT (setting_name) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = now()"), {"n": name, "v": str(v)})
    if (body or {}).get("mmf_symbols") is not None:
        syms = ",".join(x.strip().upper() for x in str(body["mmf_symbols"]).split(",") if x.strip())
        session.execute(text("INSERT INTO ref_settings (setting_name, setting_value, description) VALUES ('mmf_symbols', :v, 'Money market fund tickers') "
                             "ON CONFLICT (setting_name) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = now()"), {"v": syms})
    return rules_get(session)


def wait_rank_get(session, account: str) -> dict:
    try:
        return {r[0]: int(r[1]) for r in session.execute(text("SELECT tos_symbol, rank FROM user_wait_rank WHERE account_short = :a"), {"a": account}).fetchall()}
    except Exception as e:      # table missing before db.init_db
        log.warning("wait_rank_get: %s", e)
        session.rollback()
        return {}


def wait_rank_put(session, account: str, order: list) -> dict:
    """Replace the drag order for these symbols (first = top of the waiting list)."""
    for i, sym in enumerate(order or [], start=1):
        session.execute(text("INSERT INTO user_wait_rank (account_short, tos_symbol, rank) VALUES (:a, :s, :r) "
                             "ON CONFLICT (account_short, tos_symbol) DO UPDATE SET rank = EXCLUDED.rank"), {"a": account, "s": str(sym).upper(), "r": i})
    return wait_rank_get(session, account)


def acct_room_page(session, d: date, account: str) -> dict:
    """Actionable screen, ONE account: per symbol what that account holds, the most this one stock can still be bought (Max $), the room left in
    the buckets it falls in (Bucket $), and the planned buy still to do. Uses the account's ACTIVE plan; information only. Same maths as the Builder
    (plan_check.room_for). Rows: stocks held, planned, or with a Buy call today. {state, rows {sym: {...}}, value, cash, spendable}."""
    problems: list = []
    row = get_plan_row(session, account)
    snap = snapshot(session, d, account, problems)
    holdings = snap["holdings"]
    value = float(snap["value"] or 0.0)
    out = {"account": account, "state": "active" if row["active"] else "none", "rows": {}, "problems": problems, "value": value, "cash": snap["cash"]}
    for sym, h in holdings.items():
        v = float(h.get("value") or 0.0)
        if v > 0:
            out["rows"][sym] = {"held": v, "held_pct": (v / value * 100.0) if value else None}
    # 2026-12-22, user: today's Done marks the positions file does not show yet, for every account (with or without a plan):
    # the screen adds them to what it shows as held. Display only.
    for sym, v in pc.done_pending(done_rows(session, d, account), holdings).items():
        for side, key in (("BUY", "done_buy"), ("SELL", "done_sell")):
            if v.get(side, 0.0) > 0:
                out["rows"].setdefault(sym, {})[key] = v[side]
    if not row["active"]:
        return out
    plan = pc.clean_plan(row["active"])
    try:
        all_calls = {r[0]: r[1] for r in session.execute(text("SELECT tos_symbol, final_code FROM drv_actionable WHERE as_of_date = :d"), {"d": d}).fetchall()}
    except Exception as e:      # table missing on a fresh DB
        log.warning("acct_room_page: %s", e)
        session.rollback()
        all_calls = {}
    buy_syms = [s for s, c in all_calls.items() if final_call_side(c) == "buy"]
    picks = [p for p in list_picks(session, account) if p["side"] == "BUY"]
    # planned buy still to do = the saved amount less what has been bought since the plan was saved (shares added x price)
    pend = pc.done_pending(done_rows(session, d, account), holdings)          # marked Done today, not in the positions file yet
    planned = {}
    charge = {}          # sym -> planned dollars still to be charged to ITS sector / class (a group's leftover goes to the member bought)
    for pk in picks:
        mem = pk["members"]
        got = pick_got(mem, holdings, plan["pick_base"], pend)
        # 2026-11-20, user: a group is ONE pool -- a buy of ANY member uses it up, and the others' planned money goes away
        left = max(0.0, float(pk["amount"] or 0.0) - sum(got.values()))
        buyer = max(mem, key=lambda m: got[m]) if len(mem) > 1 and any(got[m] > 0 for m in mem) else None
        for i, m in enumerate(mem):
            planned[m] = {"amount": left, "group": len(mem) > 1, "first": i == 0}
            if len(mem) == 1 or m == buyer:
                charge[m] = left          # a group nobody bought yet charges no sector / class at all
    for m, v in pend.items():                                                  # a stock bought today that was not planned also uses room
        if v.get("BUY", 0.0) > 0:
            planned.setdefault(m, {"amount": 0.0, "group": False, "first": True})
    in_plan = {p["sym"] for p in plan["picks"]}                 # 2026-12-03, user: every pick shows as "in plan", with or without an amount
    syms = sorted(set(holdings) | set(buy_syms) | set(planned) | in_plan)
    done_sold = {m: v["SELL"] for m, v in pend.items() if v.get("SELL", 0.0) > 0}      # marked Done today: counts as sold, so as cash
    info = bd.name_info(session, d, syms, problems) if syms else {}
    cands = [{"sym": s, "bucket": (holdings.get(s) or {}).get("bucket"), "amt": (charge.get(s, 0.0) + (pend.get(s) or {}).get("BUY", 0.0)) if s in planned else 0.0, "pick": False}
             for s in syms]
    room = pc.room_for(plan, {"value": value, "cash": snap["cash"], "holdings": holdings}, cands, info, style_groups(),
                       sizes_for(session, d, account, syms), None, account_default_size(session, d, account), done_sold)
    after, _sold = pc.after_sales({"value": value, "cash": snap["cash"], "holdings": holdings}, done_sold)
    summ = pc.cash_summary(plan, after, info, style_groups())
    tol = min(500.0, 0.005 * value) or 500.0
    for s in syms:
        r = room.get(s)
        if r is None:
            continue
        o = out["rows"].setdefault(s, {})
        o.update({"stock": r["stock"], "bucket": r["bucket"], "max": r["max"], "binding": r["binding"], "bucket_binding": r["bucket_binding"],
                  "levels": r.get("levels") or []})
        if s in planned:
            o["planned"] = planned[s]["amount"] if planned[s]["amount"] >= pc.MIN_ENTRY else 0.0   # under $1,000: no entry
            o["planned_group"] = planned[s]["group"]
        if (pend.get(s) or {}).get("BUY", 0.0) > 0:
            o["done_buy"] = pend[s]["BUY"]
    # planned SELLS (2026-12-03, user): only what the plan itself sets -- a pick whose Target is below what is held (plan_check.plan_sales)
    buying = {m for m, x in planned.items() if x["amount"] > 0}
    sales = pc.plan_sales(plan, value, holdings, buying, pc.size_bounds(plan, {s: (holdings.get(s) or {}).get("bucket") for s in holdings},
                                                                      sizes_for(session, d, account, list(holdings)), account_default_size(session, d, account)))
    for sym in set(sales) | set(done_sold):
        dn = done_sold.get(sym, 0.0)
        if sales.get(sym, 0.0) - dn > 0.5:
            out["rows"].setdefault(sym, {})["planned_sell"] = sales[sym] - dn
        if dn > 0:
            out["rows"].setdefault(sym, {})["done_sell"] = dn
    # marks: in the plan / held but not in it / over the stock's own max / its asset class over target (reported, never assigned to a stock)
    now = pc.now_lines(holdings, info, snap["cash"], style_groups())
    over_cls = {}
    for n in pc.sell_needs(plan, now, value):
        still = n["need"] - sum(v for s, v in sales.items() if (holdings.get(s) or {}).get("bucket") == n["cls"])
        if still >= tol:
            over_cls[n["cls"]] = still
    for sym in syms:
        h = holdings.get(sym) or {}
        held = float(h.get("value") or 0.0)
        o = out["rows"].setdefault(sym, {})
        if sym in in_plan:
            o["in_plan"] = True
        elif held > 0 and in_plan:
            o["not_in_plan"] = True
        mx, _mine = pc.eff_max({"max": (room.get(sym) or {}).get("rule_max")}, plan["my_max"].get(sym))
        if mx is not None and held - mx >= tol:
            o["over_max"] = held - mx
        if held > 0 and h.get("bucket") in over_cls:
            o["cls_over"] = {"cls": h["bucket"], "by": over_cls[h["bucket"]]}
    out["class_over"] = [{"cls": c, "by": v} for c, v in over_cls.items()]
    out["spendable"] = summ["spendable"]
    out["sells"] = summ["sells"]
    # 2026-12-06, user: sector risk rules (room under the sector target + at most N stocks at Max), waiting list, cash buffer / money market fund
    try:
        rules = rules_get(session)
        caps_now = {}
        for sym in set(holdings) | set(buy_syms) | set(planned):
            mx, _m = pc.eff_max({"max": (room.get(sym) or {}).get("rule_max")}, plan["my_max"].get(sym))
            caps_now[sym] = mx
        sz = sizes_for(session, d, account, syms)
        dflt = account_default_size(session, d, account)
        want = set(buy_syms) | {m for m, x in planned.items() if x["amount"] > 0}
        gate = sg.sector_gate(plan, value, holdings, info, caps_now, sz, dflt, want, sales, rules, wait_rank_get(session, account), tol)
        for sym, g in gate["rows"].items():
            out["rows"].setdefault(sym, {})["gate"] = g
        out["sectors"] = gate["sectors"]
        mmf_held = float(snap.get("mmf") or 0.0)      # the fund is counted as cash (builder_data.load_context); the plain cash is what is left
        buys = sum(x["amount"] for x in planned.values())
        out["cash_plan"] = sg.cash_plan(max(0.0, snap["cash"] - mmf_held), mmf_held, buys, (dflt or {}).get("unit") or (dflt or {}).get("min") or 0.0, rules,
                                 value * float((plan.get("cls") or {}).get("Cash") or 0.0) / 100.0)
        out["rules"] = {k: rules[k] for k in ("cap", "buffer_units")}
    except Exception as e:      # advisory only: never break the page
        log.warning("acct_room_page sector gate: %s", e)
    return out


def plan_check_page(session, d: date) -> dict:
    """For the Actionable screen: per symbol, what each ACTIVE plan says about it (information only, never changes a Final
    Call). Per account with an active plan: its sells (holdings in classes above plan), its planned picks / groups, and for
    every Buy call whether it would be over plan there. {rows: {sym: [{account, kind, ...}]}, accounts: [...]}."""
    import time
    states = account_states(session)
    active = sorted(a for a, st in states.items() if st == "active")
    plans = {a: get_plan_row(session, a) for a in active}
    key = (d, tuple((a, plans[a]["active_at"]) for a in active))
    hit = _PC_CACHE.get("k")
    if hit and hit[0] == key and time.time() - hit[1] < 120 and not _picks_changed(session, active, hit[3]):
        return hit[2]
    rows: dict = {}
    accounts = []
    sg = style_groups()
    try:
        all_calls = {r[0]: r[1] for r in session.execute(text("SELECT tos_symbol, final_code FROM drv_actionable WHERE as_of_date = :d"), {"d": d}).fetchall()}
    except Exception as e:      # table missing on a fresh DB
        log.warning("plan_check_page: %s", e)
        session.rollback()
        all_calls = {}
    buy_syms = [s for s, c in all_calls.items() if final_call_side(c) == "buy"]
    for acct in active:
        plan = pc.clean_plan(plans[acct]["active"])
        problems: list = []
        snap = snapshot(session, d, acct, problems)
        picks = list_picks(session, acct)
        syms = sorted(set(snap["holdings"]) | set(buy_syms) | {m for pk in picks for m in pk["members"]})
        info = bd.name_info(session, d, syms, problems) if syms else {}
        now = pc.now_lines(snap["holdings"], info, snap["cash"], sg)
        value = snap["value"]
        spend = pc.cash_to_spend(snap["cash"], 0.0, value, plan)
        accounts.append({"account": acct, "active_at": plans[acct]["active_at"], "cash_to_spend": spend, "stale": snap["stale"]})
        used = {"cls": {}, "sector": {}, "style": {}, "beta": {}, "quad": {}}
        left = {(r["kind"], r["key"]): r for r in pc._line_rows(plan, value, now, used)}
        # sells (2026-12-03, user): only the plan's own sales -- a pick whose Target is below what is held
        _hb = {s: (h or {}).get("bucket") for s, h in snap["holdings"].items()}
        for sym, amt in pc.plan_sales(plan, value, snap["holdings"], (), pc.size_bounds(plan, _hb, sizes_for(session, d, acct, list(_hb)),
                                                                                   account_default_size(session, d, acct))).items():
            h = snap["holdings"][sym]
            rows.setdefault(sym, []).append({"account": acct, "kind": "sell", "cls": h.get("bucket"), "all": amt >= float(h["value"]) - 1.0,
                                             "need": amt, "value": float(h["value"])})
        # planned picks / groups
        for pk in picks:
            if pk["side"] != "BUY":
                continue
            for m in pk["members"]:
                rows.setdefault(m, []).append({"account": acct, "kind": "group" if len(pk["members"]) > 1 else "pick",
                                               "members": pk["members"], "amount": pk["amount"]})
        # every Buy call: would a buy be over plan here? (a line with no room left, or no cash left)
        for sym in buy_syms:
            ln = pc._lines_of(sym, (snap["holdings"].get(sym) or {}).get("bucket"), info, sg)
            if not ln["cls"] or ln["cls"] == "Cash":
                continue
            over, fits = [], None
            def look(kind, key):
                nonlocal fits
                r = left.get((kind, key))
                if r is None:
                    return
                if r["left"] <= 0:
                    over.append({"line": r.get("label") or key, "over": -r["left"]})
                fits = r["left"] if fits is None else min(fits, r["left"])
            look("cls", ln["cls"])
            look("sector", ln["sector"])
            for k in ln["style"]:
                look("style", k)
            look("beta", ln["beta"])
            for k in ln["quad"]:
                look("quad", k)
            fits = max(0.0, min(fits if fits is not None else spend, spend))
            if over or spend <= 0:
                rows.setdefault(sym, []).append({"account": acct, "kind": "buy", "over": over, "fits": fits, "cash": spend <= 0})
    out = {"as_of": d.isoformat(), "accounts": accounts, "rows": rows}
    _PC_CACHE["k"] = (key, time.time(), out, _picks_sig(session, active))
    return out


DEFAULT_VERSION = "Main"


def _vname(name) -> str:
    return (str(name or "").strip()[:40]) or DEFAULT_VERSION


def list_versions(session, account: str) -> dict:
    """{versions: [{name, saved_at}], checked: name or None}. Newest first. The checked one is the plan the warnings use."""
    rows = session.execute(text("SELECT name, saved_at FROM user_plan_version WHERE account_short = :a ORDER BY saved_at DESC"),
                           {"a": account}).fetchall()
    r = session.execute(text("SELECT active_name, active IS NOT NULL FROM user_plan WHERE account_short = :a"), {"a": account}).fetchone()
    checked = r[0] if (r and r[1]) else None
    return {"versions": [{"name": x[0], "saved_at": x[1].isoformat() if x[1] else None} for x in rows], "checked": checked}


def get_version(session, account: str, name: str) -> Optional[dict]:
    r = session.execute(text("SELECT plan FROM user_plan_version WHERE account_short = :a AND name = :n"),
                        {"a": account, "n": _vname(name)}).fetchone()
    return _j(r[0]) if r else None


def save_version(session, account: str, name: str, plan: dict) -> str:
    """Keep a named version. Kept as a saved version."""
    n, p = _vname(name), pc.clean_plan(plan)
    session.execute(text("INSERT INTO user_plan_version (account_short, name, plan) VALUES (:a, :n, CAST(:p AS JSONB)) "
                         "ON CONFLICT (account_short, name) DO UPDATE SET plan = EXCLUDED.plan, saved_at = now()"),
                    {"a": account, "n": n, "p": json.dumps(p)})
    session.commit()
    return n


def save_and_check(session, d: date, account: str, plan: dict, name: Optional[str] = None) -> dict:
    """ONE save: keeps the limits, planned buys and ticked lists as version `name` AND makes it the checked plan (the top-bar
    warning, the To do list, Actionable). A plan that cannot be checked yet (e.g. classes do not add to 100) is still saved.
    Returns {saved, checking, name, problems, warning, changes}."""
    n = save_version(session, account, name, plan)
    errs = pc.validate_plan(plan)
    if errs:
        res = {"saved": True, "checking": False, "name": n, "problems": errs, "warning": None, "changes": []}
    else:
        r = activate(session, account, plan)
        session.execute(text("UPDATE user_plan SET active_name = :n WHERE account_short = :a"), {"a": account, "n": n})
        session.commit()
        _PC_CACHE.clear()
        res = {"saved": True, "checking": True, "name": n, "problems": [], "changes": r["changes"],
               "warning": None}
    return res


def delete_plan(session, account: str, name: Optional[str] = None) -> None:
    """Delete one saved version. If it was the checked one, the checks for this account stop and its planned buys are cleared.
    (The account's My stocks list is kept.)"""
    n = _vname(name)
    session.execute(text("DELETE FROM user_plan_version WHERE account_short = :a AND name = :n"), {"a": account, "n": n})
    r = session.execute(text("SELECT active_name FROM user_plan WHERE account_short = :a AND active IS NOT NULL"), {"a": account}).fetchone()
    if r and (r[0] or DEFAULT_VERSION) == n:
        session.execute(text("DELETE FROM user_plan_pick WHERE account_short = :a"), {"a": account})
        session.execute(text("DELETE FROM user_plan WHERE account_short = :a"), {"a": account})
    session.commit()
    _PC_CACHE.clear()


def _picks_sig(session, active: list):
    r = session.execute(text("SELECT COUNT(*), COALESCE(SUM(amount_usd), 0), MAX(made_at) FROM user_plan_pick WHERE account_short = ANY(:a)"), {"a": list(active)}).fetchone()
    return (r[0], float(r[1] or 0), str(r[2]))


def _picks_changed(session, active: list, sig) -> bool:
    return _picks_sig(session, active) != sig


def pick_got(mem: list, holdings: dict, pick_base: dict, pend: dict) -> dict:
    """Dollars of each member bought since the plan was saved: shares added x price (positions file) plus Done marks the file does not show yet."""
    got = {}
    for m in mem:
        h = holdings.get(m) or {}
        base = (pick_base or {}).get(m)
        got[m] = (max(0.0, float(h.get("qty") or 0.0) - base) * float(h.get("price") or 0.0) if base is not None else 0.0) + (pend.get(m) or {}).get("BUY", 0.0)
    return got


def _buy_picks_from_grid(plan: dict, saved: list) -> list:
    """2026-11-17: the unsaved grid's picks as BUY picks (same grouping as sync_buy_picks, but nothing is written). Ticks are kept
    for a pick that already exists; the saved SELL ticks stay."""
    groups, order = {}, []
    for pk in (plan or {}).get("picks") or []:
        if not pk.get("sym"):
            continue
        g = pk.get("grp") or ""
        key = ("g", g) if g else ("s", pk["sym"])
        if key not in groups:
            groups[key] = {"members": [], "amount": 0.0}
            order.append(key)
        groups[key]["members"].append(str(pk["sym"]).upper())
        groups[key]["amount"] = max(groups[key]["amount"], float(pk.get("amt") or 0.0))
    old = {frozenset(p["members"]): p for p in saved if p["side"] == "BUY"}
    out = [p for p in saved if p["side"] == "SELL"]
    for k in order:
        it = groups[k]
        if it["amount"] > 0:
            ex = old.get(frozenset(it["members"]))
            out.append({"id": ex["id"] if ex else None, "side": "BUY", "members": it["members"], "amount": it["amount"],
                        "ticked": bool(ex and ex["ticked"])})
    return out


def todo_page(session, d: date, account: str, plan: Optional[dict] = None) -> dict:
    """Everything the To do tab needs: sells, buys with Actionable's call, what is left. With `plan` (the unsaved screen) it is
    a preview of that plan; nothing is saved."""
    problems: list = []
    row = get_plan_row(session, account)
    active = pc.clean_plan(plan) if plan is not None else row["active"]   # the same shape activate() stores
    if not active:
        return {"account": account, "state": "none", "problems": problems}
    row = dict(row, active=active)
    snap = snapshot(session, d, account, problems)
    picks = list_picks(session, account)
    if plan is not None:
        picks = _buy_picks_from_grid(plan, picks)
    syms = sorted(set(snap["holdings"].keys()) | {m for pk in picks for m in pk["members"]})
    info = bd.name_info(session, d, syms, problems) if syms else {}
    calls = calls_for(session, d, syms)
    pend = pc.done_pending(done_rows(session, d, account), snap["holdings"])
    pb = pc.clean_plan(row["active"])["pick_base"]
    for pk in picks:                              # what was bought (a Done mark, or shares added since the plan was saved) comes off the to-do amount;
        if pk["side"] == "BUY":                   # a buy of ANY member of a buy-one-of group uses up the group's one amount
            got = pick_got(pk["members"], snap["holdings"], pb, pend)
            pk["amount"] = max(0.0, float(pk["amount"] or 0.0) - sum(got.values()))
            if len(pk["members"]) > 1 and any(v > 0 for v in got.values()):
                pk["members"] = [max(pk["members"], key=lambda m: got[m])]     # the stock actually bought carries it to its own sector / class
    out = pc.todo(row["active"], {"value": snap["value"], "cash": snap["cash"], "holdings": snap["holdings"]},
                  picks, calls, info, style_groups(), final_call_side, sizes_for(session, d, account, syms), assume_sells=True, warn_only=True, prefs=pref_syms(session),
                  default_cap=account_default_size(session, d, account))
    out.update({"account": account, "state": "active", "active_at": row.get("active_at"), "plan": row["active"], "preview": plan is not None,
                "snap_date": snap["snap_date"].isoformat() if snap["snap_date"] else None, "stale": snap["stale"],
                "problems": problems})
    return out
