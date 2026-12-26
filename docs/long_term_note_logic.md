# Long-term note (LT)

Your own longer view on a stock, kept in front of you while the daily calls change. Typed in by hand. It never changes
`consolidated_action`, `trig_action` or the Final Call.

## The three kinds (`direction`)

| Kind | Meaning | On the grid |
|---|---|---|
| `HOLD` (default) | Don't sell on short-term noise | Flagged when the Final Call is on the sell side |
| `AVOID` | Don't chase it | Flagged when the Final Call is on the buy side |
| `PIPELINE` | Plan to buy later | No warning; a buy-side call shows "Planned buy" |

## Using it

- Add from the LT icon on a row, from the drilldown window, or for many stocks at once ("Add many" in the Actionable toolbar).
- A note needs a reason (`thesis_note`); the target date is optional.
- One `ACTIVE` note per stock (`ux_ref_conviction_hold_one_active`).
- "Add many" skips and reports stocks that already have an open note or are not on the grid. It never overwrites.
- Finished: close as `CLOSED_WIN`, `CLOSED_LOSS` or `EXPIRED` (kept as history). Delete is for mistakes and cannot be undone.
- A target date does not close the note by itself.

## Where else it is used

| Place | Effect |
|---|---|
| Today's actions (`docs/live_advice_logic.md`) | A `HOLD` note moves a "Do today" item to "Consider" |
| Daily brief email (`etl/daily_brief.py`) | Adds "Long-term: hold / avoid / pipeline" to the stock's line |
| Portfolio Builder (`etl/builder_data.py`, source `LT`) | Noted stocks form a list; `AVOID` names are listed but never counted as bullish |

## Data and code

- Table `ref_conviction_hold` (`db/baseline.sql`): `tos_symbol`, `thesis_note`, `target_date`, `direction`, `status`,
  `added_at`, `closed_at`, `closed_note`.
- `etl/derive_actionable.py` copies the `ACTIVE` note into `drv_actionable.conviction_hold / conviction_note /
  conviction_direction`. `conviction_hold` means "has a note", whatever its kind.
- `GET /api/actionable` reads the table directly, so a change shows without a re-derive.
- API (`api/routers/dash.py`): `GET / POST /api/actionable/conviction-holds`, `POST .../bulk`, `PATCH / DELETE .../{id}`.
- Screen: `web/actionable.js`, `web/actionable.html`.

Not the same as the toolbar's "Conviction" filter (multi / proven), which is about signal strength, or Watch
(`ref_watch`), which is a same-day price alert.
