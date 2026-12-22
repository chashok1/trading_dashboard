"""Portfolio Builder data loaders (read-only SELECTs). Turns database rows into the plain dicts
that etl/builder_engine.py expects. Every loader tolerates a missing / empty table and says so
in the returned `problems` list instead of crashing (the DDL and seed are applied by the user).
"""
from __future__ import annotations

import json
import logging
from datetime import date, timedelta
from typing import Optional

from sqlalchemy import text

from etl.derive_model_portfolio import (
    PB_PARAMS, BUCKETS, swings, beta_vs_spy, momentum, above_trend, horizon_quad_mix, outlook_key,
)
from etl.position_value import latest_quotes, revalue

log = logging.getLogger(__name__)

SPY = "SPY"
_AC_ALIAS = {"Equities": "Equities", "Fixed Income": "Fixed Income", "Commodities": "Commodities", "Gold": "Gold",
             "Crypto": "Crypto", "FX": "Currency", "USD": "Currency", "Cash": "Cash"}


def _q(session, sql: str, params: Optional[dict] = None, problems: Optional[list] = None, what: str = ""):
    """Run a SELECT inside a savepoint; a missing table / column returns [] and logs a problem."""
    try:
        with session.begin_nested():
            return session.execute(text(sql), params or {}).fetchall()
    except Exception as e:  # missing table before init_db, etc.
        if problems is not None:
            problems.append("%s unavailable (%s)" % (what or "query", type(e).__name__))
        log.warning("builder_data: %s failed: %s", what or sql[:40], e)
        return []


# 2026-12-15: the Actionable screen's account header / plan check / to-do each build the account context once per
# account (~20), and every build re-ran the same fund list, outlook, quad and category-map queries (~750 queries,
# 2-3 s). These market-wide, date-keyed reads are reused for 30 s. Needs a real database connection to key on, so a
# stand-in session (tests) is never cached.
_MEMO: dict = {}
_MEMO_TTL = 30.0


def _memo(session, key, fn, problems: Optional[list] = None):
    """fn(problems_list) -> value, reused for _MEMO_TTL seconds; the problems it found are replayed to every caller."""
    import copy
    import time
    try:
        k = (id(session.get_bind()),) + tuple(key)
    except Exception:
        k = None
    now = time.monotonic()
    hit = _MEMO.get(k) if k else None
    if hit and now - hit[0] < _MEMO_TTL:
        val, probs = hit[1], hit[2]
    else:
        probs: list = []
        val = fn(probs)
        if k:
            if len(_MEMO) > 200:
                _MEMO.clear()
            _MEMO[k] = (now, val, probs)
    if problems is not None:
        problems.extend(probs)
    return copy.deepcopy(val)


def _j(v):
    if isinstance(v, str):
        try:
            return json.loads(v)
        except Exception:
            return None
    return v


def _num(v) -> Optional[float]:
    try:
        return None if v is None else float(v)
    except (TypeError, ValueError):
        return None


# ---------------------------------------------------------------------------
# Prices
# ---------------------------------------------------------------------------
def load_closes(session, syms: list, d: date, problems: Optional[list] = None) -> dict:
    """{sym: {date: close}} up to d. hist_quote_daily (long Yahoo history, if it ever has data) fills
    older dates; our own drv_quote close wins on any day both have."""
    out: dict = {s: {} for s in syms}
    if not syms:
        return out
    for r in _q(session, "SELECT symbol, obs_date, close FROM hist_quote_daily WHERE symbol = ANY(:s) "
                         "AND obs_date <= :d AND close IS NOT NULL", {"s": syms, "d": d}, None, "hist_quote_daily"):
        out[r[0]][r[1]] = float(r[2])
    for r in _q(session, "SELECT tos_symbol, as_of_date, last_price FROM drv_quote WHERE tos_symbol = ANY(:s) "
                         "AND as_of_date <= :d AND last_price IS NOT NULL", {"s": syms, "d": d}, problems, "drv_quote"):
        out[r[0]][r[1]] = float(r[2])
    return out


def load_trend_history(session, syms: list, d: date) -> dict:
    out: dict = {s: {} for s in syms}
    for r in _q(session, "SELECT tos_symbol, as_of_date, a_trend_value FROM drv_technicals WHERE tos_symbol = ANY(:s) "
                         "AND as_of_date <= :d AND a_trend_value IS NOT NULL", {"s": syms, "d": d}, None, "trend history"):
        out[r[0]][r[1]] = float(r[2])
    return out


# ---------------------------------------------------------------------------
# Fund list + measures (used by the preview)
# ---------------------------------------------------------------------------
def fund_metrics(session, d: date, problems: Optional[list] = None, uni_rows: Optional[list] = None) -> dict:
    """{sym: fund dict} for every fund in ref_pb_universe (or in uni_rows, same column order: the source pool),
    eligible flag + reason, measures and tags."""
    if uni_rows is None:
        return _memo(session, ("fund_metrics", d), lambda pr: _fund_metrics(session, d, pr, None), problems)
    return _fund_metrics(session, d, problems, uni_rows)


