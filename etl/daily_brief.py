"""
etl/daily_brief.py -- the daily brief email (replaces the nightly Trade Mode email, 2026-11-29).

Two copies, trading days only:
  night   -- last step of the nightly job: market, coming up, every holding account by account, new buys.
  morning -- 8:30 AM ET (ref_settings.brief_morning_time): today's events, risk dial warnings, your sells
             and buys, new buys, with pre-market prices.

The Final Call leads. Where the "Today's actions" list says something else, the row carries a warning note.
Data comes from the same endpoints the screens call (the app must be running). Display only: nothing here
changes a recommendation. Full description: docs/daily_brief_logic.md.

Usage:
  python -m etl.daily_brief --mode night            # writes a preview file, sends nothing
  python -m etl.daily_brief --mode morning --send   # actually emails it
"""
from __future__ import annotations

import argparse
import html
import logging
import re
from datetime import date, datetime
from pathlib import Path
from typing import Optional

from sqlalchemy import text

from config.settings import settings
from etl.export_trade_mode import _get_json, _is_qualifying_buy
from etl.market_date import add_trading_days, is_trading_day, market_calendar, previous_trading_day

log = logging.getLogger(__name__)

_SELL = ("SA", "SS", "STM")
_BUY = ("BM", "BS", "BMN")
_NEW_ORDER = {"BM": 0, "BS": 1, "BMN": 2}
_COLORS = {"SA": "#e5484d", "SS": "#e07c1a", "STM": "#e07c1a", "BM": "#2f9e2f", "BS": "#1d9e75", "BMN": "#1f7af2"}
_MARKET_NAMES = ("S&P 500", "Nasdaq", "Russell", "VIX", "10Y", "US Dollar", "Gold", "Oil")
_EARNINGS_WINDOW = 10   # trading days

_POSITIONS_SQL = """
SELECT COALESCE(ra.short_name, p.acct) AS account, p.sym, SUM(p.q) AS qty, SUM(p.v) AS value
FROM (
  SELECT f.tos_symbol AS sym, f.account_number AS acct, f.qty AS q, f.current_value AS v FROM hist_f f
   WHERE f.snapshot_date = (SELECT MAX(snapshot_date) FROM hist_f WHERE snapshot_date <= :d)
  UNION ALL
  SELECT c.tos_symbol, c.account, c.qty, c.market_value FROM hist_cs c
   WHERE c.snapshot_date = (SELECT MAX(snapshot_date) FROM hist_cs WHERE snapshot_date <= :d)
) p LEFT JOIN ref_accounts ra ON ra.account_number = p.acct
WHERE p.q > 0 AND p.sym IS NOT NULL AND COALESCE(ra.is_active, TRUE) AND NOT is_cash(p.sym, NULL, NULL)
GROUP BY 1, 2 ORDER BY 1, 2
"""


# ---------------------------------------------------------------------------
# Small formatters
# ---------------------------------------------------------------------------

def _num(v) -> Optional[float]:
    try:
        return None if v is None or v == "" else float(v)
    except (TypeError, ValueError):
        return None


def _money(v) -> str:
    v = _num(v) or 0.0
    return f"${v / 1000.0:.1f}K".replace(".0K", "K") if abs(v) >= 1000 else f"${v:,.0f}"


def _price(v) -> str:
    v = _num(v)
    return "—" if v is None else f"{v:,.2f}"


def _pct(v, digits: int = 1) -> str:
    v = _num(v)
    return "" if v is None else f"{v:+.{digits}f}%"


def _day(d: date) -> str:
    return f"{d:%a %b} {d.day}"


def side_of(code) -> str:
    code = str(code or "").upper()
    return "sell" if code in _SELL else "buy" if code in _BUY else "hold"


def action_label(row: dict) -> str:
    return str(row.get("final_action") or row.get("final_code") or "—").title()


def range_text(row: dict) -> str:
    lrr, trr, last = _num(row.get("lrr")), _num(row.get("trr")), _num(row.get("last_price"))
    if lrr is None or trr is None or last is None or trr == lrr:
        return "—"
    return f"{(last - lrr) / (trr - lrr) * 100:.0f}%"


