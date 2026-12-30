"""On a distribution day the quote's lower previous close replaces the download's one."""
from datetime import date, datetime, timezone

from etl.yahoo_fetch import _quote_prev_close

DAY = date(2026, 12, 30)
TS = datetime(2026, 12, 30, 15, 0, tzinfo=timezone.utc).timestamp()


def _info(prev, ts=TS):
    return {"regularMarketPreviousClose": prev, "regularMarketTime": ts}


def test_lower_quote_close_is_used():
    assert _quote_prev_close(_info(12.6261), 13.34, DAY) == 12.6261


def test_rounding_gap_or_higher_value_is_ignored():
    assert _quote_prev_close(_info(13.335), 13.34, DAY) == 13.34
    assert _quote_prev_close(_info(13.50), 13.34, DAY) == 13.34


def test_quote_from_another_day_or_blank_is_ignored():
    assert _quote_prev_close(_info(12.0), 13.34, date(2026, 12, 29)) == 13.34
    assert _quote_prev_close({}, 13.34, DAY) == 13.34