def _fund_metrics(session, d: date, problems: Optional[list] = None, uni_rows: Optional[list] = None) -> dict:
    problems = problems if problems is not None else []
    uni = uni_rows if uni_rows is not None else _q(
        session, "SELECT tos_symbol, bucket, area, outlook_category, outlook_sub, active, note "
                 "FROM ref_pb_universe", None, problems, "ref_pb_universe")
    if not uni:
        if uni_rows is not None:
            return {}      # an explicit empty name list (e.g. a plan with no picks yet) is not a missing fund list
        problems.append("Fund list is empty: run python -m db.init_db and apply db/seeds_portfolio_builder.sql")
        return {}
    syms = [r[0] for r in uni]
    in_syms = {r[0] for r in _q(session, "SELECT tos_symbol FROM drv_symbols WHERE as_of_date = :d AND tos_symbol = ANY(:s)",
                                {"d": d, "s": syms}, problems, "drv_symbols")}
    tech = {r[0]: r for r in _q(session, "SELECT tos_symbol, last_price, volume, a_trend_value FROM drv_technicals "
                                         "WHERE as_of_date = :d AND tos_symbol = ANY(:s)", {"d": d, "s": syms}, problems, "drv_technicals")}
    # liquidity: MEDIAN daily volume over the last ~20 trading days (the anchor day is often a part-day TOSL
    # export, so one day's volume would call every fund illiquid) x today's price.
    med_vol = {r[0]: _num(r[1]) for r in _q(session, "SELECT tos_symbol, percentile_cont(0.5) WITHIN GROUP (ORDER BY volume) "
                                                    "FROM drv_technicals WHERE tos_symbol = ANY(:s) AND as_of_date <= :d "
                                                    "AND as_of_date > CAST(:d AS DATE) - 30 AND volume > 0 GROUP BY tos_symbol",
                                            {"d": d, "s": syms}, None, "volume history")}
    quote = {r[0]: _num(r[1]) for r in _q(session, "SELECT tos_symbol, last_price FROM drv_quote WHERE as_of_date = :d "
                                                   "AND tos_symbol = ANY(:s)", {"d": d, "s": syms}, problems, "drv_quote")}
    outl = {r[0]: r for r in _q(session, "SELECT tos_symbol, rr_outlook, etf_outlook, call_outlook FROM drv_outlooks "
                                        "WHERE as_of_date = :d AND tos_symbol = ANY(:s)", {"d": d, "s": syms}, None, "drv_outlooks")}
    styl = {r[0]: _j(r[1]) or [] for r in _q(session, "SELECT tos_symbol, style_stances FROM drv_macro_score "
                                                      "WHERE as_of_date = :d AND tos_symbol = ANY(:s)", {"d": d, "s": syms}, None, "drv_macro_score")}
    fcall = {r[0]: r[1] for r in _q(session, "SELECT tos_symbol, final_code FROM drv_actionable WHERE as_of_date = :d "
                                            "AND tos_symbol = ANY(:s)", {"d": d, "s": syms}, None, "drv_actionable")}
    closes = load_closes(session, syms + [SPY], d, problems)
    spy = closes.get(SPY) or {}
    spy_dates = sorted(spy)
    funds: dict = {}
    for sym, bucket, area, ocat, osub, active, note in uni:
        price = quote.get(sym)
        if price is None and sym in tech:
            price = _num(tech[sym][1])
        reason = None
        adv = None
        if not active:
            reason = "Not buyable yet" + (": %s" % note if note else "")
        elif sym not in in_syms:
            reason = "Not in today's TOS export"
        elif price is None:
            reason = "No price today"
        else:
            vol = med_vol.get(sym)
            adv = (vol * price) if vol is not None else None
            if adv is None:
                reason = "No volume data"
            elif adv < PB_PARAMS["min_traded_value"]:
                reason = "Trades under $%s a day" % format(int(PB_PARAMS["min_traded_value"]), ",")
        series = [closes[sym][k] for k in sorted(closes.get(sym, {}))]
        b, bw = beta_vs_spy(closes.get(sym, {}), spy, spy_dates) if sym != SPY else (1.0, 0)
        o = outl.get(sym)
        trend = _num(tech[sym][3]) if sym in tech else None
        funds[sym] = {
            "sym": sym, "bucket": bucket, "area": area, "outlook_cat": ocat, "outlook_sub": osub,
            "eligible": reason is None, "reason": reason, "price": price, "adv": adv, "listed": bool(active),
            "vol63": swings(series), "beta": b, "beta_window": bw, "mom": momentum(series),
            "above_trend": above_trend(price, trend), "n_closes": len(series),
            "hedgeye": {"rr": o[1] if o else None, "etf": o[2] if o else None, "call": o[3] if o else None},
            "styles": [x.get("label") for x in styl.get(sym, []) if isinstance(x, dict) and x.get("label")],
            "final_code": fcall.get(sym),
        }
    return funds


# ---------------------------------------------------------------------------
# Source pool: names Hedgeye's own lists are bullish on (PS, GOANY, II, CALL, ETF, SSS, RR)
# ---------------------------------------------------------------------------
SOURCE_LABELS = {"PS": "Portfolio Selector", "GOANY": "Go-Anywhere ETFs", "II": "Investment Ideas", "CALL": "Calls",
                 "ETF": "ETF Pro", "SSS": "Signal Strength", "RR": "Risk Ranges"}


def source_bullish(code: str, outlook, weight, sign) -> bool:
    """One rule per source for 'Hedgeye is bullish on it'. PS / GOANY: on the list is enough."""
    o = str(outlook or "").strip().lower()
    if code in ("PS", "GOANY"):
        return True
    if code in ("II", "ETF", "RR"):
        return o in ("bullish", "long")
    if code == "CALL":
        return o in ("bullish", "long") or (_num(weight) is not None and _num(weight) > 0)
    if code == "SSS":
        return sign is not None and sign > 0
    return False


def hedgeye_bullish(session, d: date, problems: Optional[list] = None) -> set:
    """Every name any Hedgeye list is bullish on today (one rule per list: source_bullish)."""
    out: set = set()
    for code, sym, outlook, weight, sign in _q(
            session, "SELECT source_code, tos_symbol, outlook, weight, signal_sign FROM drv_source_standing "
                     "WHERE as_of_date = :d AND on_list AND source_code = ANY(:c)", {"d": d, "c": list(SOURCE_LABELS)},
            problems, "drv_source_standing"):
        if sym and source_bullish(code, outlook, weight, sign):
            out.add(sym)
    return out