def trend_text(row: dict) -> str:
    last = _num(row.get("last_price"))
    trade, trend = _num(row.get("trade_line_value")), _num(row.get("trend_line_value"))
    if last is None or trade is None or trend is None:
        return "—"
    if last >= trade and last >= trend:
        return "above both"
    if last < trade and last < trend:
        return "below both"
    return "below Trade" if last < trade else "below Trend"


def why_text(row: dict) -> str:
    """One short sentence: the winning source plus the technical rule that applied."""
    lines = [x for x in str(row.get("rr_why") or "").split("\n") if x.strip()]
    rule = re.sub(r"\{\w*/?\}|\{/\}", "", lines[-1]) if lines else ""
    rule = re.sub(r"\s*\(the range rule .*\)", "", rule)
    rule = re.sub(r":\s*(Buy|Sell|Do nothing|Hold)[^:]*$", "", rule, flags=re.IGNORECASE).strip()
    src = str(row.get("winning_source") or "").upper()
    result = str((row.get("why_card") or {}).get("result") or "")
    if src and result.startswith("The sources say exit"):
        src += " says exit"
    return " · ".join(x for x in (src, rule) if x)


def earnings_date(row: dict, anchor: date, holidays) -> Optional[date]:
    n = _num(row.get("earnings_days"))
    if n is None or n < 0 or n > _EARNINGS_WINDOW:
        return None
    return add_trading_days(anchor, int(n), holidays)


def flag_texts(row: dict, anchor: date, holidays) -> list:
    out = []
    er = earnings_date(row, anchor, holidays)
    if er:
        out.append(f"Earnings {_day(er)}")
    out += [f"Headwind: {f.get('label')}" for f in (row.get("driver_flags") or []) if f.get("verdict") == "headwind"]
    direction = str(row.get("conviction_direction") or "").upper()
    if direction:
        out.append({"AVOID": "Long-term: avoid", "PIPELINE": "Long-term: pipeline (plan to buy)"}.get(direction, "Long-term: hold"))
    return out


# ---------------------------------------------------------------------------
# "Today's actions" disagreements
# ---------------------------------------------------------------------------

def todays_entries(live: dict) -> dict:
    """symbol -> {text, lines} for the Do today / Consider lists."""
    today = (live or {}).get("today") or {}
    stocks = (live or {}).get("stocks") or {}
    out = {}
    listed_on = (live or {}).get("plan_date")
    label = f"Today's actions ({_day(date.fromisoformat(listed_on))} list)" if listed_on else "Today's actions"
    for e in (today.get("must") or []) + (today.get("consider") or []):
        lines = [ln for ln in (stocks.get(e["symbol"]) or {}).get("lines") or []
                 if not ln.get("small") and ln.get("tier") in ("MUST", "CONSIDER")]
        out[e["symbol"]] = {"text": e.get("text") or "", "lines": lines, "label": label}
    return out


def _differing_line(entry: Optional[dict], account: str, code) -> Optional[dict]:
    """The Today's-actions line for this account when it says something else than the Final Call."""
    code = str(code or "").upper()
    for ln in (entry or {}).get("lines", []):
        if ln.get("account") != account:
            continue
        sell_all_differs = ln.get("side") == "sell" and (ln.get("signal") == "SELL_ALL") != (code == "SA")
        if ln.get("side") != side_of(code) or sell_all_differs:
            return ln
    return None


def disagreement(entry: Optional[dict], account: str, code) -> str:
    """The warning note for that difference, or ""."""
    if not _differing_line(entry, account, code):
        return ""
    return f"⚠ {entry.get('label', 'Today' + chr(39) + 's actions')}: {entry['text']}"


# ---------------------------------------------------------------------------
# Account rows and new buys
# ---------------------------------------------------------------------------

