# Daily brief email

Replaced the nightly Trade Mode email on 2026-11-29. Code: `etl/daily_brief.py`. Display only.

## When it goes

| Copy | Time | Skipped when |
|---|---|---|
| Night | last step of the nightly job: from 8:05 PM ET as soon as the day's TOSD, Schwab and Fidelity files are in (and nothing has loaded for 5 minutes), otherwise at `ref_settings.outcomes_compute_hour` (23 = 11 PM local) | market closed, today's TOSD not loaded, `NOTIFY_EMAIL` off |
| Morning | `ref_settings.brief_morning_time` (default `08:30` ET), until 9:30 ET | market closed, `NOTIFY_EMAIL` off; a failed send is retried inside the window |

The app and the scheduler must both be running. The envelope button on Actionable sends the night copy now.

## What is in it

| Section | Night | Morning |
|---|---|---|
| Market: Risk Dial score and every warning, index/rate/commodity line, Quad | yes | Risk Dial only |
| Coming up: events, earnings (held + new buys), what changed, watches triggered since the data date | after today | today's events and earnings only |
| 1. Sells and buys, account by account (holds with a ⚠ note included) | yes | yes |
| 2. New adds | yes | yes, with pre-market prices |
| 3. Holds, one grey line per account (includes cash-like bond funds and "no call" holdings such as mutual funds) | yes | no |

The order matches the Actionable screen (`docs/actionable_logic.md`, 2026-11-29 section).

## Rules

- **The Final Call leads.** A ⚠ note appears when the "Today's actions" list (the one the screen shows, labelled with
  its date) says something else for that account, including Sell All vs Sell Some. Before the first live check of the
  day that list is empty, so the morning copy normally has no such notes.
- **New adds:** unowned, passes the shared Trade tests (`_is_qualifying_buy(row, strict=False)`: buy call, feasible,
  technical timing, macro not selling; macro instruments and Fixed Income out), no futures. Order: Buy More,
  Buy Some, Buy To Min, then symbol.
- **Accounts:** every active account with a position (cash excluded). Held and suggested amounts are the screen's
  per-account sizes; accounts without sizes show the broker value. Amounts are never added across accounts.
- **Pre-market prices** cover stocks and ETFs only (indexes and futures have none).
- A market section that fails to load is named at the bottom ("Could not load: ...").

## Preview without sending

```cmd
python -m etl.daily_brief --mode night      :: writes data\brief_preview\night.html
python -m etl.daily_brief --mode morning    :: writes data\brief_preview\morning.html
```
Add `--send` to email it.
