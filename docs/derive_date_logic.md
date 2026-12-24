# Derive Date Logic — the anchor model

How the derive date `D` is chosen for each load, and which rule each source
follows. This replaces the old "derive for whatever date is in the filename"
behaviour. `CLAUDE.md` carries a one-line pointer; detail lives here.

Introduced 2026-06-05.

## The one rule that matters

**`D = MAX(export_date) FROM hist_td` (TOSD).**

TOSD is exported once per session, at market close, with `export_time` fixed at
16:30. Its latest `export_date` is therefore the most recent *completed* market
session, and it is the **only** thing that advances the derive date.

Consequences:

- `snapshot_date` on every `hist_*` table is **informational only**. Derivation
  keys off `export_date`. (`snapshot_date` is synthesised from the file's Export
  Date column and is kept for provenance/PK, but no derive decision depends on
  it.)
- A load never derives "the date in its filename". Every load — intraday TOSL/Y,
  a periodic RR/PS/ETF file, a CS/F position file — re-derives the **current
  anchor** `D`. Only a TOSD load can move `D` forward.
- If `hist_td` is empty / has no `export_date`, `get_anchor_date()` returns
  `None`: the loader raises a "TOSD missing" warning and does **not** derive.

`get_anchor_date(session)` (in `etl/derive.py`) is the single resolver.

## Worked example (today = Fri 6/5)

- **Intraday 6/5, before the close.** TOSD's latest `export_date` is still 6/4
  (Thursday's close), so `D = 6/4`. You load an intraday TOSL or Y for fresh
  prices; its own `export_date` is 6/5, which ≠ D — so it is **excluded** from
  the anchored fields and only updates `drv_quote`, tagged `as_of_date = 6/4`
  ("last market close bucket").
- **After the 6/5 close.** TOSD 6/5 lands → `D` advances to 6/5. The EOD
  TOSL/TOSW/Y (`export_date = 6/5`) now feed the anchored fields for 6/5
  ("today's close bucket").
- **RR.** You load RR on 6/5 but it carries the prior close — `export_date =
  6/4`. It naturally lands in the 6/4 anchor via the carry-forward window.

## Per-source rules

| Source | Tables | Rule for anchor date D |
|---|---|---|
| **TOSD** | `hist_td` | **Anchor.** `D = MAX(export_date)`. Seeds the symbol universe (see below). |
| **TOSL, TOSW, Y** | `hist_tl`, `hist_tw`, `hist_y` | **Exact match `export_date = D`**, latest `sequence` per symbol. No carry-forward. A symbol absent from D's export is dropped from the anchored fields. |
| **drv_quote feed** | `hist_tl`, `hist_y`, `hist_td` | **Latest available price** (snapshot up to *today*, not capped at D) on the current anchor date, so an intraday export refreshes the live quote. Row tagged `as_of_date = D`. Historical re-derives are capped at their own date (no look-ahead). |
| **RR, CALL, ETF/ETFCHG, II/IICHG, SSS, PS** | `hist_rr`, `hist_call`, … | **Carry-forward**: latest `snapshot_date <= D` per symbol. These feeds are weekly/periodic and legitimately predate D. | **2026-10-20 (live ceiling):** on the LATEST day (D = the anchor) the Hedgeye lists **CALL, ETF/ETFCHG, II/IICHG, SSS, PS, GOANY** use their newest file even when it is newer than D (`etl/_derive_common.py::position_ceiling`, used by `derive_source_standing`, `derive_symbols`, `derive_outlooks`, market read); on a historical date the ceiling stays that date (no look-ahead). **RR stays strictly `<= D`** (its files carry the prior close). The API follows the same rule via `api/_helpers.py::periodic_cap` (Dashboard Signal Strength / PS & ETF / CALL panels, symbol popup, weekly digest, earnings universe).
| **CS, F (positions)** | `hist_cs`, `hist_f` | **Carry-forward** latest `<= D`. Sold-position marking unchanged. |
| **TOSO** | `hist_to` | **Carry-forward** `<= D` (loaded only "maybe" each day — treated as periodic, not anchor-locked). |
| **CST, FT (transactions)** | `hist_cst`, `hist_ft` | Unaffected. Realized-gain path keyed by `trade_date`, never `derive_all`. |

### Symbol universe — the key leverage point

`drv_symbols` is the master ticker list for D: every symbol with **current** data
from any source on D —

- **daily-EOD** (`hist_td`/`hist_tl`/`hist_tw`/`hist_y`): exact `export_date = D`
  (no carry-forward), so a stock that dropped off today's TOSD/TOSL export is
  excluded; and
- **periodic outlook feeds** (`hist_etf`/`hist_ii`/`hist_call`/`hist_rr`): latest
  `snapshot_date <= D` (carry-forward), so **non-TOSD symbols** tracked only in
  those feeds — e.g. ETFs — still appear.

There is no `ref_sector` backfill: a reference ticker with no live data on D is
excluded. Every downstream component table (`drv_technicals`,
`drv_fundamentals`, `drv_outlooks`, `drv_portfolio`) is built
`FROM drv_symbols s ... WHERE s.as_of_date = D`, so this set IS the cascade's
universe for D. "Missing from today's daily-EOD export (and from every periodic
feed) = excluded from all calculations for D."