def source_pool(session, d: date, sources: list, problems: Optional[list] = None) -> dict:
    """{tos_symbol: [source codes]} of every on-list, bullish name in the chosen sources (drv_source_standing)."""
    codes = [c for c in (sources or []) if c in SOURCE_LABELS]
    if not codes:
        return {}
    rows = _q(session, "SELECT source_code, tos_symbol, outlook, weight, signal_sign FROM drv_source_standing "
                       "WHERE as_of_date = :d AND on_list AND source_code = ANY(:c)", {"d": d, "c": codes},
              problems, "drv_source_standing")
    pool: dict = {}
    for code, sym, outlook, weight, sign in rows:
        if sym and source_bullish(code, outlook, weight, sign):
            pool.setdefault(sym, [])
            if code not in pool[sym]:
                pool[sym].append(code)
    return {k: sorted(v) for k, v in pool.items()}


def source_names(session, d: date, sources: list, problems: Optional[list] = None, account: Optional[str] = None,
                 call_days: Optional[int] = None, extra: Optional[list] = None) -> list:
    """extra = symbols to return even when they are on none of the lists (a symbol typed in the Builder).
    Every name on the ticked lists (Hedgeye lists, HELD = what the account holds),
    bullish or not, mapped or not: one row per name with its lists, asset class, factors and a status. 'usable'
    means the Builder can buy it (price, volume, in today's TOS export); a missing asset class does not block it
    because the user can assign one."""
    problems = problems if problems is not None else []
    codes = [c for c in (sources or []) if c in SOURCE_LABELS]
    on: dict = {}
    bull: set = set()
    # 2026-12-02, user-directed: "Call days". Calls arrive every day, so with call_days = N the Calls list is every name whose
    # NEWEST call in the last N calendar days (up to the picked date) is Bullish, not just today's carried-forward standing.
    win_calls = bool(call_days and call_days > 0 and "CALL" in codes)
    if codes:
        for code, sym, outlook, weight, sign in _q(
                session, "SELECT source_code, tos_symbol, outlook, weight, signal_sign FROM drv_source_standing "
                         "WHERE as_of_date = :d AND on_list AND source_code = ANY(:c)", {"d": d, "c": codes},
                problems, "drv_source_standing"):
            if win_calls and code == "CALL":
                continue
            if not sym or not source_bullish(code, outlook, weight, sign):
                continue
            on.setdefault(sym, set()).add(code)
            bull.add(sym)
    if win_calls:
        for sym, outlook in _q(
                session, "SELECT DISTINCT ON (tos_symbol) tos_symbol, outlook FROM hist_call "
                         "WHERE snapshot_date > :d0 AND snapshot_date <= :d AND tos_symbol IS NOT NULL "
                         "ORDER BY tos_symbol, snapshot_date DESC",
                {"d": d, "d0": d - timedelta(days=int(call_days))}, problems, "hist_call"):
            if sym and str(outlook or "").strip().lower() in ("bullish", "long"):
                on.setdefault(sym, set()).add("CALL")
                bull.add(sym)
    uni_bucket: dict = {}
    if "HELD" in (sources or []) and account and account != "ALL":
        g = account_groups(session, problems).get(account)
        pos = account_positions(session, g, d) if g else None
        for sym in ((pos or {}).get("holdings") or {}):
            on.setdefault(sym, set()).add("HELD")
            bull.add(sym)
    if "MINE" in (sources or []):         # 2026-12-02, user: the user's own stocks stay until removed, even when Hedgeye lists them
        for (sym,) in _q(session, "SELECT tos_symbol FROM user_my_stock", None, problems, "user_my_stock"):
            on.setdefault(sym, set()).add("MINE")
            bull.add(sym)
    mine_syms = {r[0] for r in _q(session, "SELECT tos_symbol FROM user_my_stock", None, None, "user_my_stock")}
    if account and str(account).upper() != "ALL":        # 2026-12-22: stars are per account
        pref_rows = _q(session, "SELECT tos_symbol, auto FROM user_pref_buy WHERE account_short = :a", {"a": account}, None, "user_pref_buy")
    else:
        pref_rows = _q(session, "SELECT tos_symbol, auto FROM user_pref_buy", None, None, "user_pref_buy")
    pref_syms = {r[0] for r in pref_rows}
    pref_auto = {r[0] for r in pref_rows if r[1]}
    if "PREF" in (sources or []) and pref_syms:   # 2026-12-21, user: a star counts while Hedgeye is bullish on it, or it is in My stocks, or it was starred by a buy / holding
        for sym in pref_syms & (hedgeye_bullish(session, d, problems) | mine_syms | pref_auto):
            on.setdefault(sym, set()).add("PREF")
            bull.add(sym)
    if "ACT" in (sources or []):          # 2026-11-17, user: every stock the Actionable screen gives a buy- or sell-side Final Call
        for (sym,) in _q(session, "SELECT tos_symbol FROM drv_actionable WHERE as_of_date = :d AND final_side IN ('buy', 'sell')",
                         {"d": d}, problems, "drv_actionable"):
            on.setdefault(sym, set()).add("ACT")
            bull.add(sym)
    if "LT" in (sources or []):           # 2026-11-18, user: the long-term notes (Hold names; Avoid names are listed too but are never counted as bullish)
        for sym, direction in _q(session, "SELECT tos_symbol, direction FROM ref_conviction_hold WHERE status = 'ACTIVE'",
                                 None, problems, "ref_conviction_hold"):
            on.setdefault(sym, set()).add("LT")
            if str(direction or "HOLD").upper() != "AVOID":
                bull.add(sym)
    if "WATCH" in (sources or []):        # 2026-11-18, user: everything on the 🔔 watch list
        for (sym,) in _q(session, "SELECT tos_symbol FROM ref_watch WHERE status = 'ACTIVE'", None, problems, "ref_watch"):
            on.setdefault(sym, set()).add("WATCH")
            bull.add(sym)
    for sym in (extra or []):             # 2026-12-03, user: any stock / ETF can be picked, on a list or not
        on.setdefault(sym, set())
    if not on:
        return []
    info = name_info(session, d, sorted(on), problems, uni_bucket)
    act = {r[0]: {"label": r[1], "code": r[2], "side": r[3]} for r in _q(
        session, "SELECT tos_symbol, final_action, final_code, final_side FROM drv_actionable WHERE as_of_date = :d AND tos_symbol = ANY(:s)",
        {"d": d, "s": sorted(on)}, problems, "drv_actionable")}     # 2026-11-17, user: the Actionable Final Call as a column / filter
    # 2026-12-03, user: the symbol's hover text -- company name and every Hedgeye list it is on today (ticked here or not)
    company = dict(_q(session, "SELECT DISTINCT ON (tos_symbol) tos_symbol, company_name FROM hist_y WHERE tos_symbol = ANY(:s) "
                               "AND company_name IS NOT NULL ORDER BY tos_symbol, snapshot_date DESC",
                      {"s": sorted(on)}, problems, "hist_y"))
    today: dict = {}
    for sym, code, outlook in _q(session, "SELECT tos_symbol, source_code, outlook FROM drv_source_standing "
                                          "WHERE as_of_date = :d AND on_list AND tos_symbol = ANY(:s) ORDER BY 1, 2",
                                 {"d": d, "s": sorted(on)}, problems, "drv_source_standing"):
        today.setdefault(sym, []).append([code, outlook])
    trend = _trend_range(session, d, sorted(on), problems)   # 2026-12-07, user: Td / Tn / range bar next to the symbol
    out = []
    for sym in sorted(on):
        out.append(dict(info[sym], **trend.get(sym, {}), sources=sorted(on[sym]), bullish=sym in bull, act=act.get(sym),
                        pref=sym in pref_syms, mine=sym in mine_syms, company=company.get(sym), today=today.get(sym) or []))
    return out


