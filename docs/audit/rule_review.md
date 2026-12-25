# Rule review (2026-12-25)

Every rule, what it checks, how it did, and the decision. Nothing has been changed.

## How to read the numbers

- **Result** = how the stock did over the next 20 trading days **compared with the average stock**.
- After a **buy**, plus is good. After a **sell**, minus is good.
- Between about -0.5 and +0.5 means no real difference.
- **Early / late** = first half and second half of the history. A rule you can trust has the same sign in both.

## How far to trust this

- Only about 10 months of history (Feb to Dec 2026), one kind of market. No real crash in it.
- The same stock fires many days in a row, so the true number of separate cases is much smaller than the row count.
- Technical rules: today's rules replayed on past prices. Some were tuned on this same period, which flatters them.
- Old scoring rules: results run to 2026-11-24.
- Sizing and money rules are your choices. They were not tested.

## The short answer

| Part | Changes the Final Call? | How it did |
|---|---|---|
| Lists (SSS, RR, CALL and others) | Yes | Sells were right more often than not. Buys mixed, by list |
| Technical rules | Yes | Most sells right, one wrong. Buys lagged |
| Old scoring rules (27 + 5 building blocks) | No | Mostly no different from average. Many sell rules backwards |
| Area warnings (34) | No | Warnings only, not tested |
| Gold rule (1) | Can (buys GLD) | Fired 1 day in 78. Too little to judge |

### All final calls together

| Final Call | Cases | Result | Early | Late |
|---|---|---|---|---|
| Buy More | 1,130 | -1.1 | 0.0 | -1.6 |
| Buy Some | 236 | -1.2 | -3.1 | -0.3 |
| Buy To Min | 5,567 | -0.3 | -0.3 | -0.3 |
| Hold | 119,890 | 0.0 | 0.0 | 0.0 |
| Sell All | 436 | -1.3 (right) | -3.1 | +0.2 |
| Sell Some | 972 | -0.6 (right) | -1.8 | +0.4 |
| Sell to Min | 84 | -3.0 (right) | none | -3.0 |

These are the calls as saved on the day, so older days used older rules.

## Part 1 - Technical rules (they change the Final Call)

| # | Rule in plain words | Does | Cases | Result | Early / late | Verdict | Example (price, 20 days later) |
|---|---|---|---|---|---|---|---|
| T1 | Below both lines (or under Trend with Trade below it) | Sell | 43,627 | **+1.4** | +1.4 / +1.4 | Wrong | ABNB 173 on 11-23: +7% |
| T2 | Below the lowest of the last 5 Trade lines | Sell | 12,819 | -0.9 | -0.1 / -2.0 | Right | BBWI 19.53 on 11-23: -31% |
| T3 | Just fell below Trade | Sell Some | 2,122 | -0.7 | -0.4 / -1.0 | Right | VSXY 93 on 11-23: -17% |
| T4 | Near the top of the range (90%+) | Sell Some | 13,477 | -0.8 | -0.7 / -1.0 | Right | AEO 22.28 on 11-23: -15% |
| T5 | Near the top, bands falling | Sell Some | 2,085 | -1.3 | -0.9 / -1.5 | Right | ACI 12.78 on 11-23: -13% |
| T6 | Near the top, Trade under Trend | Sell Some | 1,160 | +0.3 | +0.9 / -0.6 | No difference | BJRI 60.55 on 11-23: +10% |
| T7 | Bands falling and price under a line | Sell | 884 | -1.3 | +0.4 / -2.6 | Right lately | REAL 11.29 on 11-23: +13% |
| T8 | Support broken (far below the low end) | Sell | 109 (19 separate) | -0.8 | -2.9 / -0.7 | Too few | PPLT 15.58 on 10-02: -11% |
| T9 | Bounce at the low end of the range | Buy | 14,318 | **-1.0** | -1.2 / -0.8 | Wrong | ADDYY 92.56 on 11-23: -6% |
| T10 | Fresh touch of the low end | Buy | 5,849 | -0.5 | -0.5 / -0.6 | Slightly wrong | CRWD 210 on 11-23: +24% |
| T11 | Up day in the lower half | Buy | 2,808 | -0.9 | -0.9 / -1.0 | Wrong | RVX 27.84 on 11-23: -40% |
| T12 | Rising dip just under Trade | Buy Some | 492 | **-1.8** | -1.8 / -2.0 | Wrong | CCL 28.35 on 11-23: +8% |
| T13 | Bounce exception (skip the below-Trade sell) | No sell | 363 | **-3.9** | -2.0 / -6.6 | Wrong | BWET 740 on 11-18: -11% |
| T14 | Above both lines, Trade under Trend | Hold | 4,188 | +0.4 | +0.9 / -0.3 | No difference | AMZN 252 on 11-23: +9% |

