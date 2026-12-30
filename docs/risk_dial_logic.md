# Risk Dial: points and when gauges count (2026-12-24 review)

Code: `etl/derive_risk_dial.py`; points and hover text: `ref_risk_gauge` (end of `db/baseline.sql`).
Score = 100 x (1 - points on / points that could be read). Clear 80+, Caution 55-79, Defensive 30-54, else Not investable.
Weight 0 = warning only: shown, takes no points.
Good signs are a separate list that never changes the score: `docs/positives_logic.md`.

## 2026-12-25 changes (the "How careful" box left the screen)
- New: weak week + negative gamma, S&P jumpy lately, December after a down year, VIX rising fast today.
- Missing / old input warnings and "waiting for today's report" (trading days only) show at the top of the dial.
- The box's calculation still runs: it feeds `very_careful_day`, the daily record and the locked morning record.
- `db/seeds_risk_gauge_z_review.sql` re-applies the reviewed points after every `init_db` (the cockpit seed resets them).

## 2026-12-28: morning futures
- `futures_down` also fires when any index future was **0.5% or more** down before the open (setting
  `rd_futures_am_down_pct`; `cache_futures_quote.am_date / am_low_pct`, from the prior day's 5 PM to 9:30). It stays on all day.
- New `futures_missing`: trading day, 8 AM or later, no morning reading. Holds Caution, so a blind dial never reads Clear.
- The scheduler catches the reading up after a late start (`maybe_catch_up_morning_futures`, retries every 30 minutes).
- The 0.5% line has not been tested against past data.

## Rules changed with the user
- **Gamma:** full points below a throttle of -15, half from -15 to -5 or with SPX below the flip line, warning only from -5 to 0.
  The full points still count in the total (`max_weight`). With Bearish fund flows the two steps take 2 and 3 points
  instead of 1 and 2 (2026-12-25). Negative gamma with Bullish flows is also a good sign (`docs/positives_logic.md`).
- **Weak week + negative gamma** (`weak_week_gamma`, 2026-12-25): the week after monthly expiry while the gamma gauge takes
  points. Adds 3 (Bearish flows), 2 (Neutral or unknown) or 1 (Bullish).
- **S&P jumpy lately** (`spx_jumpy`, 2026-12-25): warning only, no points. Same test as the "How careful" box.
- **December after a down year** (`year_down_december`, 2026-12-25): 1 point during December when the S&P is down for the
  year. Since 1928 December fell 3%+ in 8 of 35 such years, against 3 of 63 after an up year.
- **Hold rules:** gamma counts as negative only below -5 (`market_window.DEEP_GAMMA`): weak-week rule, gamma + fund flows,
  and the 30 gamma points cannot lift a day to "Be very careful".
  Negative flows with deep gamma hold the dial at Defensive; "Be very careful" days hold it at Caution.
- **Options pricing less than real swings:** not counted while VIX is under its low line (19).
- **Yields:** on only at a 6-month high (2Y, 10Y or 30Y at it, or within 0.05 points); the risk range and watched levels no
  longer count. Not read with under 60 days of history.
- **Dollar / S&P link:** on only above -0.10 (was -0.30); warning only, no points.
- **Oil:** oil volatility only. **Credit:** rising spreads only (HYG range dropped).
- Points cut: S&P at top 3 to 1; oil and event hedging 2 to 1; yen 3 to 1; warning only: short-dated discount, ETF list, three Quad
  gauges, breadth, Quad 2 overheating, SSS list, low VIX9D, gamma neutral, both gold gauges.

- **S&P at bottom of range:** no longer a dial gauge; it is a row in the good-signs (Positives) box.

## Caveat
History starts 2026-02 with about one long warning stretch. Replayed on points alone, the new weights warn less and the
warnings separate good from bad periods less well than before; the hold rules carry much of the protection. Re-check mid-2027.

## All active gauges
| Gauge | Points | On when |
|---|---|---|
| Bond vol elevated (`move_elevated`) | 3 | MOVE is above 120. |
| Credit stress (`credit_stress`) | 3 | the high-yield spread widened 25 bp or more in 10 days, or 40 bp or more in 20 days. |
| Equity vol elevated (`vix_elevated`) | 3 | VIX is above 30. |
| Nasdaq vol elevated (`vxn_elevated`) | 3 | VXN is above 32. |
| Russell vol elevated (`rvx_elevated`) | 3 | RVX is above 40. |
| Sahm Rule recession signal (`sahm_rule`) | 3 | The Sahm Rule reading is 0.50 points or more. |
| VIX/SPX inverse relationship broken (`vix_spx_divergence`) | 3 | SPX is up 1.5% or more today while the VIX is also up. |
| Weak week + negative gamma (`weak_week_gamma`) | 3 | it is a weak week and the gamma throttle is below -5, or SPX is below the GEX flip line. |
| 3M/10Y curve inverted (`3m10y_inverted`) | 2 | The 10-year yield minus the 3-month yield is below zero. |
| BBB credit spread widening (`bbb_spread_widening`) | 2 | The BBB spread widened 15 bp or more in 20 trading days. |
| Credit widening, equities not confirming (`credit_equity_divergence`) | 2 | The high-yield spread widened 25 bp or more in 10 days while the S&P 500 is still in the top 30% of its range. |
| Dealer gamma negative (`gamma_negative`) | 2 | Dealer Gamma Throttle is below 0, or SPX is below the GEX flip line. |
| Dollar at top of range (`dollar_strong`) | 2 | The dollar index (DXY) is in the top 15% of its risk range. |
| Financial conditions tightening (`nfci_tightening`) | 2 | The Chicago Fed NFCI is above 0. |
| IG credit spread widening (`ig_spread_widening`) | 2 | The IG credit spread widened 10 bp or more in 10 trading days. |
| ISM Manufacturing well below 50 (`ism_mfg_contraction`) | 2 | The latest ISM Manufacturing reading is below 45 (50 is the line between growth and shrinking). |
| ISM Services well below 50 (`ism_svcs_contraction`) | 2 | The latest ISM Services reading is below 45. |
| Markets at records (`markets_at_records`) | 2 | A market is within its set distance of its record (2% for most, 5% for yields, 10% for VIX and MOVE). Records are daily closes in ref_record_level. |
| Options pricing less than real swings (`vrp_gone`) | 2 | the VIX minus 1-month realized volatility is zero or less, and the VIX is 19 or higher. |
| Rally from hedge removal (`hedge_removal_rally`) | 2 | VIX falls 15% or more in a day while SPX rises (setting rd_hedge_vix_drop_pct). |
| VIX jumping (`vix_jump`) | 2 | VIX rises 9% or more in one day, or 20% or more over 3 sessions (settings rd_vix_jump_1d_pct and rd_vix_jump_3d_pct). |
| Vol funds selling (1M above 3M and rising) (`vol_funds_selling`) | 2 | SPX 1-month realized volatility is above 3-month and higher than 5 sessions ago. |
| Yields at a 6-month high (`yield_level_watch`) | 2 | the 2, 10 or 30-year yield is at its 6-month high, or within 0.05 points of it. |
| Curve inverting fast (`curve_inverting`) | 1 | The 2s10s spread fell 15 bp or more in 5 trading days. |
| December after a down year (`year_down_december`) | 1 | both are true. |
| Event hedges building (`event_hedging`) | 1 | the 9-day VIX is up 40% or more over 5 sessions, OR a major event (Fed, CPI, jobs, PCE) is within 5 days, the 9-day VIX is above the 30-day VIX and up 10% or more (Fed, CPI and jobs events need no rise) (settings rd_hedge_*). |
| Hedge-removal buying used up (`rally_fuel_spent`) | 1 | within 5 sessions after a hedge-removal rally, VIX has stopped falling and SPX is not at a new high (setting rd_hedge_fuel_days). |
| Initial jobless claims rising (`claims_rising`) | 1 | The 4-week average of initial jobless claims is 10% or more above its level 8 weeks ago. |
| Oil shock (`oil_shock`) | 1 | the oil volatility index (OVX) is above 50. |
| SPX at top of risk range (`spx_top_range`) | 1 | SPX is in the top 15% of its Hedgeye risk range (85% or more of the way from LRR to TRR). |
| Yen carry-trade unwind risk (`jpy_carry_unwind`) | 1 | Yen futures (/6J) are up 1.0% or more today. |
| All sectors down, defensives too (`nowhere_to_hide`) | 0 | all 11 sector ETFs are down on the day, including Utilities, Staples and Health care. Only during market hours, from prices loaded after the open. |
| Be very careful day (`very_careful_day`) | 0 | a major event day, a weak week with the gamma throttle below -5, or the day's points reach 61. |
| Breadth deteriorating (`breadth_deteriorating`) | 0 | Fewer than 40% of stocks are above their 50-day average and that share fell over the last 5 days. |
| Dealer gamma in neutral zone (`gamma_neutral`) | 0 | Dealer Gamma Throttle is between 0 and 2. |
| Economic events ahead (`econ_events`) | 0 | an event type picked in the E.IND gear (Fed meeting, CPI, jobs, ...) falls within 5 days (setting rd_events_days). |
| ETF Pro net short (`etf_net_short`) | 0 | ETF Pro longs minus shorts is zero or less. |
| Futures or market down (`futures_down`) | 0 | any future was 0.5% or more down before the open, or any of the three is down 1% or more now. |
| No morning futures reading (`futures_missing`) | 0 | a trading day, 8 AM or later, with no pre-open futures price. |
| Gold vol elevated (`gold_vol_elevated`) | 0 | The gold volatility index (GVZ) is above 32. |
| Growth signals breaking the Quad (`quad_growth_break`) | 0 | The Quad is 1 or 2 and the market growth meter is at or below -20 for 2 days. |
| Lists disagree with Quad playbook (`lists_quad_conflict`) | 0 | 4 or more themes conflict with the Quad playbook. On screen it names the calendar month's Quad ("this month's Quad N playbook"). |
| Market no longer supports the Quad (`quad_transition`) | 0 | The Quad market check shows transition risk of 60 or more for 2 dates in a row (growth or inflation has turned against the Quad). |
| Month-end window (`month_end_window`) | 0 | today is one of the last 4 trading days of the month (setting rd_month_end_days). |
| Monthly options expiration (`opex_monthly`) | 0 | the 3rd Friday of a non-quarter month (Thursday if Friday is a holiday) is within 3 days (setting rd_opex_monthly_days). |
| Negative gamma + Bearish fund flows (`gamma_flow_danger`) | 0 | the gamma throttle is below -5 and flows are Bearish on the latest report. |
| Quad 2 overheating (inflation/energy/rates) (`quad2_overheat`) | 0 | The dominant quad is 2, the 10Y and 30Y yield trends are bullish, WTI is bullish, and the Hedgeye CPI nowcast is rising. |
| Quarterly options expiration (`opex_quarterly`) | 0 | the March, June, September or December options expiration is within 5 days (setting rd_opex_qtly_days). |
| S&P below 20-day average (`spx_below_20d`) | 0 | the latest S&P price is under that average. |
| S&P jumpy lately (`spx_jumpy`) | 0 | the last 10 days swung more than on 70% of days in the past year. |
| Short-dated vol at low end of range (`short_vol_low`) | 0 | VIX9D is 12 or below (its normal range is about 10 to 30). |
| Short-dated volatility spike (`short_vol_spike`) | 0 | the 9-day VIX closes above 20 for the first day (setting rd_spike_9d_level). VIX the day before decides the message: below its investable line means buy, otherwise do not buy. |
| SSS long list collapsing (`sss_book_collapse`) | 0 | it is 40% or more below its high of the last 4 weeks. |
| USD-Gold correlation weakening (`usd_gold_decorrelation`) | 0 | The 30-day dollar to gold correlation is above -0.3. |
| USD-SPX correlation weakening (`usd_spx_decorrelation`) | 0 | The 30-day dollar to SPX correlation is above -0.1. |
| VIX falling fast today (good news) (`vix_falling_fast`) | 0 | VIX is down 7% or more from the prior close (setting mw_vix_fast_fall_pct), or has dropped below 30 today. |
| VIX rising fast today (`vix_rising_today`) | 0 | VIX is up 7% or more from the prior close (setting mw_vix_fast_fall_pct). |
| VIX9D below real swings (`short_vol_disc`) | 0 | VIX9D minus the 10-day realized volatility is zero or less. |
| Vol funds buying (the volatility they size on is falling) (`vol_funds_buying`) | 0 | the higher of S&P 1-month and 3-month realized volatility fell 0.5 points or more over 5 sessions. |


## Sector warning (2026-12-30)

10 of 11 sectors down (market hours): an amber line on the dial, no points and no hold. The scheduler sends one
notification a day for it, and one more if all 11 are down (`etl/sector_warning.py`).