def _trend_range(session, d: date, syms: list, problems: Optional[list] = None) -> dict:
    """Per symbol: td / tn = price above (1), below (-1) or on (0) the Trade / Trend line; rr_pos 0..1 inside the
    Hedgeye risk range (same rules as the dashboard's Macro Rail). A value we do not have is left out."""
    from api._helpers import rr_pos
    args = {"d": d, "s": syms}
    tech = {r[0]: r[1:] for r in _q(session, "SELECT tos_symbol, last_price, a_trade_value, a_trend_value FROM drv_technicals "
                                             "WHERE as_of_date = :d AND tos_symbol = ANY(:s)", args, problems, "drv_technicals")}
    quote = {r[0]: r[1] for r in _q(session, "SELECT tos_symbol, last_price FROM drv_quote "
                                             "WHERE as_of_date = :d AND tos_symbol = ANY(:s)", args, problems, "drv_quote")}
    rng = {r[0]: r[1:] for r in _q(session, "SELECT tos_symbol, lrr, trr FROM drv_rr "
                                            "WHERE as_of_date = :d AND tos_symbol = ANY(:s)", args, problems, "drv_rr")}
    out = {}
    for sym in syms:
        t_last, trade, trend = tech.get(sym) or (None, None, None)
        last = quote.get(sym) if quote.get(sym) is not None else t_last
        if last is None:
            continue
        row = {}
        for key, line in (("td", trade), ("tn", trend)):
            if line is not None:
                row[key] = (float(last) > float(line)) - (float(last) < float(line))
        lrr, trr = rng.get(sym) or (None, None)
        pos = rr_pos(last, lrr, trr)
        if pos is not None:
            row.update(rr_pos=pos, lrr=float(lrr), trr=float(trr), last=float(last))
        out[sym] = row
    return out


def _quad_word(v) -> Optional[str]:
    s = str(v or "").strip().lower()
    if not s:
        return None
    return "bull" if s.startswith("bull") else ("bear" if s.startswith("bear") else "neutral")


