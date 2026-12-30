# Market windows: the "How careful" box (2026-12-05)

Source spec: `Claude Inputs/Risk Dial and Event Calendar Market Window Spec.pdf`. Where this file differs, this file wins
(user decisions of 2026-12-05). A tendency, not a prediction; never changes the Final Call.

## Pieces
- `etl/market_window.py` -- date rules, score, inputs, box content, daily record, look-back check, date paste parser.
- `GET /api/cockpit/market-window?date=` (box), `/api/cockpit/market-window/review?since=` ("Check results").
- No box on screen since 2026-12-25 (user): the calculation feeds the Risk Dial (`very_careful_day`), the daily record and
  the morning record; its lines moved to the dial and good signs. Window labels in `web/calendar_panel.js`.
- `ref_window_playbook` -- notes, editable on /ref (seed `db/seeds_risk_gauge_window.sql` never overwrites edits).
- `drv_market_window` -- one row per trading day (what was said + S&P change and high-low range). Written by `derive_all`;
  backfill `python -m etl.market_window 2026-06-29`.
- `POST /api/ref/event-dates/import` + `web/event_dates_paste.js` ("Paste event dates" on /ref > ref_calendar_event).

## Date rules (trading days, `ref_holiday`)
Monthly expiry = third Friday, day before if a holiday; triple witching = that day in Mar/Jun/Sep/Dec; VIX expiry =
Wednesday 30 days before next month's third Friday (earlier if either is closed); expiry-week support = Mon to the day
before expiry; **weak week = the whole calendar week after expiry week** (spec said 3 days); quarter-end expiry = last
trading day of the quarter; Santa rally = last 5 + first 2; new-year money = first 2 of January.
**Major event** = the Calendar's MAJOR EVENT rule (`is_major`): Fed meeting, CPI or jobs report, or two of GDP/PCE/Fed
minutes/expirations/PPI/retail sales. The trading day before one is "day before a major event".

## Level
Points: negative gamma 30, VIX in Chop 10 (jumpy took 20 until 2026-12-25; now no points, a Risk Dial warning), VIX in F bucket 30, major day 25, day before 10, weak week 15, triple witching / VIX /
quarter-end 10, expiry support (calm market) -10, Santa (calm market) -5. Weights are untested.
Careful from **30**, Very careful from 61. Always Very careful: major event day; weak week in negative gamma.

## Inputs for day D (only what was known before D opens)
- Negative gamma: market report dated D or the previous trading day: throttle < 0, or S&P prior close below the flip line.
  Positive when throttle > 2. Older report = unknown, said on the box.
- Jumpy: 10-day S&P movement ranks at or above `ref_settings.mw_jumpy_pct` (70) of the past year. VIX is not part of it (it has bucket points; 2026-12-05 double-count fix).
- Follow-through: the report's Systematic Flow light (`hist_msr.flow_light`).
- Year flags: YTD up/down (December + first week of January), November down (December). Wording only.

## Link to the Risk Dial
Gauge `very_careful_day` (weight 0, in `CAUTION_CAP_GAUGES`): dial reads no better than Caution. On the latest data date
`GET /api/cockpit/risk-dial` re-evaluates it for today; the stored history uses the value at derive time.

## Which day the box shows
On the latest data: today, or the next trading day on a weekend/holiday. An older date picked: that date.

## Vol funds lines (2026-12-05, no points)
Closes before day D. **Vol funds:** the higher of S&P 1M / 3M realized volatility down 0.5+ pts over 5 sessions = buying;
up (or 1M above 3M and rising) = selling; else little change. **Next shift:** first close with 1M below 3M if every
coming day moves the past year's median daily move. **VIX bucket:** Investable (19 or lower) / Chop / F bucket (above
30), from `ref_vol_threshold` via `vol_zone`, with the last jump between buckets. S&P closes here are Yahoo (TOS fill).
The dial gauge `vol_funds_buying` (weight 0), the Positives panel row "Vol funds are buying"
(`GET /api/cockpit/positives`) and the SPX Realized Vol popup use the same buying rule.