Notes:
- T1 check: these stocks had **fewer** big falls than all stocks (13% fell 10% or more, against 16%).
- On a held stock a Technical "sell all" shows as **Sell Some** unless a list also says sell all.
- A stock you do not own cannot get a sell. A sell rule there only blocks a buy.

## Part 2 - Rules that combine everything (they change the Final Call)

| # | Rule | How it did / note |
|---|---|---|
| F1 | A list says Sell All: held stock gets Sell All | Right (-1.3) |
| F2 | A dropped stock that is still strong shows Hold instead, and stays Hold | Protects against early drops |
| F3 | Not owned and no list says buy: Hold | Safety rule |
| F4 | A buy needs Technical to agree (real-time alerts skip this) | Buys still lagged |
| F5 | List says reduce but Technical says buy: Hold | Safety rule |
| F6 | Technical sell on a held stock: sell even if no list says so | Sell Some was right (-0.6) |
| F7 | A new stock starts at the minimum size | Your choice |
| F8 | CALL only decides when it is the only list | Your choice |
| F9 | SSS "weight fell" is a warning only | Your choice |
| F10 | Trades under 5% of max size are not shown | Your choice |

### Lists, when each one decided the call

| List | Buy result | Sell result |
|---|---|---|
| CALL | +0.8 add, +1.0 increase | too few |
| II | +1.1 add (few) | -1.3 (right) |
| SSS | +0.6 add, -0.2 increase | -0.2 to -0.3 (no difference) |
| SSS changes | -0.4 add | -0.6 (right) |
| RR | -1.6 add | +0.1 (no difference) |
| ETF | -1.9 add | -0.3 (no difference) |
| PS | -1.7 add, -3.2 increase | -1.8 to -2.2 (right) |
| Top 5 | -0.1 add, -2.6 increase | none |
| Macro Show | -3.2 add | none |
| Real-time alerts | -0.7 increase | -1.0 reduce (right) |

Each list covers few distinct stocks (30 to 260), so these can swing a lot.

## Part 3 - Old scoring rules (they do NOT change the Final Call)

Where you see them: the **Trig** column, the rules line in "Why this action", the rule badges, Rule Flow.
In the last 45 days, of about 8,900 rows where Trig said Buy Some, about 8,400 ended as Hold.

About 37 of these were already removed since early November.

Example = one recent firing, and the stock's own move over the next 20 trading days.

### Buy rules

| # | Rule | Checks, in plain words | Fires, last 60 days | Result | Early / late | Example |
|---|---|---|---|---|---|---|
| B1 | 52-BS-BRR | Price is in the middle of its range (one check) | 6,443 | +0.9 | +1.6 / 0.0 | AMAT: -4% |
| B2 | 92-BS-RSI-MACD-Vlme-IVHV-IVBRR | RSI fine, no recent heavy-volume drop, volatility calm | 6,102 | 0.0 | +0.6 / -0.6 | ACHC: +3% |
| B3 | 99-BS-Min | Momentum and bands up, 3-day move up, RSI fine | 1,349 | +0.3 | +0.6 / -0.5 | AMN: -10% |
| B4 | 188-BR-TNabvTD-UP-MACD-DAY | Up moves, Trend above Trade | 778 | +1.0 | +1.2 / 0.0 | DT: +11% |
| B5 | 94-BW-UP-MACD | Above both lines, momentum just turned up | 204 | -0.5 | -0.1 / -1.9 | EMR: +5% |
| B6 | 268-BS-3M-HiHi | Strong, well above 3-month low | 174 | 0.0 | +0.3 / -1.4 | ASO: -21% |
| B7 | 186-BR-Trend-CO | Above the Trend line and moving up (only about 4 in 10 had just crossed; Trade line not required) | 85 | +0.8 | +0.8 / +0.5 | BJRI: +9% |
| B8 | 269-BS-Bull | Like B6 plus bands up and bullish | 54 | +0.5 | +0.6 / -0.8 | VLTO: -2% |
| B9 | 277-BS-VS-LT | Recent heavy-volume jump, momentum up | 35 | +0.4 | +0.4 / -1.8 | LOW: -5% |
| B10 | 97-BW-TD-RSI-IV | Above both lines, calm volatility | 12 | +0.5 | +0.5 / -3.6 | XLY: +4% |
| B11 | 96-BW-RSI-IVHV-Min | Like B10, smaller | 3 | +0.5 | +0.5 / -7.9 | AAAU: -12% |

### Sell rules (plus result = the sell was wrong)