def name_info(session, d: date, syms: list, problems: Optional[list] = None, uni_bucket: Optional[dict] = None) -> dict:
    """{sym: info} for any symbols: asset class, sector, beta, style tags, Quad view per Quad (Q1..Q4 as bull / neutral /
    bear, taken from the symbol's sector or asset class: Hedgeye gives no per-stock Quad view), and whether the Builder
    can buy it ('usable'). A missing asset class never blocks: the user can assign one."""
    problems = problems if problems is not None else []
    uni_bucket = uni_bucket or {}
    ac, sec = _category_maps(session, d)
    om = outlook_map(session, problems)
    own = {r[0]: next((x for x in r[1:] if x), None) for r in _q(
        session, "SELECT tos_symbol, rr_outlook, etf_outlook, call_outlook FROM drv_outlooks "
                 "WHERE as_of_date = :d AND tos_symbol = ANY(:s)", {"d": d, "s": list(syms)}, None, "drv_outlooks")}
    uni, bucket_of = [], {}
    for sym in syms:
        b = _bucket_of(ac.get(sym))
        if b not in BUCKETS and uni_bucket.get(sym) in BUCKETS:
            b = uni_bucket[sym]
        bucket_of[sym] = b if b in BUCKETS else None
        uni.append((sym, b, sec.get(sym) or b, "Asset Class", b, True, None))   # active=True: class gaps do not block
    funds = fund_metrics(session, d, problems, uni_rows=uni)
    mm = money_market_symbols(session)      # 2026-12-07, user: money market funds read Cash (not a pickable class)
    bucket_of.update({s: "Cash" for s in syms if s.rstrip("*").upper() in mm})
    ind = {r[0]: r[1] for r in _q(session, "SELECT ticker, industry FROM ref_sector WHERE ticker = ANY(:s) AND industry IS NOT NULL",
                                  {"s": list(syms)}, problems, "ref_sector")}
    # 2026-12-09, user: the Hedgeye analyst who owns the name on the CURRENT Signal Strength list (newest list at or before
    # the date). The file's names have slips / missing spaces, so each one is cleaned to the real analyst name (etl/analyst_names.py).
    from etl.analyst_lookup import analyst_map
    try:
        with session.begin_nested():
            amap = analyst_map(session, d, syms)      # list -> The Call's section -> industry-peer estimate
    except Exception as e:
        log.warning("name_info: analyst lookup failed: %s", e)
        amap = {}
    analyst = {k: v[0] for k, v in amap.items()}
    analyst_src = {k: v[1] for k, v in amap.items()}
    out = {}
    for sym in syms:
        f = funds.get(sym) or {}
        b, sector = bucket_of[sym], sec.get(sym)
        if b == "Equities" and sector and sector not in ("Unmapped", "Other"):
            cat, sub = "Equity Sectors", sector
        elif b == "Equities":
            cat, sub = "Asset Class", "Equities"
        else:
            cat, sub = "Asset Class", ("USD" if b == "Currency" else b)
        q = om.get(outlook_key(cat, sub)) if b else None
        reason = f.get("reason")
        out[sym] = {"sym": sym, "bucket": b, "sector": sector, "industry": ind.get(sym), "analyst": analyst.get(sym), "analyst_src": analyst_src.get(sym), "outlook": own.get(sym), "usable": True, "status": "Usable" if reason is None else "Usable (%s)" % reason,
                    "quad": [_quad_word(x) for x in q] if q else [None] * 4,
                    "beta": f.get("beta"), "styles": f.get("styles") or [], "final_code": f.get("final_code"),
                    "mom": f.get("mom"), "above_trend": f.get("above_trend"), "price": f.get("price")}
    return out


def exposure(values: dict, info: dict, base: Optional[float] = None) -> dict:
    """Percent of the money in each factor. values = {sym: dollars}; info = name_info rows. Percent basis = `base` dollars
    (2026-11-14: the whole account, so a Target typed here means the same thing the plan check reads); with no base, the money
    in the names given. Styles / Quad can overlap, so rows need not add up."""
    from etl.derive_model_portfolio import FLAVOURS
    STYLE_GROUPS = {k: {t.lower() for t in v} for k, v in FLAVOURS.items() if v}
    tot = sum(v for s, v in values.items() if v > 0)
    out = {"total": tot, "beta": None, "asset": {}, "sector": {}, "style": {}, "quad": {}, "lowbeta": 0.0, "highbeta": 0.0, "midbeta": 0.0, "nobeta": 0.0, "nostyle": 0.0}
    if tot <= 0:
        return out
    bsum = bw = 0.0
    quad = {q: {"bull": 0.0, "neutral": 0.0, "bear": 0.0, "none": 0.0} for q in range(4)}
    for sym, v in values.items():
        if v <= 0:
            continue
        r = info.get(sym) or {}
        p = v / (base if base and base > 0 else tot) * 100.0
        b = r.get("bucket") or "Unmapped"
        out["asset"][b] = out["asset"].get(b, 0.0) + p
        sec = r.get("sector") if b == "Equities" and r.get("sector") not in (None, "Unmapped", "Other") else b
        out["sector"][sec] = out["sector"].get(sec, 0.0) + p
        if b == "Equities":      # beta and style limits are about equities (the same basis the plan check uses)
            have = {str(t).lower() for t in (r.get("styles") or [])}
            hit = False
            for k, tags in STYLE_GROUPS.items():
                if have & tags:
                    out["style"][k] = out["style"].get(k, 0.0) + p
                    hit = True
            if not hit:
                out["nostyle"] += p
            if r.get("beta") is not None:
                bsum += v
                bw += r["beta"] * v
                out["lowbeta"] += p if r["beta"] <= 0.8 else 0.0
                out["highbeta"] += p if r["beta"] > 1.2 else 0.0
                out["midbeta"] += p if 0.8 < r["beta"] <= 1.2 else 0.0
            else:
                out["nobeta"] += p
        for i, w in enumerate(r.get("quad") or [None] * 4):
            quad[i][w or "none"] += p
    out["beta"] = (bw / bsum) if bsum else None
    out["quad"] = {"Q%d" % (i + 1): quad[i] for i in range(4)}
    return out


