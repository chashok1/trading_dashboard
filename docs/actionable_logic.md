# Actionable Logic

Deep-dive on the outlook-action → actionable path. `CLAUDE.md` carries only a
one-line pointer to this file in its Lookup index; keep the detail here.

## Overview

Two idempotent derive stages (`DELETE WHERE as_of_date=D` then INSERT):

1. `etl/derive_outlook_action.py` — evaluates the 6 sources in
   `ref_outlook_source`, writes one row per (symbol, source) into
   `drv_outlook_action`. Only real signals are written; a `None` action row
   is skipped.
2. `etl/derive_actionable.py` — consolidates all per-source actions plus
   action-type rule-group fires into one row per symbol in `drv_actionable`:
   picks a winner, resolves the sizing category, computes
   `suggested_target_dollar`, and applies position-aware suppression.

`web/actionable.js` renders `drv_actionable`.

## Diagrams

- `docs/diagrams/1_actionable_data_flow.svg` — **data flow**: trigger sources
  to ETL load, the derive cascade, `drv_actionable`, the API, the Actionable
  screen, and the `user_action_log` feedback.
- `docs/diagrams/10_actionable_logic.svg` — **decision logic**: the 6 outlook
  sources to their 4 classifiers to `drv_outlook_action`, the consolidation
  winner sort, category/sizing/suppression, and `drv_actionable`.

Keep both diagrams in sync whenever this logic changes.

## Stage 1 — per-source action

`ref_outlook_source` (11 active: RR, CALL, ETF, II, SSS, PS, RTA, RTAINFO,
SSSCHG, TOP5, MACROSHOW) drives the loop. `base_weight_method` selects the
comparison window + classifier. Each source runs inside its own SAVEPOINT so
one failure doesn't abort the rest.

| Source | Method | Cadence / window | Classifier | Notes |
|---|---|---|---|---|
| RR | outlook_modifier | Dense — exact snapshot vs. prior snapshot | `_action_standing` | `loads_prior_day_data` shifts the compare date back 1 day |
| ETF | outlook_modifier | Weekly bundle, SUN anchor + intra-week `etfchg` patches | `_action_standing` | NEUTRAL outlook = removed from list |
| II | outlook_modifier | Monthly bundle, latest snapshot ≤ D + intra-month `iichg` patches | `_action_standing` | NEUTRAL outlook = removed from list |
| CALL | outlook_modifier | Standing model — 30-day sparse window | `_action_call_standing` | see below |
| PS | rank | Weekly, FRI anchor; lower rank number = better | `_action_rank` | |
| GOANY | rank (membership only) | Hedgeye 10 ETF Go-Anywhere Portfolio, email-fed (2026-10-07). PS-style: open-list membership; slot number ignored | `_action_membership` (new → ADD, dropped → REMOVE even if not held, still listed → HOLD if held else ADD) | sizing falls back to the `PS` allocation row; lowest `SOURCE_ORDER` (12) |
| SSS | rank_pct_delta | Weekly, MON anchor; driven by `pct_delta` | `_action_sss_pct_delta` | |
| RTA | rta_alert | Event-based — 5-day sparse window, most recent alert wins | `_action_rta` (side='long') | Real-time trigger; see below |
| RTAINFO | rta_alert | Event-based — 5-day sparse window, most recent alert wins | `_action_rta` (side='short') | Informational only; see below |
| SSSCHG | sss_change_alert | Event-based — 5-day sparse window, most recent event wins | `_action_sss_change` | Same-day trigger; see below |
| TOP5 | top5_alert | Event-based — 10-day sparse window, most recent appearance wins | `_action_top5` | Independent actionable source (acts like RTA); see below |
| MACROSHOW | stance_alert | Event-based — 5-day sparse window, most recent mention wins | `_action_macro_show` | Independent actionable source, normal Technical gate; see below |

### Classifier rules

**`_action_standing`** (RR / ETF / II) — held-agnostic standing-list
classifier. Presence on the current list with a positive weight is a buy
verdict every period, not just on first appearance; held-vs-not is resolved
downstream by `derive_actionable` suppression:

- base > 0 → ADD (positive weight on the current list)
- base < 0 → REMOVE (negative weight on the current list)
- base absent & prev present → REMOVE (dropped from the list)
- base = 0, or absent in both snapshots → silent

It never emits INCREASE / REDUCE / HOLD — only ADD, REMOVE, or silent.

**`_action_call_standing`** (CALL) — standing-recommendation model:

- Current = weight of the most recent row in the 30-day window. Prior =
  weight of the most recent *older* in-window row whose weight differs from
  current.
- current ≤ 0 → REMOVE if held, else silent
- current > 0 with a prior different weight > 0: higher → INCREASE;
  lower → REDUCE if held, else ADD
- current > 0 otherwise (flat all window, or prior ≤ 0) → ADD — a positive
  call is a standing ADD until acted on
- no CALL row in the 30-day window → silent

**`_action_rta`** (RTA / RTAINFO) — event-based classifier, not a standing
list; each hist_rta row is itself a directive (Buy/Sell/Sell-SOME on
`side='long'`, or Short/Cover/Cover-SOME on `side='short'`). Only the most
recent non-corrected, non-superseded alert per symbol within the 5-day
window is considered:

- `side='long'` (source RTA — real trigger): Buy → INCREASE (held) / ADD
  (not held); Sell → REMOVE if held, else silent; Sell-SOME → REDUCE if
  held, else silent.
- `side='short'` (source RTAINFO — Hedgeye's own short book; this
  portfolio is long-only): always HOLD, tagged with sentiment direction
  only (Sell = mild bearish, Cover/Cover-SOME = mild bullish). Never
  produces ADD/REMOVE — RTAINFO sits at the bottom of `SOURCE_ORDER` so an
  informational HOLD never masks a real signal from another source.

**`_action_top5`** (TOP5) — event-based classifier, not a standing list;
each `hist_call_top5` row tags a symbol's day on Hedgeye's Top-5 list with a
long/short bias. Only the most recent appearance per symbol within the
10-day window is considered. User decision 2026-08-19 ("TOP5 acts like
RTA"): mirrors `_action_rta`'s long side exactly — long bias → INCREASE
(held) / ADD (not held); short bias → REMOVE if held, else silent. Top-5 is
drawn from the same Hedgeye "Call" email that already feeds CALL's own
30-day standing model, but the two are treated as fully independent — no
special tie-break; `SOURCE_ORDER` decides the winner if they disagree
same-day.

**`_action_macro_show`** (MACROSHOW) — event-based classifier, not a
standing list; each `hist_hedgeye_stance` row tags a symbol's mention on
Hedgeye's "The Macro Show" as bullish or bearish. Only the most recent
mention per symbol within the 5-day window is considered. Same shape as
RTA's long side: bullish → INCREASE (held) / ADD (not held); bearish →
REMOVE if held, else silent. Unlike TOP5, does **not** bypass the Technical
gate (below) — it's a broad daily macro call, not a live per-symbol
trigger. Ranked lowest in `SOURCE_ORDER` so it never overrides a dedicated
per-symbol source.

**Only RTA bypasses the Technical gate on the buy side**
(`_compute_final_call(..., bypass_technical=(winning_source == "RTA"))`,
`etl/derive_actionable.py`). RTA is treated as a live, real-time per-symbol
trigger: an ADD/INCREASE resolves straight to BMN/BM at
`fc_confidence='high'` without requiring `rr_action` (Technical) to also
confirm the entry, unlike every other source. Sells are unaffected: REMOVE
still exits via the Technical-agnostic step-1 gate (unchanged, pre-existing
for all sources) and REDUCE still needs normal Technical confirmation.
Trade Mode's client-side check (`web/actionable.js::_isTradeModeQualifyingBuy`,
`_TECH_GATE_EXEMPT_SRC`) has the same RTA-only exemption, so an RTA-sourced
BM/BMN can qualify for Trade Mode even when `rr_action` (Technical) hasn't
independently confirmed.

