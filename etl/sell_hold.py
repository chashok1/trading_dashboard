"""Remembered HOLD on list-drop sells, and information-only sell notes (2026-11-30, user).

Held stock, winning source says SELL ALL (REMOVE):
  * list drops -- once a day passed the "premature drop" test (drop_conflict), the stock stays HOLD on later days.
    Technical saying sell shows Technical's own size. A stop breach, or a price ps_drop_sell_pct below the drop
    price, brings SELL ALL back. Selling the stock clears the memory.
  * real-time alerts (RTA) -- unchanged: HOLD only on a day the test passes, no memory, no Technical overlay.

Notes are text only; they never change the Final Call. Every source leaves one after its signal stops showing:
sell all / list drop in why_card["notes"], buy in why_card["past_buys"] (popup only).
See docs/actionable_logic.md (2026-11-30 section).
"""
from __future__ import annotations

from datetime import date
from typing import Optional

from sqlalchemy import text
from sqlalchemy.orm import Session

from etl.market_date import previous_trading_day

LIVE_ALERT_SOURCES = {"RTA"}
SSS_SOURCES = {"SSS", "SSSCHG"}
_TECH_SELL = {"SA": "SA", "REMOVE": "SA", "SS": "SS", "REDUCE": "SS", "STM": "STM", "SO": "SO"}
_MEMORY_DAYS = 400
_SOURCE_NAME = {"RTA": "Real-time", "TOP5": "Top 5", "SSS": "Signal Strength", "SSSCHG": "Signal Strength",
                "MACROSHOW": "Macro Show", "GOANY": "Go-Anywhere", "RR": "Risk Range", "PS": "PS", "ETF": "ETF",
                "II": "II", "CALL": "CALL"}   # retired feeds are left out: no note


def flag_in_force(history, fall_pct: float) -> Optional[date]:
    """history: (as_of_date, held, flagged, pct_since_drop) oldest first, EARLIER days only.
    -> first date of the flag still in force, else None."""
    since = None
    for d, held, flagged, pct in history:
        if not held:
            since = None
        elif flagged:
            since = since or d
        elif pct is not None and pct <= -fall_pct:
            since = None
    return since


def decide(source: str, flagged_today: bool, pct_today: Optional[float], since: Optional[date],
           tech: Optional[str], stop_breached: bool, fall_pct: float) -> Optional[tuple[str, str]]:
    """-> (final code, why) replacing SELL ALL, or None when the source's SELL ALL stands.
    why: 'price' (test passes today) | 'remembered' | 'technical'."""
    if stop_breached:
        return None
    if (source or "").upper() in LIVE_ALERT_SOURCES:
        return ("HOLD", "price") if flagged_today else None
    if pct_today is not None and pct_today <= -fall_pct:
        return None
    if not (flagged_today or since):
        return None
    code = _TECH_SELL.get((tech or "").upper())
    if code:
        return (code, "technical")
    return ("HOLD", "price" if flagged_today else "remembered")


def card_text(why: str, source: str, label: str, pct: Optional[float], since: Optional[date],
              fall_pct: float, up_pct: float) -> tuple[str, list[str]]:
    """(result sentence, "what would change it" lines) for the Why card."""
    move = "" if pct is None else f" (price {pct:+.1f}% since the drop)"
    when = f"on {since:%m/%d}" if since else "today"
    if (source or "").upper() in LIVE_ALERT_SOURCES:
        return (f"{source} says sell, but the price is up {pct}% since the alert (or rising 3 days in a row), "
                "so SELL ALL is softened to HOLD.",
                [f"SELL ALL comes back if the gain falls to {up_pct:g}% or less (and there is no 3-day up-streak), "
                 "or on a stop breach"])
    back = [f"Price falls {fall_pct:g}% or more below the drop price: SELL ALL", "A stop breach: SELL ALL"]
    if why == "technical":
        return (f"{source} dropped it, but the price held up {when}, so Technical decides the exit: {label}{move}.",
                ["HOLD returns when Technical no longer says sell"] + back)
    if why == "remembered":
        result = f"{source} dropped it, but it passed the price test {when}, so it stays HOLD{move}."
    else:
        result = (f"{source} dropped it, but the price is up more than {up_pct:g}% since the drop or rising 3 days "
                  f"in a row, so it is HOLD{move}.")
    return result, ["Technical says sell: Technical's size shows"] + back


def load_history(session: Session, as_of_date: date, syms: list[str]) -> dict:
    """{sym: [(as_of_date, held, source_actions)]} for earlier days, oldest first."""
    if not syms:
        return {}
    rows = session.execute(text("""
        SELECT tos_symbol, as_of_date, held_today, source_actions FROM drv_actionable
        WHERE tos_symbol = ANY(:s) AND as_of_date < :d AND as_of_date >= CAST(:d AS date) - CAST(:n AS integer)
        ORDER BY tos_symbol, as_of_date
    """), {"s": list(syms), "d": as_of_date, "n": _MEMORY_DAYS}).fetchall()
    out: dict = {}
    for sym, d, held, acts in rows:
        out.setdefault(sym, []).append((d, bool(held), acts or []))
    return out


