# Ex-dividend warning

A price drops by about the dividend on the ex-dividend date. This is not a loss. The warning says so.
Display only: it never changes rules, lines or the Final Call.

## Where
Actionable screen, Final Call cell: pill `Ex-div MM/DD` (`?` = estimated date). Hover gives the amount.
Only on rows that are held or actively watched.

## When
- From 5 calendar days before the date until 5 days after (screen date).
- Hidden when the dividend is under 0.5% of the price.

## Data
- `hist_ex_dividend` (tos_symbol, ex_date, amount), filled by `etl/ex_dividend.py`.
- Scheduler job `ex_dividends`: trading days from 8 AM ET. By hand: `python -m etl.ex_dividend`.
- Yahoo gives paid dates, and for some stocks the next announced date (no amount yet: the last one is shown).
- When no date is published (usual for ETFs), it is estimated: last paid date + the usual gap between payments.
  A special or changed dividend can be missed or misplaced.

## Code
`etl/ex_dividend.py` (fetch, `ex_div_note`), `api/routers/dash.py` (`ex_div` on each row),
`web/actionable.js::_exDivPill`, `tests/test_ex_dividend.py`.

## Day change on the payment day (2026-12-30)

Yahoo's daily download can lag on a distribution, so the price drop looked like a loss. For held / watched
stocks down more than 1%, the price fetch also asks for the quote's previous close and uses it when it is
lower (`etl/yahoo_fetch.py::_adjust_for_distributions`). Saved EOD closes (1WK / 3W / 3M) are not adjusted.
The amount taken off is saved to `hist_ex_dividend`. The Focus card and Action popup show it as one line
(`web/actionable.js::_exDivLineHtml`) and note when a price-based sell may be caused by it. The call is not changed.