def held_line(pos: dict, row: Optional[dict], entry: Optional[dict], anchor: date, holidays) -> dict:
    """One holding in one account. "top" = where it goes: "sell" / "buy" (the upper sections) or "" (holds):
    cash-like bond funds, unrated holdings and holds without a warning are holds."""
    acct, sym = pos["account"], pos["sym"]
    value = _num(pos.get("value"))
    if row is None:
        return {"symbol": sym, "group": "unrated", "top": "", "code": "", "action": "No call",
                "held": _money(value), "act": "", "row": {}, "notes": []}
    code = str(row.get("final_code") or "").upper()
    group = side_of(code)
    size = next((s for s in (row.get("account_sizes") or []) if s.get("name") == acct), None)
    held = _num(size.get("held")) if size else None
    held = held or value
    act = ""
    if group != "hold":
        amt = _num(size.get(group)) if size else None
        if amt:
            act = f"{group.title()} {_money(amt)}"
        elif group == "sell" and code == "SA":
            act = f"All {_num(pos.get('qty')) or 0:,.0f} sh"
        elif size and size.get("note"):
            act = (f"No {group} amount set" if size["note"] == "no amount"
                   else f"No {group}: {size['note']}")
    notes = []
    if group != "hold":
        notes.append(why_text(row))
    notes += flag_texts(row, anchor, holidays)
    notes.append(disagreement(entry, acct, code))
    warned = _differing_line(entry, acct, code)
    top = group if group != "hold" else (warned or {}).get("side", "")
    if row.get("is_cash_like"):
        top = ""
    # 2026-12-15, user: a stock marked Done for this account is listed under "Nothing to do" (all accounts if the Done has none stored)
    done_accts = row.get("done_accounts") or []
    if row.get("last_user_action") == "DONE" and row.get("done_today") and group != "hold" and ("*" in done_accts or acct in done_accts):
        return {"symbol": sym, "group": group, "top": "zero", "code": code, "action": "Done",
                "held": _money(held), "act": act, "row": row, "notes": []}
    # 2026-12-17: Skip / Snooze are per account
    mine = (row.get("acct_state") or {}).get(acct)
    if mine and group != "hold":
        return {"symbol": sym, "group": group, "top": "zero", "code": code, "action": "Hidden" if mine == "SNOOZED" else mine.capitalize(),
                "held": _money(held), "act": act, "row": row, "notes": []}
    # 2026-12-13, user: a sell / buy with $0 for this account is listed apart ("Nothing to do"), as on the grid
    if top in ("sell", "buy") and not warned and size and size.get("computed") is not False and not _num(size.get(top)):
        top = "zero"
    return {"symbol": sym, "group": group, "top": top, "code": code, "action": action_label(row),
            "held": _money(held), "act": act, "row": row, "notes": [n for n in notes if n]}


def preferred_buys(anchor: date) -> set:
    """The Builder's Preferred buys that a Hedgeye list is still bullish on (same rule as the Builder). Empty if unreadable."""
    try:
        from etl.db import session_scope
        from etl import plan_store as ps
        with session_scope() as s:
            return ps.pref_syms(s) & set(ps.hedgeye_names(s, anchor))
    except Exception as e:
        log.warning("preferred buys unavailable: %s", e)
        return set()


def account_blocks(positions: list, rows: dict, today: dict, anchor: date, holidays, prefs: Optional[set] = None) -> list:
    """[(account, [line, ...])] -- each account: sells, buys, then holds and unrated, symbols A-Z inside each.
    2026-12-02, user: buys are grouped by action (Buy More, Buy Some, Buy To Min) with Preferred buys first inside each."""
    prefs = prefs or set()
    order = {"sell": 0, "buy": 1, "zero": 2, "": 3}

    def key(x):
        buy = x["top"] == "buy"
        return (order[x["top"]], x["action"] == "Done", x["group"] == "unrated", _NEW_ORDER.get(x["code"], 9) if buy else 0,
                x["symbol"] not in prefs if buy else False, x["symbol"])
    blocks: dict = {}
    for p in positions:
        line = held_line(p, rows.get(p["sym"]), today.get(p["sym"]), anchor, holidays)
        blocks.setdefault(p["account"], []).append(line)
    return [(a, sorted(ls, key=key)) for a, ls in sorted(blocks.items())]


