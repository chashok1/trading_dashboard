"""Watch/notify feature -- ref_watch check + digest logic.

See db/baseline.sql's own comment on ref_watch for the full design. Two
entry points, both called (via thin maybe_* wrappers) from
etl/scheduler.py's main loop:

  check_watches()      -- every ~minute: evaluate ACTIVE, not-yet-triggered
                           watches against the latest price/LRR/TRR/Trade/
                           Trend reading; flips triggered_at/triggered_reason
                           the first time a condition is met. Idempotent --
                           harmless to call repeatedly.
  send_watch_digest()  -- once/day near close: composes ONE combined email
                           of everything still triggered-and-unreviewed via
                           etl.notify.send_email. No-ops (returns False) if
                           nothing qualifies -- including when you've
                           already reviewed everything in-app before this
                           runs.

Deliberately NOT part of derive_all()/drv_actionable -- this is same-day
ephemeral state, not a historical annotation.
"""
from __future__ import annotations

import logging
from typing import Optional

from sqlalchemy import text

from etl.db import session_scope
from etl.market_date import MARKET_OPEN, _now_et, is_trading_day

log = logging.getLogger(__name__)


def _crossed(baseline_price, baseline_level, now_price, now_level, direction=None) -> bool:
    """True if now_price sits on the OPPOSITE side of now_level from where
    baseline_price sat relative to baseline_level -- a genuine crossing,
    not just "currently past the level" (which would fire immediately for
    a level the price was already beyond when the watch was created).
    Missing data on either side (baseline never captured, or the level
    isn't published for this symbol) can't be evaluated -- returns False.
    direction (2026-12-25, user: the Drops / Rises button): 'DOWN' = only a fall below counts, 'UP' = only a rise above,
    None = either way."""
    if baseline_price is None or baseline_level is None or now_price is None or now_level is None:
        return False
    was_above = baseline_price >= baseline_level
    now_above = now_price >= now_level
    if direction == "DOWN" and now_above or direction == "UP" and not now_above:
        return False
    return was_above != now_above


def call_state(side, target, armed):
    """2026-11-18: the 'Final Call turns Buy / Sell' condition. side = drv_actionable.final_side now ('buy' / 'sell' / other / None),
    target = 'BUY' | 'SELL', armed = has the call been seen OFF the target side since the watch was made.
    Returns (met, armed_now): met only when the call is on the target side AND it had left it before (a genuine new turn);
    a call that is already Sell when the watch is made does not fire until it has left Sell and come back."""
    on = str(side or "").lower() == str(target or "").lower()
    if not on:
        return False, True
    return bool(armed), bool(armed)


def action_text(action, amount) -> str:
    """2026-12-18: what the watch says to do when it fires, e.g. ' -> Buy $2,000' (empty for a plain reminder)."""
    if not action:
        return ""
    amt = f" ${float(amount):,.0f}" if amount else ""
    return f" -> {str(action).title()}{amt}"


def held_qty(s, sym, acct=None) -> float:
    """Shares of `sym` held in the latest positions files, in one account (short name) or all accounts when acct is None."""
    v = s.execute(text("""
        SELECT COALESCE(SUM(q), 0) FROM (
            SELECT ra.short_name AS sn, f.qty AS q FROM hist_f f
              LEFT JOIN ref_accounts ra ON ra.account_number = f.account_number
             WHERE f.snapshot_date = (SELECT MAX(snapshot_date) FROM hist_f) AND f.tos_symbol = :sym
            UNION ALL
            SELECT ra.short_name, c.qty FROM hist_cs c
              LEFT JOIN ref_accounts ra ON ra.account_number = c.account
             WHERE c.snapshot_date = (SELECT MAX(snapshot_date) FROM hist_cs) AND c.tos_symbol = :sym
        ) p WHERE CAST(:acct AS TEXT) IS NULL OR sn = CAST(:acct AS TEXT)
    """), {"sym": sym, "acct": acct}).scalar()
    return float(v or 0)


def _close(s, wid, why):
    s.execute(text("UPDATE ref_watch SET status = 'CLOSED', closed_at = now(), closed_reason = :w WHERE id = :id"), {"w": why, "id": wid})


