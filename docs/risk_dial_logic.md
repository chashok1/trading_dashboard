# Risk Dial: points and when gauges count (2026-12-24 review)

Code: `etl/derive_risk_dial.py`; points and hover text: `ref_risk_gauge` (end of `db/baseline.sql`).
Score = 100 x (1 - points on / points that could be read). Clear 80+, Caution 55-79, Defensive 30-54, else Not investable.
Weight 0 = warning only: shown, takes no points.

## Rules changed with the user
- **Gamma:** full points below a throttle of -15, half from -15 to -5 or with SPX below the flip line, warning only from -5 to 0.
  The full points still count in the total (`max_weight`).
- **Hold rules:** gamma counts as negative only below -5 (`market_window.DEEP_GAMMA`): weak-week rule, gamma + fund flows,
  and the 30 gamma points cannot lift a day to "Be very careful".
- **Options pricing less than real swings:** not counted while VIX is under its low line (19).
- **Yields:** on only at the top of the risk range (85%+); sitting near a watched level no longer counts.
- **Oil:** oil volatility only. **Credit:** rising spreads only (HYG range dropped).
- Points cut: S&P at top 3 to 1; oil and event hedging 2 to 1; warning only: short-dated discount, ETF list, three Quad
  gauges, breadth, Quad 2 overheating, SSS list, low VIX9D, gamma neutral, both gold gauges.

## Caveat
History starts 2026-02 with about one long warning stretch. Replayed on points alone, the new weights warn less and the
warnings separate good from bad periods less well than before; the hold rules carry much of the protection. Re-check mid-2027.