SSSCHG and TOP5 previously shared this bypass (wired 2026-07-19 and
2026-08-19 respectively) but **user decision 2026-09-12 reverted both to
normal, Technical-gated sources** — both are same-day-equivalent triggers,
not real-time per-symbol alerts like RTA, so their ADD/INCREASE now needs
`rr_action` to agree for high-confidence display, same as RR/CALL/PS/etc.
SSSCHG still comes from the "Signal Strength Stocks" Added/Removed lines
(`hist_sss_change`, `etl/hedgeye/parsers.py::parse_signal_strength`, wired
in 2026-07-19 — previously informational-only, never reached the rules
engine), and TOP5 still comes from Hedgeye's daily Top-5 list — only the
Technical-bypass treatment changed, not their classifiers or `SOURCE_ORDER`
ranking (TOP5 still ranks 2, right behind RTA; SSSCHG still ranks 3, right
behind that — a same-day Gmail add/remove still overrides the file-based
weekly `SSS` source until SSS's own next snapshot catches up). MACROSHOW
was never in this list — it goes through the normal Technical gate
everywhere.

**ETFCHG/IICHG remain merged, not split out like SSSCHG** (deprecated as
standalone `ref_outlook_source` rows since this repo's initial commit —
`hist_etfchg`/`hist_iichg` events are folded into `ETF`'s/`II`'s own weight
at derive time and lose their event-vs-file provenance; see
`etl/derive_outlook_action.py`'s `_ETF_II_CHG` union). User decision
2026-07-19: rather than un-merging them (which would mean a second
decision-driving source per the SSSCHG pattern, with its own conflict rule),
`GET /api/actionable` instead adds two purely informational columns —
`etfchg_date`/`etfchg_outlook`/`etfchg_desc` and `iichg_date`/`iichg_outlook`/
`iichg_desc` — a 5-day-lookback LATERAL join straight against `hist_etfchg`/
`hist_iichg` (`api/routers/dash.py`). These never feed `consolidated_action`/
`winning_source`/`final_code` — they only answer "did a change event land
recently" for the EC/IC toolbar pills (`web/actionable.js`,
`state.filters.etfchg_only`/`iichg_only`, filtered client-side in
`matchesBaseFilters` since the flag is already in every loaded row — no
server round-trip, unlike the RTA/SC pills which reload via `state.filters.
source`).

Trade Mode's non-RTA leg checks `rr_action` (Technical) is in the buy family
`{BS, BM, BMN}` — same set as the Watchlist gate's `_ENTRY_RIPE_TECH`
(2026-07-19, swapped from `rr_bull_bear==='B'`). `rr_bull_bear` only reflects
which RR band-position table (`bull_rr_rule` vs `nbull_rr_rule`) computed the
QO leg of `rr_action`, not whether `rr_action` actually confirmed a buy on
this snapshot — `rr_action` is the more direct check.

**`_action_rank`** (PS) — lower rank number is better:

- new → ADD; dropped → REMOVE if held, else silent
- both present, held: rank improved → INCREASE; degraded → REDUCE;
  same → HOLD
- both present, not held: rank improved → INCREASE; degraded → silent
  (weakening — don't initiate); unchanged → ADD (standing recommendation)

**`_action_sss_pct_delta`** (SSS) — driven by `pct_delta` (% Delta Since
Initial); analyst rank is display-only:

- new → ADD; dropped → REMOVE if held, else silent
- on the list both weeks: pct_delta < 0 → HOLD (was REDUCE warning, removed 2026-11-13); rising → INCREASE;
  falling or steady → HOLD (the falling → REDUCE warning was removed 2026-11-13)

## Stage 2 — consolidation (`derive_actionable.py`)

**Winner.** Every per-source action for the date, plus any fired action-type
rule groups (synthetic `RULES:<code>` candidates), compete via a
**held/not-held branch**:

- **Held symbol** — fixed `SOURCE_ORDER` (RTA=1 · TOP5=2 · SSSCHG=3 · PS=4 ·
  ETF=5 · RR=6 · SSS=7 · II=8 · CALL=9 · RTAINFO=10 · MACROSHOW=11). The
  highest-precedence source present sets the headline, whatever its action.
  RTA (same-day real-time trigger) ranks highest deliberately, with TOP5 and
  SSSCHG (same-day-equivalent triggers) right behind it; RTAINFO
  (informational short-book sentiment, always HOLD) and MACROSHOW (broad
  daily macro call) rank lowest so they can only "win" when no other source
  fired that day — they never bury a real signal.
- **Not-held symbol** — the most-recently-updated source wins (recency of
  `source_snapshot_date`); ties on date break by `SOURCE_ORDER`.

**SSS/SSSCHG merge (2026-09-21, user-directed).** These aren't two
independently-weighted sources — they're two extracts of the same near-daily
SSS feed: SSSCHG is the daily added/removed-only categorization, SSS is the
full-list reprocess, done weekly. Before either enters a symbol's candidate
list (`etl/derive_actionable.py`, right after `by_sym` is built), if both
have an entry for the same symbol, only the one with the more recent
effective date (`source_snapshot_date` or `as_of_date`) survives — the other
is dropped entirely, from `src_actions` and therefore from the winner sort,
the popover's driven-by list, and `source_actions`. This replaces the fixed
SSSCHG(3)-always-beats-SSS(7) precedence on **held** rows, where the old sort
ignored date entirely and could let a stale SSSCHG event outrank a fresher
SSS read. Every other source's `SOURCE_ORDER` position is unaffected.

**Source ranking mode (TASK_140, 2026-09-21).**
`ref_settings.source_order_mode` — `'static'` (default) is the fixed
`SOURCE_ORDER` above, unchanged. `'measured'` re-ranks the **six outlook
sources only** (RR/SSS/CALL/II/PS/ETF) by their own measured buy-family
`edge_20d` (`ref_source_precedence.measured_rank`, recomputed nightly by
`etl/derive_source_edge.py::recompute_source_precedence` from
`v_source_edge_scorecard`) — a source with fewer than 30 buy-family samples
keeps its `static_rank` instead of guessing off a thin sample.
`RTA`/`TOP5`/`SSSCHG`/`RTAINFO`/`MACROSHOW` are **not** re-ranked in either
mode — those five ranks encode "same-day trigger beats a standing weekly
list", a timing rule, not an edge claim. `_order()` in
`etl/derive_actionable.py` resolves a candidate's rank via
`COALESCE(measured_rank, static_rank)` under `'measured'`. The not-held
sort also changes under `'measured'`: `(source_rank, -latest_update)` (rank
first, recency as tie-break) instead of today's `(-latest_update,
source_rank)`, which structurally favours CALL (the highest-volume,
lowest-edge feed) — `'static'` mode keeps the old sort exactly.
`drv_actionable.winning_source_rank`/`winning_source_edge` record what won
and its measured edge (edge populated whenever `ref_source_precedence` has
one, regardless of mode, so a `'static'`-mode history can still be scored
against what `'measured'` would have used). Released by TASK_139's
revalidation — A4 (source ranking) HELD across two market windows,
`docs/archive/audit/signal_validation_2026-09.md` §C.

Rule-group candidates rank after the six sources using their group `priority`
value. Group-fired candidates use `as_of_date` as their update date; a
candidate with no date is treated as oldest (ordinal 0).

Removed behaviors (as of 2026-06-17): CALL "only wins when it's the only
source" carve-out (CALL now ranks last by `SOURCE_ORDER`); not-held PS REMOVE
exclusion (a PS REMOVE can win on the not-held path if it is the freshest
signal, but is still stamped "NOT HELD" and suppressed); SSS INCREASE/REDUCE
demotion (SSS competes on equal footing by source rank or recency).

**2026-09-12 — an unheld ADD with Technical neutral no longer resolves to a
standalone BMN/gate.** User: "Technicals need to support it." Previously,
`_compute_final_call()`'s technical-neutral branch treated "not held + Source
says ADD" as enough to show a weak BUY TO MIN badge even when `rr_action`
had no read either way (undefined Trade/Trend-vs-Risk-Range zone, or truly
neutral). It now falls through to the same `HOLD`/`gate` result as any other
technical-neutral, not-held case — Technical must actively confirm (BS/BM/
BMN) before a *new* position opens; a standing Source re-list with no
Technical support is not itself grounds to badge a buy. Mirrored in
`web/actionable.js`'s `finalCall()`/`_gateReasonFor()` client fallbacks.
Held ADD/INCREASE with Technical neutral was already `HOLD`/`gate` before
this change (via the `src_is_reduce`/final-else branches) and is unaffected.

**Category.** PS/ETF/ETFCHG winners look up `ref_asset_allocation` by the
symbol's `asset_class`; other sources use `position_category`. That yields
`min_dollar`, `max_dollar`, `units`, `maintain_min_position`.

**Sizing — `suggested_target_dollar`:**

| Action | Sizing |
|---|---|
| REMOVE | target 0; suppressed "NOT HELD" if no position |
| ADD | target = MIN; if held ≥ MIN → suppressed "ALREADY ESTABLISHED", target = held |
| INCREASE | not held → `min(MIN + Units, MAX)` (catch-up); held ≥ MAX → suppressed "AT CEILING"; else `min(held + Units, MAX)` |
| REDUCE | `maintain_min` on & held ≤ MIN → suppressed "AT FLOOR"; else `max(MIN, held − Units)`; no maintain → `max(0, held − Units)` |
| HOLD / none | target = current held dollars |

Suppression keeps the action but records a `suppressed_reason`, so the user
still sees what the system would have recommended.

## Display (`web/actionable.js`)

**Grid & Final Call (current as of TASK_103–110, 2026-07).** Column order:
bulk-select checkbox · H (only when Show Hidden is on) · POS$ · AMT$ · %CHG ·
Symbol · ACTION · MACRO · CALC · Sources · Technical · RR · Vlm · IV · MACD ·
MACDH · RSI · Rules (edge, capped at 4 pills + `+n`) · P(↑20d) · Agree · Act.
%CHG carries a small candle icon (open/high/low/last, via `window.mtTip.candleSvg`)
next to the change badge; Symbol's text is colored by `rr_outlook`
(Bullish/Bearish/Neutral), falling back to today's `pct_change` direction
when no outlook is set. RR is a small range-bar + tick (`.rr-rb`/`.rr-rb-tick`,
shared with `market_bar.js`'s mini-tape) showing where the last price sits
between LRR and TRR. (2026-07-06: these three replace the removed
symbol-tape chip bar that used to sit above the grid — same underlying
data, now inline in the grid instead of a separate scrollable strip.)
ACTION is the server-computed **Final Call** (`drv_actionable.final_code`,
D6) with a High/Gate/Mixed confidence badge; summary/filter chips bucket rows
by `finalCall()` so chips always match the ACTION column. A gear menu
toggles column visibility (persisted as `act_cols_v1`; CALC, P(↑20d), Agree
hidden by default) and a "?" button opens a static legend of all codes and
glyphs. All rows render by default (the earlier Top-15-row collapse +
"Show all N" bar was removed 2026-07-06 — the user preferred scrolling the
full list). MACRO sorts numerically on `macronet`.

**ACTION badge hover popover (2026-08-16, `_buildActionPopHtml`, `data-
actionpop` + `_showDataPop`).** Hovering the Final Call badge shows a rich
"how it got there" summary instead of a plain repeat of the badge text.
Iterated with the user: v1 replaced the plain `title` repeat ("instead of
repeating what I see for action ... it should say how it got there"); a
same-cell always-visible dot-tally line was tried next and reverted ("I
need to see a summary in action badge pop/hover over," not a new line in
the cell); v3 restored full source visibility and added a synthesized
headline ("I have all the sources how the final call is being made ...
organize it ... so I can see information from all sources and maybe a
recommended final decision"); v4 (current) folded in the rest of what the
SYMBOL cell already knows (Tradability Score, source hit-rate, fresh-signal
state) that wasn't reaching this popover yet. Top to bottom:
1. **Header** — symbol + Final Call.
2. **Recommendation** — a synthesized headline verdict (Strong/Moderate
   {BUY/SELL}, Weak, Conflicted, Unproven), derived from the agreement
   checklist's own agree/conflict tally (below) — distinct from
   `fc.confidence`, which only reflects the Sources×Technical two-driver
   gate, not the fuller checklist. Strong requires zero conflicts and
   agreement on ≥75% of checklist rows (`Math.ceil(checklist.length*0.75)`
   — 3/4 on sell-side rows, 4/5 on buy-side rows since Tradability only
   applies there).
3. **Confidence** — `fc.confidence` (High/Gate/Mixed/None) + a crisp,
   per-scenario reason for all four tiers, not just a flat "align"/
   "conflict" line. `_gateReasonFor(row)` (Gate) and `_highMixedReasonFor
   (row)` (High/Mixed) both walk `_compute_final_call`'s exact branch
   order (`etl/derive_actionable.py`) using the same classifier booleans,
   so the popover text always matches the actual server-side reason a row
   landed where it did — e.g. Gate covers 4 distinct branches (stop
   breach, exit-not-held, don't-initiate, no-active-signal — down from 7
   as of 2026-09-12: the at/over-Max cap and the standalone
   "establishing-position" case were both removed, see below); High/Mixed
   cover the RTA live-trigger bypass (SSSCHG/TOP5 lost this bypass
   2026-09-12) and every Sources-vs-Technical agree/disagree combination.
   Falls back to a generic "align"/"conflict" line only if neither
   scenario matches.
4. **Fresh-signal note** (buy-side, conditional) — same condition as the
   SYMBOL cell's NEW pill (`row._watchlisted && row._isNew`): winning-
   source data just landed, Technical hasn't had a chance to confirm yet.
   Shown as an informational blue note, not a risk flag — it's timing
   context, not disagreement.
5. **Sources** (the *full* per-source list, `_srcReasonsHtml` — every
   source's action + reason + date, not just the winner) — now also shows
   the winning source's own historical win rate inline (same
   `state.sourceScorecard` data as the SYMBOL cell's Trade-Mode-only
   hit-rate badge, but shown here regardless of Trade Mode) — + **Technical**
   (the tactical `rr_action` + its descriptor).
6. **Agreement checklist** — ✓ agrees / ✗ conflicts / ○ no signal, one
   short reason each, for **3-Way** (`_threeWayAgreement`), **CALC model**
   (`final_side_cal` vs `fc.side` — see the "CALC model inactive" project
   memory: currently always reads "no independent model score" since
   `ref_bull_model` has no active row), **Signals** (`_signalReasons`'
   RSI/MACD/rules tally), **PVV** (buy/sell tilt vs `fc.side`, skipping
   `NO_ACTION`/`WATCH`), and — buy-side rows only — **Tradability**
   (`_buyTradabilityScore` vs `_TRADABILITY_BADGE_MIN`, same score as the
   SYMBOL cell's 🎯 badge; conflict when the score is negative; headline
   reason is the dominant Risk Range factor, with the full item-by-item
   breakdown — Risk Range/Technical/RSI/IV/Volume/Source/Agreement, same
   `_tradabilityBreakdown` data as the 🎯 badge's own popover — indented
   underneath it, not just the one-line summary) — collapsing what used to
   be six separately-scattered agreement mechanisms (fc.confidence, the
   3-Way ▲3/▼3 badge, the CALC-vs-ACTION border, RULES edge pills, the PVV
   icon, the SYMBOL cell's 🎯 badge) into one place.
7. **Risk flags** (STOP breach, LOW CONF, earnings proximity, LT conviction
   conflict) — kept separate and always last, since these are risk, not
   directional disagreement; the Recommendation line notes their count but
   doesn't fold them into the tier itself.

**Refresh & data volume.** The 30-second auto-poll reloads rows with
`loadActionable({preserveState:true})` — user sort and bulk selection
survive; manual Refresh/date change still reset. Symbol search is debounced
(~150 ms). The row payload excludes `macro_detail`/`macro_howto`; the MACRO
hover popover lazy-loads them from `GET /api/actionable/macro-detail`
(client-cached per symbol@date). Bulk Done/Skip/Snooze posts once to
`POST /api/actionable/bulk-action`.

**Action labels.** The Action badge shows an instructional label, not the
raw code: ADD → `BUY→MIN`, INCREASE → `BUY SOME`, REDUCE → `SELL SOME`,
REMOVE → `SELL ALL`, HOLD → `HOLD`.

**Over category Max (`current_position_dollar > target_max_dollar`, REMOVE
excepted) — informational only (2026-09-03).** Previously this synthesized
a standalone `OVER_MAX`/"SO" Final Call that replaced whatever
Sources+Technical actually recommended — the same strategic-gate tier as
SELL ALL (`_compute_final_call` gate 1) — so a position could headline
"SELL OVERAGE" with no other sell signal anywhere. User: "Sell Overage
action ... should not drive the main action. Instead it should be one of
the input like Sources, Technicals, Macro." The gate was removed —
`_compute_final_call`/`finalCall()` now compute the Final Call purely from
Sources × Technical, identically whether or not the position is over its
category Max. Over-max is now flagged with an orange **OVER MAX** pill
next to the ACTION badge (`_isOverMaxOverlay`, same shape as the STOP/
earnings pills; tooltip shows the $ over cap) — it never changes
`consolidated_action`, `final_code`, `fc_confidence`, chip bucket, sort
severity, or AMT$. The pill itself deliberately stays strict
`current_position_dollar > target_max_dollar` — "over" means past the
ceiling, not merely at it. (Gate 4, the one remaining place the over-max
fact touched the Final Call, was removed later the same day — see below.)

**2026-09-12 — ESTABLISHED / NEAR MAX pill (soft sizing-stage signals).**
Same precedent as OVER MAX (2026-09-03): position-size context should
inform, never silently change, the Sources × Technical badge. User: "Pill
precedent applies to all the cases. It should not block the badge, instead
pill should tell me the situation." Two blue, informational-only pills next
to the ACTION badge (`web/actionable.js::_sizingStagePill`, same shape as
`.overmax-pill`, held BUY rows only):
- **ESTABLISHED** — held ≥ category Min floor already. Without it, a
  standing ADD re-list (several sources reissue "ADD" every period they're
  on a list) with a confirming Technical can badge BM/BS/BMN at High
  confidence indefinitely, with no visual cue that the floor was cleared
  long ago.
- **NEAR MAX** — held is ≥75% of the way from Min to Max. Still a real
  BM/BS (Technical is still confirming a genuine entry, and there's still
  room under Max), just flagged as "not much room left."

Neither changes `final_code`, `fc_confidence`, or AMT$ — same non-override
contract as OVER MAX. Initially kept separate from gate 4 (at/over Max →
HOLD) on the reasoning that a self-defined ceiling was a feasibility
constraint, not a soft preference — **superseded a few hours later, see
below.**

**2026-09-12 (same day, earlier) — gate 4's own threshold changed from `>`
to `>=`.** Held *exactly equal to* Max used to slip past this gate
(`current_position_dollar > target_max_dollar` was `False` at the
boundary), so a position sitting right at its ceiling with Technical still
confirming would show an active BM/BS at High confidence — AMT$ correctly
showed $0 (sizing's own AT CEILING suppression already used `>=`), so the
effect was a "BUY MORE — $0" badge. Fixed by aligning the comparison to
`>=`, mirrored client-side by a new `_isAtOrOverMax()` helper.

**2026-09-12 (later) — gate 4 removed entirely.** User: "why can't we just
have the pill (remove the hardstop for consistency)? ... Amount is going to
tell me anyways that i should not buy. right?" Reconsidered the
"feasibility vs. preference" distinction above — buying past a self-set Max
is a policy choice, not a physical impossibility (unlike selling a symbol
you don't hold, gate 2's don't-initiate guard, which stays). Two things
already carry the "no room to add" signal without touching the badge: AMT$
is already $0 at/over Max (sizing's own AT CEILING suppression, untouched
by this change) and the OVER MAX pill is visible everywhere the badge is,
including Trade Mode (a row filter on the same grid, not a separate column
set — AMT$ stays visible there too). `_compute_final_call`'s `at_max` local
and gate-4 branch are gone; `finalCall()`/`_gateReasonFor()` dropped their
mirrors the same way. `_isAtOrOverMax()` (client) is kept, but only to
suppress the ESTABLISHED/NEAR MAX pill in favor of OVER MAX once a position
reaches its ceiling — it no longer gates anything. A confirmed Technical
buy at/over Max now shows through as BM/BS with $0 AMT$ and the OVER MAX
pill, same non-override contract as every other sizing signal in this
section.

**AMT$** shows the delta for actionable rows: ADD / INCREASE = target −
position, REMOVE / REDUCE = position − target, all clamped ≥ 0 (suppressed
rows → 0). HOLD / no-action rows show the current held dollars, not a delta.
Over-max no longer overrides it (see above); the trim-to-cap $ is available
in the OVER MAX pill's own tooltip instead.

**2026-09-12 — AMT$ keyed off the resolved Final Call, not the raw Source
action.** Previously AMT$ (`web/actionable.js`) was computed from
`consolidated_action` alone, before `finalCall()` resolved the badge. When
Technical vetoed or flipped a Source's action — e.g. Source=INCREASE but
Technical is in a sell zone (badge flips to `SS`), or a buy/reduce vetoed
down to `HOLD` — AMT$ still showed the raw Source's dollar figure: a
buy-direction $ next to a **SELL SOME** badge, or a nonzero $ next to
**HOLD**. AMT$ now branches on `final_code` first (SA → full position; SS/
STM → position − target; BM/BS/BMN → target − position; anything else →
current held dollars, matching the HOLD convention above) — it can no
longer disagree with the badge shown alongside it. Rows without a
`final_code` yet (pre-migration fallback) keep the original
`consolidated_action`-based math.

**Snapshot dates.** The winning source's effective snapshot date — the date
the underlying data record is for (`drv_outlook_action.as_of_date`, carried
into `source_actions.snapshot_date` by `derive_actionable.py`) — is shown in
the Sources cell's per-source reason lines and in the drilldown's per-source
table / comparison panel. All snapshot dates render as MM/DD (no year).
`/api/actionable/sources` supplies each source's `base_weight_method`
(used for percent formatting of SSS metrics). The Source filter matches a
row when the chosen source is its winning source **or** appears among its
other sources.

**Snooze / skip semantics (TASK_103).** The Act column's Done/Skip/Snooze
buttons (and Focus mode, and the bulk bar) log user actions via
`POST /api/actionable/{symbol}/action` (bulk:
`POST /api/actionable/bulk-action`). Done logs the row's Final Call code as
`action_code` from every entry point. A **date-less SNOOZED** action means
"hidden for this as_of_date" (same lifetime as SKIPPED); a SNOOZED with
`snooze_until` stays hidden until that date. Hidden rows reappear under
"Show Hidden" with an H-column reason; `DELETE /api/actionable/{symbol}/action`
clears both SKIPPED and SNOOZED rows (un-snooze). A new anchor date
re-surfaces everything. Focus-mode keys: Enter/D Done · S Skip · Z Snooze ·
←/→ Prev/Next · Esc close (Esc also closes the drilldown modal, topmost
layer first). When `last_price < stop_level` the AMT$ cell's stop sub-text
renders bold red.

**Per-source inline comparison.** Each row of the drilldown's "Per-source
actions" table expands on click to a current-vs-previous record comparison
(`/api/actionable/comparison`). It is source-agnostic: every non-housekeeping
column of the source table is introspected and shown for both records with a
Δ column. A side whose `base_weight` / `prev_weight` is NULL (symbol not in
that bundle) renders blank — no stale pre-drop record is resurrected. Only
the classifier's decision-driving field(s) are highlighted — `pct_delta` for
SSS, `rank` for PS, `outlook` (+ `outlook_modifier`) for the outlook
sources — keyed off `base_weight_method`.

**Percentages.** `pct_delta` (SSS) is stored as a fraction and shown as a
percentage (× 100, `%` suffix) everywhere it surfaces — the comparison
panel, per-source table and hover popover format it client-side;
the SSS action `reason` text (e.g. `pct_delta +5% -> +6.1% (rising)`) is
percentage-formatted in `_action_sss_pct_delta` via `_pct_str`. The stored
`hist_sss` value is never changed and the classifier keeps comparing the raw
fraction.

## Re-derive

After editing this logic: `python rebuild_actionable.py` runs
`derive_outlook_action` then `derive_actionable` for the recent dates, then
restart the app.

---

## Risk Range Analysis — UI Data Flow

The **Risk Range Analysis** section appears in the Actionable drilldown modal and the Trace screen. It is rendered by `renderRRAnalysis()` in `web/_common.js` using three API endpoints.

### API Endpoints

| Endpoint | Purpose |
|---|---|
| `/api/actionable/rr-analysis?symbol=X&date=D` | Main snapshot — all fields for charts and grid |
| `/api/actionable/rr-history?symbol=X&date=D&days=60` | 60-day time-series for Graph 3 |
| `/api/actionable/rr-detail?symbol=X&date=D` | Hover tooltip detail for TrTnBBRskRng column |

### Data Flow by Section

**Graph 1 — Price bar vs RR bands**
```
hist_td   → last_price (prev close, left label)
drv_quote → last_price / high_price / low_price (today, right label)
hist_rr   → buy_trade (LRR), sell_trade (TRR)
           → MRR = (LRR + TRR) / 2
  Displayed: price bar (green=up/red=down) + TRR/MRR/LRR dashed lines + green zone
```

**Top box above Graph 1 — TRR / MRR / LRR indices**
```
drv_quote (high, last, low) + hist_rr (EC=LRR, ED=TRR) + hist_tw (std_dev)
  AC  = min(std_dev, median_sd)
  ES  = (high  - ED) / AC   → trig_ifs(lo=-0.25, hi=1)    → KI (trr_idx)
  ET  = (last  - midpoint) / AC  → trig_ifs(lo=-0.25, hi=0.25) → KJ (mrr_idx)
  EU  = (low   - EC) / AC   → trig_ifs(lo=-0.25, hi=1)    → KK (lrr_idx)
  Stored in: drv_cat_atomic_input
```

**Graph 2 — Trend / Trade lines + price indicator**
```
hist_td → a_trend_value (Trend line, fixed position)
         → a_trade_value (Trade line, fixed position)
drv_quote → last_price (price indicator: ↑ above Trade, ↓ below Trend, dashed line if between)
```

**Top box above Graph 2 — SD / Trend SD / Trade SD**
```
hist_tw → std_dev, median_sd → AC = min(std_dev, median_sd)
drv_quote → last_price
hist_td → a_trend_value, a_trade_value
  trend_sd = (last - a_trend_value) / AC
  trade_sd = (last - a_trade_value) / AC
```

**Grid — Descriptions + Decision Path**
```
drv_cat_atomic_input → Pass-3 lookups via ref_param_lookup:

  Trend/Trade (QE → QG):
    trend_sd/trade_sd/trade_trend_sd → CASE → QE (trade_trend_sd_rule)
    ref_param_lookup(tn_td_rule, QE) → short_name (badge) + description + seq (QF)

  BB Range Streak (QJ → QL):
    a_bb_top_slope / a_bb_bot_slope → CASE → QJ (bb_rng_strk_rule)
    ref_param_lookup(bb_range, QJ)  → short_name (badge) + description + seq (QK)

  RR Desc (QP/QQ):
    QJ ≥ 2 → QP='B'  → ref_param_lookup(bull_rr_rule,  QM) → short_name + seq (QO)
    QJ ≥ 0 → QP='!B' → ref_param_lookup(nbull_rr_rule, QN) → short_name + seq (QO)
    QM/QN from KI/KJ/KK + perf1d_sd_rule + macdh_direction
      perf1d_sd_rule (LH): drv_quote.net_chng / AC → trig_ifs("Perf1D SD Rule")
      macdh_direction (JG): hist_tw.a_macdh_d_brr → SIGN(x), 0→-1

  Decision Path (QR → QS):
    IF QF < 0 → QR = QF  (Trend/Trade bearish wins)
    IF QF > 0 → IF QK < 0 → QR = QK  (BB bearish wins)
               ELSE        → QR = QO  (RR signal)
    ref_param_lookup(td_tn_bb_rr_action, QR) → QS action code (BS/STM/SA/…)
```

**Graph 3 — 60-day history**
```
hist_td  → last_price, a_trend_value, a_trade_value  (daily)
hist_rr  → buy_trade (LRR), sell_trade (TRR)          (periodic, forward+backward filled)
  → /api/actionable/rr-history  (async, loads after modal opens)
  Displayed: price line (blue) + TRR/LRR step-function lines (green) + Trade/Trend lines
```

**TrTnBBRskRng column (actionable table)**
```
drv_cat_atomic_input.td_tn_bb_action_desc (QS) joined in /api/actionable query
  → shown immediately in column (no lazy load)
  → hover tooltip via /api/actionable/rr-detail: all QE..QT values + levels + indices
```

### Full Pipeline Summary

```
Excel files ──ETL──→ hist_td / hist_tw / hist_rr / drv_quote
                          ↓ derive_all()
              drv_cat_atomic_input  (KI/KJ/KK, QE..QT via Pass-1/2/3)
              drv_ma                (a_trend_value, a_trade_value)
                          ↓ API
              /api/actionable/rr-analysis   → graphs + grid
              /api/actionable/rr-history    → Graph 3 history
              /api/actionable/rr-detail     → hover tooltip
                          ↓ JS
              renderRRAnalysis()  in web/_common.js
              setupRRActionCol()  in web/actionable.js
```

---

## Final Action Tables

### Override rules (apply first, before RR signal)

| QE (Trend/Trade seq) | QK (BB Range seq) | Result |
|---|---|---|
| < 0 | any | QR = QF → **SA** or **STM** (Trend/Trade bearish wins) |
| > 0 | < 0 | QR = QK → **STM** or **SS** (BB bearish wins) |
| = 0 | any | QR = null → no action |

### Table 1 — QE × QJ → Final Action

*When no override applies, uses best-case RR signal (QM=6 / QN=5).*

| QE \ QJ | -4 | -3 | -2 | -1 | 0 | 1 | 2 | 3 | 4 |
|---|---|---|---|---|---|---|---|---|---|
| **-2** Bear | SA | SA | SA | SA | SA | SA | SA | SA | SA |
| **-1** Cls2Tn | SA | SA | SA | SA | SA | SA | SA | SA | SA |
| **1** >Tn<Td | STM | STM | STM | STM | STM | STM | STM | STM | STM |
| **2** <Tn>Td | — | — | — | — | — | — | — | — | — |
| **3** LesBull | STM | STM | STM | STM | **BM** | **BM** | **BM** | **BM** | **BM** |
| **4** Bull | STM | STM | STM | STM | **BM** | **BM** | **BM** | **BM** | **BM** |

QJ < 0 forces STM even when Trend/Trade is bullish. Both QE and QJ must be positive to reach the RR signal.

### Table 2 — Bull path QM → Final Action

*Only reached when QE ∈ {3,4} AND QJ ∈ {2,3,4} AND QK ≥ 0*

| QM | Short name | QO seq | Final QS | Meaning |
|---|---|---|---|---|
| -1 | D>L<M | -9 | **STM** | Sell To Min — bearish in bull zone |
| 1 | U=M | 8 | **BMN** | Buy Min — at MRR midpoint |
| 2 | D=L>Td | 8 | **BMN** | Buy Min — at LRR, above Trade |
| 3 | U>L<M<cd | 8 | **BMN** | Buy Min — above LRR, below MRR, MACD rising but MACDH not rising (day-over-day) |
| 4 | U=L | 9 | **BS** | Buy Some — at LRR level |
| 5 | D>M | 9 | **BS** | Buy Some — pulled back below MRR |
| 6 | U>L<M>cd | 10 | **BM** | Buy More — above LRR, below MRR, MACD rising AND MACDH rising (day-over-day) |

### Table 3 — Not-Bull path QN → Final Action

*Only reached when QE ∈ {3,4} AND QJ ∈ {0,1} AND QK ≥ 0*

| QN | Short name | QO seq | Final QS | Meaning |
|---|---|---|---|---|
| -1 | >=T | -8 | **SS** | Sell Some — price at/above TRR in not-bull zone |
| 1 | U>M<T | 0 | **N** | Neutral — above MRR but below Trade line |
| 2 | U>L<=M<cd | 8 | **BMN** | Buy Min — above LRR, at/below MRR, MACD rising but MACDH not rising (day-over-day) |
| 3 | D=L>Td>Tn | 8 | **BMN** | Buy Min — at LRR, above both Trade and Trend |
| 4 | U=L | 10 | **BM** | Buy More — at LRR level |
| 5 | U>L<=M>cd | 10 | **BM** | Buy More — above LRR, at/below MRR, MACD rising AND MACDH rising (day-over-day) |

> **2026-10-05 change (QM 3/6, QN 2/5):** `a_macd_brr` / `a_macdh_d_brr` are custom TOS studies
> (value = position in the 120-day range, 0-1; **sign = direction vs the prior bar**, + = up).
> So "rising" = `macd_direction` / `macdh_direction` (sign, 0 → -1) — never compare the values
> day-over-day. MACD up + MACDH up → BM; MACD up, MACDH down → BMN; MACD down → no buy
> (QM/QN NULL). Previously keyed off MACDH's sign alone. Both direction columns are existing
> `drv_cat_atomic_input` fields read in `derive.py::_derive_trend_trade_rules_impl`.

### Action code reference

| QS | Full name | Priority |
|---|---|---|
| SA | Sell All | 21 |
| STM | Sell To Min | 20 |
| SS | Sell Some | 19 |
| SO | Sell Overage | 12 |
| SW | Sell Watch | 11 |
| SWW | Sell Watch Watch | 5 |
| SN | Sell Neutral | 3 |
| N | Neutral | 3 |
| BN | Buy Neutral | 3 |
| BC | Buy Conflict | 14 |
| BRW | Buy Risk Watch | 5 |
| BSW | Buy Some Watch | 9 |
| BW | Buy Watch | 10 |
| BR | Buy Risk | 13 |
| BMN | Buy Min | 15 |
| BS | Buy Some | 16 |
| BM | Buy More | 18 |

**2026-09-12 — broken LRR support forces STM, in both Tables 2 and 3.**
Previously `lrr_idx = -1` (today's low closed more than 0.25 SD below LRR —
see `EU` in `docs/...` Risk Range Analysis section above) matched none of
QM's or QN's clauses (all require `lrr_idx` ∈ {0,1}), so a broken support
level fell through to `QM`/`QN = NULL` → no Technical signal at all — the
same "silent" behavior as the undefined Trade/Trend zone. User: "if it is
below LRR instead of silent I need to see STM ... stock doesn't have a
support at LRR and might go down from there instead of a bounce."
`etl/derive.py::_derive_trend_trade_rules_impl` now checks `lrr_idx = -1`
first, before any other QM clause (bull path, QJ≥2) — reuses the existing
`bull_rr_rule` code `-1` (STM), no new reference data needed. The not-bull
path (QJ∈{0,1}) has no STM code in `nbull_rr_rule` at all (its worst case is
SS, "at/above TRR"), so the override is applied directly in Pass 2's `QO`
computation instead of the lookup table. Either way this only overrides the
RR-position sub-read (`QO`) — the Trend/Trade bearish override (`QE<0`) and
BB-range bearish override (`QJ<0`) still take priority over it, unchanged.

**2026-10-01 — the broken-support check uses the latest price, not the day's low.**
User: "change it to use closing price or the current price." `lrr_idx` (low-based; also feeds the rules engine, unchanged) still says whether today's LOW broke LRR, but the STM override now needs the latest price (`drv_quote.last_price`: live intraday, the close after hours) to also be more than the `lrr_idx` rule's tolerance (0.25 SD) below LRR. If the low broke but price recovered, support held and the symbol is treated as "touched LRR" (`lrr_idx_eff = 0`), so the normal range-position rules apply. Stored in `drv_tn_td_bb_rr.lrr_idx_eff`; computed in `_derive_trend_trade_rules_impl` Pass 1. `drv_tn_td_bb_rr.rr_why` holds the plain-English reason shown in the Action popup / Technical hover (`etl/technical_why.py`).

**2026-10-14 — a broken LRR now needs a deep break (1.5 ATR), not 1/2 SD.** Past-data check (May-Oct 2026, 947 symbols): a price less than ~1.5 ATR14 below LRR usually bounced (beat the market ~+1% over 5-10 days); only deeper breaks kept falling (~-1.2% vs market over 10 days). So `lrr_idx_eff = -1` (-> STM) needs `(LRR - price) / ATR14 > 1.5` (setting `lrr_break_atr_mult`, default 1.5; no-ATR symbols fall back to 1.34 x SD). ATR14 comes from `etl/band_slope.py` (`_band_slope.atr`). A shallow dip (low under LRR, price still under it but not 1.5 ATR) is NOT a break: the Why line says "watch for a bounce or a deeper break" and the normal range rules apply. The rules engine `lrr_idx` is unchanged.

**2026-10-01 — "Actioned today" tag / dim / park, and "Bought <date>" on sells (display only).** "Today" is the current market SESSION (`api/_recent_buys.py::current_session_day`: the calendar date once the market has opened on a trading day, else the previous trading day -- NOT the screen/anchor date, which lags until the 8 PM TOSD), so tags clear when the next session opens at 9:30 AM ET; on older dates picked from the date picker nothing is flagged. A row you bought, sold, or marked Done that session is tagged ("Bought 10/1" / "Sold 10/1" / "Traded 10/1" / "Done 10/1"), dimmed outside Trade view, and in Trade view parked in a collapsed "Actioned today (n)" band at the bottom (over-max rows keep an "over max $X" note). Never applies to SELL ALL or a breached stop. Buys/sells come from `hist_cst`/`hist_ft` (60-day lookback) or a share-count change between position snapshots (14 days) -- `api/_recent_buys.py::trade_dates`; Done from `user_action_log` (click a "Done ✎" tag to undo; `DELETE /api/actionable/{sym}/action` clears DONE too). Every sell-signal row also shows a quiet gray "Bought <date>" tag when you bought it in the last 60 days. Signals/Final Call are never changed.

---

## Stop signal (`drv_actionable.stop_signal`)

Computed in `etl/derive_actionable.py::_compute_stop_signal()` for held
positions and BUY/SELL-family actions (INCREASE, ADD, REDUCE, REMOVE). NULL
otherwise.

**2026-08-12 — replaced the old `stop_level` $ price formula** (`MAX(trade
line, last_price*(1-stop_pct))`, `stop_level` column now always NULL) with
Trade/Trend-line signals. The $ formula reacted to a single day's close,
which whipsawed. `Td` = EOD `a_trade_value`, `Tn` = EOD `a_trend_value`
(same two lines the Rule Flow crossover formulas use). Price is the live
`drv_quote.last_price` on the current anchor date, falling back to that
day's frozen `drv_technicals.last_price` for prior confirmation days.

**2026-08-12 follow-up — both legs redesigned from N-day persistence to a
crossover event.** A symbol sitting below a line for weeks re-fired every
single day under plain persistence; a crossover fires only when the prior 3
`as_of_date`s (not today) all sit on one side of the line and today flips to
the other side — self-resetting by construction, since the day after a
flip, that flip day itself joins the "prior 3" window and breaks the
uniformity, so the signal shows only once, on the actual crossing day.
(Trend-line `TN SA` started as a persistence check and was converted to a
crossover in this same follow-up, matching the Trade-line legs.)

Checked in this priority order, all via the same crossover shape (prior 3
`as_of_date`s on one side of the line, today on the other) unless noted:

| Condition | `stop_signal` | Meaning |
|---|---|---|
| Trend-line crossover DOWN: prior 3 `as_of_date`s above Trend, today below | `TN SA` | Sell All — most severe, checked first |
| Trade-line crossover DOWN: prior 3 `as_of_date`s above Trade, today below | `TD STM` | Sell To Min |
| Trade-line crossover UP (prior 3 `as_of_date`s below Trade, today above), **and** also above the Trend line **today** | `TD BM` | Buy More — the stronger tier |
| Trade-line crossover UP (same as above), but at/below the Trend line today | `TD BMN` | Buy Min — the weaker tier |
| None of the above, or fewer than 4 `as_of_date`s of history yet | `NULL` | — |

`TD BM`/`TD BMN` share the same Trade-line crossover trigger — the only
difference is a same-day check: is price ALSO above the Trend line today?
(Not a lookback — just today's position, same as the `TD BM` design
before the brief 2026-08-12 "unbounded ever-above-Trend" detour, which was
reverted after checking it against LQD: price 106.12 vs Trend 106.93 —
below Trend today, so it should read `TD BMN`, not `TD BM`.)

**`stop_breached` (TASK_119, 2026-07-12; redefined 2026-08-12).** `BOOLEAN
NOT NULL DEFAULT FALSE` on `drv_actionable`. Set TRUE for held rows where
`stop_signal IN ('TD STM', 'TN SA')` (was `last_price < stop_level`). `TD BM`/
`TD BMN` (buy-side signals) never count as a breach. If `consolidated_action`
is ADD or INCREASE, `_compute_final_call()` downgrades the *effective* Final
Call to HOLD (`fc_confidence='gate'`) while `consolidated_action`/
`source_actions` keep the original recommendation and `suppressed_reason` is
set to `'STOP BREACHED'` — the user still sees what the system would have
said. REMOVE/REDUCE/HOLD rows are just flagged, never force-upgraded to
REMOVE. Non-held rows are never flagged. Surfaced on `/actionable` as a red
"STOP" pill next to the ACTION badge, a red left-edge row tint, and a
"STOP n" summary chip (`web/actionable.js`).

## SELL-side confidence (`drv_actionable.low_confidence`, TASK_118)

`v_unproven_sell_rules` (`db/baseline.sql`) self-updates from
`v_rule_scorecard`: any composite with `direction='SELL'`, `fires>=500`, and
`edge_20d<0` (price recovers, on average, after the rule fires) — no
hardcoded rule list. In `etl/derive_actionable.py`, a symbol's
`low_confidence` flag is TRUE when its only sell-side evidence is a fired
composite in that set — i.e. no per-source REMOVE/REDUCE and no *proven*
SELL composite also fired. BUY-side rules/thresholds/weights are untouched.
`/actionable` renders a muted/outline ACTION badge with a "LOW CONF"
sub-label and a "Low" confidence badge on flagged rows. See
`docs/archive/audit/sell_candidates_2026-07.md` for the related sell-into-strength
backtest (S1–S3, none recommended for activation).

## Unproven-sell enforcement (`ref_settings.unproven_sell_mode`, TASK_141)

Released 2026-09-21 by TASK_139's revalidation (SELL-side HELD across two
windows, `docs/archive/audit/signal_validation_2026-09.md` §E). Reuses the exact
`low_confidence` condition above — no second classifier.

- `'annotate'` (**default**) — today's TASK_118 behaviour, byte for byte:
  `low_confidence` is a flag only, `consolidated_action`/`fc_confidence`
  are never changed by it.
- `'suppress'` — a row whose `low_confidence` is TRUE has its REMOVE/REDUCE
  `group_candidates` **excluded from the winner contest** in
  `etl/derive_actionable.py`, right before the sort (source-driven REMOVE/
  REDUCE can't reach this branch — `low_confidence` requires
  `source_driven_sell` to be False by construction, so any excluded
  candidate is, by definition, backed only by the unproven rule). If that
  leaves no candidate, the row resolves to HOLD through the existing
  no-winner path — no synthesized action. The original action + rule ids
  are untouched in `source_actions`/`triggered_group_ids` (built from the
  unfiltered `src_actions`/`triggered_groups`, not the filtered contest
  list) — the drilldown still shows what the system would have said.
  `drv_actionable.unproven_sell_suppressed` records whether this actually
  removed a candidate for the row (so the effect can be scored afterwards).
  Sets `suppressed_reason = 'UNPROVEN SELL'`, same pattern as `NOT HELD`/
  `AT CEILING`.
- **Part B** — `_compute_final_call` (mirrored in `web/actionable.js`'s
  `finalCall()`) downgrades a sell-side call that would render
  `fc_confidence='high'` to `'mixed'` when its evidence is `low_confidence`
  AND `unproven_sell_mode='suppress'`. Buy-side confidence is untouched.

**2026-09-21 verification finding:** on the current dataset and
`ref_trig_rule_group` configuration, **zero** active `group_type='action'`
rows carry `action_label` `REMOVE`/`REDUCE` — the rule-groups engine simply
has no path to a sell-family winning candidate today, with or without this
switch. Consequently `low_confidence=TRUE` has never once co-occurred with
a `REMOVE`/`REDUCE` `consolidated_action` in this table's history (checked
across all dates) — Part A's filter and Part B's downgrade are both
verified correct in isolation (direct function calls — see
`DEV_HANDOFF.md` TASK_141) but have had **zero observable effect** on any
historical or live-tested date. This is a config fact, not a bug: the
moment a REMOVE/REDUCE action-type rule group is added and fires on a
`low_confidence` symbol, both parts activate exactly as designed.

## PS drop rule (2026-10-09)

A held symbol that drops off PS is no longer an automatic SELL ALL. It is evaluated at read
time in `derive_actionable.py` (every derive) via `_derive_common._ps_drop_verdicts`:
default **HOLD** (PS steps aside; Technical and the other sources decide). It stays
**REMOVE** only if ANY of: RR outlook is not bullish (any label containing "bull"); price is
below the Trade line (`drv_technicals.a_trade_value`); or price is >= `ref_settings.ps_drop_sell_pct`
(3 since 2026-11-30, was 4) below its close on the PS snapshot date. Missing RR or price keeps REMOVE.
Not-held PS drops are unchanged. The green "premature drop" pill threshold is
`ref_settings.premature_drop_up_pct` (3 since 2026-11-30, was 4). The PS drop row only
lives until the next weekly PS snapshot. Tests: `tests/test_ps_drop_verdicts.py`.

## Per-account sizes (TASK_151)
Account min/max/unit = category pct (`ref_asset_allocation` min_pct/max_pct/units_pct) x the account's latest position-file value x `ref_accounts.size_mult`, rounded to the nearest $1,000 (>$0 never below $1,000). Stored in `drv_account_size` (`etl/derive_account_size.py`). Display only (per-account OVER MAX pill + Action popup list): the household sizing table above and the Final Call are unchanged.

## 2026-10-20 - "Why this action" card (Action popup)

A short, plain-English decision trail at the top of the Action popup: **1 Sources** (what each list says and who drove it), **2 Technical**
(Trend & Trade, Bollinger bands, Range position - with a tick/cross per stage, and *why there is no signal* when there is none),
**3 Position** (held / stop / sizing notes), **4 Rules** (buy vs sell rule groups, Trig action, low confidence), then ONE result sentence
and, when Technical has no signal, **what would change it** (the closest buy setups and the one condition each still lacks, with the
rule's own threshold and the current price).

- Built at derive time, stored as `drv_actionable.why_card` (JSONB) so the popup, Gate hover and grid read the same text. `etl/why_card.py`
  (pure `build_why_card`), `etl/technical_why.py::technical_trail` (stages + near-miss hints; stored as `drv_tn_td_bb_rr.tech_trail`),
  `_compute_final_call()` now also returns `fc_reason` (which branch decided the Final Call) - the card's result sentence is keyed on it.
- UI: `web/actionable_pops.js::_actpopWhyCardHtml`, styles `.wc-*` in `web/actionable_pops.css`. Rows derived before this have no card.
- The near-miss hints mirror the bull-path setups in `etl/derive.py::_derive_trend_trade_rules_impl` (Pass 1 `bull_rr_action`); keep the two
  in step when a setup changes. Tests: `tests/test_why_card.py`.

### SSS "weight fell" is a warning only (2026-10-20)
An SSS REDUCE (pct_delta below zero, or falling week over week) no longer competes for `consolidated_action` or counts as sell evidence. It stays in `drv_actionable.source_actions` with `warning_only: true`, shows under the Action column's warning symbol and in the Action popup (`web/actionable_pops.js::_signalReasons`), and the Why card lists it as "Warning only, not counted". An SSS "dropped from list" REMOVE is unchanged. Code: `etl/derive_actionable.py` (`src_all` vs `src_actions`).

### Flagged drop softens SELL ALL to HOLD (2026-10-20)
A held stock whose winning source dropped it (REMOVE -> SELL ALL) becomes HOLD when that drop is flagged `drop_conflict` (price up more than `ref_settings.premature_drop_up_pct`, default 3% since 2026-11-30, since the drop, or a fresh 3-day up-streak while up overall). A breached stop is never softened. Only the Final Call changes: `source_actions`, Technical and the Why card (which explains it) stay visible. Code: the "soften SELL ALL" block after the premature-drop enrichment in `etl/derive_actionable.py`.

### Reason line under HOLD (2026-11-30)
Every HOLD badge (and the dash on a held stock) carries a short reason in the Action column, with the inputs on hover: `web/actionable.js::_holdReason`. It replaces greying "at target" rows and the "At target" label; those rows stay listed. Keep it in step with the HOLD branches of `_compute_final_call`.

### Remembered HOLD, Technical's sell, and sell notes (2026-11-30)
Builds on the section above. Code: `etl/sell_hold.py`, applied by the soften block in `etl/derive_actionable.py`. Tests: `tests/test_sell_hold.py`.

- **List drops (every source except RTA).** Held, winning source says REMOVE: once any EARLIER day (or today) had `drop_conflict` for that same source + drop date, the row stays HOLD. Memory is read from earlier `drv_actionable` rows (120 days), so an intraday pass that is later undone on the same day is not remembered.
- **Technical sell** (`drv_tn_td_bb_rr` action SS / STM / SA) while that HOLD applies shows Technical's own size and amount. When Technical stops saying sell, HOLD returns.
- **SELL ALL stands** on a breached stop, or when the price is `ref_settings.ps_drop_sell_pct` (3%) or more below the drop price; that fall also clears the memory until a new pass. Selling the stock clears it too.
- **RTA unchanged:** HOLD only on a day the test passes. No memory, no Technical overlay.
- **RTA price base:** the HOLD test and the note measure from the price quoted in the alert (`hist_rta.price`), falling back to the saved TOS price when the alert has none. List drops still use the TOS price on the drop date.
- A Signal Strength change alert counts for 5 days; its memory ends with it. Another list's drop can then win, with its own memory.
- **Every source (2026-11-30):** once a source has nothing on a held stock's row, its last buy, sell all or list drop stays as a note (from earlier `drv_actionable` rows, 400 days). Replaced by that source's next signal; selling the stock clears it. Partial sells and warning-only rows leave none. Sell / drop notes join `why_card.notes`; buys go to `why_card.past_buys` (Why card only, no warning symbol).
- **Notes** (`why_card.notes`, information only, never scored; shown in the Action warning symbol and the Why card). Held stocks only:
  - Removed from Signal Strength (latest `hist_sss_change` is a removal, not back on a newer full list), no time limit, while the removal is no longer counted in the call.
  - Real-time **Sell** (not Sell-SOME) after it stops counting, with no time limit (`ref_settings.rta_sell_note_days` = 0; a number limits it to that many trading days); cleared by a later Buy or a sale.

### Technical SELL TO MIN changes (2026-10-20, after a back-test May-Oct 2026)
- A falling Bollinger band is a warning only: it no longer makes a Technical sell (back-test: fires on about a quarter of stocks, no edge). `etl/derive.py` Pass 2 now lets the range-position path decide; the Why card's Technical line carries `warn`, shown in the grid warning symbol and popup (`_signalReasons`).
- Broken LRR support now needs the close more than 2 ATR below LRR (`ref_settings.lrr_break_atr_mult`, was 1.5; `db/seeds_range_zones.sql`). Trend & Trade stays at 0.5 SD.

### Bounce exception to the "below Trade" sell, and falling band = warning only for buys too (2026-10-21)
- **Falling band (always on).** A falling Bollinger band no longer cuts off the range-position path. `etl/derive.py` Pass 2 sends `bb_rng_strk_rule < 2` (including negative) down the not-bull path, so buy setups AND the "at TRR -> SELL SOME" read run as they do for a flat band. A broken LRR support is still STM whatever the band does. It only shows the warning line on the card. Effect on 2026-10-20 data: 13 of 1134 stocks changed.
- **Bounce exception (always on, no setting; user 2026-10-21).** A stock below Trade by more than the tolerance (`trend_trade_rule` = 1) normally gets STM and skips every later check. Pass 1b sets `drv_tn_td_bb_rr.bounce_exempt = TRUE` if ALL are true: price above Trend, yesterday's close > the close before > the one before that (2 up closes in a row, from `drv_quote`), today's price above yesterday's high, and LRR not broken (`lrr_idx_eff <> -1`). Those stocks then go through the Bollinger / range-position checks. Re-evaluated each derive, so a down day, a fall back under yesterday's high or an LRR break brings the sell back. Below-Trend sells (`trend_trade_rule` -2/-1) are untouched.
- **Grade.** For an exempt stock, if MACDH is not rising a Technical `BM` (BUY MORE, 10) is capped to `BS` (BUY SOME, 9); MACDH rising keeps it.
- **Card.** The Technical stage shows "Price $X is below Trade ($Y) (n% below): sell skipped because ..." plus the grade (`etl/technical_why.py::_bounce_note`). Warning only, never changes the call.
- **Back-test caution (May-Oct 2026).** Stocks that bounced off LRR on an up day while below Trade did slightly WORSE over the next 2-4 weeks than the average stock, and the sell (not skipping it) was not costing money. The exception is on anyway (user decision); treat these buys as small ones.
- Tests: `tests/test_technical_why.py`, `tests/test_why_card.py`.

### Reclaim buy (low confidence) and the "Tech buy" tag (2026-10-21, from OKTA)
- **Reclaim buy** (`etl/derive.py` Pass 2b, always on). Fill-only: runs ONLY where Technical has no signal, never overrides a sell or a buy. Conditions: up day (price above yesterday's close), price above Trend, `trade_trend_sd` (Trade minus Trend, in daily SDs) at least 3, LRR not broken, and price at or above one of the last 3 days' Trade lines (`drv_technicals.a_trade_value`) that the close 2 days ago was below. Result: Technical BUY SOME (9), `drv_tn_td_bb_rr.reclaim_buy = TRUE`, `reclaim_line` = the highest line crossed.
- **Low confidence.** `drv_actionable.reclaim_buy` is set when the Final Call is a buy; the call is capped at BUY SOME and confidence at "mixed". The grid badge is muted (like a low-confidence sell) and the Action popup adds a LOW CONF flag. The sources still decide: with no buy source the call stays HOLD.
- **Back-test caution (May-Oct 2026).** This entry was no better than the average up-day stock (20-day average about -0.5%); persistence (2 days in a row) and bigger Trend/Trade gaps did not help. It is a watch signal, not a strong buy.
- **"Tech buy" tag.** A HOLD whose Technical read is a buy (BS/BM/BMN) shows a small green "Tech buy" tag under the badge (`web/actionable.js::_finalCallHtml`). Display only; the call stays HOLD (e.g. a softened SELL ALL like SNOW).

## 2026-10-23 - Specific TRR / LRR range pills
One shared spec, `web/actionable_pops.js::_rrPillSpec`, drives the Action popup bar and the grid RR column. Checked in this order: PRICE OVER TRR (price above TRR) / PRICE IN TRR (top 20% zone) / HIGH OVER TRR (day high above TRR, price below the zone) / HIGH IN TRR (high in the top zone, below the line) / PRICE BELOW LRR / PRICE IN LRR (bottom 15%) / LOW BELOW LRR (day low under LRR, price back above) / LOW IN LRR (low in the bottom 25% zone, above the line). Zones come from `range_trr_zone_pct` / `range_lrr_zone_pct`. Display only; hover gives the exact numbers. Counts on 2026-10-22: LOW IN 165, HIGH IN 111, PRICE IN TRR 99, PRICE OVER 90, PRICE IN LRR 73, PRICE BELOW 68, HIGH OVER 17, LOW BELOW 15.

## 2026-10-25 - Technical rules redesign (TASK_155)
Replaces most of the Technical rules (the older sections above that describe codes 3b..3s, the Bollinger-band lookup and the bounce grade are superseded). One classifier, `etl/technical_rules.py`, makes the call (`etl/derive.py` Pass 2) and is also what `etl/derive_signal_winrate.py` measures, so the rule shown and the rule measured cannot drift.
- **Step 1 (Trade and Trend lines, first match wins).** S1-a price below the lowest of the previous 5 Trade lines (`trend_trade_rule` 1) = Sell All. S1-b below both lines, or Trade below Trend and price less than **2 ATRs (14-day)** above Trade (was 1 ATR from 2026-10-25, 1 SD before; changed 2026-10-27, user; constant `S1B_ATR_MULT` in `etl/technical_rules.py`) = Sell All. S1-c price was at/above Trade on one of the last 3 days, is below it now, above Trend = Sell Some. Otherwise no Step 1 sell. Rising dip (code 0, Buy Some), neutral dip (code 5) and the bounce exception (Pass 1b) are unchanged.
- **Step 2.** Rising bands go to 3A, flat to 3B, falling to 3C (a falling band alone is still only a warning).
- **Step 3 (LRR-TRR range) now runs for every stock** with an Above flag (above Trade AND Trend) or Below flag. 3a support broken (Sell to Min / Sell All). 3x low reached the LRR zone today or in the last 3 days and price 25-60% of the range (Buy More / Buy To Min; falling bands Buy Some / Do nothing). 3f low reached the zone today, price above LRR and under 25% (Buy Min / Do nothing; not in falling bands). 3h up day and price 25-60% (rising bands also need TRR up 2% over 5 days) (Buy Min / Do nothing; not in falling bands). 3k (flat) and 3p (falling): price or the day's high over 90% of the range, Above flag only = Sell Some. tr (falling bands, Below flag) = Sell All.
- **Combine (changed 2026-10-27, user).** A Step 1 sell (S1-a / S1-b / S1-c) ENDS the Technical read: Steps 2 and 3 are still evaluated and shown in the popup (marked "not used") but never change the action. Only when Step 1 gives no sell does Step 3 decide. The old rule (a Step 3 buy beat a Step 1 sell) is gone; the win-% job excludes Step 2/3 rows where Step 1 sold. "Buy Min" and "Buy To Min" are the same existing code BMN (open item 5: no new vocabulary). Do nothing / Hold stores no Technical signal.
- **Data.** New `drv_tn_td_bb_rr` columns (step1_id, step3_id, tech_flag, min_trade5_prev, fell_below_trade, zone_recent, trr_5d_ago); `rr_zone_score` is now the Step 3 result. `bull_rr_action` / `not_bull_rr_action` are still written (legacy Rule Flow display) but the Technical call no longer reads them.
- **Win %.** `drv_signal_winrate` is rebuilt from raw prices with the same classifier (new ids S1-a..S1-d, 1a, 1b, 1d, 1e, 2a..2f, 3a, 3x, 3f, 3h, 3k, 3p, tr; extra 3-day splits flag:above|below and band:rise|flat|fall). The popup shows the 3-day share that went up (buy rules) or down (sell rules), for the stock's own flag.
- **Popup.** One row per rule in the Technical section: small picture (`web/technical_graphs.js`), rule id + action, reason, an (i) help (bulleted: when / above action / below action; wording in `etl/technical_why.py::RULE_HELP`), the win %, and a "How these rules work" link to `/technical-rules-map` (`web/technical_rules_map.html`).
- **Keep in step.** The map page is hand-written SVG: when a rule changes, edit `RULE_HELP`, `etl/technical_rules.py`, `web/technical_graphs.js` and `web/technical_rules_map.html` together.

## 2026-11-27 - Above both lines with Trade under Trend: no longer Sell All (user, CELH)
- **Case.** `trend_trade_rule` -1 and price at or above BOTH lines (classifier input `above_both`). `trend_trade_rule` itself is unchanged (the rules engine and BB-fallback outlook still see -1).
- **Rules.** Step 1 = `1f` (no sell). Step 3 = only `3t`: price or the day's high over 90% of the range, any bands = Sell Some. Everything else = no Technical signal (Hold). No Step 3 buy, no support-break sell, no "buy if ..." hints.
- **Unchanged.** Back under either line returns to the earlier rules (S1-b Sell All when under the Trend line and less than 2 ATRs above Trade). The check re-runs on every derive, so a price near a line can switch between Hold and Sell All.
- **Evidence (Feb 2 to Nov 25, 2026).** 3,832 cases / 751 stocks: 10 days later 50% up, average +0.62% (all stocks 49%, +0.33%). Range-rule buys in this group went up only 47% of the time, so no buy. Short history in which weak stocks tended to bounce: it does not prove holding pays.

## 2026-10-28 - CALL only drives when alone

In `derive_actionable.py` (winner pick), CALL candidates are dropped from the headline contest whenever any other source (RTA, TOP5, SSSCHG, PS, ETF, RR, SSS, II, RTAINFO, MACROSHOW) has an action. CALL still appears in `source_actions` as support/opposition. Rule-group candidates do not count as "another source". An outdated TOP5/RTA entry does not count either (removed first, 2026-11-30). Applies to held and not-held symbols.

## Tradability Score re-weighted (2026-10-28)

Every term is symmetric ±3 and counts the same: Risk Range position (×3), RSI, Volume + direction, IV vs own 63-day average, MACDH, PVV, Agreement (0 / +1.5 / +3, −3 when a leg says sell). Technical and Source track record are out of the score (Technical still gates Trade). The old cap on the secondary group is gone.

- MACDH: `a_macdh_d_brr` is the position in the 120-day MACDH range (sign = today's direction). Rising → `3 × (1 − value)`, falling → `3 × value` (value is −1..0).
- PVV: BUY_LRR / BUY_DIP +3, BUY_WATCH +1.5, TRIM −1.5, REDUCE / SELL / SELL_WATCH / AVOID −3.
- Badge cut-off `_TRADABILITY_BADGE_MIN` = 4 (was 12), green `_TRADABILITY_GREEN_MIN` = 8 (was 16). Re-cut on the 2026-10-28 candidate buys so about half pass, as the old 12 did. RSI and Volume score by value, not bucket win rate: RSI +3 at or below 45, -3 at or above 70 (the rules engine `rsi_rule` breakpoints), straight line between; Volume RVOL 0.5 = +3, 1.0 = 0, 1.5 (the avoid threshold) = -3.
- Rules edge is NOT in the score (not decided). Code: `web/actionable_pops.js::_buyTradabilityScore`, mirrored in `web/universe.js` and `etl/export_trade_mode.py::_buy_tradability_score`.
- IV scores the grid's own rich / cheap label (IV / HV − 1): very cheap (≤ −30%) +3, cheap (≤ −10%) +1.5, fair 0, rich (≥ 10%) −1.5, very rich (≥ 30%) −3; historical vol ≤ 10% scores 0 (rounding noise, the grid marks it `*`). Replaces the 63-day `iv_ratio` term. `_ivPremiumPts` in `web/actionable_pops.js`.
- Risk Range uses the rules engine `brrpct_lrr` breakpoints: +3 at or below 35% of the LRR–TRR range, −3 at or above 75%, straight line between (was full credit at LRR fading to 0 at 40%, which left most buys at 0). Below LRR is unchanged (falling −3; bouncing a small credit). The "turning up" factor above LRR is gone.
- Final Call buy code is a score term (read-only, never changes the Final Call): Buy More +3, Buy Some +1.5, Buy To Min 0 (`_fcCodePts`). Max score is now 24. Note the 28 Oct review found the buy codes themselves do not predict returns.
- Supporting / opposing term: the Action cell's "Supporting this BUY" / "Against buying" lines (`_signalReasons`), +1 each supporting and −1 each opposing, net capped at ±3 (`_supportOpposePts`). Left out so nothing counts twice: RSI, IV spike, high-volume-up-day and price-at-TRR lines (already scored) and the Rules (edge) lines (not decided). The email copy (`export_trade_mode.py::_support_oppose_pts`) cannot see the browser-only lines (volatility "not investable" zones, inverting yield curve for Financials), so its score can differ slightly from the screen.
- Sources term: every non-warning source that says buy +1, every source that says sell −1, net capped at ±3 (`_sourcesPts`, mirrors the Sources column's buy/sell reading). It overlaps partly with Agreement (which treats the Sources as one leg) and with the Final Call code. Max score is now 27.

## Trade / Trade2 rules reset (2026-10-28)

**Trade** = (1) buys: Final Call BM / BS / BMN and feasible; Technical entry-ripe (RTA skips); MACRO not SA/STM unless the stock is held; PVV not AVOID; a BMN only when price is above the Trade line; plus (2) held sells (SA / SS / STM). **Trade2** = buys that pass the Technical / MACRO tests but fail PVV AVOID or the BMN-above-Trade-line test. Index / futures / FX (`is_macro_instrument`) and Fixed Income show in neither list (plain Actionable view only; Fixed Income is hidden while Trade or Trade2 is on). Gone: the stop-not-breached test, the Tradability Score cut-off, the stop-breach rows. Sort: within the same Final Call action (BM, then BS, then BMN) by Tradability Score descending; the PVV BUY_DIP-first grouping bonus is removed (PVV is a ±3 term in the score). Code: `web/actionable.js` (`_isTradeModeQualifyingBuyLoose`, `_isTradeModeQualifyingBuy`, `_matchesTradeMode`, `_matchesTradeModeDiff`, `_computePriority`), mirrored in `etl/export_trade_mode.py` (nightly email and Buy ideas). The score badge cut-off (`_TRADABILITY_BADGE_MIN` = 8, green 12) now only drives the 🎯 badge colour.
- Trade / Trend terms (2026-10-28): (1) price vs the lines — above both +3, above Trend only +1.5, above Trade only −1.5, below both −3 (`_trendPositionPts`); (2) the Trade–Trend gap in SD (`trade_trend_sd`, now returned by `GET /api/actionable`) — Trend above Trade is a fixed −3 whatever the gap; Trade above Trend scores −3 at a gap of 0, rising linearly to 0 at 3 SD and +3 at ≥ 12 SD (the rules engine's `trade_trend_sd_rule` breakpoints) (`_trendGapPts`). Max score is now 33; badge cut-off 8, green 12 (colour only — Trade has no score cut-off).
- Trade / Trend terms (2026-10-28): (1) price vs the lines — above both +3, above Trend only +1.5, above Trade only −1.5, below both −3 (`_trendPositionPts`); (2) the Trade–Trend gap in SD (`trade_trend_sd`, now returned by `GET /api/actionable`) — Trend above Trade is a fixed −3 whatever the gap; Trade above Trend scores −3 at a gap of 0, rising linearly to 0 at 3 SD and +3 at ≥ 12 SD (the rules engine's `trade_trend_sd_rule` breakpoints) (`_trendGapPts`). Max score is now 33; the 🎯 badge cut-off is 8 and green 12 (colour only — Trade has no score cut-off).
- Volume now scores the Vlm column's own label (`vlm_action`, the 10 volume rules in `etl/derive_v2.py`): Accumulate +3, Watch 0, Avoid −3, no label 0 (`_volPts`) — replaces the RVOL ramp. MACDH stays the user's version (rising from low in its 120-day range +3, falling from high −3). Badge cut-off 7, green 11.
- Macro instrument flag (`is_macro_instrument`, `api/routers/dash.py`) now also covers every symbol starting with `/` (TOS futures: /BTC maps to Yahoo's plain `BTC-USD`, which the `=F` test missed). Such rows show in neither Trade nor Trade2.
- IV is disabled in the score (user, 2026-10-28): `_ivPremiumPts` / `_iv_premium_pts` are kept but no longer added, and the popup breakdown has no IV line. Max score is now 33 (−30 to +33). Badge cut-off 8, green 12.
- Supporting / opposing term disabled in the score (user, 2026-10-28): `_supportOpposePts` / `_support_oppose_pts` are kept but no longer added; no popup breakdown line (the ▲ / ⚠ popovers still list the lines). Max score is now 30 (−27 to +30). Badge cut-off 9, green 13.
- Distance-above-lines term (2026-10-28, user): how far price sits above BOTH the Trade and Trend lines, measured from the higher line in AC (SD) units (`ac` from `drv_cat_atomic_input`, returned by `GET /api/actionable`). Trade the higher line: the rules engine's `trade_rule` breakpoints, 0 at 1 SD rising to +3 at 5 SD; Trend the higher line: `trend_rule`, 0 at 3 SD rising to +3 at 12 SD. At or below the higher line it scores 0. This is what lets a stock with Trend above Trade but price above both earn credit (the gap term itself stays a fixed −3 there). `_trendDistancePts` / `_trend_distance_pts`. Max score is now 33 (−27 to +33); badge cut-off 10, green 14.
- Trade / Trend structure (2026-10-28, user: "one formula", replaces the separate position, gap and distance terms): the weakest of three checks — price vs the Trade line, price vs the Trend line, and Trade vs Trend (the gap). Each check is in AC (SD) units and has one shape: −3 at or below the line, rising in a straight line to 0 at the rules engine's lower breakpoint and +3 at its upper one. Breakpoints: Trade 1..5 SD (`trade_rule`), Trend 3..12 SD (`trend_rule`), gap 3..12 SD (`trade_trend_sd_rule`). Trend above Trade is −3 on the gap check; barely clearing a line costs points. Needs `ac` and `trade_trend_sd`, both returned by `GET /api/actionable`; any missing input scores 0. `_trendStructurePts` / `_trend_structure_pts`. Max score is now 27 (−24 to +27); badge cut-off 5, green 9.
- Trade / Trade2 update (2026-10-28, user): the "BUY TO MIN only when price is above the Trade line" test is removed from both lists (the Trade line is scored in the Trade / Trend structure term instead). Trade2 is now buys that pass the shared tests (BM / BS / BMN, Technical ripe, MACRO ok, not a macro instrument or Fixed Income) but have PVV AVOID. Code: `_isTradeModeQualifyingBuy` in `web/actionable.js`, mirrored in `etl/export_trade_mode.py::_is_qualifying_buy`.
- Volume disabled in the score (user, 2026-10-28): `_volPts` / `_vol_pts` are kept but no longer added, and the popup breakdown has no Volume line (the Vlm column still shows it). Active terms now: Risk Range, RSI, MACDH, PVV, Agreement, Final Call code, Sources, Trade / Trend structure. Max score is now 24 (−21 to +24); badge cut-off 6, green 10.
- All conditions scaled to 0..3 (2026-10-28, user: negatives were cancelling positives like Sources): each ±3 term is mapped by (x + 3) / 2 (the old −3 / 0 / +3 become 0 / 1.5 / 3) via `_s03` in `web/actionable_pops.js`, `web/universe.js` and `etl/export_trade_mode.py`; the Final Call code is already 0..3 and is added as it is (so relative to the others it now weighs twice as much as before). The score is 0..24 with eight terms: Risk Range, RSI, MACDH, PVV, Agreement, Final Call code, Sources, Trade / Trend structure. Neutral is 1.5 per scaled term. The popup breakdown shows each as "x of 3". Badge cut-off 14, green 17; the Agree/conflict checklist uses half the badge cut-off.
- PVV, the Final Call code and Sources removed from the score (2026-10-28, user): `_pvvPts`, `_fcCodePts`, `_sourcesPts` (and the Python equivalents) are kept but no longer added, and the popup breakdown has no lines for them. Five terms left, each scaled 0..3: Risk Range, RSI, MACDH, Agreement, Trade / Trend structure. Score range 0..15; badge cut-off 9, green 10. The Final Call action still groups the sort (Buy More, then Buy Some, then Buy To Min) through the separate code bonus in `_computePriority`, not through the score.
- Buy To Min moved to Trade2 (2026-10-28, user: "move all BTM to trade2"): Trade now has Buy More and Buy Some buys (plus held sells); Trade2 is every Buy To Min buy that passes the shared tests, plus any buy with PVV AVOID. `_isTradeModeQualifyingBuy` in `web/actionable.js` and `etl/export_trade_mode.py::_is_qualifying_buy`.

## 2026-11-10 — CALL Neutral no longer drives Sell All
A Neutral CALL (weight 0) on a held name does nothing by itself. It only gives REMOVE when the call fell from a positive weight to Neutral inside the 30-day window. Bearish (weight below 0) still always gives REMOVE. Code: `etl/derive_outlook_action.py::_action_call_standing`.

## Account columns (Held $ / Max $ / Bucket $ / Planned $) and "+ unheld" (2026-11-20)
With an account picked in the toolbar's **Acct** box, four columns appear after Plan (hidden otherwise; also toggleable in the column manager): **Held $** (what the account holds),
**Max $** (the most this one stock can still be bought: its amount rule less what is held; ETFs count as equities, no per-stock rule = dash), **Bucket $** (room left in cash / asset class / sector /
style / beta after the planned buys; a $0 shows which bucket is full) and **Planned $** (the active plan's buy still to do: saved amount less shares bought since it was saved). Data:
`GET /api/builder/acct-room?account=<short_name>&date=` -> `etl/plan_store.py::acct_room_page` (same maths as the Builder, `etl/plan_check.py::room_for`); rows = held, planned or Buy-call stocks.
Information only: never changes the Final Call. The Plan column shows only the picked account's tags (`_planItems`). With an account picked, stocks no account holds stay
visible and stocks held only in another account are hidden (the old **+ unheld** checkbox was removed 2026-11-29). JS: `_fetchAcctRoom`, `_acctCellHtml` in `web/actionable.js`.

## Done with an amount (2026-11-20)
Pressing **Done** on a stock the picked account's plan buys or sells asks "how much did you buy/sell?" (pre-filled with what is left; Cancel aborts) and records it in `user_plan_done`
(`account_short, tos_symbol, as_of_date, side BUY|SELL, amount_usd, qty_at_done`; created by `python -m db.init_db`, the screen and API tolerate the table being missing). Several stocks at once (bulk
Done) record the whole amount left for each. Because the positions file loads only after hours, a Done counts for its own day until the file shows it: `plan_check.done_pending` compares the shares now with
`qty_at_done`. Effects: the Planned $ cell shows "Buy $X ... done $Y" (planned less done), the done amount still counts against the room (Max $ / Bucket $), the Builder's To do buy amounts shrink by it.
API: `POST /api/builder/done {account, symbol, side, amount}`, `DELETE /api/builder/done?account=&symbol=`. The existing Done (row parked in "Actioned today", `user_action_log`) is unchanged and still runs.

## 2026-11-19 — Sizing by asset class (min / max / unit)

Replaces the old source-list rows (Call, Sig, RR, II, PS, ETF, CAll*, My, ...) in `ref_asset_allocation`. A symbol is sized by what it IS (`etl/size_class.py`, called in `derive_actionable.py`; the chosen row is stored as `drv_actionable.position_category`, so `derive_account_size` and the household sizing follow it):

| Row | Min / Max / Unit (% of one account) | Who |
|---|---|---|
| Stocks | 1 / 3 / 1 | individual stock on Signal Strength, or on neither Call/RR, or on no list |
| Stocks (Call/RR only) | 0.5 / 1.5 / 0.5 | stock on Call or RR and NOT on Signal Strength (half strength) |
| Exchange Traded Funds | 2 / 6 / 1 | Yahoo quote type ETF (equity funds); Signal Strength rule does not apply |
| Fixed Income / Commodities / Foreign Currency | 3-10-1.5 / 1-2-0.5 / 4-12-2 | by asset class (beats quote type, so a bond ETF is Fixed Income) |
| Cash | 0 / 100 / 0 | |
| Other | 0 / 0 / 0.125 | index, future, other non-tradable |

"On a list" = the source row exists and is not a REMOVE. A stock that leaves Signal Strength drops to half strength the same day (held amount above the new max then shows as over max). Unknown symbol on no list: no sizing (unchanged). Table rewritten by `python -m scripts.migrate_asset_alloc_by_class` (old rows backed up to `data/ref_asset_allocation_backup_2026-11-19.csv`, ignored). Portfolio limit status (`dash.py`) and the Builder class bands (`Equities` uses the Stocks row) read the same rows.

## 2026-11-25 - Limits and suggested amounts are per account (replaces household sizing)
User rule: minimum, maximum, unit and suggested buy / sell amounts apply to ONE account and are never added across
accounts. Holdings are added only in summaries (total value, sector totals, the grid's holding figure).

- Calculation: `etl/account_sizing.py` (pure). `drv_account_size` stores each account's `buy_dollar`, `sell_dollar`,
  `size_note`. `drv_actionable.target_min/max_dollar`, `units_dollar`, `suggested_target_dollar` are now always NULL.
- Sell All = everything that account holds. Sell Some = one unit, stopping at the account minimum. Sell To Min = down
  to the minimum. A sell call can show with no amount ("at minimum"); the Final Call itself is not changed by sizing.
- Buys follow the sources' action per account: ADD fills to the minimum; INCREASE adds one unit (new position =
  minimum + one unit), never past the maximum.
- "Already established / at ceiling / at floor" suppression applies only when EVERY trading account is there.
- Actionable screen: no account picked = no suggested amount (call + holdings by account). Account picked = that
  account's amount. Action popup and Trade Mode email: one line per account with its own suggestion.
- Live advice: Sell Some / trim stop at the account minimum; texts list each account's amount, never a total.
- Ordering only (never shown): the largest single-account amount.
- Accounts with `ref_accounts.size_mult = 0` (A, Ra, HSA) have no limits, so no suggested amounts.
- The older "household sizing" notes above are historical.
- Display (screen, popup, detail window): thousands as `7.2K`, hundreds as `720`; suggested amounts are prefixed
  `Act $`; `Act $0` carries a hover saying why (e.g. "$0: holdings are below the minimum").
- `Act $...` uses the Action button's colour (grid, popup, detail window, LIVE popup, Trade Mode email).

## Grid order: account by account (2026-11-29)

Replaces the Trade / Trade2 buttons, the "+ unheld" checkbox and the Watchlist / "Actioned today" bands. Wherever an
older section above mentions those, this one wins. Order (logic in `web/actionable_layout.js`; the daily brief email
uses the same order):

| Part | Contents | Starts |
|---|---|---|
| Sells and buys, per account | held stocks whose Final Call is a sell or buy, plus holds where "Today's actions" says otherwise | open |
| New adds | unheld, passes `_isTradeModeQualifyingBuyLoose`, no futures; Buy More, Buy Some, Buy To Min. Then every other unheld row, marked "not a new add" | open |
| Holds, per account | other holdings, cash-like bond funds (`is_cash_like` = theme `Cash/short FI`), holdings with no row (`/api/actionable/unrated`) | closed |

- **Sell / Buy / New / Hold** checkboxes are all ticked by default; unticking one hides that part (**New** covers the whole
  New adds group, "not a new add" rows included). With only **Hold** ticked, or an account picked, the holds groups open; going back
  to **Acct** closes them again. A hold with a
  "⚠ Today" mark is listed under Sell / Buy, not Hold. **Acct** limits the per-account parts.
- A stock held in two accounts has a row under each; AMT$ and the "at target" test follow that account.
- "⚠ Today" marks a row where the Today's-actions line for that account differs from the Final Call. The Final Call leads.
- Holdings and New adds always show. **Hidden** and **Actionable** narrow only the "not a new add" rows.
- The **Held** button is gone: unticking **New** shows exactly what you own.
- Each account's header (`_acctHeaderParts`; whole numbers, overflow cut off and listed on hover; `GET /api/builder/header`),
  one line since 2026-11-30:
  - Today's change, held $ (holdings without cash), cash, old-positions warning, then **PLAN:** (a link to
    `/builder?account=<name>`; "none" / "draft only" without an active plan): the cash bar (grey kept, blue going to planned buys,
    green free to invest) with Inv = cash - planned cash, and one bar per asset type.
  - Then **SECTORS:** one bar per sector limit (short names), most over first, then the least room.
  - Header bars are drawn like the Builder's grid bars (`_gridBar` / `_bucketBar`): thick grey held, thin green room to buy,
    thin red over, thin blue underneath = planned buy or sale (a buy can run past the tick), black tick = plan; figure =
    two small figures beside each bar: plan - held on top; under it planned buys with "(free $X)" / "(over $X)", or the
    planned sale ($1,000 or more); a gap under $1,000 = full. The cash bar: grey kept, green extra (red short), blue = extra going to buys.
  - The CALLS group (sell calls, stocks over max) was removed 2026-11-30. A planned buy of a stock the account does not
  own is one of that account's buys once the Final Call is a buy (2026-12-16); until then it waits with that account's holds ("planned buy", "On hold" line); a planned name with no row shows as a "No call" line.
- **Room** and **Plan** (two columns since 2026-12-26: Room = label + amount left, Plan = the instruction, Done marks and
  wait reason, line for line; sorting and the Buy / Sell filter are on Plan). Since 2026-12-26 Room has **no Cash line**
  (it always shows the asset class); when cash is what limits the buy, Plan adds "low cash". Before that, **Room / Plan** (one column since 2026-12-03, replacing the Buy $ / Plan Buy column; `_roomPlanHtml` / `_ownPlanHtml`, data
  `levels` and `max` from `plan_check.room_for`). One line per level -- asset class (cash instead when it leaves less), sector,
  this stock; another limit only when tightest. The top lines show only the room ("$X left" / "no cash" / "full" / "over $X";
  planned totals in the hover) plus "<class> over $X" on the top line when the class is over target. Nothing wraps
  (`_fitSourcesCol` narrows Sources and widens the first five columns and RR..RSI). This stock's line carries the instruction:
  "Sell $X" (planned sale), "Buy $X · as planned / plan $Y", "Can buy $X · in plan / not in your plan / not planned",
  "No buy · ..." ($500, or 0.5% of the account, or less), then the Done marks.
  Buy amount (`_canBuy`): planned stock = smaller of its planned buy and `max` (what fits after the OTHER planned buys);
  otherwise `max`, the same figure AMT$ is limited to. Amber when the plan does not fit. Bold room = what limits it.
  Account without an active plan (`_noPlanHtml`, 2026-12-03): "This stock $X left / at max / over $X · no plan" and
  "Min / Max" from the row's `account_sizes`; no instruction, cash and class / sector limits are not checked; no size rule = "no plan".
  The column shows on every row for that row's account (New adds
  rows show it only with an account picked). The Plan tag column is hidden. There is no Held $ column: **POS$**
  starts with that account's amount (total in brackets only when more than one account holds it; the split is on hover).
- Done rows stay in place, dimmed. The column sort applies inside each group.
- The Trade buy tests stay in code: New adds, sort priority, the win-% badge, Today's actions and the email use them.


## Action popup: one money table (2026-12-03)

- `web/actionable_pops.js::_actpopMoneyHtml` / `_actpopMoneyBody` / `_moneyDo`, above the "Why" card. One line per account
  (those holding the stock or with something to do, plus the picked one, which gets a blue band and a marker; none = all): Held (+ "over $X" past its max),
  Min / Max, Plan (no plan / buy $X / sell $X / in plan / not in plan / not planned), What to do.
- One amount. Active plan: a planned sale = "Sell $X · your plan" (marks a Buy call); a planned buy or a Buy call = what the
  plan allows (planned: smaller of planned and `max`; otherwise smaller of signal and `max`), signal amount as a note; nothing
  fits = "No buy · reason". Otherwise, and without a plan: the signal amount (`drv_account_size`), or "Hold".
- Line hover: shares, % of account, unit, cash, class / sector room, Done today.
- It replaced: the account amounts and suggested trade under the price (those lines stay blank / keep only the Bought/Sold
  tag), the over-max warning, per-account lines, NEAR MAX / ESTABLISHED lines, and the Held / Max / Bucket line.
- Dashboard / Builder popups fetch the plan data on first use (`_actpopFillMoney`). The grid and the Final Call are unchanged.
- Under the price: two lines "Held $X" and "Avg $X" (avg green below the current price, red above), or "Not held".

## Grid row click removed (2026-12-03)

- Clicking a row no longer opens the detail window (`openDrilldown`). The Rules cell still links to Rule Flow, a symbol click
  still opens its chart, and the top tape chips still open the detail window.

## Holdings valued at the latest price (2026-12-03)

- `etl/position_value.py::revalue`: value = positions-file value x (date D's `drv_quote` price / file price). File value kept for
  cash, no quote / no file price, or prices more than 2x apart. Shares and cash still come from the positions file.
- Used by `derive_account_size` (held, account value, so min / max, over max, buy / sell), `derive_actionable`
  (`current_position_dollar`) and `builder_data.account_positions` (Builder, Room / Plan, plan sales, account header).
- Updates with every derive, including the hourly price refresh, so amounts move during the day. Final Call unchanged;
  sizing's "at maximum / at floor" notes follow the new values. Portfolio P/L screens and hist_* are unchanged.

## Low-beta stocks sized 1.5-4% (2026-12-06)
A full-strength stock (on Signal Strength, or on no Call/RR-only list) whose beta (`drv_fundamentals.beta`) is 0.8 or less uses the new `ref_asset_allocation` row **Stocks (Low beta)**: min 1.5%, max 4%, unit 1% of the account (regular stocks stay 1/3/1, ETFs 2/6/1). Call/RR-only stocks stay at half strength; ETFs, unknown beta and the missing-row case fall back to the regular Stocks row. Code: `etl/size_class.py` (`STOCKS_LOW_BETA`, `LOW_BETA_MAX`), `etl/derive_actionable.py`; add the row with `python -m scripts.migrate_low_beta_alloc`. New sizes appear at the next derive.

## 2026-12-09 - Buy ladder to total positions: min / middle / max (user)
Per account, an INCREASE now aims for a TOTAL position by the Final Call's buy code (`etl/account_sizing.py::buy_level`): Buy Min (BMN) = the category minimum, Buy Some (BS) = the middle (min + half the min-to-max gap), Buy More (BM) = the maximum. It never sells, never goes past the max, and an account already at or above the target buys nothing (no more "add one unit each time"). ADD still fills to the minimum; sells are unchanged (Sell Some = one unit, stops at the minimum).
Unit = half the min-to-max gap, so min + 2 units = max. Table (`ref_asset_allocation`, min / max / unit %): Stocks 1/3/1, Low beta 2/4/1 (min was 1.5), Call/RR-only 0.5/1.5/0.5, ETFs 2/6/2 (unit was 1), Fixed Income 4/10/3 (min was 3, unit 1.5), Commodities 1/2/0.5, Foreign Currency 4/12/4 (unit was 2). Rewritten by `scripts/migrate_asset_alloc_by_class.py`.
Example, Fixed Income in F-M (~$447k): min $18k, middle $31k, max $45k. Test: `tests/test_account_sizing.py::test_buy_codes_aim_for_total_positions`.

## 2026-12-10 - ETF Pro REMOVE drives the call like a PS drop (user)
An ETF REMOVE (dropped from the ETF Pro list, or listed short) now takes PS's place in the held-stock source order, half a step ahead, so it also beats a PS ADD/INCREASE on the same stock (ITB, IAK); RTA/TOP5/SSSCHG still outrank it, and the usual "soften SELL ALL on a list drop" rule applies to it. Code: `etl/derive_actionable.py::_order`. Related fix in `etl/derive_outlook_action.py` (ETF/II branch): the period key is the published list's own date, and a symbol dropped by a same-week change is compared with the list it was dropped from (ITB was silent because only last week's list was used).

## 2026-12-10 - Grid order: each account's actions then its holds, New adds last (user)
Replaces the order in the 2026-11-29 table above (all accounts' actions, then New adds, then all holds). Now, per account (alphabetical): its sells and buys (open), then its own Holds (closed, open when an account is picked or the Hold-only / search filters apply), and finally New adds. Picking an account shows that one account's actions, its holds, then New adds. Code: `web/actionable_layout.js::build` (one `act` and one `hold` section per account; consumers go by key, not position). The daily brief email keeps its own order (`etl/daily_brief.py`).

## 2026-12-13 - Not held starts at Min, held goes up in steps (user)
1. Not held anywhere: a confirmed buy is BUY TO MIN, whatever the Technical step says.
2. Held, source INCREASE: the Final Call follows the Technical step (BUY TO MIN / BUY SOME / BUY MORE); INCREASE no longer raises it to BUY MORE. Held + ADD and held + HOLD are unchanged.
   (2026-12-29, user: held + ADD now follows the Technical step too, so Technical BUY TO MIN shows as BUY TO MIN, not BUY SOME.)
3. Technical rule 3f (still near LRR, above both lines, bands not falling) is Buy Some (was Buy To Min). Rule 3h stays Buy Min.
4. Amounts: an account that does not hold the stock only fills to Min, whatever the code (`etl/account_sizing.py`).
5. RTA bypass: BUY TO MIN if not held, BUY SOME if held. A reclaim buy caps BUY MORE at BUY SOME and leaves BUY TO MIN alone.

Selling and the Min / Max percentages are unchanged. A held account below the middle that gets BUY MORE still fills to Max in one go.

## 2026-12-13 - Two equal buy steps; Foreign Currency max 8% (user)
Min and unit are rounded to the nearest $1,000; max = min + 2 steps (where the category has a minimum and a unit). Max NEVER exceeds Max % of the account: the step is the unit, made smaller when two of them would pass it; where there are no steps max is rounded down. Foreign Currency is Min 4% / unit 2% / Max 8% (was 4 / 4 / 12). A holding above the new max is not sold: it is flagged over max and gets no buy. Replaces TASK_156 (round up), which was not built.

### Sizing amount (2026-12-13, same day, user chose "B") -- replaces the rounding sentence above
For categories with buy steps the percentages apply to the **sizing amount** = account value x size_mult, rounded down to the nearest $100,000 (under $100,000: the value itself). Amounts are then exact (in $500s); max = min + 2 steps. Cash / Other keep the exact value. There is no cushion: an account crossing a $100,000 line moves all its limits at once.

## 2026-12-13 - "Nothing to do" section per account (user)
A sell or buy with $0 for that account goes in a closed section under that account's sells and buys, each row showing why. Rows that Today's actions disagrees with, unknown amounts and accounts without limits stay in the main list. The daily brief lists them in one grey line per account.

## 2026-12-14: Held/Act$ column, level with the Action button

- Column `POS$ / AMT$` renamed `Held/Act$`: Act $ on top, then held $ (by account), then Min / Max / Unit for the row's account (blank when no account applies).
- Room / Plan lines are ordered: This stock, sector, asset class (or cash), any other tighter limit.
- Without an active plan the Min / Max line moved from Room / Plan to Held/Act$.
- `_alignAnchorBoxes` gives each row's anchor boxes one height, so the first lines stay level.
- Done popup: call line (call, amount or why $0, holding, Min / Max / Unit), then one dropdown: the six actions with their amounts for the chosen account, plus Buy custom / Sell custom. Since 2026-12-24 the list has a Buy group and a Sell group, each ordered smallest to largest amount; the Trim entries (to Max, to Unit, to Half Unit) sit together just above Sell custom. Opens on the call (no call: held = Sell custom, else Buy custom); typing an amount switches to Custom on the same side. The chosen action is what gets logged (custom logs the Final Call). Focus mode shows the same fields inside its card (no second popup); its Done / Skip / Snooze buttons and keys use them, and an x at the top closes it.

## 2026-12-14: stock sizes raised

- Min / Max / Unit: Stocks 2/4/1%, Stocks (Low beta) 2/6/2%, Stocks (Call/RR only) 1/3/1%. Other types unchanged. Previous rows: `data/ref_asset_allocation_backup_2026-12-14.csv`.

## 2026-12-14: Investing Ideas write-up in the detail window

- Opening the II source row shows the newsletter's write-up for the stock, like CALL (`GET /api/actionable/call-note?source=II`).
- It is the latest write-up on or before the record's date (current and previous). An Add/Remove email carries no write-up.
- The notes were already saved (`note_repo`, `investing_ideas`) and shown on the symbol hover and the action popup.

## 2026-12-14: Focus mode shows the Action popup beside the Done card

- Left: the Done card. Right: the same Action popup as the grid, for the same stock; it follows Prev / Next.
- On a narrow window the popup drops below the card.
- The grid popup box (`#sourcePop`) is moved into the Focus backdrop while Focus is open (`_showFocusSide` / `closeFocusMode` in `web/actionable.js`).


## 2026-12-16 -- Done, then the Final Call changes the same day

- Back in the main list only when the new call asks for more or for the opposite (buy <-> sell, Hold -> buy/sell,
  SS/STM -> SA). Tag: `Done SS earlier - now SA`. The recorded amount still counts against the plan.
- Otherwise it stays in the account's "actioned" group and shows `now <call>`.
- Already did the new action (e.g. sold all against an SS): stays actioned.
- Skipped / Snoozed: unchanged, any call change brings them back.
- Code: `api/_recent_buys.py::done_reopens`, `api/routers/dash.py`, `web/actionable_pops.js::_actionTagHtml`.

## 2026-12-16 -- Buy call, winning list says Hold

The amount normally follows the winning list's action. When the Final Call is a buy, that action is HOLD and another
list says ADD / INCREASE (not warning-only), accounts that already hold the stock are sized as an ADD (Buy More fills
to the maximum). Accounts that do not hold it are unchanged. Code: `etl/account_sizing.py::account_trade`.

## 2026-12-28 -- SELL SOME leaves a whole level

SELL SOME no longer sells exactly one unit. It sells down to the level (minimum + whole units) nearest to "holding - one
unit", so what is left is a multiple of units. Example (min 4K, unit 4K, max 12K): holding 12.6K sells 4.6K and leaves
8K. Levels carry on past the maximum; never below the minimum. Buys, Sell All and Sell to Min are unchanged.
Code: `etl/account_sizing.py::sell_some_amount`.

## 2026-12-17 -- A dated snooze holds until its date

A snooze with a date hides the stock across later data days until that date (compared with the current session day),
unless the Final Call changes (then it comes back) or a later click replaces it. A snooze with no date holds until the Final Call changes; once a later data day
shows a different call, it is over. Code: the `u` join and the SNOOZED checks in `api/routers/dash.py::get_actionable`.

## 2026-12-23 -- Small trades are not actionable: 5% of Max (was $500, 2026-12-16)

- A per-account buy or sell of 5% of the stock's Max in that account, or less, is shown as $0.
- No Max set: $500 or less.
- A sell of the whole holding is never hidden.
- Unchanged: plan room of $500 or less counts as no room.
- Code: `api/routers/dash.py::drop_small_trades`.
- 2026-12-31: the hidden amount is kept (`account_sizes[].small` / `small_side`, response only) so the screen says why:
  "Only $300 short of Buy Some level $12K" under "Act $0" on the grid, and the same single line on the Focus card
  and in the hover (`web/actionable_pops.js::_smallShort`).
- 2026-12-31: busy cursor on the Focus account ticks; the toolbar controls wait 50 ms so the pointer changes (`web/_common.js`).

## 2026-12-16 -- With an account picked, New adds means "not held in that account"

A stock held only in other accounts is listed under New adds for the picked account only when it qualifies as a buy
and that account has an amount above $0. With no account picked, New adds is still "nobody holds it". `web/actionable_layout.js::ownedIn`.

## 2026-12-17 -- Skip and Snooze are per account

The popup and Focus store the account with a Skip or Snooze (`user_action_log.account`); `get_actionable` returns
`acct_state` {account: SKIPPED|SNOOZED}. A skipped account line is dimmed and leaves Focus; a snoozed one is hidden
for that account only. Rows without an account (bulk buttons, older clicks) still apply to every account.

## 2026-12-17 -- One card for Done and Focus

A row's Done (tick) button opens the Focus card on that row; Prev / Next move on in grid order. The clicked row is shown even if it is a Hold or already actioned. Bottom buttons: Prev, Undo, Done, Next. Skip today, Hide today and 💤 (hide until the call changes) sit above the reset line; there is no date box on the card. Screen wording says "Hide"; stored values stay SNOOZED. The separate Done popup, "Back to grid" and the key hint line are removed (keys still work).

## Position bars on the Done popup / Focus card (2026-12-22)

`web/position_bars.js`, drawn under the "Held: X -> Y" line; redraws as action / amount / shares / account change.
Display only: no call or amount depends on it.

- **This stock**: solid = held, striped = this trade, ticks = account Min / Max, triangle = where the whole planned
  buy (or sell) ends. Green in range, amber below Min, red over Max. Replaced the "Min / Max / Unit" text line.
- **Sector, asset class**: held + this trade + other stocks' planned buys, against the plan target; "free" is what is
  left after all of those. Source: `levels` in `GET /api/builder/acct-room`. Sector shows only if the plan sets it.
- "Free cash: $X" (or "Short of cash by $X", red) sits on the right of the class bar's title line (2026-12-24); each
  sector / class bar has its name above and its figures under it. A tighter style / beta / Quad limit is named in one
  warning line.
- Also on the card (2026-12-24): the grid's purple Bought / Sold / Done line for the card's account, under the call (the
  grey "last bought / last sold" line then leaves that date out); the grid's ★ / 📌 marks beside the symbol.
- No sector / class bars when the account has no active plan, or the stock has no acct-room row
  (not held, not planned, no Buy call).

**Already done warning (2026-12-22):** the card shows "Already done today in <account>" (from `done_accounts` / `done_detail`)
when the same side was already marked Done; Done then needs a second press ("Done again?"). Never blocks.
Its "Remove it" link deletes today's Done(s) for that stock and account (`DELETE /api/builder/done` and
`DELETE /api/actionable/{sym}/action`).

