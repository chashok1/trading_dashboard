# TASK 156 — Account limits round UP to the next $1,000

**CANCELLED 2026-12-13: not to be built. Replaced by max = min + 2 units (docs/actionable_logic.md, 2026-12-13).**

## Goal (plain English)
Each account's Min / Max / Unit dollar limits are the category percentage x the account's value x its size multiplier. Today they are rounded to the NEAREST $1,000. The user wants them to always round UP to the next $1,000 instead, for every account that has limits (IRA, F-A, F-M, and any other account with `size_mult` > 0). The percentages themselves do not change. No fixed-dollar overrides: limits keep following the account value.

Rule: rounded = the smallest multiple of $1,000 that is at least the raw amount. An amount that is already an exact multiple of $1,000 stays as is. Any amount above $0 is at least $1,000 (unchanged). $0 stays $0.

Sample (F-M worth $447,000, multiplier 1; raw -> new rounded):
| Category | Min | Max | Unit |
|---|---|---|---|
| Stocks (1/3/1%) | 4,470 -> $5k | 13,410 -> $14k | 4,470 -> $5k |
| Stocks, Low beta (2/4/1%) | 8,940 -> $9k | 17,880 -> $18k | 4,470 -> $5k |
| Stocks, Call/RR only (0.5/1.5/0.5%) | 2,235 -> $3k | 6,705 -> $7k | 2,235 -> $3k |
| ETFs (2/6/2%) | 8,940 -> $9k | 26,820 -> $27k | 8,940 -> $9k |
| Fixed Income (4/10/3%) | 17,880 -> $18k | 44,700 -> $45k | 13,410 -> $14k |
| Commodities (1/2/0.5%) | 4,470 -> $5k | 8,940 -> $9k | 2,235 -> $3k |
| Foreign Currency (4/12/4%) | 17,880 -> $18k | 53,640 -> $54k | 17,880 -> $18k |

## What to change
1. `etl/derive_account_size.py::round_to_k` (only caller: the three calls in that file's `sizes()`): nearest -> ceiling. Update its docstring and the module docstring ("rounded to the nearest $1,000 ...").
2. Floating-point trap: an exact multiple such as 3% of $100,000 must stay $3,000, not jump to $4,000 because of 3000.0000000000005. Work in Decimal and round to cents before taking the ceiling.
3. Check nothing else re-rounds or re-derives these limits on its own (look at `etl/plan_check.py::room_for` / `rule_min` / `rule_max`, `etl/builder_data.py`, `etl/derive_live_advice.py`, `etl/account_sizing.py`, `etl/daily_brief.py`, `api/routers/dash.py` + `api/routers/builder.py`, web display code). If any recomputes min/max from raw percentages and rounds differently, make it read the same rounded amounts. Do not change how Max $ room is computed from held amounts beyond that.
4. Docs: fix the rounding sentence in `docs/actionable_logic.md` (the 2026-10/11 account-size section that says nearest $1,000), add a dated section (2026-12-11, user: always round up, per account) and a line in `docs/migrations.md`. While there, add a one-line pointer under the 2026-11-19 sizing table saying the current min/max/unit values are in the 2026-12-09 section (that older table is out of date).

## Effects to expect (the user chose these; do not "fix" them)
- Max is now up to just under $1,000 above the true percentage cap, so a position can sit slightly over its true cap without the over-max flag.
- Min is higher by up to just under $1,000, so Sell Some / Sell To Min stop slightly higher.
- The buy ladder (`account_sizing.buy_level`: Buy Min = Min, Buy Some = halfway, Buy More = Max) reads the rounded Min/Max, so Buy Some moves with them. Do not change `buy_level`.
- Rounded Min + 2 x Unit will not always equal Max. That is fine.
- Final Calls (`consolidated_action`, `trig_action`) must not change.

## Read-only database check (report only, change nothing) — Cowork has no DB access, so this part is yours
Report these in `DEV_HANDOFF.md` in plain tables, BEFORE and AFTER the change where it applies:
1. `ref_accounts`: `short_name`, `is_active`, `size_mult` for every account.
2. Latest `drv_account_size` date: per account, `account_value`, `size_mult`, value date.
3. `ref_asset_allocation`: `category`, `min_pct`, `max_pct`, `units_pct`, to confirm it matches Stocks 1/3/1, Low beta 2/4/1, Call/RR only 0.5/1.5/0.5, ETFs 2/6/2, Fixed Income 4/10/3, Commodities 1/2/0.5, Foreign Currency 4/12/4, Cash 0/100/0, Other 0/0/0.125.
4. For F-M and F-A, one example row per category (sorted by category) with raw and rounded min / max / unit, so Cowork can rebuild the dollar tables for the user.
Do not edit any of these tables.

## Acceptance
- `round_to_k`: 0 or None -> 0; 0.01 -> 1,000; 1,000 -> 1,000; 1,000.01 -> 2,000; 4,470 -> 5,000; 31,290 -> 32,000; 44,700 -> 45,000; a float-noise value like 3000.0000000000005 -> 3,000.
- After re-deriving the latest date: for every `drv_account_size` row, each rounded min / max / unit is a multiple of $1,000, is at least its raw amount, and is less than raw + $1,000 (or exactly $1,000 when the raw amount is positive and below $1,000).
- The F-M sample above holds when F-M is worth about $447,000 at multiplier 1 (use the real values from the check; show the real numbers in the handoff).
- `drv_actionable` `consolidated_action` and `trig_action` for the date are identical before vs after (diff them).
- Running the re-derive twice gives the same rows (idempotent).
- Update any existing assertions in `tests/test_account_sizing.py` that assume nearest-$1k. Add a small pure-Python unit test for `round_to_k` under `tests/` (behaviour only: no point-in-time DB values, per CLAUDE.md #18). Any task-acceptance tests go under `tests/acceptance/` marked `@pytest.mark.acceptance`.

## Constraints
- NO git commit/push. LF line endings (check `git diff --stat`). Verify edited Python with `ast.parse`.
- No external side effects: no real emails, no network calls, nothing outside the project folder.
- `etl/` changed: restart the scheduler after the change so it picks the new rounding up; re-derive the latest date so the screens show it.
- Do not touch unrelated uncommitted edits in other files (`etl/derive.py` may have some from another task).
- Write a short `DEV_HANDOFF.md` entry (plain English first, with the read-only check tables) and end with `ALL_DONE`.
