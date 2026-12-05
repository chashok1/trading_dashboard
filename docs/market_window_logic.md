# Market windows: the "How careful" box (2026-12-05)

Source spec: `Claude Inputs/Risk Dial and Event Calendar Market Window Spec.pdf`. Where this file differs, this file wins
(user decisions of 2026-12-05). A tendency, not a prediction; never changes the Final Call.

## Pieces
- `etl/market_window.py` -- date rules, score, inputs, box content, daily record, look-back check, date paste parser.
- `GET /api/cockpit/market-window?date=` (box), `/api/cockpit/market-window/review?since=` ("Check results").
- `web/market_window.js` (box `#marketWindowBand`, under the Risk Dial); window labels in `web/calendar_panel.js`.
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
Points: negative gamma 30, jumpy 20, major day 25, day before 10, weak week 15, triple witching / VIX /
quarter-end 10, expiry support (calm market) -10, Santa (calm market) -5. Weights are untested.
Careful from **30**, Very careful from 61. Always Very careful: major event day; weak week in negative gamma.

## Inputs for day D (only what was known before D opens)
- Negative gamma: market report dated D or the previous trading day: throttle < 0, or S&P prior close below the flip line.
  Positive when throttle > 2. Older report = unknown, said on the box.
- Jumpy: 10-day S&P movement **or** VIX ranks at or above `ref_settings.mw_jumpy_pct` (70) of the past year.
- Follow-through: the report's Systematic Flow light (`hist_msr.flow_light`).
- Year flags: YTD up/down (December + first week of January), November down (December). Wording only.

## Link to the Risk Dial
Gauge `very_careful_day` (weight 0, in `CAUTION_CAP_GAUGES`): dial reads no better than Caution. On the latest data date
`GET /api/cockpit/risk-dial` re-evaluates it for today; the stored history uses the value at derive time.

## Which day the box shows
On the latest data: today, or the next trading day on a weekend/holiday. An older date picked: that date.

## Not built
Event forecasts (spec marks them optional). Gamma history starts 2026-06-29, so gamma splits are thin.
