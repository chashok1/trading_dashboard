# Watch (🔔)

"Tell me when this happens" on one stock. It only tells you: nothing is traded and the Final Call is never changed.
(Not the same as the "Watch" box on the Done popup / Focus card, or the long-term note.)

## The popup

1. **Tell me when the price:** Drops, Rises or Every down day.
2. **By how much:** a % and **From** (Current price or Today's close).
3. **Then tell me to:** Just remind me, Buy or Sell, with an optional $ amount (text in the alert only).

**Ends**, **More ways to trigger**, a note, a sentence saying what will happen, **Start watching**.

- 0% is picked by default. It is cleared when a line, price or Final Call turn is chosen (unless you picked a % yourself).
- The popup is placed as if "More ways" were open, never taller than the window.

## Triggers

| Trigger | Fires when |
|---|---|
| % (Drops / Rises) | The price has moved that much from the starting price. 0% = any move that way |
| LRR, TRR, Trade line, Trend line | The price moves to the other side of the line, in the button's direction |
| Exact price | Same, for a $ figure (under the price for Drops, over it for Rises) |
| Final Call turns Buy / Sell | The call newly turns that way (`call_state`) |
| Every down day | Each day the price is below the previous close, by at least the % if one is set; from the next trading day |
| Nothing | Plain reminder |

- The %, lines and price are any-of. A Final Call turn, when set, must **also** hold.
- Drops offers only lines under the price, Rises only lines over it.
- **Today's close** waits for that close and takes its price and lines as the start. A line the close has already passed
  does not fire.
- Every down day: the alert clears if the stock recovers; each day is judged alone.

## When it fires

- LIVE column with a bell, sorted first, counted in "Act (N)"; "Your watch" line in the Action popup and Done / Focus card
  (`web/watch_alerts.js`). Marking it reviewed takes it out of LIVE and Act.
- Emailed at once, at most once a day per watch. Plain reminders go in the daily email (`ref_settings.watch_digest_hour`,
  default 15).

## When it closes (per account)

- Marked Done / Overridden, added to the planner, or the holding changes. An Every down day watch stays through a sale
  and closes when the holding goes back up.
- The end date passes (a fired price watch stays).
- No end date: the stock leaves the Hedgeye lists and your My list (only if it was on one).

## Code

- Table `ref_watch` (`db/baseline.sql`); direction is `trigger_pct_dir` (empty = either way), used by the %, lines and price.
- Check and email: `etl/derive_watch.py`, called by `etl/scheduler.py` (`maybe_check_watches`, `maybe_send_watch_digest`).
  Restart the scheduler after changing it.
- API: `GET / POST / PATCH / DELETE /api/actionable/watch` (`api/routers/dash.py`).
- Popup: `web/actionable.js` (`_watchPopHtml`, `_wireWatchPop`, `_positionWatchPop`); styles in `web/actionable.html`.
- Tests: `tests/test_down_day_watch.py`.

## Known issue

A "Current price" watch ends on the last data day by default. Set on a holiday or weekend, that date is already past, so
the watch closes almost at once. Clear the date to avoid it.