def pool_funds(session, d: date, sources: list, problems: Optional[list] = None, extra: Optional[list] = None,
               bucket_of: Optional[dict] = None) -> dict:
    """Fund dicts (same shape as fund_metrics) for the source pool. Bucket / area come from the SAME maps the
    Portfolio pie uses. SPY is added as a benchmark-only entry (never a pick) so accept can track against it."""
    problems = problems if problems is not None else []
    pool = source_pool(session, d, sources, problems)
    for sym in (extra or []):          # hand-picked names (any list, or held): always in the pool
        pool.setdefault(sym, [])
    if not pool:
        problems.append("No bullish names found in the chosen sources for this date")
        return {}
    try:
        from api.routers.dash import _category_axis_map
        with session.begin_nested():
            ac = _category_axis_map(session, d, "asset_class")
            sec = _category_axis_map(session, d, "sector")
    except Exception as e:
        log.warning("pool_funds: pie map unavailable: %s", e)
        ac, sec = {}, {}
    rows = []
    for sym in sorted(pool):
        bucket = (bucket_of or {}).get(sym) or _bucket_of(ac.get(sym))   # the user's own asset class wins
        sector = sec.get(sym)
        if bucket == "Equities" and sector and sector not in ("Unmapped", "Other"):
            area, cat, sub = sector, "Equity Sectors", sector
        elif bucket == "Equities":
            area, cat, sub = "Broad US", "Asset Class", "Equities"
        else:
            area, cat, sub = bucket, "Asset Class", ("USD" if bucket == "Currency" else bucket)
        rows.append((sym, bucket, area, cat, sub, bucket in BUCKETS,
                     None if bucket in BUCKETS else "Asset class not mapped"))
    if SPY not in pool:
        rows.append((SPY, "Equities", "Broad US", "Asset Class", "Equities", True, None))
    funds = fund_metrics(session, d, problems, uni_rows=rows)
    for sym, f in funds.items():
        f["sources"] = pool.get(sym, [])
        if not f.get("listed"):
            f["reason"] = "Asset class not mapped, so it can't be placed in a bucket"
    if SPY not in pool and SPY in funds:
        funds[SPY].update(eligible=False, reason="Benchmark only", listed=False)
    return funds


# ---------------------------------------------------------------------------
# Quad, outlook map, Risk Dial, presets
# ---------------------------------------------------------------------------
def outlook_map(session, problems: Optional[list] = None) -> dict:
    return _memo(session, ("outlook_map",), lambda pr: _outlook_map(session, pr), problems)


def _outlook_map(session, problems: Optional[list] = None) -> dict:
    return {outlook_key(r[0], r[1]): [r[2], r[3], r[4], r[5]]
            for r in _q(session, "SELECT category, sub_category, quad1, quad2, quad3, quad4 FROM ref_quad_outlook",
                        None, problems, "ref_quad_outlook")}


def quad_context(session, d: date, horizon: str, problems: Optional[list] = None) -> dict:
    return _memo(session, ("quad_context", d, horizon), lambda pr: _quad_context(session, d, horizon, pr), problems)


def _quad_context(session, d: date, horizon: str, problems: Optional[list] = None) -> dict:
    from etl.derive_macro import _norm_pcts, _dominant_quad_num

    class _R:  # tiny row shim for _norm_pcts
        def __init__(self, r):
            self.quad1_pct, self.quad2_pct, self.quad3_pct, self.quad4_pct = r[2], r[3], r[4], r[5]

    monthly, quarterly = {}, {}
    for r in _q(session, "SELECT year, period_num, quad1_pct, quad2_pct, quad3_pct, quad4_pct FROM ref_quad_periods "
                         "WHERE period_type = 'monthly' AND (quad1_pct IS NOT NULL OR quad2_pct IS NOT NULL "
                         "OR quad3_pct IS NOT NULL OR quad4_pct IS NOT NULL)", None, problems, "ref_quad_periods"):
        monthly[(r[0], r[1])] = _norm_pcts(_R(r))
    for r in _q(session, "SELECT year, period_num, quad FROM ref_quad_periods WHERE period_type = 'quarterly'", None, None, "quarterly quad"):
        q = _dominant_quad_num(None, r[2])
        if q:
            quarterly[(r[0], r[1])] = q
    chk = _q(session, "SELECT label_shown, target_quad FROM drv_quad_check WHERE as_of_date <= :d ORDER BY as_of_date DESC LIMIT 1",
             {"d": d}, None, "drv_quad_check")
    label, target = (chk[0][0], chk[0][1]) if chk else (None, None)
    h = PB_PARAMS["horizon_days"].get(horizon, 91)
    res = horizon_quad_mix(d, h, monthly, quarterly, label, target)
    res["check_label"] = label
    res["monthly"], res["quarterly"] = monthly, quarterly
    return res


def risk_dial(session, d: date):
    return _memo(session, ("risk_dial", d), lambda pr: _risk_dial(session, d), None)


def _risk_dial(session, d: date):
    r = _q(session, "SELECT risk_budget, risk_label FROM drv_market_stat WHERE as_of_date = :d", {"d": d}, None, "drv_market_stat")
    if not r or r[0][0] is None:
        return None, None
    return round(float(r[0][0]) / 100.0, 2), r[0][1]


def presets(session, problems: Optional[list] = None) -> dict:
    return _memo(session, ("presets",), lambda pr: _presets(session, pr), problems)


def _presets(session, problems: Optional[list] = None) -> dict:
    out = {}
    for r in _q(session, "SELECT preset_key, label, mix, quad_tilt, note FROM ref_pb_mix_preset WHERE active "
                         "ORDER BY sort_order", None, problems, "ref_pb_mix_preset"):
        out[r[0]] = {"label": r[1], "mix": _j(r[2]) or {}, "quad_tilt": _num(r[3]), "note": r[4]}
    return out


# ---------------------------------------------------------------------------
# Accounts and holdings
# ---------------------------------------------------------------------------
def account_groups(session, problems: Optional[list] = None) -> dict:
    return _memo(session, ("account_groups",), lambda pr: _account_groups(session, pr), problems)