## What the anchor-locked reads look like in code

In `etl/derive.py`, the daily-EOD CTEs changed from per-symbol carry-forward:

```sql
-- before
WHERE h.snapshot_date <= :d
ORDER BY h.tos_symbol, h.snapshot_date DESC, h.sequence DESC
```

to exact-match on the anchor with sequence as the tie-breaker:

```sql
-- after
WHERE h.export_date = :d            -- anchor-locked
ORDER BY h.tos_symbol, h.sequence DESC
```

`sequence` (populated from Export Time) disambiguates multiple loads sharing the
same `export_date` — e.g. an intraday TOSL and the 16:30 EOD TOSL on the same
calendar day. The anchored fields take the **max-sequence** (latest) row.

`ANCHOR_LOCKED_SOURCES = ("hist_tl", "hist_td", "hist_tw", "hist_y")` lists the
daily-EOD tables these rules apply to.

## Loader behaviour (`etl/etl_load.py`)

After a successful load, `load_one_file` resolves `D = get_anchor_date()` and
runs `derive_all(session, D)` — it no longer derives the filename date. If `D`
is `None` (no TOSD yet) it logs a "cannot anchor a derive date" warning to
`meta_scheduler_log` and skips. The CST/FT transaction branches are untouched.

## Default date on screens

Every screen defaults its date control to the anchor `D`. This is enforced in
**one place** rather than per-screen: `v_available_dates` (and
`/api/actionable/dates`) are **capped at the anchor**
(`WHERE as_of_date <= COALESCE((SELECT MAX(export_date) FROM hist_td), as_of_date)`).
Because every screen takes `dates[0]` (newest) from those lists, and
`_resolve_date(None)` takes `MAX(as_of_date)` from `v_available_dates`, both the
front-end default and the backend default resolve to the anchor — and stray
post-migration future-dated derives never show. Apply the view change with
`python -m db.init_db`.

## "Data is behind the latest market close" warning + highlight

The anchor is the latest *loaded* close; the **expected** latest close is a
calendar/clock fact. When the expected close has passed but its data isn't
loaded (e.g. Fri after 16:30 ET through Mon before 16:30 ET, but only Thursday
is loaded), the user must be told.

- `GET /api/anchor-status` (request-time, since it depends on the current clock)
  returns `{anchor_date, expected_close, is_stale, message}`.
  `api/_helpers.py::expected_market_close_date()` computes the most recent
  completed **US trading session** — a weekday that is not in `ref_holiday`,
  past the cutoff `ref_settings.market_close_cutoff` (default `16:30`) in
  `ref_settings.market_timezone` (default `America/New_York`). Market holidays
  are skipped via `ref_holiday`. On Windows accurate tz needs the `tzdata`
  package; absent it, it falls back to the server's local clock.
- `web/warning_badge.js` (the shared topbar warning toolbar on every page) polls
  `/api/anchor-status`; when `is_stale` it raises an amber toolbar warning with
  the message **and** adds the `.date-stale` class to `#datePicker` (amber
  border/background). The displayed date stays the **actual anchor** — the date
  that has data — so the label never mismatches the data shown.

## Missing-file warnings

`warn_missing_eod_sources(session, D)` (called at the end of `derive_all`)
checks each `ANCHOR_LOCKED_SOURCES` table for rows at `export_date = D` and
writes a `meta_warning` row (screens `dashboard` + `actionable`,
`code='missing_eod_source'`) for any that are absent. The screens render the
notification bar via `GET /api/warnings`. Schedule-level "overdue/missing"
detection in the File Monitor (`docs/file_monitor_logic.md`) is unchanged and
complementary.

## Validating a change

There is no idempotency hazard — every derive still does
`DELETE WHERE as_of_date = D` then INSERT. To apply this logic across history,
use **Force Re-derive** in the File Monitor. Spot-check by confirming a symbol
present in TOSD only on some dates appears in `drv_symbols` exactly on those
dates and is absent on others (while an ETF tracked only in `hist_etf` persists
via carry-forward).

**Run Missing Derives** enumerates derive dates from TOSD market-close dates
(`DISTINCT export_date FROM hist_td`), not a mix of `snapshot_date`s — these are
the only valid anchor dates. See `api/routers/monitor.py::_find_missing_derive_dates`.


## Market calendar: holidays and early closes -- 2026-11-27

One calendar, in `etl/market_date.py` (`is_trading_day`, `close_time`, `previous_trading_day`, `is_market_open`). Full-day closures come from `ref_holiday`; 1:00 PM ET early closes from `ref_early_close`. Cached for 1 hour.

