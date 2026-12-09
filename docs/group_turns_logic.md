# Groups turning (Dashboard)

Display only. Never changes the Final Call. Code: `etl/group_turns.py`, `web/group_turns.js`.

- **Group** = Yahoo industry saved in `cache_yahoo_quote.y_industry` (current label, no history); some are renamed or merged in `GROUP_NAME`. Stocks with no industry are only counted as "unclassified".
- **Stocks counted** = mentioned on the Call in the last 60 days, or on Signal Strength now or at the start of the period.
- **Move** = change of step on the Call ladder (Best idea short ... Best idea long) between the period start and the dashboard date. With no earlier view, the first one inside the period is the start. If the Call view did not change, joining Signal Strength is up and leaving is down.
- **Read** = Turning up / down needs at least 2 moves that way and at least twice the other way; otherwise Mixed (hidden by default).
- **Faded row** = prices disagree: Turning up with under half the priced stocks above both Trade and Trend, or Turning down with over half above.
- Each row shows moved up / down / total. The hover lists every stock with the lines its price is above (Trade & Trend, Trade only, Trend only, below both).
- Blue dot = you hold a stock in the group (all active accounts; the account checkboxes do not filter this panel).
- Whether turning groups later rise or fall has not been tested.