**Held includes today's Done (2026-12-22):** card header / bars / amounts and the grid's held figure and held totals add
acct-room `done_buy` / `done_sell` (what the positions file does not show yet, `plan_check.done_pending`), marked with a dot.
Display only: calls, suggested amounts and over-Max flags still come from the file.

**Expand / collapse (2026-12-22):** icons in the first column header (all sections) and on each account's first header line
(that account; plus 'only this'). Alt+click a section header = same for that kind everywhere. Choices are kept in
`sessionStorage.actSecOpen` across refreshes. `web/actionable.js::_secApply`.

## Signs line in the Action popup (2026-12-24)

One line under IV / MACD / RSI, on the Actionable popup and Focus. Display only: never changes a call.

- Shown only for a bullish or bearish outlook (the outlook that colours the symbol).
- **Higher low:** the bottom of the risk range has been climbing for this many days from its low point, and today is above every
  day counted. **Lower high:** the mirror on the top. Both are shown. One flat day or dip of up to a quarter of a normal day's move
  does not restart the count; two in a row, or a bigger one, do (PEP: 5 days despite one small dip).
  Ranges are Hedgeye's (HE) or ThinkOrSwim's (TOS); numbers from the two are never compared with each other.
- **Trade / Trend:** "Above" or "Below" when price crossed the line in the last 5 trading days and has stayed there. A cross needs 3
  days on the other side first, then a move past the line by more than a quarter of a normal day. Otherwise it reads where price is,
  "no new cross". Today's price is the live quote, so a cross marked today can come and go.
