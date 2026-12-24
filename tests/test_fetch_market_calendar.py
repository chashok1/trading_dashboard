"""The NYSE page reader (no network: a cut-down copy of the page's shape)."""
from datetime import date

import pytest

from etl.fetch_market_calendar import parse

NAMES = ["New Year's Day", "MLK", "Presidents", "Good Friday", "Memorial", "Juneteenth", "Independence", "Labor", "Thanksgiving"]
CELLS = ["Friday, January 1", "Monday, January 18", "Monday, February 15", "Friday, March 263", "Monday, May 31",
         "Friday, June 184 (observed)", "Monday, July 5", "Monday, September 6", "Thursday, November 256"]
PAGE = ("<table><tr><th>Holiday</th><th>2027</th></tr>"
        + "".join(f"<tr><td>{n}</td><td>{c}</td></tr>" for n, c in zip(NAMES, CELLS))
        + "</table><p>Each market will close early at 1:00 p.m. on Friday, November 26, 2027 (after Thanksgiving). "
          "NYSE American late sessions close at 5:00 p.m.</p>")


def test_reads_dates_with_glued_footnote_numbers():
    holidays, early = parse(PAGE)
    assert date(2027, 3, 26) in holidays and date(2027, 6, 18) in holidays and len(holidays) == 9
    assert list(early) == [date(2027, 11, 26)]


def test_a_changed_page_is_refused():
    with pytest.raises(ValueError):
        parse("<p>new layout</p>")