def drop_history(days: list, source: str, snapshot: Optional[str]) -> list:
    """Narrow load_history rows to one drop (same source and drop date) -> flag_in_force input."""
    out = []
    for d, held, acts in days:
        e = next((a for a in acts if a.get("source") == source and a.get("action") == "REMOVE"
                  and a.get("snapshot_date") == snapshot), None)
        out.append((d, held, bool(e and e.get("drop_conflict")), e.get("pct_since_drop") if e else None))
    return out


def signal_kind(entry: dict) -> Optional[str]:
    """'buy' | 'sell' | 'drop' for a source entry; None for holds, partial sells and warning-only rows."""
    reason = str(entry.get("reason") or "")
    if entry.get("warning_only") or reason.startswith("OUTDATED"):
        return None
    if reason.startswith("dropped from"):
        return "drop"
    act = str(entry.get("action") or "").upper()
    return "buy" if act in ("ADD", "INCREASE") else "sell" if act == "REMOVE" else None


def past_signals(days: list, today_acts: list) -> list[tuple[str, str, str]]:
    """days: load_history rows for one stock, oldest first. -> [(source code, kind, signal date)]: each source's last
    buy / sell / drop, for sources with nothing on today's row. Selling the stock (held -> not held) forgets all."""
    last: dict = {}
    was_held = False
    for _, held, acts in days:
        if was_held and not held:
            last = {}
        was_held = held
        for a in acts:
            name, kind = _SOURCE_NAME.get(a.get("source")), signal_kind(a)
            if name and kind and a.get("snapshot_date"):
                last[name] = (a["source"], kind, a["snapshot_date"])
    showing = {_SOURCE_NAME.get(a.get("source")) for a in today_acts}
    return sorted((v for k, v in last.items() if k not in showing), key=lambda v: v[2], reverse=True)


def build_past_notes(session: Session, as_of_date: date, held: dict, price_now: dict,
                     history: dict) -> tuple[dict, dict]:
    """-> ({sym: [sell / drop notes]}, {sym: [buy notes]}). Real-time and Signal Strength sells are left to
    build_notes, which reads them from the feeds."""
    found = {s: past_signals(history.get(s, []), acts) for s, acts in held.items()}
    sells: dict = {}
    buys: dict = {}
    for sym, items in found.items():
        for code, kind, iso in items:
            if kind != "buy" and (code in SSS_SOURCES or code == "RTA"):
                continue
            name = _SOURCE_NAME[code]
            on = date.fromisoformat(iso[:10])
            label = f"{name} {'buy' if kind == 'buy' else 'sell all' if kind == 'sell' else 'drop'}"
            (buys if kind == "buy" else sells).setdefault(sym, []).append(
                note_line(label, on, as_of_date, _price_on(session, sym, on), price_now.get(sym)))
    return sells, buys


def note_line(label: str, on: date, as_of_date: date, px_then, px_now) -> str:
    days = max((as_of_date - on).days, 0)
    move = f", price {(px_now / px_then - 1) * 100:+.1f}% since" if px_then and px_now else ""
    return f"{label} {on:%m/%d} ({days} day{'' if days == 1 else 's'} ago){move}. Information only."


def _price_on(session: Session, sym: str, d: date) -> Optional[float]:
    v = session.execute(text(
        "SELECT last_price FROM hist_td WHERE tos_symbol = :s AND export_date <= :d AND last_price IS NOT NULL "
        "ORDER BY export_date DESC, sequence DESC LIMIT 1"), {"s": sym, "d": d}).scalar()
    return float(v) if v is not None else None


def alert_prices(session: Session, pairs) -> dict[tuple[str, str], float]:
    """{(sym, 'YYYY-MM-DD'): price quoted in that day's last real-time Sell alert}. 2026-11-30, user: real-time
    alerts are measured from the alert's own price; pairs without one are left out (caller uses the saved price)."""
    if not pairs:
        return {}
    rows = session.execute(text("""
        SELECT DISTINCT ON (COALESCE(tos_symbol, symbol), snapshot_date)
               COALESCE(tos_symbol, symbol), snapshot_date, price
        FROM hist_rta WHERE side = 'long' AND is_correction = FALSE AND superseded = FALSE
          AND LOWER(signal_kind) = 'sell' AND price > 0 AND COALESCE(tos_symbol, symbol) = ANY(:s)
        ORDER BY COALESCE(tos_symbol, symbol), snapshot_date, alert_ts DESC
    """), {"s": sorted({p[0] for p in pairs})}).fetchall()
    wanted = set(pairs)
    return {(r[0], r[1].isoformat()): float(r[2]) for r in rows if (r[0], r[1].isoformat()) in wanted}