- **Word:** Bullish (all signs up), Bearish (all down), Mixed. Grey items do not count.
- **Warning:** a sign against the outlook (down on a bullish stock, up on a bearish one), with a warning triangle in a thin grey box like the popup's other boxes. It says the sign disagrees
  with the outlook, not that price will move: on Feb-Dec 2026 history (10 trading days on) a lower high on a bullish stock raised the
  chance of breaking below Trade (3+ days: 55% vs 38%), while bearish stocks with higher lows went on to do worse, not better.

Code: `etl/range_signs.py` (`row.signs` from `GET /api/actionable`), `web/actionable_pops.js::_actpopSignsHtml`.

## "Watch" box on the Done popup / Focus card (2026-12-24)

A Watch box under the call. Display only: the call and its amount do not change. Code: `web/done_glance.js`.

- A line naming the lists that agree and the Technical read sat above it for a day; removed (user, 2026-12-24).
- **Watch** (a card with no heading; each item a pill whose icon and colour say its kind: momentum, price, volume, swings, list, earnings; three lines high on every row so what follows stays put; scrolls if more; "nothing" when empty): only what argues against the call. The user picked the items one by one.
  - Buy: RSI overbought; MACD falling; IV percentile 70 or more; below the 20 / 50 / 200-day average; up on very heavy volume (`vlm_rvol_avoid_threshold`, price up today); HV spike; risk range making lower highs for 5 days or more; IV spike (`drv_vol_spike.iv_spiked`, not when `stress`: spike with price down 3%+ tended to bounce); IV discount (IV 10%+ under HV, i.e. little protection; skipped when HV is 10% or less; untested).
  - Sell: RSI oversold; MACD rising; IV percentile 30 or less; higher lows for 5 days or more; crossed above Trend today.
  - Buy and hold: a list dropped or cut it; Technical says Sell Some; down today on very heavy volume (`vlm_rvol_avoid_threshold`); up on fading volume (PVV Week line: price up 0.5%+, volume down 10%+).
  - Buy and hold, good news (not counted as a warning): "Dip on light volume" when `drv_pvv.decision` is `BUY_DIP`.
  - Hold / no call: RSI overbought or oversold, in grey (nothing to argue against).
  - Any: earnings within 7 days.