def is_listed(s, sym: str) -> Optional[bool]:
    """On the My list, or on any Hedgeye list on the latest day (a stock dropped from Risk Range does not count).
    None = the lists are not built, so nothing can be said."""
    day = s.execute(text("SELECT MAX(as_of_date) FROM drv_source_standing")).scalar()
    if day is None:
        return None
    return bool(s.execute(text("""
        SELECT EXISTS (SELECT 1 FROM ref_my_stocks WHERE tos_symbol = :sym AND active = 'Y')
            OR EXISTS (SELECT 1 FROM drv_source_standing WHERE as_of_date = :d AND tos_symbol = :sym AND on_list
                       AND outlook IS DISTINCT FROM 'DROPPED')"""), {"sym": sym, "d": day}).scalar())


def close_finished_watches(s) -> int:
    """2026-12-18, user: a watch goes away (per account) when you buy or sell that stock or add it to the planner after setting it,
    and an unfired watch ends after its last day. Returns how many were closed."""
    import json
    from datetime import date
    n = 0
    rows = s.execute(text("""SELECT id, tos_symbol, account, added_at, baseline_qty, expires_on, (triggered_at IS NOT NULL) AS fired, down_day, was_listed
                             FROM ref_watch WHERE status = 'ACTIVE'""")).mappings().all()
    for r in rows:
        sym, acct, since = r["tos_symbol"], r["account"], r["added_at"]
        p = {"sym": sym, "acct": acct, "since": since, "m": json.dumps([sym])}
        why = None
        if s.execute(text("""SELECT 1 FROM user_action_log WHERE tos_symbol = :sym AND user_action IN ('DONE', 'OVERRIDDEN')
                             AND acted_at > :since AND (CAST(:acct AS TEXT) IS NULL OR account = CAST(:acct AS TEXT)) LIMIT 1"""), p).first() or \
           s.execute(text("""SELECT 1 FROM user_plan_done WHERE tos_symbol = :sym AND created_at > :since
                             AND (CAST(:acct AS TEXT) IS NULL OR account_short = CAST(:acct AS TEXT)) LIMIT 1"""), p).first():
            why = "You bought or sold it"
        elif r["down_day"] and r["baseline_qty"] is not None:
            # The trim is not in the positions file yet when the note is made, so a falling holding is expected:
            # remember the lowest seen, and close only when it goes back up (bought back).
            qty, low = held_qty(s, sym, acct), float(r["baseline_qty"])
            if qty < low - 1e-6:
                s.execute(text("UPDATE ref_watch SET baseline_qty = :q WHERE id = :id"), {"q": qty, "id": r["id"]})
            elif qty > low + 0.5:
                why = "You bought it back"
        elif r["baseline_qty"] is not None and abs(held_qty(s, sym, acct) - float(r["baseline_qty"])) > 1e-6:
            why = "Your holding changed (bought or sold)"
        elif s.execute(text("""SELECT 1 FROM user_plan_pick WHERE members @> CAST(:m AS JSONB) AND made_at > :since
                               AND (CAST(:acct AS TEXT) IS NULL OR account_short = CAST(:acct AS TEXT)) LIMIT 1"""), p).first():
            why = "You added it to the planner"
        elif r["expires_on"] is not None and (r["down_day"] or not r["fired"]) and date.today() > r["expires_on"]:
            why = "Reached its end date"
        elif r["expires_on"] is None:
            listed = is_listed(s, sym)
            if listed and not r["was_listed"]:
                s.execute(text("UPDATE ref_watch SET was_listed = TRUE WHERE id = :id"), {"id": r["id"]})
            elif listed is False and r["was_listed"]:
                why = "Off the Hedgeye lists and your My list"
        if why:
            _close(s, r["id"], why)
            n += 1
    return n