def holds_text(lines: list) -> str:
    """One short line of an account's holds; a call other than Hold is named."""
    parts = []
    for x in lines:
        extra = "" if x["group"] == "hold" else f" ({x['action'].lower() if x['group'] == 'unrated' else x['action']})"
        parts.append(f"{x['symbol']} {x['held']}{extra}")
    return ", ".join(parts)


def new_buys(rows: list, anchor: date, holidays, prefs: Optional[set] = None) -> list:
    """Every unowned buy that passes the shared Trade tests (technical timing, macro, feasible); no futures and
    no bond funds (the screen hides unheld Fixed Income)."""
    picks = [r for r in rows
             if not r.get("held_today") and not str(r.get("tos_symbol") or "").startswith("/")
             and "fixed income" not in str(r.get("real_asset_class") or "").lower()
             and _is_qualifying_buy(r, False)]
    prefs = prefs or set()
    picks.sort(key=lambda r: (_NEW_ORDER.get(str(r.get("final_code")).upper(), 9), r.get("tos_symbol") not in prefs,
                              r.get("tos_symbol") or ""))
    out = []
    for r in picks:
        amounts = ", ".join(f"{s['name']} {_money(s['buy'])}" for s in (r.get("account_sizes") or [])
                            if _num(s.get("buy")))
        out.append({"symbol": r.get("tos_symbol"), "group": "buy", "code": str(r.get("final_code")).upper(),
                    "action": action_label(r), "held": "", "act": amounts or "No room", "row": r,
                    "notes": [n for n in [why_text(r)] + flag_texts(r, anchor, holidays) if n]})
    return out


def extra_today_buys(today: dict, rows: dict) -> list:
    """Today's-actions buy lines on stocks you don't own whose Final Call is not a buy."""
    out = []
    for sym, e in sorted(today.items()):
        r = rows.get(sym) or {}
        if not r.get("held_today") and side_of(r.get("final_code")) != "buy" \
                and any(ln.get("side") == "buy" for ln in e["lines"]):
            out.append(f"⚠ {e['label']} only (Final Call now {action_label(r)}): {e['text']}")
    return out


# ---------------------------------------------------------------------------
# Market and calendar sections
# ---------------------------------------------------------------------------

def risk_lines(dial: dict) -> list:
    size = str(dial.get("headline") or "").split(". ")[0]   # the rest repeats the warnings below
    head = f"Risk Dial {dial.get('risk_budget', '—')}/100 — {dial.get('risk_label') or '—'}. {size}".strip()
    fired = [g for g in (dial.get("fired") or []) if g.get("key") != "econ_events"]   # listed under events
    out = [head, f"Warnings on ({len(fired)}):" if fired else "No warnings on."]
    out += [f"• {g.get('label')}: {g.get('detail') or ''}" for g in fired]
    return out


def market_lines(strip: dict, week: dict) -> list:
    by_name = {c.get("name"): c for c in (strip.get("cross") or [])}
    parts = []
    for name in _MARKET_NAMES:
        c = by_name.get(name)
        if not c or c.get("level") is None:
            continue
        move = f"{c['bp']:+.0f}bp" if c.get("bp") is not None else _pct(c.get("pct"))
        level = f"{c['level']:.2f}%" if c.get("bp") is not None else _price(c["level"])
        pos = f", {c['rr_pos'] * 100:.0f}% of range" if c.get("rr_pos") is not None else ""
        parts.append(f"{name} {level} ({move}{pos})")
    out = [" | ".join(parts)] if parts else []
    quad, check = week.get("quad") or {}, week.get("quad_check") or {}
    if quad:
        line = f"Quad: month {quad.get('monthly') or '—'}, quarter {quad.get('quarterly') or '—'}"
        if check.get("market_quads"):
            line += " · market is behaving like Quad " + "/".join(str(q) for q in check["market_quads"])
        out.append(line.replace("month Quad ", "month ").replace("quarter Quad ", "quarter "))
    return out