- RSI lines are `ref_settings` `rsi_overbought` / `rsi_oversold`, as in the popup. MACD needs both `a_macd_brr` and `a_macdh_d_brr` against the call (their sign is rising / falling since the day before). The three averages arrive as `avg_20` / `avg_50` / `avg_200` on `/api/actionable`. An IV percentile of exactly 0 means TOS sent none (its real lowest reads 0.1); `/api/actionable` returns it empty, so it shows as a dash and raises no warning.
- Left out on purpose: Bollinger bands (Technical already works from the risk range), "stop crossed" (banner removed 2026-10-26), already done today (the card shows it), MACRO.
- These are standard cautions, not tested signals: in a one-year check (Feb-Dec 2026, 10-day move against the same-day average) RSI, MACD and PVV showed no clear effect.

**Done card, stock with no price (2026-12-24):** when a held stock has no price (not in TOS), the card works out Shares from the positions file's price (position $ / shares held). The Price box stays empty, so no price is saved with the Done.

## Watch alerts (2026-12-24)
A fired watch shows on the stock's row in the LIVE column ("BUY / SELL / ALERT" with a bell, sorted first), counts in
"Act (N)", and appears as a "Your watch" line in the Action popup and the Done / Focus card (`web/watch_alerts.js`, checks every
minute; marking it reviewed takes it out of LIVE and Act). A fired, unreviewed watch also keeps its row in the main list even if it was
marked Done, Hidden or is otherwise suppressed; its bell in the first column is lit. Nothing shows on the Dashboard (the banner was removed). It is emailed at once by the scheduler (`send_watch_digest(fired_only=True)`), at most once a day per watch.
Plain reminders (no condition) are not shown this way and stay on the daily `watch_digest_hour` email.
"Every down day" watches take an optional minimum % (`trigger_pct`, direction DOWN): only a drop of at least that much on the
day fires it; empty or 0 = any drop (`etl/derive_watch.py::down_day_state`).
Line and price crossings follow the Drops / Rises button (`trigger_pct_dir`, stored even with no %); empty = either way.