def start_pending_watches(s) -> int:
    """A watch that counts from today's close waits (started_at NULL) until a newer close lands; then the close's price and lines
    become its starting point."""
    cur = s.execute(text("SELECT MAX(export_date) FROM hist_td")).scalar()
    if cur is None:
        return 0
    n = 0
    for r in s.execute(text("SELECT id, tos_symbol FROM ref_watch WHERE status = 'ACTIVE' AND start_mode = 'CLOSE' AND started_at IS NULL AND start_anchor < :c"), {"c": cur}).mappings().all():
        b = s.execute(text("""
            SELECT q.last_price, dr.lrr, dr.trr, mt.a_trade_value, mt.a_trend_value
            FROM (SELECT 1) _d
            LEFT JOIN LATERAL (SELECT last_price FROM drv_quote WHERE tos_symbol = :sym ORDER BY as_of_date DESC LIMIT 1) q ON TRUE
            LEFT JOIN LATERAL (SELECT lrr, trr FROM drv_rr WHERE tos_symbol = :sym ORDER BY as_of_date DESC LIMIT 1) dr ON TRUE
            LEFT JOIN LATERAL (SELECT a_trade_value, a_trend_value FROM drv_technicals WHERE tos_symbol = :sym ORDER BY as_of_date DESC LIMIT 1) mt ON TRUE
        """), {"sym": r["tos_symbol"]}).mappings().first()
        s.execute(text("""UPDATE ref_watch SET started_at = now(), baseline_price = :p, baseline_lrr = :l, baseline_trr = :t,
                          baseline_trade = :td, baseline_trend = :tn WHERE id = :id"""),
                  {"p": b["last_price"], "l": b["lrr"], "t": b["trr"], "td": b["a_trade_value"], "tn": b["a_trend_value"], "id": r["id"]})
        n += 1
    return n


def down_day_state(added_day, price_day, today, now_time, net_chng, pct_change=None, min_pct=None) -> Optional[bool]:
    """Is today a down day for a buy-back note? True / False; None = no usable price for today (leave the note as it is).
    Starts the first trading day AFTER the note was made. min_pct (2026-12-25, user): only a drop of at least that
    much on the day counts; empty or 0 = any drop."""
    if price_day != today or today <= added_day or now_time < MARKET_OPEN or not is_trading_day(today) or net_chng is None:
        return None
    if float(net_chng) >= 0:
        return False
    if not min_pct:
        return True
    return None if pct_change is None else float(pct_change) <= -float(min_pct)


def check_down_day(s) -> int:
    """2026-12-23, user: buy-back notes fire again on every down day (price below the previous close). The flag follows
    today's price: it clears if the stock turns up again. Returns how many newly fired today."""
    now = _now_et()
    rows = s.execute(text("""
        SELECT w.id, w.added_at, w.triggered_at, w.action, w.action_amount, w.trigger_pct,
               q.net_chng, q.pct_change, q.export_date
        FROM ref_watch w
        LEFT JOIN LATERAL (
            SELECT net_chng, pct_change, export_date FROM drv_quote
            WHERE tos_symbol = w.tos_symbol ORDER BY as_of_date DESC LIMIT 1
        ) q ON TRUE
        WHERE w.status = 'ACTIVE' AND w.down_day
    """)).mappings().all()
    n = 0
    for r in rows:
        down = down_day_state(r["added_at"].date(), r["export_date"], now.date(), now.time(), r["net_chng"],
                              r["pct_change"], r["trigger_pct"])
        if down is None:
            continue
        if not down:
            s.execute(text("UPDATE ref_watch SET triggered_at = NULL, triggered_reason = NULL WHERE id = :id"), {"id": r["id"]})
        elif r["triggered_at"] is None or r["triggered_at"].date() < now.date():
            pct = "" if r["pct_change"] is None else f" {float(r['pct_change']):.1f}%"
            s.execute(text("""UPDATE ref_watch SET triggered_at = now(), triggered_reason = :reason,
                              reviewed_at = CASE WHEN reviewed_at::date = CURRENT_DATE THEN reviewed_at END WHERE id = :id"""),
                      {"reason": f"Down day{pct}" + action_text(r["action"], r["action_amount"]), "id": r["id"]})
            n += 1
    return n


