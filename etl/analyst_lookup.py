"""Which Hedgeye analyst covers a stock (display / filter only). Order of trust:
  1. 'list'  -- the current Signal Strength list names the analyst
  2. 'call'  -- The Call's SECTOR SUMMARY put the stock under that analyst (hist_call_coverage, last 180 days)
  3. 'last'  -- last analyst Signal Strength ever showed for it (it has since left the list)
  4. 'est'   -- estimate: most stocks in the same Yahoo industry that have an analyst belong to one analyst
"""
from __future__ import annotations

from collections import Counter, defaultdict
from datetime import date, timedelta

from sqlalchemy import text

from etl.analyst_names import clean_analyst

CALL_DAYS = 180
EST_MIN_PEERS = 2      # peers with a known analyst needed in the same industry
EST_MIN_SHARE = 0.6    # share of those peers on one analyst


def analyst_map(session, d: date, syms=None) -> dict:
    """{tos_symbol: (analyst, source)}; source is 'list' | 'call' | 'last' | 'est'. `syms` limits the answer (None = every stock)."""
    out: dict = {}
    for sym, a in session.execute(text(
            "SELECT tos_symbol, analyst FROM hist_sss WHERE COALESCE(analyst, '') <> '' AND tos_symbol IS NOT NULL "
            "AND snapshot_date = (SELECT MAX(snapshot_date) FROM hist_sss WHERE snapshot_date <= :d)"), {"d": d}):
        c = clean_analyst(a)
        if c:
            out[sym] = (c, "list")
    for sym, a in session.execute(text(
            "SELECT DISTINCT ON (tos_symbol) tos_symbol, analyst FROM hist_call_coverage "
            "WHERE snapshot_date <= :d AND snapshot_date >= :lo AND COALESCE(analyst, '') <> '' "
            "ORDER BY tos_symbol, own_stock DESC NULLS LAST, snapshot_date DESC"),
            {"d": d, "lo": d - timedelta(days=CALL_DAYS)}):
        if sym not in out:
            out[sym] = (a, "call")
    # last known analyst from the Signal Strength history (names cleaned; KM Signal is a list, not a person)
    latest: dict = {}
    for sym, a, dt_ in session.execute(text(
            "SELECT tos_symbol, analyst, MAX(snapshot_date) FROM hist_sss WHERE COALESCE(analyst, '') <> '' "
            "AND tos_symbol IS NOT NULL AND snapshot_date <= :d GROUP BY 1, 2"), {"d": d}):
        c = clean_analyst(a)
        if c and c != "KM Signal" and (sym not in latest or dt_ > latest[sym][1]):
            latest[sym] = (c, dt_)
    for sym, (c, _dt) in latest.items():
        if sym not in out:
            out[sym] = (c, "last")
    # estimate from industry peers (people only: KM Signal is a list, not an analyst)
    industry = dict(session.execute(text(
        "SELECT tos_symbol, y_industry FROM cache_yahoo_quote WHERE COALESCE(y_industry, '') <> ''")).fetchall())
    peers = defaultdict(Counter)
    for sym, (a, _src) in out.items():
        if a != "KM Signal" and sym in industry:
            peers[industry[sym]][a] += 1
    best = {}
    for ind, cnt in peers.items():
        n = sum(cnt.values())
        a, k = cnt.most_common(1)[0]
        if n >= EST_MIN_PEERS and k / n >= EST_MIN_SHARE:
            best[ind] = a
    for sym, ind in industry.items():
        if sym not in out and ind in best:
            out[sym] = (best[ind], "est")
    if syms is not None:
        want = set(syms)
        return {k: v for k, v in out.items() if k in want}
    return out