## "Strong and still moving up" (2026-12-25, rule review)
Technical never buys above 60% of the risk range. This line says a stock up there is still going. Shown in the Watch box (Done popup / Focus card, buys and holds) and under the Signs line in the Action popup. All must be true: price above the Trade and Trend lines, over 60% of the LRR-TRR range, `bb_rng_strk_rule` >= 2, up on the day, RSI below overbought, no Technical signal, not a sell call. Display only: never changes the Final Call. Code: `web/actionable_pops.js::_strongStillUp`, `web/done_glance.js`.

## "Heavy-selling day" warning (2026-12-25, rule review)
Shown in the Watch box (buys and holds) and in the Action popup when `drv_cat_atomic_input.vs_lt_outlook_rule` is -3 (sent as `vs_spike_outlook`): the last unusual-volume day (TOS volume spike) was a sharp price drop. Not shown on sell calls. Replaces old rules 783 / 897. Warning only: never changes the Final Call. Keep the `vs_*` checks when the old rules are switched off. Code: `web/actionable_pops.js::_heavySelling`, `web/done_glance.js`.

## "At 3-month high / low" note (2026-12-25, rule review)
Grey note in the Watch box (every call) and in the Action popup: price within 2% of `hist_tw.a_3mn_high` / `a_3mn_low` (latest weekly file), or beyond it. Nothing when both apply (range under 4%). Information only. Code: `web/actionable_pops.js::_threeMonthNote`, `web/done_glance.js`.

