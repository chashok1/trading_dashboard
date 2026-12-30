# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

# Trading Dashboard — Claude Reference

Index file only. Detail lives in `docs/`. See Lookup index below.

> **Session start (token-efficient init):** This file auto-loads — that is the
> whole context backbone. Do NOT read other docs, scan the tree, or "review the
> project" up front. Read only this `CLAUDE.md`, then ask which screen/feature
> the user is working on and open just the one matching `docs/*_logic.md` from
> the Lookup index. Use `/clear` between unrelated tasks so a fresh session
> reloads only this lean index. (Rules 10–11 enforce this.)

---

## What it is

Local single-user web app + PostgreSQL that replaces `Tickers YYYY-MM-DD.xlsx`. 17 source feeds → derived tables → atomic + composite rules engine → action recommendations + outcome tracking.

---

## Stack

Python 3.11 / FastAPI + uvicorn (`127.0.0.1:8000`) / PostgreSQL 17 (`trading` db, `localhost:5432`) / SQLAlchemy 2 + psycopg v3 / pandas + openpyxl / vanilla JS + Chart.js (CDN)

---

## Top-level layout (settled — extend, don't rearrange)

```
trading-dashboard/
  bat/    all .bat files (setup, start, run_scheduler, backup_db, ...)
  config/settings.py
  api/    main.py, _helpers.py, models.py, routers/{health,dash,monitor,ref,rules,trace,pages}.py
  db/     baseline.sql (schema + migrations), seeds_*.sql, init_db.py
  etl/    LIVE ingest+derive (imported by entrypoints):
            scheduler.py, etl_load.py, load_raw.py, excel_io.py, casters.py,
            mappings.py, refresh_ref.py, cleanup.py, daily_health_check.py,
            tickers_initial_load.py, db.py, _logging.py, warnings.py, notify.py,
            derive.py, derive_v2.py, _derive_common.py, derive_cat_atomic_input.py,
            derive_outlook_action.py, derive_actionable.py, derive_realized.py,
            derive_dividend_income.py,
            derive_freshness.py, rule_groups.py, rebuild_rules.py,
            compute_outcomes.py, mark_sales.py, ma_codegen.py
          BUILD/CODEGEN one-offs (run manually via `python -m`, not in runtime path):
            execute_build.py, auto_enrich_registry.py, seed_ref_ma_columns.py,
            enrich_ref_ma_columns.py, generate_cat_ddl.py, generate_drv2_views.py,
            build_drv_cat_layers.py, gen_data_flow_doc.py,
            check_null_columns(_v2).py, check_hist_to_nulls.py
          UNUSED (no importer; safe to delete): position_rules.py
          hedgeye/  Hedgeye email ingest sub-package: source.py (Gmail IMAP) → classify.py → parsers.py → dispatch.py → emit.py. Feeds: hist_rta, hist_call, hist_call_top5, hist_etfchg, hist_rr, hist_sss_change, hist_msr, hist_hedgeye_stance, note_repo.
          working/  runtime ingest dir (source files + scheduler lock/logs — not code)
  web/    per-screen .html + .js, shared styles.css + _common.js
  docs/   design docs (+ docs/diagrams/*.svg, docs/audit/*.md)
```
> **New files never go in the root:** helper `.bat` → `bat/`, one-off scripts → `scripts/`, logs → `logs/` (ignored), data/exports → `data/` (ignored), notes → `docs/`. All `.bat`s, launchers included (`start`, `run_scheduler`, `setup`, `backup_db`), live in `bat/`; each does `cd /d "%~dp0.."` so it runs from the project root.
> Root-level loose scripts (`check_*`, `debug_*`, `fix_*`, `test_*`, `verify_*`,
> `_trash_2026-05-12/`, `docs_backup_2026-05-20/`, `*.log`) are throwaway/cruft, not part
> of the settled layout. See `docs/audit/unused_code_report.md`.

---

## Database — 4 table families

- `ref_*` — reference/lookup. Tunable tables refresh via `etl/refresh_ref.py`.
- `hist_*` — raw history, append-only (y, tl, td, tw, to, rr, call, call_top5, etf, etfchg, ii, iichg, sss, sss_change, ps, f, cs, cst, ft, rta, msr, hedgeye_stance, quote_daily, macro). PK `(snapshot_date, symbol[, sequence|account])`.
- `drv_*` — derived, idempotent (`DELETE WHERE as_of_date=D` → INSERT). Key tables:
  - **`drv_ma`** — **compatibility VIEW** (not a table as of 2026-05-31). JOINs the 5 component tables. Never INSERT into it.
  - `drv_symbols`, `drv_technicals`, `drv_fundamentals`, `drv_outlooks`, `drv_portfolio` — 5 component tables written by derive_all (replaced drv_ma).
  - `drv_dash`, `drv_stks`, `drv_dash_summary`, `drv_trig`, `drv_rule_outcome`, `drv_quote`, `drv_rr`, `drv_cat_atomic_input`, `drv_realized_gain`, `drv_cs_realized_gain`, `drv_dividend_income`.
  - `drv_actionable` — final recommendation per symbol. Columns: `consolidated_action`, `trig_action` (SA/STM/SS/BM vocab), `triggered_group_ids` JSONB, `source_actions` JSONB.
- `meta_*` — operational (etl_run, file_processed, cleanup_policy, derived_run, scheduler_log, hedgeye_msg [raw Hedgeye emails before parsing], warning, macro_fetch).

Also: `user_action_log`, `ref_settings`, `ext_links` (external provider URLs keyed by `panel_key` — e.g. `early_look`, `call`, `etf_pro`; served by `GET /api/ext-links`), `v_rule_performance` view.

---

## Snapshot-date mental model