- **Where the dates come from:** typed in, no job fetches them. Holidays 2025-2027 came from the old workbook's Data tab; 2028 holidays and all early closes are seeded in `db/baseline.sql` from the NYSE announcement. Add each new year to both lists. `GET /api/warnings` raises a status-bar warning when either list ends within 120 days (`calendar_expiry_warnings`).
- **Nightly risk ranges:** the nightly job builds `drv_rr` for today on trading days only (`etl/scheduler.py::_nightly_derive_rr`); its other steps run every day. Rows already stored for past weekends/holidays are left.

- **Anchor:** TOSD rows dated on a weekend or holiday are not loaded into `hist_td` (`drop_closed_day_rows`; status-bar warning `file_date_TOSD`, cleared by the next clean TOSD load). `derive_all` also refuses those dates. Rows already stored for past holidays are left as they are.
- **Signal windows:** RTA (today + previous trading day) and the TOP5 3-day active window skip holidays (`etl/derive_outlook_action.py`).
- **Yahoo jobs:** end-of-day, close history, intraday and pre/after-hours fetches run on trading days only; on an early-close day the 3:00 PM intraday slot moves to 1:15 PM. A market-closed day runs the after-hours fetch once, only if the last trading day's final one was missed. Hedgeye email polling uses the off-hours pace. Manual fetch buttons are not gated.
- **Screens:** open/closed checks use `GET /api/market-session` (browser) or `is_market_open` (server). The end-of-day job times and the "data behind market close" cutoff are unchanged on early-close days.

## Position file dating (CS / F) -- 2026-10-01

A Schwab (CS) or Fidelity (F) positions file downloaded before 9:30 AM ET on a trading day, or any time on a weekend/holiday, holds the PREVIOUS market day's close even though its Date column shows the download day. `etl/market_date.py::resolve_snapshot_date` re-dates such a file to the previous trading day. Guards: only fresh downloads (< 24 h old), only when the inside date equals the download day, and only if no later snapshot is already stored (latest market day only -- old/backfill files are never shifted).

Replace rule (latest market day only): a newer file for the same date deletes and replaces that date's rows for the accounts it contains (previously Schwab CS skipped existing symbols via the PK conflict). Older dates stay append-only.

Warning: if the file NAME date differs from the date INSIDE the file, or the loader had to shift the date, `meta_warning` (screen `ingest`, code `file_date_CS` / `file_date_F`) raises a status-bar warning; the next clean load of that feed clears it.

## 2026-12-09 - Hedgeye RR list: a dropped symbol stops carrying forward (user)
`drv_rr` used the latest `hist_rr` row per symbol with no age limit, so a symbol Hedgeye removed from the RR list (XOP, June 8) kept its old range and "Bullish" label. Now the cut-off is the latest COMPLETE RR list (a snapshot date with 30+ symbols); a symbol with no row on or after it falls back to the price-band range (source BB) and the Technical-rule outlook. A partial file (under 30 symbols) is never the cut-off. Code: `etl/derive.py::_derive_rr_impl` (lateral join on `hist_rr`).

## 2026-12-10 - Quote feeds no longer carry forward; per-symbol feed match check (user)
`drv_quote` took each stock's latest TOSL/TOSD row within 7 days and its latest Yahoo (`hist_y`) row with NO age limit, so a stock that left TOS (TOL, Aug 18) kept its Aug 19 Yahoo price tagged as today. Now TOSL, TOSD, Yahoo and the batch Yahoo cache must have a row dated on/after the derive date D (up to today's intraday on the anchor); no row means no quote, and screens show blank. Code: `etl/derive.py::_derive_quote_impl` (`floor_date` in `_latest_per_symbol`, `min_date` in `_cache_yahoo_rows`). New `etl/feed_match.py::check_feed_symbol_match` runs after each derive and writes meta_warning (screen `feed-match`) when TOSD/TOSL/TOSW symbol sets differ, or plain tickers differ between TOS and Yahoo. Existing past-date drv_quote rows are unchanged until re-derived.

### Closing times and the yearly check (2026-12-24)
- No job types in a closing time: use `market_date.after_close(day, minutes)` / `is_past_close(now, minutes)`.
  `tests/test_no_fixed_close_time.py` fails on a new fixed time (a line that must keep one says `close-ok: why`).
- Yahoo end-of-day load: close + 15. Daily closes, VIX closes, NYSE volume, "data behind" warning: close + 30.
  Nightly job (8:05 PM) and the pre/after-hours price slots are unchanged.
- `etl/fetch_market_calendar.py` reads the NYSE page once a year (scheduler; by hand:
  `python -m etl.fetch_market_calendar`). Add-only; problems show on the status bar.
- Yearly confirm: the warning stays until `ref_settings.market_calendar_verified_through` >= the year asked for
  (from December, next year). Set it ONLY when the user says it is taken care of.
