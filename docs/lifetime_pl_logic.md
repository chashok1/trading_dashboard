# Lifetime P/L tab (Portfolio screen) — 2026-12-01

Answers "did I make or lose money on this stock over time?" One row per stock.

**Total P/L = realized + unrealized + dividends.**
- Realized: `drv_realized_gain` (FIFO sells). Dividends: `drv_dividend_income` (cash + reinvested).
- Unrealized: held market value minus cost basis (positions with latest prices). It is a today-only number, so it is counted only when Period = All time; other periods show realized + dividends only.
- Bought = cost of what was sold + cost of what is still held. Sold for = sale proceeds. Held now = market value.
- Sales with no purchase on record (cost 0, bought before the files start) are NOT counted; they are listed as "no purchase on record" (⚠ on the row, total in the note). Their FIFO "gain" would be the whole sale amount.
- Money-market sweep funds (SPAXX, SWVXX ...) are skipped.

Filters match the Realized tab (Source, Account, Period, Symbol) plus Show (All/Held/Sold out/Winners/Losers) and Sort. Charts: cumulative line, winners/losers bars (top 10 each), stacked split; click a bar or row for the detail panel (own line, per-account split, sales and dividends list).

Code: `GET /api/portfolio/lifetime` (`api/routers/dash.py`); `web/portfolio_lifetime.js`; tab markup `#pf-pane-lifetime` in `web/portfolio.html`. Display only.