**Derive date `D` is the ANCHOR = `MAX(export_date) FROM hist_td` (TOSD).** Only a
TOSD load advances `D`; every other load (intraday TOSL/Y, periodic feeds, positions)
re-derives the current anchor. `snapshot_date` is **informational** — derivation keys off
`export_date`. Daily-EOD sources (TOSL/TOSD/TOSW/Y) match `export_date = D` exactly, max
`sequence` per symbol (no per-symbol carry-forward; a symbol missing from D's TOSD export is
excluded everywhere via `drv_symbols`). Periodic feeds (RR/CALL/ETF/II/SSS/PS) and positions
(CS/F) keep carry-forward `<= D`. Full detail: `docs/derive_date_logic.md`.

```
load lands → D = get_anchor_date()   [MAX(export_date) in hist_td]
  → /api/dash?date=D → SELECT * FROM v_dash(D)
  ← drv_dash WHERE as_of_date=D
  ← drv_ma VIEW (drv_symbols + drv_technicals + drv_fundamentals + drv_outlooks + drv_portfolio)
    ← drv_symbols = symbols in hist_td WHERE export_date=D   (the universe; missing → excluded)
    ← daily-EOD tl/td/tw/y: export_date=D exact, max(sequence) per symbol
    ← periodic rr/call/etf/ii/sss/ps + positions cs/f: latest snapshot ≤ D
    ← drv_quote: latest price (intraday OK on the anchor date), tagged as_of_date=D
  ← hist_* loaded from Excel (ON CONFLICT DO NOTHING)
```

Re-running derive for date D is idempotent. No date is ever silently overwritten.

---

## ETL & rules pipeline

- **Loader**: `etl/scheduler.py` watches 17 source dirs (`ref_load_files`). File events → `etl_load.py::load_one_file` → `mappings.py::HIST_MAPS` or `load_raw.py::CUSTOM_HANDLERS`. Batches 1000 rows; `meta_etl_run` updated live.
- **Derive cascade**: `derive_all(session, D)` order: drv_quote/drv_rr → drv_symbols → drv_technicals/drv_fundamentals/drv_outlooks/drv_portfolio → drv_cat_atomic_input → drv_dash → drv_stks → drv_outlook_action → drv_actionable → drv_trig. All idempotent. `derive_v2.py` overrides v1 for derive_tw/etf/ii/ps/sss.
- **Actionable**: `derive_outlook_action.py` → per-source actions; `derive_actionable.py` consolidates + rule-group fires → `drv_actionable`. See `docs/actionable_logic.md`.
- **Derive trigger**: every load re-derives its date + any later dates it invalidated. Skip with `--no-derive`.

---

## Rules engine

Three tiers: atomic rules (`ref_trig_atomic_rule`) → composite rules (`ref_trig_composite_mapping`) → rule groups (`ref_trig_rule_group` + `ref_trig_group_member`). Fired groups feed into `drv_actionable` as synthetic action candidates. Rebuild after edits: `python -m etl.rebuild_rules`. Full logic: `docs/rules_logic.md`, `docs/rule_groups_logic.md`.

---

## Conventions (enforced)