## VIX bucket points (2026-12-05)
S&P next day after the VIX close, since 1991 (read-only study, Yahoo closes):

| VIX close | Days | Avg move | Fell 1%+ |
|---|---|---|---|
| Investable, no jump | 5085 | 0.50% | 6.5% |
| Jumped Investable -> Chop | 231 | 0.77% | 14.3% |
| Already in Chop | 2699 | 0.93% | 17.6% |
| Jumped into F bucket | 87 | 1.39% | 24.1% |
| Already in F bucket | 624 | 1.96% | 28.4% |

The same ordering holds with "jumpy lately" yes or no, and since 2010. 20-day returns were not worse after jumps (F
bucket: better), so this is about swing size and big falls, not direction. Gamma could not be controlled for (history too
short), so the two may overlap. Point sizes are a judgement from this table, not a fitted value.

Falling across a line (S&P from that close, since 1991): F bucket -> Chop (87 cases) 5 / 10 / 20 days +0.87 / +1.19 /
+2.05% against +0.20 / +0.40 / +0.79% on any day. Chop -> Investable (233) +0.15 / +0.38 / +0.70%: no extra push. The box
words the two that way for 10 sessions; no points.

## Gamma x fund flows, report wait, VIX today (2026-12-05, no points)
- "Gamma + funds" line: negative+Bullish sharp rallies, still jumpy; negative+Bearish fast drops, most dangerous; positive+Bullish
  steadier rise; positive+Bearish slow grind lower. Negative+Bearish fires dial gauge `gamma_flow_danger` (weight 0, holds at Defensive: 54 max, also while VIX is falling fast).
- "Waiting for the <day> market report" shows from 5 AM Eastern until that day's report is in `hist_msr` (the gauge line's "waiting for the report" wording too).
- "VIX today": `drv_quote` VIX loaded after 9:30 ET today (latest date only). Falling fast = down `mw_vix_fast_fall_pct` (7)% from
  the prior close, or out of the F bucket; gauge `vix_falling_fast` (weight 0, good news). Since 1991 a 7%+ VIX drop day: S&P
  +1.38% that day, then +0.19 / +0.45% over 5 / 10 days against +0.20 / +0.40% on any day.

## Locked morning record (2026-12-05)
`hist_window_morning`, one row per trading day (`etl/window_morning.py`, run by the scheduler about once a minute). Saved
the first time that day's market report is in, only before the close; the dial is recalculated first so it reflects the
report. Never replaced (a flip line typed in later is not added). Holds the box (`box`), every dial gauge (`gauges`) and
the main values as columns. From 4:30 PM ET the day's S&P change and range and the VIX close and change are added.
No row for a day = no report before the close, or the scheduler was not running.

## Keeping the inputs current (2026-12-05 fix)
- Release dates: FRED is authoritative (`etl/fetch_econ_calendar.py`). A saved date that FRED contradicts in the same month
  is removed and listed in `meta_econ_calendar_fetch.note`. The box warns when no check succeeded for 7 days.
- VIX / VIX9D / VIX3M closes: `scheduler.maybe_refresh_risk_feeds` checks hourly, fetches when behind and recalculates
  the dial. It also runs the daily FRED date check.
- Root causes fixed: the FRED date fetch was never scheduled and only added rows; a nightly catch-up run was stamped as
  today, so that evening's run skipped itself.

## Not built
Event forecasts (spec marks them optional). Gamma history starts 2026-06-29, so gamma splits are thin.

## Nowhere to hide (2026-12-11, live)
All 11 sector ETFs down on the day, defensives (XLU/XLP/XLV) included -> "wait and watch, don't buy". Live during market hours only (9:30-16:00 ET, latest data date, prices loaded after the open; needs all 11 fresh). `etl/market_window.py::sectors_live` -> Risk Dial gauge `nowhere_to_hide` (weight 0, holds at Caution, recomputed live in `api/routers/cockpit.py::_live_window_gauge`) + red warning / "Sectors today" line in the box (`web/market_window.js`).
