# On-screen reminders

Table `ref_reminder` (end of `db/baseline.sql`); logic `etl/reminders.py`; API `api/routers/reminders.py` (`/api/reminders`);
screen `web/reminders.js`, loaded on every page by `web/warning_badge.js`. Screen only: no email, no pop-up.

A bar under the top bar lists what is due (Open / Done / Snooze). The bell in the top bar opens the list (add, edit,
turn off, delete). Delete hides the row, so the starting reminder is not re-added by `init_db`.

## Periods (`period`)
| Value | Fields used |
|---|---|
| `once` | `start_date` |
| `daily` | `every`, `start_date` (`shift='skip'` = market days only) |
| `weekly` | `every`, `weekdays` (0 = Monday), `start_date` |
| `monthly` | `every` (3 = quarterly), `month_day` (-1 = last day) or `nth` (-1 = last) + `weekdays` |
| `yearly` | `every`, `start_date` (month and day) |
| `after_done` | `every` = days after it was last done |

`shift` for a weekend or market holiday (`ref_holiday`): `same`, `before`, `after`, `skip`.

## When it is due and when it clears
- A scheduled date on or before today, later than the last time it was done, and not snoozed. It stays until done.
- A repeating reminder never fires for dates before it was added. Missed dates count once, not one each.
- `check_table` (optional): the newest date in that table counts as "done". Any `ref_*` / `hist_*` table with a
  `loaded_at`, `updated_at`, `snapshot_date`, `export_date`, `obs_date` or `created_at` column. No code needed.
- A condition that is not about data age needs code in `evaluate()`.
- Dates are the real New York calendar date, not the data anchor date.

## Starting reminder
`quad_values`: 7 days after `ref_quad_periods` was last updated. Applying a paste in "Paste quad months" counts even
when no value changed (`mark_table_checked`).
