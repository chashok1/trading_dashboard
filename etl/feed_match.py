"""Per-symbol match check across the daily price feeds at the derive date D.

warn_missing_eod_sources() only asks "did each feed load at all?". This asks the
next question: does every symbol appear in every feed? A stock present in TOSD but
absent from TOSL / TOSW / Yahoo (or the reverse) has no fresh price or indicators
from the missing feed, and the screens show it blank. Result: ONE warning per
mismatch kind in meta_warning (screen 'feed-match', shown by the topbar badge).
Never raises: a failed check must not break a derive.

Yahoo-vs-TOS compares plain tickers only (1-5 letters): indexes, futures and FX are
named differently in the two feeds ($DJI vs $INDU, /NKD vs ...) so they would flag
every day.
"""
from __future__ import annotations

import logging
import re

from sqlalchemy import text

from etl.warnings import add_warning, clear_screen_warnings

log = logging.getLogger(__name__)

SCREEN = "feed-match"
CODE = "feed_symbol_mismatch"
_PLAIN = re.compile(r"^[A-Z]{1,5}$")
_SHOW = 12  # symbols listed per warning


def _symbols(session, sql: str, d) -> set[str]:
    return {r[0] for r in session.execute(text(sql), {"d": d}).all() if r[0]}


def _fmt(syms) -> str:
    syms = sorted(syms)
    more = f" +{len(syms) - _SHOW} more" if len(syms) > _SHOW else ""
    return ", ".join(syms[:_SHOW]) + more


def check_feed_symbol_match(session, d) -> int:
    """Compare symbol sets at export_date = d; returns the number of warnings raised."""
    try:
        td = _symbols(session, "SELECT DISTINCT tos_symbol FROM hist_td WHERE export_date = :d", d)
        tl = _symbols(session, "SELECT DISTINCT tos_symbol FROM hist_tl WHERE export_date = :d", d)
        tw = _symbols(session, "SELECT DISTINCT tos_symbol FROM hist_tw WHERE export_date = :d", d)
        y = _symbols(session, "SELECT DISTINCT tos_symbol FROM hist_y WHERE export_date = :d", d)
        clear_screen_warnings(session, SCREEN, d)
        msgs: list[str] = []
        # TOS exports come from the same watchlists, so any difference between the three is a real gap.
        for name, other in (("TOSL", tl), ("TOSW", tw)):
            if not td or not other:
                continue  # a wholly missing load is the missing-EOD-source warning's job
            gone, extra = td - other, other - td
            if gone:
                msgs.append(f"{len(gone)} symbols in TOSD but not {name} on {d}: {_fmt(gone)}")
            if extra:
                msgs.append(f"{len(extra)} symbols in {name} but not TOSD on {d}: {_fmt(extra)}")
        if td and y:
            no_y = {s for s in td - y if _PLAIN.match(s)}
            no_td = {s for s in y - td if _PLAIN.match(s)}
            if no_y:
                msgs.append(f"{len(no_y)} TOS symbols have no Yahoo row on {d}: {_fmt(no_y)}")
            if no_td:
                msgs.append(f"{len(no_td)} Yahoo symbols have no TOSD row on {d}: {_fmt(no_td)}")
        for m in msgs:
            add_warning(session, SCREEN, m, as_of_date=d, severity="warning", code=CODE)
        return len(msgs)
    except Exception:
        log.exception("feed symbol match check failed (continuing)")
        return 0
