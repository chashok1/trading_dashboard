# Good signs (the Positives panel under the Risk Dial)

Code: `get_positives` in `api/routers/cockpit.py`; screen `web/positives.js`; `GET /api/cockpit/positives`.
Display only: never changes the Risk Dial score or any action. Signs that are on show as rows; the rest sit under
"Positives not active".

## Points (2026-12-26)
Each row shows its points; the header shows the total of the rows that are on: 0 none, 1-2 weak, 3-4 fair, 5+ strong.
Code: `_POSITIVE_POINTS` / `_score_positives` in `api/routers/cockpit.py`.

| Points | Signs | Past S&P result, next 20 days against normal (mostly since 1990) |
|---|---|---|
| 3 | `market_oversold` | +3.0%, up 78% vs 63% (18 cases) |
| 2 | `fear_draining` | +0.5% to +1.5% |
| 2 | `nov_down_december` | December rose 81% vs 67% |
| 2 | `vol_flip` | +0.7%, up 74% vs 66% (history from 2006) |
| 1 | `vix_calmer` | +0.4% |
| 1 | Nasdaq / Russell / Dow oversold, as one group; 0 if `market_oversold` is on | small or mixed; Russell untested |
| 1 | `gamma_flows_up`, `spx_bottom_range` | no usable history: judgement |
| 0 | `vix_falling_today`, `vol_funds_buying`, `rv_cross_down`, `up_year_reinvest` | no edge |

Small samples: the total is a rough guide. Re-check with the Risk Dial points in mid-2027.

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
