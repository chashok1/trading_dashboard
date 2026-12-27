# Portfolio Builder logic

Screen `/builder`. The Builder is a **per-account planning screen**. It **never trades and never changes the Actionable Final Call**.
History: the first version built paper "model portfolios" you could freeze and track. That was removed on 2026-11-15
(no freeze, no daily marks, no back-test, no Compare, no Portfolios tab; tables dropped).

## Flow
Account -> asset class % (required, Cash is a class, adds to 100) -> optional sector / style / beta limits -> optionally pick stocks or
"buy any one of these" groups -> amounts -> **Save**. The **active** plan is the one the To do list and the Actionable "My plan" chip read.

A new account opens already started from its holdings (classes, held stocks, limits = holdings, so no room and no excess). Bar colours (2026-11-30, same as the Actionable header): grey held, green room to buy, blue planned / picks, red over. **Start from my holdings**
does the same on demand. All limits are a **% of the whole account** (one basis).

## Plans (per account)
- `user_plan_version` (`account_short`, `name`, `plan`): saved plans by name (default name `Plan MM-DD-YYYY`). `user_plan.active` is the ONE active
  copy (`active_name` says which), `user_plan_pick` holds its planned buys / ticked sells, `user_my_stock` is the user's own stock list.
- Buttons: **Save** (keeps the plan you are on), **Save as...** (copy under a new name, not active), **Activate** (saves and makes it the active plan),
  **Delete** (deleting the active plan stops the To do list and clears its planned buys). The dropdown ticks the active plan; the label says which is active.
- A plan stores asset class %, beta (low / middle / high / no beta known) / sector (equity sectors only) / style (incl. "No style tag") / Quad favored (Q1-Q4, money in names Hedgeye favours as Bull, any asset class) limits, picks (with amounts and buy-one-of groups) and the ticked lists.
- Saved edits, switching account and date change are guarded by an "unsaved" flag and confirms (`PL.dirty` in `web/builder.js`).

## Checking (pure maths in `etl/plan_check.py`, tests `tests/test_plan_check.py`)
- Planned buys count against the limits **as soon as they have an amount** (a Buy call is not needed: this is planning).
- Line states: asset classes Room / On plan / Over (Cash: Room / On plan / Short); sector, style, beta OK / Near (90% used, `NEAR`) / Over.
  On-plan band = the smaller of $500 and 0.5% of the account (`tolerance`). Both numbers are GUESSES in one place.
- Per planned buy: `max_add` = the smallest room among cash to spend, class, sector, styles, beta and the stock's own Max (from the existing amount
  rules `drv_account_size`: Min / Max / Unit); `binding` names the tightest; `suggest` = Min if not held, else one Unit, capped at `max_add`.
