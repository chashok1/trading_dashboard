# Deposits and withdrawals in P/L (2026-11-28)

Rule: money put into or taken out of an account is never shown as gain or loss. Account value still includes it.

Code: `etl/cashflows.py`; used by `get_portfolio_summary` and `get_portfolio_trends` (`api/routers/dash.py`).

## Where the money moves come from

| Source | Rows used |
|---|---|
| `ref_account_cashflow` (saved by hand) | every row; `account` = `hist_cs.account` (CS) or `hist_f.account_number` (F) |
| `hist_cst` (Schwab) | blank symbol, action is a deposit / withdrawal / transfer / wire / MoneyLink / journal |
| `hist_ft` (Fidelity) | same test; money-market sweeps, 401(k) exchanges, dividends, interest and fees are excluded |
| `hist_401k_contrib` | `Contributions`, merged with the same rows in `hist_ft` (not counted twice) |

- A hand-saved row and a file row for the same account and amount within 5 days count once.
- Positive = money in, negative = money out.
- **Date used:** the position file on which the account value jumped by that amount (3 days before to 5 days after
  the bank date); otherwise the first position file on or after the bank date.

## What it changes

| Figure | Effect |
|---|---|
| Today's change (and its %) | deposits since the previous position file are removed (`deposit_dollar`, shown in the hover) |
| Month-to-date, year-to-date | deposits since the starting file are removed |
| P&L chart | last bar = Today's change above; earlier bars use the broker's day change, which never holds deposits |
| Total gain (lifetime) | value minus all deposits, ONLY when a hand-saved row reaches back to the account's first position file (complete history: Ra, I); otherwise unchanged |

## Limit

A deposit is known only once its transaction file is loaded or a row is saved by hand. Until then it shows as gain.

Add a row by hand:

```sql
INSERT INTO ref_account_cashflow (source, account, flow_date, amount, note)
VALUES ('F', '<account number>', 'YYYY-MM-DD', 1000, 'why');
```

Use the date of the position file where the money first appears.
