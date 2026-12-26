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