def calendar_lines(week: dict, held_and_new: list, anchor: date, holidays, today: date, morning: bool) -> list:
    """Events and earnings. Morning: today only. Night: after today."""
    def wanted(d: date) -> bool:
        return d == today if morning else d > today
    out = []
    by_date: dict = {}
    for e in week.get("events") or []:
        d = date.fromisoformat(e["date"])
        if wanted(d):
            by_date.setdefault(d, []).append(e["name"] + (" (major)" if e.get("major") else ""))
    out += [f"{_day(d)}: {', '.join(n)}" for d, n in sorted(by_date.items())]
    er: dict = {}
    for r in held_and_new:
        d = earnings_date(r, anchor, holidays)
        if d and (d == today if morning else d >= today):
            er[r.get("tos_symbol")] = d
    if er:
        out.append("Earnings, your stocks and new buys: "
                   + ", ".join(f"{s} {_day(d)}" for s, d in sorted(er.items(), key=lambda kv: (kv[1], kv[0]))))
    return out or ["Nothing on the calendar today." if morning else "Nothing on the calendar."]


# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------

_TD = "padding:4px 6px;border-bottom:1px solid #e5e7eb;vertical-align:top;"


def _price_cell(row: dict, ext: dict) -> str:
    if not row:
        return ""
    out = f"{_price(row.get('last_price'))} {_pct(row.get('pct_change'))}".strip()
    q = ext.get(row.get("tos_symbol"))
    if q:
        out += f" · pre {_price(q.get('px'))} {_pct(q.get('pct'))}"
    return out


def _table_html(lines: list, ext: dict, with_held: bool) -> str:
    head = ["Symbol", "Action", "Held / Act" if with_held else "Act", "Price", "Range", "Lines", "Notes"]
    ths = "".join(f'<th style="{_TD}text-align:left;border-bottom:2px solid #d1d5db;">{h}</th>' for h in head)
    body = []
    for x in lines:
        color = _COLORS.get(x["code"], "#6b7280")
        money = " · ".join(m for m in (x["held"], x["act"]) if m)
        cells = [f"<b>{html.escape(str(x['symbol']))}</b>",
                 f'<b style="color:{color}">{html.escape(x["action"])}</b>', html.escape(money),
                 html.escape(_price_cell(x["row"], ext)),
                 range_text(x["row"]) if x["row"] else "", trend_text(x["row"]) if x["row"] else "",
                 "<br>".join(html.escape(n) for n in x["notes"])]
        body.append("<tr>" + "".join(f'<td style="{_TD}">{c}</td>' for c in cells) + "</tr>")
    return (f'<table style="border-collapse:collapse;font-size:13px;width:100%;"><thead><tr>{ths}</tr></thead>'
            f'<tbody>{"".join(body)}</tbody></table>')


def _table_plain(lines: list, ext: dict) -> list:
    out = []
    for x in lines:
        bits = [x["action"], x["held"], x["act"], _price_cell(x["row"], ext)]
        if x["row"] and x["group"] in ("sell", "buy"):
            bits += [f"range {range_text(x['row'])}", trend_text(x["row"])]
        out.append(f"  {x['symbol']}: " + " | ".join(b for b in bits if b))
        out += [f"      {n}" for n in x["notes"]]
    return out


def render(title: str, sections: list, ext: dict) -> tuple:
    """sections: [(heading, kind, content)]; kind 'text' / 'grey' (list of str), 'held' or 'new' (list of lines)."""
    h = [f'<div style="font-family:sans-serif;color:#111827;"><h2 style="margin:0 0 6px;">{html.escape(title)}</h2>']
    p = [title]
    for heading, kind, content in sections:
        h.append(f'<h3 style="margin:16px 0 4px;">{html.escape(heading)}</h3>')
        p += ["", heading.upper()]
        if kind in ("text", "grey") or not content:
            items = content or ["None."]
            style = "font-size:12px;color:#9ca3af;" if kind == "grey" else "font-size:13px;"
            h += [f'<div style="{style}margin:2px 0;">{html.escape(s)}</div>' for s in items]
            p += items
        else:
            h.append(_table_html(content, ext, kind == "held"))
            p += _table_plain(content, ext)
    h.append("</div>")
    return "\n".join(p), "".join(h)