| # | Rule | Checks, in plain words | Fires, last 60 days | Result | Early / late | Example |
|---|---|---|---|---|---|---|
| S1 | 699-SW-Resistance | Price at a ceiling (one check) | 2,515 | +0.6 wrong | +1.1 / +0.2 | AMZN: +12% |
| S2 | 697-STM-Earnings-Date | Earnings are close (one check) | 1,395 | +0.9 wrong | +1.2 / +0.3 | ANF: +5% |
| S3 | 783-SW-Vol-Spke-Price-Dn-Past | Last unusual-volume day was a sharp price drop | 488 | 0.0 | +1.4 / -1.0 | AAPL: -3% |
| S4 | 698-SS-Bull-HighAbvTRR | Day's high went above the top of the range | 380 | -0.7 right | -0.1 / -2.0 | AEO: -14% |
| S5 | 897-SW-Vlm-Spike-Price-Dn | Same as S3, stronger version. Every fire is also S3 | 168 | -1.0 right | -0.3 / -1.6 | AAPL: -3% |
| S6 | 782-SS-3mnHigh | At a 3-month high | 131 | +0.7 wrong | +0.7 / +0.3 | SGRY: +3% |
| S7 | 793-STM-!TD!Bull-TRR-Rev | Near the top, turning down, not bullish | 32 | +0.3 | +0.3 / -0.2 | COP: -9% |
| S8 | 789-SS-!Bull-OverBought | Overbought, not bullish | 26 | +0.8 wrong | +0.8 / -1.2 | BGS: +26% |
| S9 | 857-SS-BBTh-Crossover-RSIOnly | Crossed the top band, RSI high | 5 | +0.6 wrong | +0.6 / +1.0 | SGRY: +3% |
| S10 | 786-SS-Bull-OverBought | Overbought on many measures | 0 since June | +0.5 | - | AMAT: -18% |
| S11 | 792-STM-Bull-TN-TD-TRR-RSI-IV | Overbought, under Trade | 0 since Oct | +0.5 | - | ILMN: -31% |
| S12 | 858-SS-Bull-BBTh-Crossover-RSI-IV | Top band + overbought | 0 since June | +0.5 | - | CSCO: -8% |
| S13 | 859-SS-Bull-BBTh-Crossover-RSI-IVHV | Same as S12 plus one check | 0 since May | +0.5 | - | AAAU: -10% |
| S14 | 887-STM-!Bull--BBTh-Crossover-RSI-IV | Same, not bullish | 0 since May | +0.5 | - | AAAU: -10% |
| S15 | 888-STM-!Bull-BBTh-Crossover-RSI-IVHV | Same as S14 plus one check | 0 since May | +0.5 | - | AAAU: -10% |
| S16 | 889-STM-OverBought | Overbought on many measures | 0 since Sep | +0.5 | - | MRNA: -30% |

### Building blocks and groups

- 5 **BASE** blocks (bull view, bear view, bull trend, range position, calm volatility). Parts used by rules, not decisions.
- 6 **groups** (BR, BS, BW, SS, STM, SW). Each is "any one of these rules fired". They only fill the Trig column.

### What you lose if Part 3 is switched off

- The Trig column, rule badges, the rules line in "Why this action", and rule traces in Rule Flow.
- The "low confidence" mark on some sells would need a check (part of it comes from these rules).
- Nothing in the Final Call. History is kept.

## Part 4 - Warnings

- **34 area rules** (bonds, gold, oil, tech, small caps and others): Headwind / Tailwind tiles. Never change a call. Not tested.
- **1 gold rule** (Treasury yields and dollar at the top, gold at the bottom: buy GLD). Fired 1 day in 78.

## Part 5 - Single checks (atomic rules)

115 checks in total. 52 feed the rules in Part 3. 63 feed none of them. A check does nothing by itself.
Some of the underlying numbers are used elsewhere on screen, so check each before deleting.

**Checks in use:** 200_dma_crossover, 200_dma_rule, 3m_low_rule, 3mn_high_days_rule, 3mn_high_rule, 50_dma_crossover, 50_dma_rule, 52_wk_low_rule, bb_direction, bb_threshold, bbstreak_days_rule4, bbstreak_rule2, bbstreakrule1, brrpct_lrr, brrpct_r2, brrpct_rule, brrpct_trr, brrpct_trr_puts, bull, earnings, high_trr, hvpercentile, hvpercentile_puts, ivhv_puts, ivpercentile, ivpercentile_puts, ivrule, lrr_above_trade, macd_brr_puts, macdh_brr_puts, macdh_days, macdh_direction, not_overbought, not_perf1d_sd, not_perforbull, not_trade_rule, not_trend_rule, not_trtn_relation, perf_sd_rule, perf1d_sd_rule, perf2wk_sd_rule, perf3d_sd_1off, perf3d_sd_rule, perforbull, rsi_puts, rsi_rule, trade_rule, trend_cross_over, trend_rule, up_resistance, vs_lt_outlook_rule.