def sss_removed(session: Session, ceil: date, syms: list[str]) -> dict[str, date]:
    """{sym: removal date} for stocks whose latest Signal Strength change is a removal and that are not back on the
    newest full list."""
    if not syms:
        return {}
    last = session.execute(text("""
        SELECT DISTINCT ON (COALESCE(tos_symbol, symbol)) COALESCE(tos_symbol, symbol), action, snapshot_date
        FROM hist_sss_change WHERE snapshot_date <= :c AND COALESCE(tos_symbol, symbol) = ANY(:s)
        ORDER BY COALESCE(tos_symbol, symbol), snapshot_date DESC
    """), {"c": ceil, "s": list(syms)}).fetchall()
    out = {r[0]: r[2] for r in last if str(r[1] or "").strip().lower() == "remove"}
    if not out:
        return {}
    newest = session.execute(text(
        "SELECT MAX(snapshot_date) FROM hist_sss WHERE snapshot_date <= :c"), {"c": ceil}).scalar()
    on_list = {r[0] for r in session.execute(text(
        "SELECT COALESCE(tos_symbol, symbol) FROM hist_sss WHERE snapshot_date = :n"), {"n": newest}).fetchall()}
    return {s: d for s, d in out.items() if not (s in on_list and newest > d)}


def rta_note_window(as_of_date: date, note_days: int) -> tuple[date, date]:
    """(oldest, first still-active) alert dates. An alert counts on its day and the next trading day; the note
    then shows for note_days trading days (0 = no limit): oldest <= alert date < first still-active."""
    active_from = previous_trading_day(as_of_date)
    if note_days <= 0:
        return date.min, active_from
    oldest = active_from
    for _ in range(note_days):
        oldest = previous_trading_day(oldest)
    return oldest, active_from


def rta_sold_notes(session: Session, as_of_date: date, ceil: date, syms: list[str], note_days: int) -> dict:
    """{sym: alert date} for a real-time Sell that stopped counting (within note_days; 0 = no limit), no later Buy."""
    if not syms:
        return {}
    oldest, active_from = rta_note_window(as_of_date, note_days)
    rows = session.execute(text("""
        SELECT DISTINCT ON (COALESCE(tos_symbol, symbol)) COALESCE(tos_symbol, symbol), signal_kind, snapshot_date
        FROM hist_rta WHERE side = 'long' AND is_correction = FALSE AND superseded = FALSE
          AND LOWER(signal_kind) IN ('sell', 'buy') AND snapshot_date BETWEEN :lo AND :c
          AND COALESCE(tos_symbol, symbol) = ANY(:s)
        ORDER BY COALESCE(tos_symbol, symbol), alert_ts DESC
    """), {"lo": oldest, "c": ceil, "s": list(syms)}).fetchall()
    return {r[0]: r[2] for r in rows if str(r[1]).lower() == "sell" and r[2] < active_from}


def sold_since(session: Session, as_of_date: date, since: dict) -> set:
    """Symbols with a not-held day after their alert date (sold, so the note ends)."""
    if not since:
        return set()
    return {r[0] for r in session.execute(text("""
        SELECT DISTINCT a.tos_symbol FROM drv_actionable a
        JOIN unnest(CAST(:s AS text[]), CAST(:a AS date[])) AS x(sym, since) ON a.tos_symbol = x.sym
        WHERE a.as_of_date > x.since AND a.as_of_date < :d AND NOT a.held_today
    """), {"s": list(since), "a": list(since.values()), "d": as_of_date}).fetchall()}


def build_notes(session: Session, as_of_date: date, ceil: date, held: dict, price_now: dict,
                note_days: int) -> dict[str, list[str]]:
    """Feed-based sell notes (Signal Strength removal, real-time Sell). held: {sym: source_actions list}."""
    out: dict[str, list[str]] = {}
    syms = list(held)
    for sym, d in sss_removed(session, ceil, syms).items():
        if any(a.get("source") in SSS_SOURCES and a.get("action") == "REMOVE" for a in held[sym]):
            continue                      # still counted in the call: already on screen
        out.setdefault(sym, []).append(note_line(
            "Removed from Signal Strength", d, as_of_date, _price_on(session, sym, d), price_now.get(sym)))
    sold = rta_sold_notes(session, as_of_date, ceil, syms, note_days)
    quoted = alert_prices(session, [(s, d.isoformat()) for s, d in sold.items()])
    gone = sold_since(session, as_of_date, sold)
    for sym, d in sold.items():
        if sym in gone:
            continue                      # sold since the alert
        then = quoted.get((sym, d.isoformat())) or _price_on(session, sym, d)
        out.setdefault(sym, []).append(note_line(
            "Real-time SELL ALL alert on", d, as_of_date, then, price_now.get(sym)))
    return out