def _account_groups(session, problems: Optional[list] = None) -> dict:
    """{short_name: {'type', 'f': [acct...], 'cs': [acct...]}} for active accounts (grouped by short_name)."""
    rows = _q(session, "SELECT account_number, COALESCE(NULLIF(short_name, ''), account_number), source, account_type "
                       "FROM ref_accounts WHERE is_active = TRUE", None, None, "ref_accounts+type")
    if not rows:  # account_type column not there yet
        rows = [(r[0], r[1], r[2], None) for r in _q(session, "SELECT account_number, COALESCE(NULLIF(short_name, ''), account_number), "
                                                              "source FROM ref_accounts WHERE is_active = TRUE", None, problems, "ref_accounts")]
        if rows and problems is not None:
            problems.append("ref_accounts.account_type is missing: run python -m db.init_db")
    out: dict = {}
    for num, grp, src, typ in rows:
        g = out.setdefault(grp, {"type": None, "f": [], "cs": []})
        (g["f"] if str(src or "").upper() == "F" else g["cs"]).append(num)
        if typ:
            g["type"] = str(typ).upper()
    for g in out.values():
        g["type"] = g["type"] or "OTHER"
    return out


def _bucket_of(raw: Optional[str]) -> str:
    return _AC_ALIAS.get(raw or "", "Unmapped")


def account_positions(session, grp: dict, d: date) -> Optional[dict]:
    """Latest positions file of the account group <= the position ceiling, holdings at date d's latest price
    (etl/position_value.py). Cash via is_cash(), kept at the file value. None if no file."""
    from etl._derive_common import position_ceiling
    ceil = position_ceiling(session, d)
    rows: list = []
    snaps = []
    for tbl, acol, vcol, ccol, pcol, tcol, accts in (
            ("hist_f", "account_number", "current_value", "cost_basis_total", "last_price", "type", grp["f"]),
            ("hist_cs", "account", "market_value", "cost_basis", "price", "security_type", grp["cs"])):
        if not accts:
            continue
        snap = _q(session, "SELECT MAX(snapshot_date) FROM %s WHERE %s = ANY(:a) AND snapshot_date <= :c" % (tbl, acol),
                  {"a": accts, "c": ceil}, None, tbl)
        s = snap[0][0] if snap else None
        if s is None:
            continue
        snaps.append(s)
        rows += _q(session,
                   "SELECT COALESCE(NULLIF(tos_symbol, ''), symbol), SUM(qty), SUM(%s), SUM(%s), MAX(%s), "
                   "BOOL_OR(is_cash(COALESCE(NULLIF(tos_symbol, ''), symbol), %s, description)) FROM %s "
                   "WHERE %s = ANY(:a) AND snapshot_date = :s GROUP BY 1" % (vcol, ccol, pcol, tcol, tbl, acol),
                   {"a": accts, "s": s}, None, tbl + " positions")
    if not snaps:
        return None
    gap = _q(session, "SELECT COUNT(DISTINCT export_date) FROM hist_td WHERE export_date > :s AND export_date <= :d",
             {"s": max(snaps), "d": d}, None, "file age")
    stale = bool(gap and (gap[0][0] or 0) > PB_PARAMS["positions_stale_days"])
    cash, hold = 0.0, {}
    quotes = latest_quotes(session, d, [r[0] for r in rows])      # 2026-12-03: holdings at the latest price
    for sym, qty, val, cost, price, is_cash in rows:
        if not sym:
            continue
        if is_cash:
            cash += float(val or 0)
            continue
        h = hold.setdefault(sym, {"qty": 0.0, "value": 0.0, "cost": 0.0, "price": None, "has_cost": False})
        val, price = revalue(val, price, quotes.get(sym))
        h["qty"] += float(qty or 0)
        h["value"] += val
        if cost is not None:
            h["cost"] += float(cost)
            h["has_cost"] = True
        h["price"] = _num(price) or h["price"]
    for h in hold.values():
        if not h.pop("has_cost"):
            h["cost"] = None
    total = cash + sum(h["value"] for h in hold.values())
    return {"snap_date": max(snaps), "stale": stale, "holdings": hold, "cash": cash, "value": total}


def _category_maps(session, d: date):
    """(asset-class map, sector map) the Portfolio pie uses, reused for 30 s."""
    def _maps(_pr):
        try:
            from api.routers.dash import _category_axis_map
            with session.begin_nested():
                return _category_axis_map(session, d, "asset_class"), _category_axis_map(session, d, "sector")
        except Exception as e:
            log.warning("builder_data: pie map unavailable: %s", e)
            return {}, {}
    return _memo(session, ("category_maps", d), _maps)


def classify_holdings(session, d: date, pos: dict, funds: dict) -> None:
    """Fill bucket / area on each holding via the SAME map the Portfolio pie uses (_category_axis_map)."""
    ac, sec = _category_maps(session, d)
    areas = {f["area"] for f in funds.values()}
    for s, h in pos["holdings"].items():
        f = funds.get(s)
        h["bucket"] = f["bucket"] if f else _bucket_of(ac.get(s))
        if f:
            h["area"] = f["area"]
        else:
            sc = sec.get(s)
            h["area"] = sc if sc in areas else ("Broad US" if h["bucket"] == "Equities" else h["bucket"])
        h["is_cash"] = False


def current_mix(pos: dict) -> dict:
    """Bucket shares (percent of the account), cash included; Unmapped shown but never a target."""
    tot = pos["value"] or 0.0
    if tot <= 0:
        return {"Cash": 100.0}
    mix: dict = {}
    for h in pos["holdings"].values():
        mix[h["bucket"]] = mix.get(h["bucket"], 0.0) + h["value"] / tot * 100.0
    mix["Cash"] = pos["cash"] / tot * 100.0
    return {k: round(v, 4) for k, v in mix.items() if abs(v) > 1e-9}


def keep_list(session, short: str) -> list:
    return [r[0] for r in _q(session, "SELECT tos_symbol FROM ref_account_keep WHERE account_short = :a ORDER BY tos_symbol",
                             {"a": short}, None, "ref_account_keep")]