# ---------------------------------------------------------------------------
# Build
# ---------------------------------------------------------------------------

def _optional(path: str, default, missing: list, name: str):
    """A market section that fails to load is named in the email instead of stopping it."""
    try:
        return _get_json(path)
    except Exception:
        log.warning("daily brief: could not load %s", path, exc_info=True)
        missing.append(name)
        return default


def held_positions(session, anchor: date) -> list:
    """[{account, sym, qty, value}] from the latest broker position files up to `anchor` (cash excluded)."""
    return [dict(r) for r in session.execute(text(_POSITIONS_SQL), {"d": anchor}).mappings()]


def _db_inputs(anchor: date) -> list:
    from etl.db import session_scope
    with session_scope() as s:
        return held_positions(s, anchor)


def build(mode: str, today: Optional[date] = None) -> dict:
    """Returns {subject, plain, html, as_of_date}. Raises if the actionable list cannot be read."""
    morning = mode == "morning"
    today = today or date.today()
    holidays = market_calendar()[0]
    all_rows = _get_json("/api/actionable?show_suppressed=true&show_acted=true")
    if not all_rows:
        raise RuntimeError("actionable list is empty")
    anchor = date.fromisoformat(str(all_rows[0]["as_of_date"])[:10])

    def _hidden(r: dict) -> bool:
        """Skipped / overridden / still-snoozed stocks stay out of the email; a stock marked Done stays in, listed under "Nothing to do"."""
        ua = r.get("last_user_action")
        if ua in ("SKIPPED", "OVERRIDDEN"):
            return True
        snooze = str(r.get("snooze_until") or "")[:10]
        return ua == "SNOOZED" and (not snooze or snooze >= anchor.isoformat())
    kept = [r for r in all_rows if not _hidden(r)]
    rows_list = [r for r in kept if r.get("last_user_action") != "DONE"]      # Done stocks are not new buys / signals
    rows = {r.get("tos_symbol"): r for r in kept}
    plan_date = today
    if not morning:
        from etl.db import session_scope
        from etl.derive_live_advice import next_trading_day
        with session_scope() as s:
            plan_date = next_trading_day(s, today)

    missing: list = []
    dial = _optional("/api/cockpit/risk-dial", {}, missing, "Risk Dial")
    week = _optional("/api/cockpit/macro-week", {}, missing, "events")
    live = _optional("/api/actionable/live", {}, missing, "Today's actions")
    today_acts = todays_entries(live)
    prefs = preferred_buys(anchor)
    blocks = account_blocks(_db_inputs(anchor), rows, today_acts, anchor, holidays, prefs)
    buys = new_buys(rows_list, anchor, holidays, prefs)
    watched = [r for r in rows_list if r.get("held_today")] + [x["row"] for x in buys]

    ext: dict = {}
    if morning:
        quotes = _optional("/api/cockpit/ext-quotes", {}, missing, "pre-market prices")
        ext = {k: v for k, v in (quotes.get("rows") or {}).items()
               if v.get("sess") == "PRE" and str(v.get("t") or "").startswith(f"{today:%a}")}

    sections = []
    if morning and anchor != previous_trading_day(today, holidays):
        sections.append(("Check the data", "text", [f"These calls use data from {_day(anchor)}, "
                                                     "not the last trading day."]))
    cal = calendar_lines(week, watched, anchor, holidays, today, morning)
    if morning:
        sections += [("Today's events", "text", cal), ("Risk", "text", risk_lines(dial) if dial else [])]
    else:
        strip = _optional("/api/cockpit/today-strip", {}, missing, "market prices")
        events = _optional("/api/cockpit/events", {}, missing, "what changed")
        watches = _optional("/api/actionable/watch", [], missing, "watches")
        cal += [f"What changed: {e.get('title')}" for e in (events.get("events") or [])] if events else []
        cal += [f"Watch triggered: {w['tos_symbol']} — {w.get('triggered_reason')}" for w in watches
                if w.get("status") == "ACTIVE" and not w.get("reviewed_at")
                and str(w.get("triggered_at") or "")[:10] >= anchor.isoformat()]
        sections += [("Market", "text", (risk_lines(dial) if dial else []) + market_lines(strip, week)),
                     ("Coming up", "text", cal)]

    held_lines = [x for _, ls in blocks for x in ls]
    n_sell = len({x["symbol"] for x in held_lines if x["top"] == "sell"})
    n_add = len({x["symbol"] for x in held_lines if x["act"].startswith("Buy ") and x["top"] == "buy"})
    for account, lines in blocks:                                   # 1. each account's sells and buys
        upper = [x for x in lines if x["top"] in ("sell", "buy")]
        if upper:
            sections.append((f"Sells and buys: {account}", "held", upper))
        idle = [x for x in lines if x["top"] == "zero"]
        if idle:
            sections.append((f"Nothing to do: {account} ({len(idle)})", "grey",
                             [", ".join(f"{x['symbol']} ({x['action']})" for x in idle)]))
    sections.append((f"New adds ({len(buys)})", "new", buys))      # 2. new adds
    extra = extra_today_buys(today_acts, rows)
    if extra:
        sections.append(("Not in the new adds above", "text", extra))
    if not morning:                                                 # 3. each account's holds, at the bottom
        holds = [f"{account}: {holds_text(rest)}" for account, lines in blocks
                 if (rest := [x for x in lines if not x["top"]])]
        if holds:
            sections.append(("Holds", "grey", holds))
    if missing:
        sections.append(("Missing from this email", "text", [f"Could not load: {', '.join(missing)}."]))

    label = "Morning brief" if morning else "Daily brief"
    title = f"{label} for {_day(plan_date)} (data as of {_day(anchor)})"
    risk = f"Risk {dial.get('risk_budget')} {dial.get('risk_label')} · " if dial else ""
    subject = f"{label} {_day(plan_date)}: {risk}sell {n_sell} · add {n_add} · new {len(buys)}"
    plain, body = render(title, sections, ext)
    return {"subject": subject, "plain": plain, "html": body, "as_of_date": anchor.isoformat(),
            "sells": n_sell, "adds": n_add, "new": len(buys)}


