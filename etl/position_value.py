"""Holdings at the latest price (2026-12-03, user).

A positions file prices each holding at download time. Sizing and the Builder value it at the latest quote of the date
instead: value = file value x (quote / file price). Scaling the file value (not qty x quote) keeps the broker's own
multipliers. Without a quote or a file price, or when the two are more than 2x apart (a split, a wrong symbol match),
the file value is kept. Cash rows are never repriced (the callers skip them or they have no quote).
"""
import logging
from datetime import date

from sqlalchemy import text

log = logging.getLogger(__name__)

_MAX_RATIO = 2.0


def revalue(value, file_price, quote):
    """(value, price) of one holding at `quote`; (value, file_price) unchanged when it cannot be repriced safely."""
    v = float(value or 0.0)
    p = float(file_price) if file_price is not None else None
    q = float(quote) if quote is not None else None
    if not p or not q or p <= 0 or q <= 0 or not (1.0 / _MAX_RATIO <= q / p <= _MAX_RATIO):
        return v, p
    return v * q / p, q


def latest_quotes(session, d: date, syms) -> dict:
    """{tos_symbol: last price} from drv_quote for date d. {} if it cannot be read (file values are then kept)."""
    syms = sorted({s for s in syms if s})
    if not syms:
        return {}
    try:
        with session.begin_nested():
            rows = session.execute(text(
                "SELECT tos_symbol, last_price FROM drv_quote "
                "WHERE as_of_date = :d AND tos_symbol = ANY(:s) AND last_price IS NOT NULL"),
                {"d": d, "s": syms}).fetchall()
    except Exception as e:      # table missing on a fresh DB
        log.warning("latest_quotes: %s", e)
        return {}
    return {r[0]: float(r[1]) for r in rows}