def check_watches() -> int:
    """Evaluate every ACTIVE, not-yet-triggered watch against the latest
    known price/LRR/TRR/Trade-line/Trend-line for its symbol. Returns the
    count newly triggered this pass."""
    with session_scope() as s:
        close_finished_watches(s)
        start_pending_watches(s)
        rows = s.execute(text("""
            SELECT w.id, w.baseline_price, w.baseline_lrr, w.baseline_trr,
                   w.baseline_trade, w.baseline_trend, w.trigger_pct, w.trigger_pct_dir, w.trigger_lrr,
                   w.trigger_trr, w.trigger_trade, w.trigger_trend, w.trigger_price,
                   w.trigger_call, w.call_armed, w.action, w.action_amount, ac.final_side, ac.final_action,
                   q.last_price, dr.lrr, dr.trr, mt.a_trade_value, mt.a_trend_value
            FROM ref_watch w
            LEFT JOIN LATERAL (
                SELECT final_side, final_action FROM drv_actionable
                WHERE tos_symbol = w.tos_symbol ORDER BY as_of_date DESC LIMIT 1
            ) ac ON TRUE
            LEFT JOIN LATERAL (
                SELECT last_price FROM drv_quote
                WHERE tos_symbol = w.tos_symbol ORDER BY as_of_date DESC LIMIT 1
            ) q ON TRUE
            LEFT JOIN LATERAL (
                SELECT lrr, trr FROM drv_rr
                WHERE tos_symbol = w.tos_symbol ORDER BY as_of_date DESC LIMIT 1
            ) dr ON TRUE
            LEFT JOIN LATERAL (
                SELECT a_trade_value, a_trend_value FROM drv_technicals
                WHERE tos_symbol = w.tos_symbol ORDER BY as_of_date DESC LIMIT 1
            ) mt ON TRUE
            WHERE w.status = 'ACTIVE' AND w.triggered_at IS NULL AND NOT w.down_day AND (w.start_mode = 'NOW' OR w.started_at IS NOT NULL)
        """)).mappings().all()

        n = check_down_day(s)
        for r in rows:
            last = r["last_price"]
            reason = None
            has_price = any([r["trigger_pct"] is not None, r["trigger_lrr"], r["trigger_trr"], r["trigger_trade"],
                             r["trigger_trend"], r["trigger_price"] is not None])
            if last is not None and r["trigger_pct"] is not None and r["baseline_price"]:
                pct = (float(last) - float(r["baseline_price"])) / float(r["baseline_price"]) * 100
                # Direction-specific (2026-09-02, user: "% move should be
                # specific direction either up or down") -- UP only fires on
                # a rally of at least trigger_pct, DOWN only on a drop of at
                # least trigger_pct; a move the wrong way never fires.
                # 2026-12-18, user: 0% = any move that way (strictly below / above the starting price), so a flat price does not fire it
                t = float(r["trigger_pct"])
                if r["trigger_pct_dir"] == "UP" and (pct > 0 if t == 0 else pct >= t):
                    reason = f"+{pct:.1f}% from ${float(r['baseline_price']):.2f}"
                elif r["trigger_pct_dir"] == "DOWN" and (pct < 0 if t == 0 else pct <= -t):
                    reason = f"{pct:.1f}% from ${float(r['baseline_price']):.2f}"
            if last is not None:
                if reason is None and r["trigger_lrr"] and _crossed(r["baseline_price"], r["baseline_lrr"], last, r["lrr"], r["trigger_pct_dir"]):
                    reason = f"crossed LRR (${float(r['lrr']):.2f})"
                if reason is None and r["trigger_trr"] and _crossed(r["baseline_price"], r["baseline_trr"], last, r["trr"], r["trigger_pct_dir"]):
                    reason = f"crossed TRR (${float(r['trr']):.2f})"
                if reason is None and r["trigger_trade"] and _crossed(r["baseline_price"], r["baseline_trade"], last, r["a_trade_value"], r["trigger_pct_dir"]):
                    reason = f"crossed Trade line (${float(r['a_trade_value']):.2f})"
                if reason is None and r["trigger_trend"] and _crossed(r["baseline_price"], r["baseline_trend"], last, r["a_trend_value"], r["trigger_pct_dir"]):
                    reason = f"crossed Trend line (${float(r['a_trend_value']):.2f})"
                if reason is None and r["trigger_price"] is not None and _crossed(
                    r["baseline_price"], float(r["trigger_price"]), last, float(r["trigger_price"]), r["trigger_pct_dir"]
                ):
                    reason = f"crossed ${float(r['trigger_price']):.2f}"
            call_reason = None
            if r["trigger_call"]:
                met, armed_now = call_state(r["final_side"], r["trigger_call"], r["call_armed"])
                if armed_now != bool(r["call_armed"]):
                    s.execute(text("UPDATE ref_watch SET call_armed = :a WHERE id = :id"), {"a": armed_now, "id": r["id"]})
                if met:
                    call_reason = f"Final Call turned {str(r['trigger_call']).title()}" + (f" ({r['final_action']})" if r["final_action"] else "")
            # price-style triggers and the Final Call condition must BOTH hold when both are set
            if r["trigger_call"]:
                fire = call_reason is not None and (reason is not None or not has_price)
                reason = (call_reason + (" and " + reason if reason else "")) if fire else None
            if reason:
                s.execute(text(
                    "UPDATE ref_watch SET triggered_at = now(), triggered_reason = :reason WHERE id = :id"
                ), {"reason": reason + action_text(r["action"], r["action_amount"]), "id": r["id"]})
                n += 1
        if n:
            log.info("watch: %d watch(es) newly triggered", n)
        return n