# ---------------------------------------------------------------------------
# Entry points
# ---------------------------------------------------------------------------

def _todays_tosd_loaded(today: date) -> bool:
    from etl.db import session_scope
    from etl.derive import get_anchor_date
    with session_scope() as s:
        return get_anchor_date(s) == today


def run(mode: str = "night") -> bool:
    """Scheduled send. True only when the email went out. Never raises."""
    try:
        if not settings.notify_email:
            log.debug("daily brief skipped -- NOTIFY_EMAIL is off")
            return False
        today = date.today()
        if not is_trading_day(today):
            log.info("daily brief (%s) skipped -- market closed on %s", mode, today)
            return False
        if mode == "night" and not _todays_tosd_loaded(today):
            log.warning("daily brief skipped -- today's TOSD export hasn't loaded yet")
            return False
        brief = build(mode, today)
        from etl.notify import send_email
        ok = send_email(brief["subject"], brief["plain"], brief["html"])
        log.info("daily brief (%s): sent=%s sells=%d adds=%d new=%d",
                 mode, ok, brief["sells"], brief["adds"], brief["new"])
        return ok
    except Exception:
        log.exception("daily brief (%s) failed", mode)
        return False


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", choices=("night", "morning"), default="night")
    ap.add_argument("--send", action="store_true", help="email it (default: write a preview file only)")
    args = ap.parse_args()
    if args.send:
        print("sent" if run(args.mode) else "not sent (see log)")
        return
    brief = build(args.mode)
    out = Path(__file__).resolve().parent.parent / "data" / "brief_preview" / f"{args.mode}.html"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text('<!doctype html><meta charset="utf-8">' + brief["html"], encoding="utf-8", newline="\n")
    print(brief["subject"])
    print(f"preview: {out}")


if __name__ == "__main__":
    from etl._logging import setup_logging
    setup_logging()
    main()
