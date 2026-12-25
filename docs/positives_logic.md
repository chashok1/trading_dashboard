# Good signs (the Positives panel under the Risk Dial)

Code: `get_positives` in `api/routers/cockpit.py`; screen `web/positives.js`; `GET /api/cockpit/positives`.
Display only: never changes the Risk Dial score or any action. Signs that are on show as rows; the rest sit under
"Positives not active". **No point system yet** (open item, agreed 2026-12-25).

| Sign (key) | On when |
|---|---|
| Market panic is ending (`vol_flip`) | VIX back under 3-month VIX after 3+ days above it, within 10 sessions |
| Negative gamma + positive flows (`gamma_flows_up`) | Gamma negative and the report's fund flows Bullish. Sharp rallies possible, still swinging |
| Up year: year-end reinvestment buying (`up_year_reinvest`) | Year up, during the Santa rally / new-year days |
| November fell: December usually rises (`nov_down_december`) | December after a down November (1927-2025: rose 30 of 37, 81%; after an up November 67%) |
| VIX fell into a calmer range (`vix_calmer`) | VIX dropped a range (F bucket, Chop, Investable) in the last 10 sessions |
| VIX falling fast today (`vix_falling_today`) | Live: down 7%+ from the prior close, or back under 30 |
| S&P is at the bottom of its range (`spx_bottom_range`) | S&P in the lowest 15% of its risk range |
| Vol funds are buying (`vol_funds_buying`) | Higher of S&P 1M / 3M realized volatility down 0.5+ points over 5 sessions |
| 1M swings crossed below 3M (`rv_cross_down`) | Crossed within 10 sessions and still below. While still above, the text gives the expected date |
| Fear is draining out (`fear_draining`) | VIX closed back under 30 within 10 sessions and is not bouncing |
| Market is oversold (`market_oversold`) | S&P RSI under 30, 5%+ under its 200-day average and VIX 30+, all together |
| Nasdaq / Russell / Dow oversold | Same three marks with VXN 32+, RVX 40+, VXD 30+ |

The two "oversold" kinds show with a warning sign, not a tick: prices often fall further first.