def _get_digest_hour(default: int = 15) -> int:
    try:
        with session_scope() as s:
            row = s.execute(text(
                "SELECT setting_value FROM ref_settings WHERE setting_name = 'watch_digest_hour'"
            )).first()
            return int(row[0]) if row and row[0] else default
    except Exception:
        return default


def send_watch_digest(fired_only: bool = False) -> bool:
    """Compose and send ONE combined email of every watch that's triggered
    and not yet reviewed/emailed. Returns True if an email was actually
    sent (False if nothing qualifies, or send_email itself no-ops because
    NOTIFY_EMAIL/SMTP isn't configured).

    2026-12-24: fired_only=True is the as-it-happens email (every check); it leaves plain reminders (no condition) to the
    daily one. A watch is emailed at most once a day, so a price flapping around flat does not send repeats."""
    try:
        from etl.notify import send_email

        with session_scope() as s:
            rows = s.execute(text("""
                SELECT id, tos_symbol, triggered_reason, note
                FROM ref_watch
                WHERE status = 'ACTIVE' AND triggered_at IS NOT NULL AND reviewed_at IS NULL
                  AND (emailed_at IS NULL OR emailed_at::date < triggered_at::date)
                  AND (NOT CAST(:fired_only AS BOOLEAN) OR down_day OR trigger_lrr OR trigger_trr OR trigger_trade OR trigger_trend
                       OR trigger_pct IS NOT NULL OR trigger_price IS NOT NULL OR trigger_call IS NOT NULL)
                ORDER BY tos_symbol
            """), {"fired_only": fired_only}).mappings().all()
            if not rows:
                # Nothing unreviewed to report -- this is also how "already
                # went through it in the evening" suppresses the email: a
                # PATCH {reviewed:true} from the panel clears rows out of
                # this WHERE clause before this job ever runs.
                return False

            def _line(r):
                tail = f" — {r['note']}" if r["note"] else ""
                return f"{r['tos_symbol']}: {r['triggered_reason']}{tail}"

            plain = "Watched symbols that triggered today:\n\n" + "\n".join(_line(r) for r in rows)
            html = ("<p>Watched symbols that triggered today:</p><ul>"
                    + "".join(f"<li><b>{r['tos_symbol']}</b>: {r['triggered_reason']}"
                              + (f" — {r['note']}" if r["note"] else "") + "</li>" for r in rows)
                    + "</ul>")
            sent = send_email("Watch: " + ", ".join(r["tos_symbol"] for r in rows), plain, html)
            if sent:
                ids = [r["id"] for r in rows]
                s.execute(text("UPDATE ref_watch SET emailed_at = now() WHERE id = ANY(:ids)"), {"ids": ids})
            return sent
    except Exception:
        log.exception("watch: send_watch_digest crashed")
        return False