def list_accounts(session, d: date) -> dict:
    problems: list = []
    funds = fund_metrics(session, d, problems)
    out = []
    groups = account_groups(session, problems)
    total_all = 0.0
    for short in sorted(groups):
        g = groups[short]
        pos = account_positions(session, g, d)
        if pos is None:
            continue
        classify_holdings(session, d, pos, funds)
        kept = keep_list(session, short)
        total_all += pos["value"]
        out.append({"short": short, "type": g["type"], "value": pos["value"], "snap_date": pos["snap_date"].isoformat(),
                    "stale": pos["stale"], "current_mix": current_mix(pos), "kept": kept,
                    "kept_value": sum(pos["holdings"][s]["value"] for s in kept if s in pos["holdings"]),
                    "holdings": [{"sym": s, "value": h["value"], "bucket": h["bucket"], "area": h["area"]}
                                 for s, h in sorted(pos["holdings"].items(), key=lambda kv: -kv[1]["value"])]})
    return {"accounts": out, "whole_book_value": total_all, "problems": problems}


def manual_kwargs(req: dict) -> dict:
    """load_context kwargs for a hand-picked build (req['manual'] + req['picks'] = [{sym, bucket, pct}]): the pool is
    exactly the picked names, each in the asset class the user gave it. Normal builds pass nothing extra."""
    if not (req or {}).get("manual"):
        return {}
    picks = [p for p in (req.get("picks") or []) if p.get("sym")]
    return {"extra": [p["sym"] for p in picks], "bucket_of": {p["sym"]: p.get("bucket") for p in picks if p.get("bucket") in BUCKETS},
            "use_keep": False}      # hand-picked: a held name you want is simply picked; saved 'keep as is' rows are ignored


MMF_DEFAULT = ["SPAXX", "FDRXX", "SPRXX", "SGOV", "SGVT", "SWVXX"]


def money_market_symbols(session) -> set:
    return _memo(session, ("mmf",), lambda pr: _money_market_symbols(session))


def _money_market_symbols(session) -> set:
    """Money market fund tickers (ref_settings `mmf_symbols`, comma list). Held, they count as cash."""
    try:
        v = session.execute(text("SELECT setting_value FROM ref_settings WHERE setting_name = 'mmf_symbols'")).scalar()
    except Exception:
        session.rollback()
        v = None
    return {x.strip().upper() for x in str(v).split(",") if x.strip()} if v else set(MMF_DEFAULT)


def load_context(session, d: date, account: str, horizon: str, problems: Optional[list] = None,
                 sources: Optional[list] = None, extra: Optional[list] = None, bucket_of: Optional[dict] = None,
                 use_keep: bool = True):
    """Everything build_positions needs. account='ALL' = whole book (preview only).
    sources = Hedgeye source codes: the pick pool is those lists' bullish names instead of the fixed fund list."""
    problems = problems if problems is not None else []
    funds = pool_funds(session, d, sources, problems, extra, bucket_of) if (sources or extra) else fund_metrics(session, d, problems)
    groups = account_groups(session, problems)
    names = sorted(groups) if account == "ALL" else [account]
    merged = {"snap_date": None, "stale": False, "holdings": {}, "cash": 0.0, "value": 0.0}
    atype, kept = "OTHER", []
    for nm in names:
        g = groups.get(nm)
        if not g:
            continue
        pos = account_positions(session, g, d)
        if pos is None:
            continue
        classify_holdings(session, d, pos, funds)
        merged["snap_date"] = max(filter(None, [merged["snap_date"], pos["snap_date"]]))
        merged["stale"] = merged["stale"] or pos["stale"]
        merged["cash"] += pos["cash"]
        merged["value"] += pos["value"]
        for s, h in pos["holdings"].items():
            m = merged["holdings"].setdefault(s, dict(h, qty=0.0, value=0.0, cost=None))
            m["qty"] += h["qty"]
            m["value"] += h["value"]
            if h["cost"] is not None:
                m["cost"] = (m["cost"] or 0.0) + h["cost"]
        if account != "ALL":
            atype = g["type"]
            kept = keep_list(session, nm) if use_keep else []
    if account != "ALL" and not merged["snap_date"]:
        problems.append("No positions file found for account %s" % account)
    for s, h in merged["holdings"].items():
        if h.get("price") is None and funds.get(s):
            h["price"] = funds[s]["price"]
        elif funds.get(s) and funds[s].get("price") is None and h.get("price"):
            funds[s]["price"] = float(h["price"])      # not in the TOS export (e.g. a mutual fund): use the broker's price
    # 2026-12-06, user: the money market fund (one per account: SPAXX / SPRXX / SGOV at Fidelity, SWVXX at Schwab) counts as CASH, not as a holding
    mm = money_market_symbols(session)
    merged["mmf"], merged["mmf_by"] = 0.0, {}
    for s in [x for x in merged["holdings"] if str(x).upper() in mm]:
        v = float(merged["holdings"].pop(s).get("value") or 0.0)
        merged["cash"] += v
        merged["mmf"] += v
        merged["mmf_by"][str(s).upper()] = v
    mult, label = risk_dial(session, d)
    ctx = {
        "D": d, "funds": funds, "outlook": outlook_map(session, problems), "quad": quad_context(session, d, horizon, problems),
        "risk_mult": mult, "risk_label": label, "presets": presets(session, problems),
        "kept": kept,
        "account": {"name": account, "type": atype, "value": merged["value"], "holdings": merged["holdings"], "cash": merged["cash"], "mmf": merged["mmf"], "mmf_by": merged["mmf_by"],
                    "current_mix": current_mix(merged) if merged["snap_date"] else {"Cash": 100.0},
                    "snap_date": merged["snap_date"], "stale": merged["stale"]},
        "problems": problems,
    }
    return ctx


_BT_CACHE: dict = {}
_BT_IN: dict = {}