## Focus expands only its own groups (2026-12-30)
While Focus is open only the grid groups holding a stock it steps through are expanded; closing Focus restores your
own open / closed choices (`actionable.js::_syncFocusGroups`).

## A Buy watch lists the stock under its account (2026-12-30)
A fired, not yet reviewed Buy watch that names an account adds a buy line under that account, even if it holds none
(`actionable_layout.js` `watchBuys`). It stays out of the closed $0 section. Screen only, not the daily brief.

## Focus steps through the ✋ stocks (2026-12-30)
Both Focus modes include the ✋ (not a new buy) lines of New adds, in grid order.
2026-12-31: in the All mode this holds only when no account is ticked. With accounts ticked, All shows and counts only
their stocks (held, planned buy, or a new add with an amount for them). The Actionable mode is unchanged.

## Watch box: stop, note clash, held back (2026-12-30)
The box on the Done / Focus card leads with "STOP hit", "Against your Hold / Avoid note" and "Held back: <reason>"
when they apply (`web/done_glance.js::doneGlanceHtml`). Card only; the grid icons are unchanged. Display only.

## Row icons (2026-12-26)
- Actionable grid labels are icons with the words on hover (`web/row_icons.js`; approved sample `docs/icon_sample.html`).
- 👍 / 👎 and the PVV dots are replaced by one icon per reason: a reason for the call takes the call's action colour; one against it is red on a buy, green on a sell (HOLD: green / red as for / against buying; 2026-12-28) (`riReasons`; reason text -> icon map `_RI_REASON`). A new reason line needs a row there, else it shows as a note.
- Words stay: LOW CONF, "over max" on the card / popups, and what you did when it differed from the advice. The Done card and popups keep text (`_actionTagHtml(row, noOver, words)`).
- Help page: `web/icon_help.html` (`/static/icon_help.html`), linked from the Actionable help under "Other markers". A new or changed icon needs its row there.
- Display only: no call or amount changes.