- Money BLOCKS or cuts a buy (account cash, `cash_keep` $1,000, the plan's Cash %); class / sector / style / beta only WARN. Nothing trades.
- There is **no top-bar warning** and no check message on save (decided 2026-11-15: the row bars already show where you stand).

## The screen build / preview
`POST /api/builder/preview` (`etl/builder_engine.py::build_positions`, `vs_account`) turns the typed picks into whole-share positions. A held stock whose
target is within half a share of its holding keeps the held shares and value, so "match my holdings" gives a gap of 0 (trade column says **Matched**).
`exposure()` in `etl/builder_data.py` gives % of the account per sector / style / Quad / beta (plus Middle beta, No beta known, No style tag rows). Beta and style lines count **equities only**, the same as `plan_check`; "No sector" is a guide (not saved, not checked).
Charts and grids sit in one collapsible panel; each section collapses too (remembered in the browser).

## Max $ and the starting Buy $ (2026-11-17)
`plan_check.room_for` (pure, tests in `tests/test_plan_check.py`) works out, for every stock in the picks grids (held or picked), **Max $**: the most that
still fits, counting every OTHER typed Buy $ (its own is taken back out): smallest room among cash to spend, class, sector, styles, beta, Quad and the
stock's own Max rule; rounded down to $100, never below 0; `binding` names the tightest. WARN-ONLY: the Buy $ box turns red when it is over Max $, nothing is cut.
A pick with no typed amount and no buy-one-of group gets `start` unless it is already held (held names keep their Max $ but never take the starting money before a new pick) (a Buy call is NOT needed: this is planning; picks with a Buy call are served first) = what still fits after the picks before it (first come, first
served in the order picked); the screen fills Buy $ with it (`autoAmt` in `web/builder.js`) until you type your own. Held names that are not picks only show Max $.
Two numbers (2026-11-18): **Max $** (`stock`) = the most this ONE stock can still be bought (its amount rule `drv_account_size` less what is held; an Equities name -- ETFs count as equities --
with no rule uses the account's usual rule, `plan_store.account_default_size`; other classes without a rule have none, shown as a dash) and **Bucket $** (`bucket`) = the room left in cash,
class, sector, style, beta and Quad after the other planned buys. `max` = the smaller; the starting Buy $ is that smaller number. The names list "Can pick" column shows `max`.
`POST /api/builder/preview` takes `plan` (the screen's limits and picks, auto amounts sent as 0) and returns `room` and `room_calls`. Typing a limit re-runs the preview.
The Room column (last column of each chart grid) = limit in dollars minus held; the Covered column = held up to the limit, as a % of it.
Not yet counted: sells ticked on the To do list (they free room in the To do list, not here). Class names in the picks grids are display-only short forms (`CLS_ABBR`).

## What a pick is worth (2026-11-19)
In the hand-picked build (`manual`) a pick without a typed % is sized as **what the account holds of it + its planned Buy $** (`amt`): held stocks are never scaled when a class target
goes up, so a bigger target leaves room for new stocks. A typed % still overrides it (that % of the class target dollars). "Allocate my holdings" / "Start from my holdings" only tick the
held stocks (no % shares are written). A class with a 0% target still shows its held picks. The Picks column and the class totals are therefore held + planned buys.
Note: `etl/` is not hot-reloaded by uvicorn (`--reload-dir api`): touch `api/routers/builder.py` or restart after an `etl/` edit.

## Blank %, Unallocated / Over target (2026-11-18, replaces the "held + planned Buy $" sizing above for picks without a buy-one-of letter)
`etl/builder_engine.py` (manual build): a typed % = that % of the class dollars. A HELD stock with no % keeps what you hold (a bigger or smaller class target never
resizes it). A NEW stock with no % gets nothing (2026-11-19: typing a % on one stock must never move the other rows; only the class's last line changes). Buy-one-of picks keep held + group $. Limits never change sizing (they only warn).
On screen each class's picks grid ends with one line when the picks differ from the class target by more than the on-plan band: **Left to set** (blue; was Unallocated; shows class %, account % and $; shown unless the class adds to exactly 100.0%) (blue, room the
class has that no stock was given) or **Over target -$X** (red). Nothing is bought or sold for you. The line's button works only on stocks with no typed % and only
when pressed: **Spread equally** gives the unallocated money to them equally, **Trim evenly** takes the excess off the held ones in proportion to what they hold
(both write a typed % on those stocks, `web/builder.js` `data-unal`). 2026-11-19: the Picks box is typed as a % of the CLASS (stored as typed); the account % and dollars show beside it. In the left grids the SCTR Target box is a % of the Equities target (stored as % of the account); Style/Quad/Risk stay % of the account. The saved planned buy of a blank pick is its gap from the build (`runPreview`), and `room_for` counts it for the other picks
(`api/routers/builder.py::_pct_amt`). Room Left $ shows a red "Over <limit> +$X" when a buy is more than its room, and a line above the picks grids lists the Quad /
Sector / Style / Beta rows the picks go over ("All limits OK" otherwise). Asset class names show the min-max % of one position (`GET /api/builder/class-bands`,
from `ref_asset_allocation`). Tests: `tests/test_blank_pct_sizing.py`. Note: `etl/` is not hot-reloaded: touch `api/routers/builder.py` after an engine edit.

## Shortlist picks, Range and the min money line (2026-12-03)
- Ticking a new stock no longer types a % for you (`web/builder.js::setPick`). A pick with a blank Target plans nothing: its Target shows "no amount" and To do shows "No amount".
- Picks grid columns: Symbol, Held $, Held %, **Range**, Target, To do, Stk Max $, Stk Room $, Room Left $, One of, Actn.
- **Range** = the stock's Min to Max in this account (`plan_check.room_for` `rule_min` / `rule_max`, the same rules Actionable sizes with; a lower Stk Max caps the top). under / in / over / not held compares what is held.
- Line above the grids: what all picks still need to reach their Min (a buy-one-of group counts once) against Spendable: "fits" or "short $X". Typed Targets above the min are not added.
- Builder only. Actionable, the daily brief and Preferred buys are unchanged.
- Picks grid warnings (Room Left "Over" / "Plan over", Stk Room "Over", Range under / over) ignore a miss smaller than $500, or 0.5% of the account if smaller (`warnTol`). Percents filled from holdings keep 6 decimals (`exactPct`).

## Sales come only from what you set (2026-12-03; replaces the class-excess split and "not picked = sell")
- `plan_check.plan_sales`: a pick whose typed Target % is below what is held sells the difference (0 = all; under $1,000 no entry); a sale typed on a To do line wins. A blank pick, a stock not picked, and a stock with a planned buy are never sold. The class-level "Amount to sell" box is gone.
- A class over its target is only reported ("over target by $X"), never spread over holdings.
- Builder: a held stock not picked shows "Not in picks", fills its class and is not counted as cash; a line above the grids lists them with **Add all**.
- Actionable (`acct_room_page`), Room / Plan column: "sell $X", "in plan" (any pick), "not in your plan", This stock "over $X" (above its max), "<class> over $X" on the class line. My plan chip counts every pick. Final Calls are unchanged. A sale marked Done counts as sold (cash and limits).
- Still as before: the room / Buy $ maths counts money above a class target as cash that can be spent (`cash_summary`).

## To do list is read-only (2026-11-19)
No checkboxes and no Actionable columns in the Builder's To do list. `plan_check.todo(..., assume_sells=True, warn_only=True)` (used by `plan_store.todo_page`): the excess of every class above
its plan counts as sold (no ticks), and a buy is never cut or blocked for cash: the planned amount stands and the result says "Over plan" (warning). The old behaviour (ticked sells, cut / blocked)
is still the default of `todo()` for the tests. Carrying buys and sells out and ticking them done belongs on the Actionable screen (not built yet). A summary box ("What to do") sits at the top.

## Files
| Piece | File |
|---|---|
| Tunable numbers, measures, recipes, area fill, mix, caps (PURE) | `etl/derive_model_portfolio.py` (`PB_PARAMS`) |
| Build / preview engine (PURE) | `etl/builder_engine.py` |
| Read-only loaders (funds, Quad mix, accounts, holdings, presets, source names, exposure) | `etl/builder_data.py` |
| Plan maths (PURE) | `etl/plan_check.py` |
| Plan storage, versions, picks, To do page data, Actionable plan check | `etl/plan_store.py` |
| API | `api/routers/builder.py` (`/api/builder/*`: accounts, presets, preview, asset-class, sources, source-names, plan/*, todo, plan-check, pick*, my-stocks*) |
| Page | `web/builder.html`, `web/builder.js`; nav item in `web/_common.js`; route in `api/routers/pages.py` |
| Tables | `ref_pb_universe`, `ref_pb_mix_preset`, `ref_account_keep` (read by the preview), `user_plan`, `user_plan_version`, `user_plan_pick`, `user_my_stock` (`db/baseline.sql`); seeds `db/seeds_portfolio_builder.sql` |
| Tests | `tests/test_plan_check.py`, `tests/test_model_portfolio.py` (pure functions, no DB) |

## Source pool (kept)
Tick Hedgeye lists (PS, GOANY, II, CALL, ETF, SSS, RR), HELD or MINE and their names appear in the names list (`GET /api/builder/source-names`,
bullish per `builder_data.source_bullish`). The names list filters by list, class, sector, industry, factor, Quad and symbol.

## Rules still in the engine (unchanged)
Quad mix over the holding period, area stance and `fill_areas`, `pick_in_area`, Quad tilt, Risk Dial trim, kept holdings, whole shares
(see the pure functions and tests). The Final Call is shown per name but never removes a pick.

## Removed 2026-11-15
Accept / freeze, daily marks (`drv_model_mark`, `drv_model_position_mark`), nightly `drv_pb_score`, back-test, Compare, end-of-period review, warnings card,
saved sets (`user_builder_set`), Portfolios list / detail views, the top-bar plan warning, and `etl/builder_store.py`.
`web/builder_plan.js` is an unused leftover from round 16 (not loaded by any page).

## Apply
`python -m db.init_db` (drops the removed tables), apply `db/seeds_portfolio_builder.sql`, set each account's type on Ref Data, restart the server
(`etl/` is not hot-reloaded).

## Room Left counts the grid's sales (2026-11-30)

On the Builder screen, **Room Left $** (and the money line above the grids) assumes the sales the picks grid shows are
made: a held stock that is not picked is sold in full, a picked one whose "To match" says Sell is sold down to its
pick. Their money is cash to spend and they come off the class / sector / style / beta / Quad figures
(`plan_check.grid_sells`, `after_sales`, `room_for(sells=...)`). Stk Room $ still uses today's holding. The Actionable
screen's Can Buy $ and the To do list are unchanged (they use the saved plan's own sales).

## Changing a class target keeps the picks (2026-11-30)

Typing a new asset class % (or using the Asset class grid's by-held / by-picks buttons) leaves every pick's dollars as
they were: a typed Picks % is re-worked against the new target (`keepPickDollars`, `web/builder.js`), so the % box
changes while the money does not. The difference shows on the class's "Left to set" / "Over target" line. Exception: a
target of 0.


## Two lists: Preferred buys and My stocks (2026-12-02)
- **Preferred buys** (`user_pref_buy`, source code `PREF`): starred with the ★ on a row of the names list. A name can only be added while a Hedgeye
  list is bullish on it, and it is DELETED (reported as "Removed from Preferred buys") the next time the Builder loads when no Hedgeye list is bullish
  on it any more (`plan_store.pref_list`, `builder_data.hedgeye_bullish`). Starring it again is the only way back.
- **My stocks** (`user_my_stock`, source `MINE`): pinned with the 📌. Stays until removed, even when Hedgeye lists it (`also on Hedgeye` tag). `moved_on` is no longer used.
- **Priority**: the names list sorts Preferred, then My stocks, then the rest. When money is short, starting amounts go to Preferred picks first, then Buy calls,
  then the rest (`plan_check.room_for(prefs=)`); in a buy-one-of group the Preferred member is the one funded (`plan_check.todo(prefs=)`). Typed amounts, the Final Call and picks are never changed.
- Screen: "My lists" box above the names grid (notes, remove); endpoints `GET/PUT/DELETE /api/builder/pref-buys[/{sym}]`.

## Gap column: under $500 is on target (2026-12-03)

In the plan grids, Gap reads "On target" (green, and the Picks $ colour follows) when picks are within $500 of the target, the same
cut-off as "To plan"; the hover still shows the exact dollars over or short. Replaces the old 0.05-point cut-off, which could print "Over $0K".

## Any stock / ETF can be picked (2026-12-03)

A symbol typed in full in the Symbol box shows as a row even when it is on none of the ticked lists (`GET /api/builder/lookup`),
and an exact typed symbol ignores the other filters. The tick box is never greyed out: without an asset class, ticking asks for one
and choosing it picks the name. Limits stay warnings. No price = can be picked, but cannot be turned into shares.

## Symbol hover text in the names list (2026-12-03)

Hovering a symbol in the middle grid lists company, price, asset class, sector, industry, beta, style, outlook, Quad view, today's
Hedgeye lists (`company` / `today` on `GET /api/builder/source-names`), room left in the account and your notes. Plain hover text,
no popup (`symTip` in `web/builder.js`).

## Picks grid: within $500 of the class target is on target (2026-12-03)

The "Over target" / "Left to set" line shows only when the picks differ from the class target by more than $500 (the Gap column's cut-off),
and the class header % is green within it. A target taken from holdings is a fixed %, so price moves alone create small differences.

## Endless recalculation after Save (fixed 2026-12-03)

`applyBought` restores the saved Buy $ (less shares bought since) only on amounts the user set. On a pick whose amount the Builder
works out itself (`autoAmt`), restoring it fought the recalculation after a Target change: the preview repeated until the next Save.

## Picks grid totals under a filter (2026-12-03)

Class header totals and the "Left to set" / "Over target" line count every pick in the class, whatever the filters show. With a sector
selected, the line is about that sector: its target against all picks and holdings in it (no target = no line), and Spread equally /
Trim evenly share only that gap among that sector's stocks.

## Middle column: all lists, and Quad Any / All (2026-12-04)

"Select all" / "Clear all" tick or untick every list. Next to the Quad favored boxes, Any (default) = Bull in at least one ticked Quad,
All = Bull in every ticked Quad; it applies to both grids and is remembered in this browser.

## Blank Target = start at Min, keep between Min and Max, cap at Max (2026-12-05)
A pick with a blank Target (no buy-one-of letter) is sized from the stock's amount rule: not held or held under Min -> buy up to **Min**; held between Min and Max -> kept; held over Max -> sell down to **Max**.
`plan_check.size_bounds` (rule Max lowered by your Stk Max; Equities names with no rule use the account's usual rule; no rule = old behaviour) -> `size_bounds` in the preview request (`api/routers/builder.py`) -> `builder_engine.build_positions` (manual blank branch). The sell side is `plan_check.plan_sales(bounds=)`, used by the To do list, Actionable's Planned $ / sell lines. A typed Target still overrides it.

## Sector rules, waiting list, roll-up, cash buffer / money market (2026-12-06)
- **Lines under the picks** (`web/builder.js::bandLines`): per asset class and per Equities sector: all picks at Min, all at Max, "N at Max, rest at Min" (the yardstick), against the target; Held $ and % of target on every line. Display only.
- **Roll up** button: first adds held stocks not in the picks (as "Add all" does), then after a confirm that lists old -> new numbers, it runs the Sectors and Asset class "From picks" buttons (replaces those targets; nothing saved until Save).
- **Rules** (`ref_settings`: `sector_max_at_max` 5, `cash_buffer_units` 2, `mmf_symbols`) via `GET/PUT /api/builder/sector-rules`; waiting-list drag order in `user_wait_rank` via `PUT /api/builder/wait-rank`.
- **Sector check** (`etl/sector_gate.py`, pure, tests `tests/test_sector_gate.py`) runs inside `plan_store.acct_room_page`: per sector with a plan target, a stock asking to buy gets `gate` = ok / wait (no room under the sector target, or the cap of stocks at Max is used) / max; planned sells free room first; top of the list gets the next unit.
- **Actionable**: `web/actionable.js::_gateChipHtml` adds "Nth in line for room" on the sector line (was "Waiting #n") or "sector N% full" (80%+) to the plan line; when the plan buys but the Final Call is not a buy yet the line reads "On hold: needs a Buy call · then Buy $X" (2026-12-16). Never changes the Final Call; nothing trades.
- Not done: the fund is not yet added to the Cash asset class maths (`mmf_held` is only reported); the refill is a note, not a To do item.
- **Held stocks added on open** (`syncHeldOnOpen`, `web/builder.js`): opening an account with a saved plan adds held stocks not in the picks (unsaved, notice under the plan bar). A stock removed with its x stays removed (remembered in this browser per account, `bld_rm_<account>`) until it is picked again, "Add all" is pressed, or it is no longer held.
- **Cap** = half the group's stocks, up to the one setting (a sector of 4 stocks allows 2 at Max). Money market is ONE fund per account: the account line shows Cash target (the plan's Cash %) = buffer + fund target, cash and fund now, and the move / refill needed after planned buys. Per-sector buffer / fund figures were removed.
- **Money market fund counts as cash** (`builder_data.load_context`, tickers in `ref_settings.mmf_symbols`, default SPAXX / SPRXX / SGOV / SGVT / SWVXX): a held fund is moved out of the holdings into the account's cash (so the Cash class, spendable cash and the Cash % all include it) and reported separately as `mmf`. The Account cash line shows plain cash and the fund apart.
- **Limits panel** (`bandLines`/`bandRow`, `web/builder.js`): the class / sector lines are ONE collapsible panel with a one-line summary (over target, waiting, account cash move) and a compact table (Held, All at Min, All at Max, At Max cap, Target, Status). "waiting N" on a sector row opens its drag list in place. Open / closed is remembered in this browser (`bld_limits`). The cap box and Roll up button stay above it.
- **Limits status = Held vs target** (2026-12-06): room $X (green) / full / over $X (red) / Min alone over (red) / target $0. The At Max cap column is information only, never a verdict. Clicking a row's name filters the names list like the chart grids.
- **Limits table simplified** (2026-12-07): columns Held, Target, All at Min, All at Max, At Max cap, Waiting. No status text; only the "waiting N" links remain. The one-line summary shows waiting stocks and the money market move, no "over target" count.

## Cash symbols and Cash split (2026-12-07)

- `ref_settings.mmf_symbols` (Builder "Cash symbols" box; default `MMF_DEFAULT`) count as Cash; not pickable.
- Plan `cash_split` [{sym or CASH, mode usd|pct, val}]: $ lines first, % lines share the rest, unallocated stays actual cash. Display only.

## Streamlined stock plan (2026-12-20)
- **Plan = asset class % (fixed) + only the stocks you add**; the rest of Equities is flexible and Actionable decides within the budget. Held stocks are NOT added to the picks on open any more (`AUTO_ADD_HELD_ON_OPEN = false` in `web/builder.js`); "Add all" / Roll up still add them when pressed.
- A pick with a blank Target shows **Min $X** (its `rule_min`, what the blank-Target rule buys up to) instead of "no amount".
- The **One of** (buy-one-of) column is hidden (CSS, column 9 of `.bld-symt`); the engine still understands groups but no saved plan has one. The **Left to set / Over target** line no longer shows for Equities (other classes keep it).
- **Lists**: ★ Preferred (`user_pref_buy`, drops itself when no Hedgeye list is bullish) and 📌 pinned (`user_my_stock`, permanent) are lists only: they never add to the plan. Actionable shows ★ / 📌 beside the symbol; its **My** button = the 📌 list (it used to read the old `ref_my_stocks` tracking list, frozen since the 2026-05-13 workbook load, which still feeds download tiers / earnings panel), and the new **★ Preferred** button filters to the ★ list.