1. **Never delete/overwrite raw hist_*.** `ON CONFLICT DO NOTHING` on all loads. Only `etl/cleanup.py` deletes (via `meta_cleanup_policy`).
2. **Derives are idempotent.** `DELETE WHERE as_of_date=D` then INSERT.
3. **Secrets in `.env` only.** `PG_PASSWORD`. `.env` is gitignored.
4. **Case-insensitive file/sheet matching** everywhere. Use `get_sheet_case_insensitive()` in `load_raw.py`.
5. **Schema changes in `db/baseline.sql`** (consolidated migrations). New seeds → `db/seeds_*.sql`.
6. **DB access via SQLAlchemy + psycopg v3 only.** No other drivers.
7. **SQL command length ≤ 965 bytes.**
8. **Top-level layout is settled** — extend, don't rearrange.
9. **Plan first → one-line description → wait for approval.** Excludes typo fixes and approved renames. Hard rule.
10. **`CLAUDE.md` is an index, not a detail doc.** Detail lives in `docs/<topic>_logic.md`. If tempted to write more than one line of detail here, stop — create or update the relevant `docs/` file and add one Lookup row instead.
11. **Read `docs/` files only when needed.** On session start, read only `CLAUDE.md`. Then ask the user which screen(s) or feature(s) they plan to work on. Read only the relevant `docs/` files based on that answer. Do NOT pre-emptively read all detail docs.
12. **Responses**: short Summary (only what user must act on) → Details → Notes (only if actionable) → Questions (only if real). No padding. Hard rule.
13. **Commit all code changes to git** with clear messages.
14. **Push back on wasteful requests.** State concern + better option under `### Worth reconsidering`. Use sparingly. Hard rule.
15. **tos_symbol in all drv_*.** Never use raw `symbol` in derive functions. `symbol` column exists in `hist_*` only. See `docs/tos_symbol_normalization.md`.
16. **tos_symbol fallback files** — `detailed_tos_groups.md` and `strategy_and_fallback_details.md` live in `docs/`.
17. **Cowork defaults to hand-off, not editing.** By default in Cowork (desktop) sessions Claude is the orchestrator/architect: it investigates, plans, and authors task specs rather than editing code. Implementation normally goes to the VS Code **developer agent** via `agent-tasks/TASK_<n>.md`, with `AGENT_WORK.md` as the developer's master pointer (the file `/dev-cycle` reads) and `AGENT_TASK.md` as the tester's verification pointer; the developer logs `DEV_HANDOFF.md` (ends `ALL_DONE`) and hands verification to the **tester agent**, which writes `AGENT_RESULT_<n>.md` (ends `DONE`/`FAILED`). **Exception: if the user explicitly asks Claude to write or fix code, do it directly.** DB queries always go to the developer regardless — Cowork has no DB access (sandbox can't reach local Postgres). No agent commits/pushes — user commits from Windows (overrides #13 in this flow). Full workflow + file conventions: `docs/agent_handoff_workflow.md`.
18. **Test-debt policy.** Task-acceptance tests go in `tests/acceptance/` marked `@pytest.mark.acceptance`, excluded from the default run (`pytest.ini` `addopts = -m "not acceptance"`) and deletable after the task's commit. Anything kept in `tests/` asserts behavior or schema only — never palette hexes, inline styles, file tails, handoff content, or point-in-time DB values. See `docs/audit/test_debt_review.md` §2.

---

## Cheat sheet

```cmd
bat\setup.bat                                  :: one-time
python -m etl.tickers_initial_load             :: bootstrap full workbook
python -m etl.etl_load "PATH\TO\FILE.xlsx"     :: manual single file
python -m etl.scheduler                        :: continuous folder watcher (loads + derives)
python -m etl.refresh_ref [--table NAME]       :: refresh tunable ref tables
python -m etl.rebuild_rules                    :: recompile rules after trig workbook edits
python -m etl.cleanup [--dry-run]              :: retention sweep
python -m db.init_db [--reset-audit]           :: idempotent DDL apply
bat\start.bat                                  :: launch app (opens browser after 5 s)
bat\run_scheduler.bat                          :: keep-alive scheduler loop (auto-restarts on crash, 2 s delay)
uvicorn api.main:app --host 127.0.0.1 --port 8000 --reload --reload-dir api
pytest tests/                                  :: all tests (DB tests auto-skip if Postgres absent)
pytest tests/test_FILE.py -k test_name        :: single test; pure-Python tests never need DB
```

---

## Adding a new source-file type

1. Add row to `LoadFiles.xlsx` (`source_dir | file_type | tab | weekday | time`).
2. `python -m etl.tickers_initial_load`.
3. Generic mapping → `mappings.py::HIST_MAPS['XYZ']`. Custom → `load_raw.py` + `CUSTOM_HANDLERS`.
4. Add `hist_xyz` to `baseline.sql`. If derived: add `_derive_xyz_impl` + `derive_xyz = _wrap(...)` in `derive.py`, wire into `derive_all()`.
5. `python -m db.init_db`.

---

## File-truncation warning

Large edits can land **truncated** on disk even when the tool reports success. Always verify after any non-trivial edit:

```bash
python3 -c "import ast; ast.parse(open('PATH').read())" || echo TRUNCATED   # Python
node --check PATH || echo TRUNCATED                                          # JS
tail -10 PATH                                                                # always
```

If truncated, **don't re-Edit** — append the missing tail via bash heredoc. Smaller edits truncate less.

---

## Gotchas

- **Always `--reload-dir api`** with uvicorn — without it, `etl/working/` heartbeat writes trigger constant reloads on Windows.
- **`init_db` swallows DO blocks** — for DO-block migrations, also provide a `migrate_X.py`. Template: `scripts/migrate_ref_load_files_pk.py`.
- **git lock files on Windows mount** — `.git/index.lock` / `.git/HEAD.lock` can stick after agent-based commits. Delete from Windows Explorer before next git op.
- **Mount staleness (agent sessions) — KNOWN FALSE ALARM, do NOT investigate** — when Claude edits an existing file, the Linux sandbox mirror often freezes on a *stale/truncated* copy of that file for the rest of the session. `wc`/`cat`/`tail`/`dd`/`git diff`/`python ast.parse` run **in the sandbox** will then show the file cut off mid-line. This is cosmetic: the real Windows file is complete and correct (newly-created files mirror fine; only in-session-edited files go stale). **Response:** trust the editor's own Read as ground truth, do NOT chase it or "repair" the file, and do NOT `git commit` from the sandbox (it would stage the truncated mirror) — commit from Windows, or verify there with `python -c "import ast; ast.parse(open(r'PATH').read())"`. (Plain lag where `cat`/`tail -c N` helps is the milder, separate case.)
- **Composite PKs in /ref UI** — `web/ref.js` renders PK columns read-only. Prefer single-col PK + UNIQUE.

---

## Common errors

- `relation "drv_*" does not exist` → `python -m db.init_db`
- `password authentication failed` → fix `PG_PASSWORD` in `.env`
- `0 read 0 inserted 0 skipped` → header mismatch → fix `etl/mappings.py`
- Workbook edits to tunable refs not propagating → `python -m etl.refresh_ref`
- `derive_trig: no atomic rules loaded` → `ref_trig_atomic_rule` empty; reload workbook Trig tab
- Re-run reprocesses already-loaded files → only after `init_db --reset-audit`
- Scheduler "watched dir missing" → create dir or update `LoadFiles.xlsx`

---

## Lookup index

| Need | Look in |
|---|---|
| TL tab column map | `etl/mappings.py::HIST_MAPS['TL']` |
| drv_ma component table derive functions | `etl/derive.py::_derive_symbols/technicals/fundamentals/outlooks/portfolio_impl` |
| Vlm projection formula (empirical intraday curve, not flat-linear) | `etl/derive.py::_derive_technicals_impl`; curve table `ref_vlm_intraday_curve`, auto-refreshed nightly by `etl/scheduler.py`'s nightly job (or manually: `python -m etl.derive_vlm_intraday_curve`) |
| Outlook → weight mapping | `ref_param` where `sheet='outlook'` |
| Atomic rules feeding a composite | `ref_trig_composite_mapping WHERE composite_rule_code=...` |
| Why a load skipped a row | `meta_etl_run.rows_skipped` |
| Why a derive looks wrong | `meta_derived_run` then `drv_ma` VIEW for that symbol/date |
| Last successful file load | `meta_file_processed.processed_at` |
| FastAPI endpoints | `api/routers/*.py` |
| Section classifier | `etl/derive.py::_classify_section` (JS classifySymbolSection no longer exists) |
| Cash detection rules | `db/baseline.sql` `is_cash()` DB function (TASK_54); `api/routers/dash.py` for query usage |
| Actionable / outlook-action logic | `docs/actionable_logic.md` |
| Live advice (night plan `hist_advice_plan` + saved live checks `hist_advice_live`; LIVE column, "Today's actions" panel with Do today / Consider / Buy ideas, Act (N) chip; Trade button replaced by Buy ideas; additive, never changes the Final Call) | `docs/live_advice_logic.md`; `etl/derive_live_advice.py` (plan step in `derive_all`, `run_live_check_safe` hooked in `etl/yahoo_fetch.py` + `etl/etl_load.py` TOSL); `GET /api/actionable/live` (`api/routers/dash.py`); `web/actionable.js` (`_liveCellHtml`, `_renderTodayPanel`) |
| Held stock dropped from a list: remembered HOLD, Technical's sell, real-time / Signal Strength sell notes | `docs/actionable_logic.md` (2026-11-30 section); `etl/sell_hold.py` |
| Position bars on the Done popup / Focus card (stock Min / Max / planned, sector, asset class; display only) | `docs/actionable_logic.md` (Position bars); `web/position_bars.js` |
| Actionable daily trading playbook + design-validation status (A1–A6) | `docs/actionable_playbook.md` |
| "Why this action" card at the top of the Action popup (Sources / Technical stages incl. why no signal / Position / Rules, one result sentence, "what would change it") | `docs/actionable_logic.md` (2026-10-20 section); `etl/why_card.py`, `etl/technical_why.py::technical_trail` → `drv_actionable.why_card`, `drv_tn_td_bb_rr.tech_trail`; `web/actionable_pops.js::_actpopWhyCardHtml` |
| Bounce exception to the below-Trade sell (always on) + falling Bollinger band = warning only for buys too | `docs/actionable_logic.md` (2026-10-21 section); `etl/derive.py` Pass 1b/Pass 2; `drv_tn_td_bb_rr.bounce_exempt`; card wording `etl/technical_why.py::_bounce_note` |
| Show menu on the grid: Below Trend and outside-Hedgeye buy sections at the bottom (display only) | `docs/actionable_logic.md` (2026-12-29 Watch sections); `etl/below_trend.py`; `web/actionable.js::_watchPlace` |
| Stock rank 0-3 on the Focus / Done card and Action popup, only above the Trade line (display only) | `docs/stock_rank_logic.md`; `web/actionable.js::_rankChipHtml` |
| "Watch" box under the call on the Done popup / Focus card (display only) | `docs/actionable_logic.md` (2026-12-24); `web/done_glance.js` |
| Signs line in the Action popup (higher low / lower high of the risk range, Trade / Trend line crosses, Bullish / Bearish / Mixed, warning when against the outlook; display only) | `docs/actionable_logic.md` (Signs line); `etl/range_signs.py`; `web/actionable_pops.js::_actpopSignsHtml` |
| Actionable row icons (words -> icons with hover text; one icon per reason, green supporting / red opposing; help page) | `docs/actionable_logic.md` (Row icons); `web/row_icons.js`; `web/icon_help.html` |
| Actionable account columns (Held $ / Max $ / Bucket $ / Planned $ once an account is picked) | `docs/actionable_logic.md` (2026-11-20 section); `GET /api/builder/acct-room` (`api/routers/builder.py`) -> `etl/plan_store.py::acct_room_page`; `web/actionable.js::_fetchAcctRoom/_acctCellHtml` |
| Position sizing min/max/unit by asset class (Stocks 2/4/1, low-beta stocks (beta <= 0.8) 2/6/2, Call/RR-only stocks 1/3/1, ETFs 2/6/2; replaces source-list rows) | `docs/actionable_logic.md` (2026-11-19 section); `etl/size_class.py`; `ref_asset_allocation` via `scripts/migrate_asset_alloc_by_class.py` |
| Actionable grid order (sells and buys by account, new adds then other unowned stocks, holds; Sell / Buy / New / Hold boxes) | `docs/actionable_logic.md` (2026-11-29 section); `web/actionable_layout.js` |
| Daily brief email (11 PM full + 8:30 AM ET short copy; replaced the Trade Mode email) | `docs/daily_brief_logic.md`; `etl/daily_brief.py` |
| Actionable screen 3 action columns | `docs/actionable_logic.md` (consolidated_action, TrTnBBRskRng, Trig) |
| Long-term conviction note (LT column, 🔭 Hold / 🚫 Avoid / Pipeline), annotation only, never changes consolidated_action/trig_action: `docs/long_term_note_logic.md` | `ref_conviction_hold` (`direction` IN HOLD/AVOID/PIPELINE) → `drv_actionable.conviction_hold/conviction_note/conviction_direction` (`etl/derive_actionable.py`); `GET/POST/PATCH/DELETE /api/actionable/conviction-holds` (`api/routers/dash.py`); grid badge + quick-add popover + drilldown modal form in `web/actionable.js`/`web/actionable.html` |
| Watch/notify (🔔 column) — same-day price/level alert, live-joined (NOT baked into drv_actionable, unlike LT above); triggers on a % move or a genuine crossing of LRR/TRR/Trade line/Trend line/a $ target vs. its baseline-at-creation reading, or a plain no-condition reminder, or the stock's Final Call TURNING Buy/Sell (`trigger_call` + `call_armed`; logic `etl/derive_watch.py::call_state`; with other triggers both must hold) | `docs/watch_logic.md`; `ref_watch` (LIVE column / Act chip / popups + instant email: `docs/actionable_logic.md` Watch alerts, `web/watch_alerts.js`) → live `LEFT JOIN LATERAL` in `get_actionable` (`api/routers/dash.py`); `GET/POST/PATCH/DELETE /api/actionable/watch`; background check + once-daily combined pre-close email digest in `etl/derive_watch.py`, called from `etl/scheduler.py`'s `maybe_check_watches`/`maybe_send_watch_digest` (`ref_settings.watch_digest_hour`, default 15); grid badge + quick-add popover + toolbar "Watching" panel in `web/actionable.js`/`web/actionable.html` |
| IV / HV spike state (user's TOS A_IV_Spikes/A_HV_Spike studies; IV-cell chip STRESS/SPIKE/NORM, stress = IV spike while price falls, factor-scorecard test; informational, never changes the Final Call) | `docs/vol_spike_logic.md`; `etl/vol_spike.py` -> `drv_vol_spike` (derive_all step after drv_pvv); `web/actionable.js::_volSpikeChipHtml`; popup panels `GET /api/actionable/studies` + `web/chart_modal.js::mountActpopStudies` |
| PVV column (Price/Volume/Volatility multi-bucket signal + decision, informational v1) | `docs/pvv_logic.md`; `etl/derive_pvv.py`; `drv_pvv` |
| Hourly intraday Yahoo price-only refresh (market hours 9:30-4 ET, cache-only, no hist_y row, skips if EOD Yahoo job running/done; also gates PVV recompute — see `docs/pvv_logic.md`) | `etl/yahoo_fetch.py::fetch_hourly_quotes`; `etl/scheduler.py::maybe_run_hourly_quote_refresh` |
| "Missing from TOS" one-click list (every symbol Bullish on a Hedgeye list -- SSS/PS on the list, CALL/ETF/RR outlook Bullish, II Long -- but absent from the newest TOSD/TOSL/TOSW export; Copy + CSV; US-tickers-only switch) | `GET /api/dashboard/missing-from-tos` (`api/routers/health.py`, reads `drv_source_standing`); button `#missingTosBtn` in the Hedgeye signals header + `web/missing_tos.js` |
| Symbol export-frequency tier (user_pinned / held / active_90d / hedgeye_90d / dashboard_dependency / special_format / dormant → tier 1=daily, 2=weekly; universe = `ref_my_stocks` active list ∪ held ∪ dashboard-dependency ∪ user-pinned, not raw `drv_symbols`) | `etl/derive_symbol_tier.py`; `drv_symbol_tier` |
| Daily TOS watchlist file generation (WL1-13=tier1/daily, WL14+=tier2/weekly, stable symbol→WL persisted in `ref_watchlist_assignment`, writes WL\*.csv + additions.csv + overflow.csv) — the TOS import scripts that used these files were removed from the repo (2026-11-08 cleanup); the generated files are now only written to the output dir | `etl/generate_watchlist_files.py`; event-driven — fires from `etl/etl_load.py::load_one_file()` right after a TOSD/TOSL/TOSW load derives successfully (`daily` mode only — `weekly` mode not yet scheduled, run manually: `python -m etl.generate_watchlist_files --mode weekly`); output dir = `settings.watchlist_files_dir` |
| Per-account TOS + Yahoo watchlist files (held positions only, one `<short_name>.csv` per active `ref_accounts` row, grouped by `short_name` so a broker-renamed account label still consolidates to one file) | `etl/generate_account_watchlist_files.py`; same trigger as the row above (`etl_load.py`, right after it); output dirs = `settings.account_tos_watch_lists_dir` / `settings.account_y_watch_lists_dir` |
| Per-source TOS + Yahoo watchlist files (PS/ETF/II/RR/CALL/SSS — Bullish-only via `drv_outlooks` for RR/CALL/ETF/II, all-ranked via raw `hist_ps`/`hist_sss` latest snapshot for PS/SSS; Yahoo file translates macro/FX/futures `tos_symbol`s via `ref_rrt.y_ticker`) | `etl/generate_source_watchlist_files.py`; same trigger as the two rows above (`etl_load.py`, right after them); output dirs = `settings.source_tos_watch_lists_dir` / `settings.source_y_watch_lists_dir` |
| trig_action computation (BuySell vocab) | `etl/derive_actionable.py::_derive_actionable_impl` (buysell_scores block) |
| Atomic-input column derivation (JF..NP + QE..QT) | `docs/drv_cat_atomic_input_logic.md` |
| Dashboard single-cell scalars (Dash!$X$Y) | `ref_param sheet='dash'`; `etl/derive_cat_atomic_input.py::get_dash_scalar` |
| TOS composite-field decoding (a_bb_streak, a_bb_high_low, a_volume_spike) | `etl/derive_cat_atomic_input.py::compute_intermediates` |
| Rule Flow formula source — MA tab formulas | Read directly from `Tickers YYYY-MM-DD.xlsx` MA sheet; comments in code may be stale. Use `openpyxl data_only=False` on row 2 to get formula strings. ArrayFormula objects have `.text` attribute. |
| Rule Flow Data Flow panel | `GET /api/rule-flow/{sym}/intermediates` → `etl/derive_cat_atomic_input.py::get_symbol_intermediates`. Chain map + labels in `web/rule_flow.js::_CHAIN/_KEY_LABEL`. |
| Rule Flow crossover formulas — Trade(JM) vs Trend(JP) | Trade: `IFS(D>AF AND AF>MIN(EF,J),1, MAX(EF,I)>AF AND AF>D,-1, 0)` — no BZ. Trend: same but `MIN(BZ,EF,J)` / `MAX(BZ,EF,I)` — includes BZ. DMA crossovers: BZ only. |
| Current Price SD Rule (NK) input scale | Python uses `net_chng/AC`; Excel uses `pct_change(%)×D/AC` (100× larger). Thresholds in `ref_trig_atomic_rule` calibrated at Python scale — do not change formula without also updating thresholds. |
| Dashboard / snapshot-date logic | `docs/dashboard_logic.md` |
| Auto page refresh with 5 s countdown (Dashboard + Actionable, after Yahoo / file load / re-derive; waits for running derive and open windows) | `docs/dashboard_logic.md` (Auto page refresh); `web/auto_reload.js`; `GET /api/data-status` |
| Deposits / withdrawals never count as P/L (Today's change, MTD, YTD, total gain; transaction files + `ref_account_cashflow`) | `docs/cashflow_logic.md`; `etl/cashflows.py` |
| Lifetime P/L per stock (Portfolio tab: realized + unrealized + dividends, charts, same filters as Realized) | `docs/lifetime_pl_logic.md`; `GET /api/portfolio/lifetime` (`api/routers/dash.py`); `web/portfolio_lifetime.js` |
| Ex-dividend warning (`Ex-div` pill on held / watched rows, display only) | `docs/ex_dividend_logic.md`; `etl/ex_dividend.py`; `hist_ex_dividend` |
| Dividend income (gross — cash-received + reinvested/DRIP legs) | `docs/dividend_income_logic.md`; `etl/derive_dividend_income.py` → `drv_dividend_income`; `GET /api/portfolio/dividends`; Portfolio screen "Dividends" tab (`web/portfolio.js`) |
| Realized gain (FIFO) vs legacy avg-cost realized gain | `etl/derive_realized.py` → `drv_realized_gain` (FIFO, both brokers, feeds `GET /api/portfolio/realized`) vs `etl/derive.py::_derive_cs_realized_gain_impl` → `drv_cs_realized_gain` (legacy per-day avg-cost snapshot-diff, Schwab only, feeds the same-day "Today's Gain" KPI before the transaction file lands) |
| Macro Week Strip (Regime-band chip line: Quad M/Q/G, DXY, 10Y, VIX, MOVE, next event, "Your book vs your signals" verdict checklist; display only) | `docs/dashboard_cockpit_design.md` addendum (TASK_148); `GET /api/cockpit/macro-week` (`api/routers/cockpit.py`); `web/macro_week.js` |
| Dashboard cockpit design (six-band `/` landing screen, supersedes the Attention panel) | `docs/dashboard_cockpit_design.md` |
| "How careful" calculation (no box on screen since 2026-12-25; market windows: expiry / weak week / Santa / major event days, notes, daily record, locked morning record `hist_window_morning`, event-date paste) | `docs/market_window_logic.md`; `etl/market_window.py`, `etl/window_morning.py` |
| Analyst dropdown (Builder + Actionable: who covers a stock — Signal Strength list, then The Call's SECTOR SUMMARY headers, then last known, then an industry-peer estimate) | `docs/analyst_lookup_logic.md`; `etl/analyst_lookup.py`; `hist_call_coverage`; `etl/hedgeye/parsers.py::_call_coverage_rows` |
| Groups turning panel (Dashboard: industries Hedgeye is moving up / down, 4 or 8 weeks; display only) | `docs/group_turns_logic.md`; `etl/group_turns.py`; `GET /api/cockpit/group-turns`; `web/group_turns.js` |
| Dashboard Calendar panel (below the Themes grid: 2 weeks / month, economic releases, expirations, holidays, earnings, month-end window; display only) | `docs/dashboard_logic.md` (Calendar panel); `GET /api/cockpit/calendar` (`api/routers/cockpit.py`); `web/calendar_panel.js` |
| Market Read (theme map, source breadth, SSS sector rows+books, theme grid on `/`, Risk Dial positioning gauges, validation scorecards) | `docs/market_state_factor_sss_design.md`; `etl/derive_market_read.py`, `etl/derive_sss_breadth.py` → `drv_source_breadth`/`drv_theme_stance`/`drv_sss_breadth`; `GET /api/market-read`, `GET /api/market-read/sectors` (`api/routers/cockpit.py`); `web/market_read.js` (`#quadRotationPanel`, retired the Quad Rotation tiles); validation report `docs/audit/market_read_validation_2026-09.md` |
| Good signs / Positives panel under the Risk Dial (display only, no points yet) | `docs/positives_logic.md`; `get_positives` in `api/routers/cockpit.py`; `web/positives.js` |
| Risk Dial (gauges, points, when each counts, hold rules; 2026-12-24 review) | `docs/risk_dial_logic.md`; `etl/derive_risk_dial.py`; `ref_risk_gauge`; `GET /api/cockpit/risk-dial` |
| Market stats — realized vol (Yang–Zhang), VRP, breadth, participation | `etl/derive_market_stat.py` → `drv_market_stat` |
| Category performance (factor scorecard: sector/asset_class/style TWR vs benchmark vs quad stance) | `etl/derive_category_perf.py` → `drv_category_perf`; `GET /api/cockpit/factor-scorecard` |
| Market events ("what changed": range breaks, trend flips, z-scores, patterns, calendar/surprise) | `etl/derive_market_event.py` → `drv_market_event`; `GET /api/cockpit/events` |
| ToS market internals feed ($ADVN/$DECN/$UVOL/$DVOL/$TRIN) | `hist_internals`; `HIST_MAPS['INT']`; feeds `drv_market_stat.vol_breadth`/`trin` |
| Position-file date policy (CS/F downloaded pre-open/weekend → previous market day; newer file replaces latest day's rows; file-date mismatch warning on status bar) | `docs/derive_date_logic.md` § Position file dating; `etl/market_date.py`; hooks in `etl/load_raw.py` |
| Market holidays + 1 PM early closes (one calendar; what skips them) | `docs/derive_date_logic.md` § Market calendar; `etl/market_date.py`; `ref_holiday`, `ref_early_close` |
| Derive date / anchor logic (export_date, TOSD, per-source rules) | `docs/derive_date_logic.md`; `etl/derive.py::get_anchor_date` / `ANCHOR_LOCKED_SOURCES` |
| Default screen date = anchor (capped dates list) | `db/baseline.sql` `v_available_dates`; `api/_helpers.py::_resolve_date`; `/api/actionable/dates` |
| "Data behind market close" warning + date highlight | `/api/anchor-status`; `api/_helpers.py::expected_market_close_date`; `web/warning_badge.js` (`.date-stale`) |
| File Monitor logic | `docs/file_monitor_logic.md` |
| On-screen reminders (bar under the top bar + bell; periods, snooze, self-clearing from a table) | `docs/reminders_logic.md`; `etl/reminders.py`; `api/routers/reminders.py`; `web/reminders.js` |
| Background jobs, Jobs screen `/jobs`, Dashboard jobs panel (add new jobs to the catalogue) | `docs/jobs_logic.md`; `etl/jobs_catalog.py`, `etl/job_log.py`, `api/routers/jobs.py`, `web/jobs.*` |
| Unified ingest log (file + email) | `v_ingest_log` (db/baseline.sql); API `/api/ingest-log` |
| Feed catalog (one feed, file + email recognizers) | `v_feed_catalog` + `feed_code` on ref_load_files/ref_hedgeye_email_type (db/baseline.sql; seed db/seeds_feed_code.sql) |
| Hedgeye action panel (Top-5/alerts/RR flips/stance/ETF/SSS/positions/Early Look/MSR) on Actionable | `api/routers/hedgeye.py` (`/api/actionable/hedgeye`); `web/hedgeye_panel.js`. Panel sits above `.act-toolbar` in actionable.html. `effective_date = MAX(anchor, latest across hist_rta/hist_call_top5/hist_etfchg)` so intraday feeds surface immediately. |
| GOANY source (Hedgeye 10 ETF Go-Anywhere Portfolio — emailed → `GOANY` xlsx file lane (`load_raw.py::load_goany`), PS-style open-list membership: new → ADD, dropped → REMOVE) | `etl/hedgeye/parsers.py::parse_go_anywhere` → `hist_goany`; `etl/derive_source_standing.py::_build_goany`; `etl/derive_outlook_action.py` (`sc == "GOANY"` branch, `_action_membership`); `docs/hedgeye_feeds_design.md` row 6b |
| Symbol page `/symbol-hedgeye`: all text about one stock (whole emails in `hist_email_body`, backfill from Gmail) | `docs/symbol_text_logic.md`; `api/symbol_text.py`; `etl/hedgeye/backfill_bodies.py` |
| Hedgeye email pipeline | `etl/hedgeye/`: `source.py` (Gmail IMAP) → `classify.py` (email type) → `parsers.py` (extract rows) → `dispatch.py` (write feed file + ledger) → `emit.py` (push to DB). Config in `.env` + `etl/hedgeye/config.py`. Design: `docs/hedgeye_feeds_design.md`, `docs/hedgeye_loading_dataflow.md`. |
| External provider links per panel section | `ext_links` table (`panel_key`, `label`, `url`). `GET /api/ext-links` returns all; `PUT /api/ext-links/{panel_key}` updates. Panel headers show ↗ link when url is set. |
| Rules engine logic | `docs/rules_logic.md` |
| Rule groups logic | `docs/rule_groups_logic.md` |
| Rule engine redesign (gate/WATCH, BASE rules, param sets, ML) | `docs/rule_engine_redesign.md` |
| Gate/WATCH firing rule | `etl/derive.py::_derive_stks_impl` (gate/watch partition) |
| Composite member→base map (from Excel) | `docs/composite_member_map.csv` |
| Param-set overlay | `etl/param_sets.py` → consumed by `etl/derive_cat_atomic_input.py::load_trig_rules` |
| ML threshold tuning | `etl/ml_tune_thresholds.py` |
| Param-set management screen | `web/param_sets.*` → `/param-sets`; API `api/routers/rules.py` (`/api/rules/param-sets*`) |
| Composite editor (clone, threshold pre-fill, BASE picker) | `web/composite_edit.*`; API `/api/rules/composite/{id}/clone`, `/api/rules/base-composites` |
| Group-of-groups nesting | `web/groups.html` (`memberOptionsHTML`/`memberTypeFor`) |
| Cross-asset rules (multi-symbol RR-position conditions the atomic engine can't express, e.g. "Bonds/USD at TRR, Gold at LRR → buy Gold") | `docs/cross_asset_rules_logic.md`; `ref_cross_asset_rule(_leg)`; `etl/derive_cross_asset_rules.py` → `drv_cross_asset_signal`; folded into `derive_actionable.py` like a fired rule group; dashboard panel `web/cross_asset_panel.js` → `/api/cockpit/cross-asset-signals` |
| Area driver rules (per-area verdict Headwind/Tailwind/Turning/Stretched/Unclear from driver legs, dashboard tiles + rail pills, Actionable Action-icon warning + "In headwind area" chip; advisory only) | `docs/area_driver_rules_logic.md`; `etl/derive_cross_asset_rules.py` (advisory rules) → `etl/derive_area_verdicts.py` → `drv_area_verdict`/`drv_driver_exposure`; `GET /api/cockpit/area-verdicts`; `web/area_verdicts.js`; seeds `db/seeds_area_driver.sql` |
| Rule Flow screen logic (live trace, data flow panel, trig_action calc) | `docs/rule_flow_logic.md` |
| Performance / feedback-loop logic | `docs/performance_logic.md` |
| Rule tuning, profiles (param sets), outcomes & scorecard — USE & FIX guide | `docs/rule_tuning_and_outcomes.md` |
| Firing-based outcomes ETL (validate rules vs forward returns) | `etl/compute_firing_outcomes.py` (+ `etl/backfill_derives.py`) → `drv_rule_outcome` |
| Direction-adjusted rule scorecard (which rules predict the right move) | `v_rule_scorecard` (db/baseline.sql); `SELECT * FROM v_rule_scorecard ORDER BY edge_20d DESC` |
| Factor-driver scorecard (does RSI/MACDH/RVOL+direction/IV%/macro tag/source/sector/style actually predict forward return) | `etl/compute_factor_outcomes.py` → `drv_factor_snapshot` → `v_factor_scorecard`; `/api/rules/factor-scorecard`; UI: `/rule-performance` "Factor scorecard" card; grid tags on Actionable RSI/IV cells (`web/actionable.js::_factorEdgeTag`) |
| Rule-edge in the UI (badges + Actionable "Rules (edge)" column) | `web/actionable.js` (`firesCellHtml`, `ruleEdgeBadge`), `web/rule_flow.js` (`compEdgeBadge`) ← `/api/rules/scorecard` |
| Personal action track record ("Your actions" panel) | `v_user_action_performance` (db/baseline.sql) → `/api/rules/my-actions` → `web/rule_performance.*` |
| Performance screen (scorecard + Your actions panels) | `web/rule_performance.*`; endpoints `/api/rules/scorecard`, `/api/rules/my-actions`, `/api/rules/performance` |
| Symbol normalization (tos_symbol) | `docs/tos_symbol_normalization.md` |
| tos_symbol population — 4 groups (detail) | `docs/detailed_tos_groups.md` |
| tos_symbol fallback/strategy (Groups 2–4) | `docs/strategy_and_fallback_details.md` |
| Screen overview, data-flow, column lineage | `docs/Screen_and_DataFlow_Reference.md` |
| Flow diagrams (pipeline, derive cascade, rules) | `docs/diagrams/*.svg`, `docs/audit/architecture_flow.md` |
| Unused DB tables/columns audit | `docs/audit/unused_db_report.md` |
| Unused/cruft code files audit | `docs/audit/unused_code_report.md` |
| Macro feed (FRED) — econ data + EOD index levels | `docs/macro_feed_logic.md`; `etl/fetch_macro.py`; `ref_macro_series`/`hist_macro`/`v_macro_latest`; `/api/macro` |
| Actionable Econ panel (FRED macro tiles) | `web/market_bar.js` (`#econPanel`, `[data-econ-toggle]` button); reads `/api/macro`; `/cockpit` 301-redirects to `/actionable` (macro_band.js/cockpit.html deleted, TASK_109) |
| Market panel consolidation (mini-tape + enriched side rail; tape bars 2/3 retired) | `docs/market_panel_consolidation_design.md`; mini-tape `#rrTape1` = `web/market_bar.js` (`BAR_MINI` curated list: SPX/VIX/DXY/GC/WTI/10Y/HY/BTC, reads `/api/marketbar`+`/api/rr-bar`); full breadth (candle+Td/Tn+range bar+%chg chip per member, Credit section, breadth counts) = `web/macro_areas.js` `railAreaRow()`/`renderRail()` on `/actionable`, reads `/api/macro-areas` (TASK_115/116) |
| Macro Rail 'Vol' radio (options vol on every rail row: Prem / vs / Wk / M / Rk; symbol hover lists IV, HV, premium, its normal, band, IV rank; replaced the IV vs RV panel; SPY's numbers show on the SPX row) | `web/macro_areas.js` (`_volMap`, `_volCells`, `_volTip`, `_VOL_COLS`) ← `GET /api/cockpit/iv-rv` (`api/routers/cockpit.py`); radio in `web/index.html` (`msrValueMode` value `vol`) |
| Today panel (top of the dashboard's middle column: how the market is going today -- US Dollar chip, Stocks word, price chips, Held, Sct + 11 sectors, Factors; display only; the old top-bar US Dollar/VIX/market pills are switched off, `SHOW_MKT_PILLS` in `outlook_changes.js`; Areas line switched off) | `web/today_strip.js` ← `GET /api/cockpit/today-strip` (`api/routers/cockpit.py`: `drv_quote` on the anchor date + `drv_rr` outlooks + `ref_symbol_theme` members); `#todayStripBand` in `web/index.html`; `.ts-*` rules in `web/styles.css` |
| Actionable bulk action + lazy MACRO detail + settings | `POST /api/actionable/bulk-action`, `GET /api/actionable/macro-detail`, `GET /api/actionable/settings` (api/routers/dash.py, TASK_106) |
| Quad regime → MACRO overlay (design, diagrams, MacroNet, band, precedence, single MACRO column) | `docs/quad_design.md` (+ `docs/diagrams/quad_*.svg`); spec `agent-tasks/archive/TASK_74_quad_macro_overlay.md` |
| Quad market check (growth/inflation meters from market factors -> which Quad the DATA points to, 4-Quad fit bars, transition risk; "Market reads" card, Risk Dial gauge `quad_growth_break` inactive) | `docs/quad_design.md` "Market check"; `etl/derive_quad_check.py` → `drv_quad_factor`/`drv_quad_check` (`ref_quad_factor`); `GET /api/cockpit/quad-check`; `web/macro_week.js` |
| MACRO column sector/asset-class/style dots (per-membership live quad-regime stance, 2026-08-01) | `etl/derive_macro.py::_window_stance_for` → `drv_macro_score.{sector_stance,asset_class_stance,style_stances}`; `web/actionable.js::_macroMemberBarsHtml`. Styles kept as a JSONB array (not averaged) — a symbol can carry several independent style tags that disagree with each other. |
| Paste-import of monthly quad values (`/ref` → `ref_quad_periods` → "Paste quad months": preview, apply, import history, per-import changes, undo; history pruned after 90 days) | `etl/quad_months_import.py`; `/api/ref/quad-months/*` (`api/routers/ref.py`); `web/quad_paste.js`; log table `meta_quad_import_log` |
| Full command reference + web endpoints + troubleshooting table | `COMMANDS.md` |
| Schema + behaviour migration history (all dated changes) | `docs/migrations.md` |
| Agent handoff workflow (Cowork → developer → tester; file naming, markers, no-commit) | `docs/agent_handoff_workflow.md` |
| Bull-calc analysis (two stacks, duplications, money-first improvements P1–P5) | `docs/audit/bull_calc_analysis.md` |
| Bull-calc rollout / how to enable + revert (TASK 65–69) — read after a break | `docs/bull_rollout_runbook.md` |
| Bull-calc logic + data-flow diagrams (feeds→stacks→Final Call; decision tree) | `docs/diagrams/bull_calc_data_flow.svg`, `docs/diagrams/bull_calc_decision_logic.svg` |
| Portfolio Builder (`/builder`: per-account plan — asset class % required, optional sector/style/beta limits as % of the whole account, picks incl. buy-one-of groups, named saved plans + one active plan, To do list; paper model portfolios REMOVED 2026-11-15; never trades, never changes the Final Call) | `docs/portfolio_builder_logic.md`; `etl/plan_check.py`, `etl/plan_store.py`, `etl/builder_engine.py`, `etl/builder_data.py`, `etl/derive_model_portfolio.py` (`PB_PARAMS`); `api/routers/builder.py`; `web/builder.js` |

