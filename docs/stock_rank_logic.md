# Stock rank (2026-12-30)

A rank from 0 to 3, shown only on the Focus / Done card, the Action popup and the grid rows of the three Watch groups
(Hedgeye below Trend, the two outside-Hedgeye groups), and only when the price is above the Trade line. Display only: calls, amounts and grid order are unchanged. Worked out on screen from the row.

## Points (one each)
- Beaten down: 15% or more below its 3-month high (TOS `a_3mn_high`).
- RSI 45 or lower.
- Below its 200-day average.

No rank at or below the Trade line, when a number is missing, for futures and indices, or at $3 or less.

## ⚡ Close to a change
Added to the chip when the rules' "what would change it" is one condition short, or the price is within 1% of the
Trade or Trend line on the side where a small move could change the call. It does not alter the number.
A stock with no chip shows no ⚡.

## Evidence and limits
`scripts/rank_above_trade_test.py`, Feb-Nov 2026, stocks above Trade: 2-3 points beat 0 points over the next
20 trading days by about 1.6% (first half) and 3% (second half). The three facts were chosen after seeing both halves,
so there is no unseen check, and the history is under a year. Low volatility, volume and MACD showed no steady
pattern and are left out. The test used the highest close of 63 days; the screen uses TOS's 3-month high.

## Code
`web/actionable.js::_rankPoints` / `_rankChipHtml` (also called from `web/actionable_pops.js`).