**Checks no rule uses:** 3m_long, 3m_low_days_rule, 3mn_outlook, 3mn_outlook_days, 3wk_outlook, 3wk_outlook_days, 52_wk_high_rule, bb_bull_puts, bb_bull_rule, bbhighdays, bbhighlow_days_rule, bbhighlow_sd_rule, bblowdays, bbstreak_days_rule, bbstreak_days_rule2, bbstreak_days_rule3, bbstreak_rule, bbthresh_co_days, bbthresh_co_days2, Begin, brrpct_dir, brrpct_lrr2, brrpct_puts, brrtrade, current_price_sd_rule, current_volatility_rule, current_volume_rule, down_resistance, End, hvabsolute, ivabsolute, low_lrr, lrr_idx, macd_and_h_rule, macd_and_h_rule_puts, macd_direction, macd_rule, macdh_days2, macdh_rule, mrr_idx, not_3wk_ol, not_3wk_ol_days, not_bull, not_perf_sd_rule, not_perf3d_rule, overbought, perf2m_sd_rule, perf3mn_sd_rule, perf3wk_sd_rule, rsi_top, short_term_oulook_if_lt_bearish, short_term_oulook_if_lt_bullish, trade_cross_over, trade_trend_sd_rule, trend_below_trr, trend_trade_dep_rule, trr_idx, trrtrade, trtn_relation, vs_days, vs_price, vs_volatility, vs_volume_spike.

**Correction:** the check `vs_lt_outlook_rule` is not the lists' long-term view. It reads TOS's volume spike (was the last unusual-volume day a sharp price move). Where a rule above says "long-term view", read "no recent heavy-volume drop". It blocks only about 1 stock in 100.

## Decisions

| Rule | Decision | Date |
|---|---|---|
| B1 52-BS-BRR (price is cheap) | Drop (switched off) | 2026-12-25 |
| B3 99-BS-Min (turning up) | Drop (switched off) | 2026-12-25 |
| B4 188-BR (fresh move up) | Drop (switched off) | 2026-12-25 |
| B5 94-BW (uptrend, momentum just turned up) | Drop (switched off) | 2026-12-25 |
| B6 268-BS (strong stock, still climbing) | Drop (switched off) | 2026-12-25 |
| B7 186-BR (above Trend, moving up) | Drop (switched off); added the "Strong and still moving up" line instead | 2026-12-25 |
| B8 269-BS (strong and bullish) | Drop (switched off) | 2026-12-25 |
| B9 277-BS (strong long-term view) | Drop (switched off) | 2026-12-25 |
| B10 97-BW (whole range above Trade line) | Drop (switched off) | 2026-12-25 |
| B11 96-BW (very calm uptrend) | Drop (switched off) | 2026-12-25 |
| S1 699 (turned back at an average) | Drop (switched off) | 2026-12-25 |
| S2 697 (earnings are close) | Drop (switched off) | 2026-12-25 |
| S3+S5 783 / 897 (heavy-selling day) | Drop (switched off); added the "Heavy-selling day" warning instead | 2026-12-25 |
| S4 698 (poked above top of range) | Drop (switched off) | 2026-12-25 |
| S6 782 (at a 3-month high) | Drop (switched off) | 2026-12-25 |
| S7 793 (turning down from the top) | Drop (switched off) | 2026-12-25 |
| S8-S16 overbought: 786, 789, 792, 857, 858, 859, 887, 888, 889 | Drop (switched off) | 2026-12-25 |
| B2 92-BS (not overheated, not negative) | Drop (switched off) | 2026-12-25 |

**Old scoring rules finished (2026-12-25):** all 27 dropped. Added as information instead: "Strong and still moving up", "Heavy-selling day", "At 3-month high / low". Final Call unchanged.

**Switched off 2026-12-25:** 27 rules, 5 BASE blocks and 6 groups (`db/seeds_zz_scoring_rules_off.sql`; to restore, set `deprecated_at = NULL` and remove it from that file). Today's re-run: Final Call and list actions unchanged; Trig column empty; low-confidence mark changed on 50 stocks. Past dates keep their fires unless that date is derived again.

**Pages hidden 2026-12-25:** Rules, Rule Groups, Param Sets, Health, Trace, Rule Flow, Trig are out of the top menu (`web/_common.js::NAV_LINKS`); the pages still load by address. Actionable's "Rules (edge)" column is hidden (`web/actionable.js::RETIRED_COLS`). Delete them when the old rules are deleted.
Also hidden 2026-12-25: the Proven filter; the CALC, P(up 20d) and Agree columns with their two filters; the old Rules section in the stock detail window; on Performance the rule scorecard, the rules-that-work boxes and chart, and the agreement table (`data-retired` in the html).