## 2026-12-28 -- one list of reasons for the grid icons and the Watch box
`web/done_glance.js::reasonItems` (display only). Grid: one icon per item and side. Watch box: the same items as chips,
against first, then for, in the grid's colours. Approved item by item:
- Kept in both: near top of range; RSI (the RSI + 200-day + IV case is a hover note); 20/50/200-day (below any = against,
  above all three = for, flips on a sell); IV below HV; falling band; Technical Sell Some; sell notes; lower high / higher
  low 5+ days; price against the Trade / Trend lines (below either = against a buy, above both = for; a cross today is named); already bought this pullback; strong and still moving up; proven rules.
- Merged: IV spike (not after a sharp drop) + HV spike; all volume signs + PVV; list drop / cut + SSS weight fell; area,
  Bear sector, market volatility, yield curve.
- Removed: MACD (column arrows stay), IV high / low (until retested), weak source and weak sector record, unproven rules.
- Unchanged: earnings (own grid icon, box chip); 3-month high / low (grey, box only).
- Added the opposite directions the same day: near bottom of range, higher low on a buy / lower high on a sell, weak and
  still falling (mirror of strong), volume signs on sells too. Flipped on a sell like the rest.
- Open: retest "up on very heavy volume" and "IV high" against past data.
- `_signalReasons` still serves the other popup lists and scores; it was not changed.

## 2026-12-28 -- "Not on any Hedgeye list" mark
Beside the symbol (grid and Done / Focus card), display only. `he_listed` (`get_actionable`): on list in
`drv_source_standing` (any source but RR, any view) or in the newest `hist_rr` file; Top 5 / Macro Show are read from the
row's `source_actions`. Cash-like funds are not marked.

## 2026-12-28 -- icon pictures: fact vs colour
Lines, averages, volume and market have separate up / down pictures; the colour alone says for / against (it flips on a
sell). Proven-rule-against has its own shield with a cross. Right-click an icon for a link to its help row.

## 2026-12-28 -- sell notes drop the words "Information only"
Grid hover and Watch box show the note without those words.

## 2026-12-28 -- reason order
Grid and Watch box: against first, then for, each in `_GL_ORDER` (web/done_glance.js), most serious first.
Short sell notes in the box ("ETF drop 12/10, -3.2%"), the full sentence on hover (`_glNote`).

## 2026-12-28 -- HOLD hourglass removed
`_holdReasonHtml` shows only the "hold enough" / "hold the maximum" icons; other HOLD reasons are not marked.

## 2026-12-28 -- amount icon in the Held / Act$ column (before "Act", else before the holding)
One per row (`_amountIconHtml`): over max, else why the amount is zero, else HOLD hold-enough / maximum, else have-min / near-max.

## Not trading (2026-12-28)

A bought-out stock stays frozen at the deal price, which the chart rules read as a buy point. `etl/not_trading.py` marks a
stock or ETF when **TOS** shows no volume in the last 3 TOSL loads, or **Yahoo**'s newest daily bar is older than the
session of the fetch (`cache_yahoo_quote.last_trade_date`; today from noon ET, else the previous trading day).

The Actionable API then returns it as NOT TRADING with no buy or sell signal or size (`GET /api/actionable`, response
only; stored data, the daily brief email and the Builder are unchanged). The Dashboard's **Not trading** button
(`web/not_trading.js`, `GET /api/dashboard/not-trading`) lists them for removal from TOS. Nothing is removed automatically.

## 2026-12-29 -- Watch sections: Below Trend and outside-Hedgeye buys (user)

The toolbar's **Show** menu holds Sell / Buy / New / Hold and one box per section below (unticked by default); a ticked
section is added at the bottom of the grid.
Display only: no call changes, nothing is stored.

| Section | Listed when |
|---|---|
| Hedgeye - Below Trend | on a Hedgeye list, a list says buy, price between Trade and Trend, Technical would buy above the Trend line |
| Outside Hedgeye - Technical Buy | on no Hedgeye list, price at or above Trade and Trend, Technical says buy |
| Outside Hedgeye - Below Trend | on no Hedgeye list, price between Trade and Trend, Technical would buy above the Trend line |

- Owned or not. A stock that already shows a buy is not in a Below Trend section.
- Left out: futures, indexes and other macro items, rows with no asset class, Fixed Income, cash-like funds, and (when not
  held) MACRO Sell All / Sell To Min.
- Below Trend sorts closest to the Trend line first; Technical Buy sorts Buy More, Buy Some, Buy To Min.
- A Below Trend row shows today's Technical reading, the reading without the Trend line, and the distance to Trend.
- "Without the Trend line" = `etl/below_trend.py` runs `etl/technical_rules.classify` with the row marked above both lines;
  served as `no_trend_call` by `GET /api/actionable`. Placement: `web/actionable.js::_watchPlace`,
  `web/actionable_layout.js` (`watch`). Not the bell Watch column or the Watching panel.

## Buy amounts follow the Final Call alone (2026-12-30, user)

- A list Add and a list Increase are sized the same: Buy Min = minimum, Buy Some = middle, Buy More = maximum. An account that does not hold the stock still fills only to the minimum.
- "ALREADY ESTABLISHED" is no longer produced; a stock is set aside only when every account is at its maximum (AT CEILING).
- This replaces the older Add rules above (fill to the minimum; Buy More exception).

## Done tag says what you did (2026-12-31)
Grid: `✅12/31 BS $2K` (date purple, code in its Action colour; shares if no amount), plus `vs <code>` or `vs <$>` when
the advice differed. The Done / Focus card says the same: `Done 12/31 BS $2K`. `web/actionable_pops.js::_doneDidHtml`.

## Done comes off the suggested amount (2026-12-31)
A Done the positions file does not show yet (`plan_check.done_pending`) is taken off that account's buy / sell in
`GET /api/actionable` (`api/routers/dash.py::take_off_done`); nothing stored changes. $0 reads "at maximum" or "done today".
A saved Done amount counts as Done even without its history row (the tag then says Sold / Bought). The grid tag has no undo (use "Remove it" on the
card); the card / popup tag takes two clicks and removes both.
A Done counts as its SHARES at today's price, not the dollars typed (`done_pending`).
A Done sale also counts in "over max" (`over` / `over_held`), and Sell All shares include shares marked bought today.

## Green Done mark only under an account (2026-12-31)
Lines under no account (New adds, watch sections) get no green button, ✅ tag or dimming (`web/actionable.js::_buildRowEl`).
Under New adds an amount held in some account is bold teal (only that figure) (hover names the accounts).

## Source filter: Not on a list (2026-12-31)
The last Source choice shows stocks on no Hedgeye list today (same test as the crossed-list icon, `_onNoList`).
With the Hidden view on, or "Not on a list" picked, New adds leaves out the ✋ (not a new buy) stocks; a symbol search
still shows them (`o.noOthers` in `web/actionable_layout.js`).

## Call history row on the card (2026-12-31)
Under the call: each change of the stored Final Call, newest first, as many as fit; hover = price that day, ✅ = Done.
`GET /api/actionable/call-history` (`api/call_history.py`); display only. Older calls used the rules of their day.
