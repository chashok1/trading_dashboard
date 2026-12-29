-- =====================================================

-- baseline.sql  (consolidated 2026-05-12)

-- Self-contained schema for a fresh PostgreSQL 17 database.

-- Represents the state after applying historical migrations 01..35.

-- See db/01_*.sql .. db/35_*.sql for the original migration history.

-- =====================================================

--

-- Usage

-- -----

-- For a brand-new database run this file exactly once:

--     psql -d trading_dashboard -f db/baseline.sql

-- The file is idempotent (CREATE ... IF NOT EXISTS / CREATE OR REPLACE /

-- INSERT ... ON CONFLICT DO NOTHING) so it is safe to re-run.

--

-- The numbered migration files (db/01_*.sql .. db/35_*.sql) remain in

-- place for historical reference and for upgrading older databases that

-- have not yet absorbed the equivalent changes.

--

-- Layout of this file:

--   1. Reference tables (ref_*)

--   2. History tables (hist_*)

--   3. Meta tables (meta_*)

--   4. Derived tables (drv_*)

--   5. Param / lookup tables

--   6. Rule engine v2 tables

--   7. Composite member / rule group tables

--   8. Actionable / data-filter tables

--   9. Views and functions

--  10. Reference seeds and COMMENTs

-- =====================================================





-- =====================================================

-- 1. Reference tables (ref_*)

-- =====================================================



-- -----------------------------------------------------

-- ref_sector  <- Sctr tab

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_sector (

    ticker            TEXT PRIMARY KEY,

    description       TEXT,

    industry          TEXT,

    sp500             CHAR(1),

    nasdaq            CHAR(1),

    dow               CHAR(1),

    russell           CHAR(1),

    vehicle_type      TEXT,

    asset_class       TEXT,

    sub_asset_class   TEXT,

    equity_sector     TEXT,

    growth            TEXT,

    valuation         TEXT,

    price_action      TEXT,

    loaded_at         TIMESTAMP NOT NULL DEFAULT now()

);



-- -----------------------------------------------------

-- ref_rrt  <- RRT tab

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_rrt (

    rr_name      TEXT PRIMARY KEY,

    y_ticker     TEXT,

    tos_ticker   TEXT,

    reverse      CHAR(1),

    contracts    CHAR(1),

    loaded_at    TIMESTAMP NOT NULL DEFAULT now()

);



-- -----------------------------------------------------

-- ref_rule_desc  <- Desc tab

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_rule_desc (

    rule_code    TEXT PRIMARY KEY,

    description  TEXT,

    loaded_at    TIMESTAMP NOT NULL DEFAULT now()

);



-- -----------------------------------------------------

-- ref_holiday  <- Data!O:P

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_holiday (

    holiday_date DATE PRIMARY KEY,

    description  TEXT,

    loaded_at    TIMESTAMP NOT NULL DEFAULT now()

);



-- ref_early_close (2026-11-26): days the market closes early (1:00 PM ET).
-- Read with ref_holiday by etl/market_date.py. Dates: NYSE published calendar.
-- Add each new year to BOTH lists (a status-bar warning says when they run low).
CREATE TABLE IF NOT EXISTS ref_early_close (
    close_date   DATE PRIMARY KEY,
    close_time   TIME NOT NULL DEFAULT '13:00',
    description  TEXT,
    loaded_at    TIMESTAMP NOT NULL DEFAULT now()
);

INSERT INTO ref_early_close (close_date, description) VALUES
    ('2026-11-27', 'Day after Thanksgiving'),
    ('2026-12-24', 'Christmas Eve'),
    ('2027-11-26', 'Day after Thanksgiving'),
    ('2028-07-03', 'Day before Independence Day'),
    ('2028-11-24', 'Day after Thanksgiving')
ON CONFLICT (close_date) DO NOTHING;

-- 2028 full holidays (NYSE announcement of 2025-12-23; New Year's Day 2028
-- falls on a Saturday and is not observed).
INSERT INTO ref_holiday (holiday_date, description) VALUES
    ('2028-01-17', 'Martin Luther King, Jr. Day'),
    ('2028-02-21', 'Washington''s Birthday'),
    ('2028-04-14', 'Good Friday'),
    ('2028-05-29', 'Memorial Day'),
    ('2028-06-19', 'Juneteenth National Independence Day'),
    ('2028-07-04', 'Independence Day'),
    ('2028-09-04', 'Labor Day'),
    ('2028-11-23', 'Thanksgiving Day'),
    ('2028-12-25', 'Christmas Day')
ON CONFLICT (holiday_date) DO NOTHING;



-- -----------------------------------------------------

-- ref_econ_indicator  <- Data!B:M

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_econ_indicator (

    indicator_date    DATE NOT NULL,

    indicator         TEXT NOT NULL,

    url               TEXT,

    days              INTEGER,

    ol                TEXT,

    from_date         DATE,

    to_date           DATE,

    effective_today   CHAR(1),

    show_on_dashboard CHAR(1),

    incl              CHAR(1),

    show_flag         CHAR(1),

    expected          TEXT,

    loaded_at         TIMESTAMP NOT NULL DEFAULT now(),

    PRIMARY KEY (indicator_date, indicator)

);



-- -----------------------------------------------------

-- ref_fed_blackout  <- Data!T:U

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_fed_blackout (

    start_date  DATE PRIMARY KEY,

    end_date    DATE,

    loaded_at   TIMESTAMP NOT NULL DEFAULT now()

);



-- -----------------------------------------------------

-- ref_calendar_event  <- Data!R + Data!W..CC

-- Categories: Vix Expiration, Fed Meeting, FMOC Minutes, Beige Book,

--   Monthly Exp, Qtly Exp, CPI YOY, CPI MoM, CPI Core MoM, CPI Core YoY,

--   PPI, PCE, GDP, Durable Goods, Factory Orders, ISM Mfg, ISM Svcs,

--   ADP NFP, NFP, Unemp Rate, JOLTS, UM Cons, NAHB,

--   Building Permits, MoM Building Permits, New Home Sales,

--   Pending Home Sales, Existing Home Sales, Retail Sales,

--   Wholesale Inventories, Jackson hole fed speech

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_calendar_event (

    category    TEXT NOT NULL,

    event_date  DATE NOT NULL,

    loaded_at   TIMESTAMP NOT NULL DEFAULT now(),

    PRIMARY KEY (category, event_date)

);

CREATE INDEX IF NOT EXISTS ix_ref_calendar_event_date ON ref_calendar_event(event_date);

-- 2026-08-14 -- user-entered ACTUAL reading for an economic release, keyed
-- generically by indicator name + date -- works for any indicator already
-- surfaced by GET /api/dashboard/econ-indicators (which unions
-- ref_calendar_event.category and ref_econ_indicator.indicator; this table
-- is deliberately separate from both -- neither is safe/appropriate to
-- hand-edit directly, both are workbook-reloaded). Entered from the
-- Indicator/Event panel itself (Dashboard + Actionable), not /ref. First
-- use: ISM Mfg/ISM Svcs (no free data source exists for the real PMI
-- print -- ISM stopped freely redistributing it), but any indicator name
-- works the same way. User: "Manual entry. If you are doing this, do we
-- need to do this wholestically... for other readings?" -> yes.
CREATE TABLE IF NOT EXISTS ref_indicator_actual (
    indicator   TEXT NOT NULL,
    obs_date    DATE NOT NULL,
    actual      NUMERIC,
    entered_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (indicator, obs_date)
);



-- -----------------------------------------------------

-- ref_quad_outlook  <- HQuad tab

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_quad_outlook (

    category       TEXT NOT NULL,

    sub_category   TEXT NOT NULL,

    ticker         TEXT,

    eco_sensitivity TEXT,

    quad1          TEXT,

    quad2          TEXT,

    quad3          TEXT,

    quad4          TEXT,

    loaded_at      TIMESTAMP NOT NULL DEFAULT now(),

    PRIMARY KEY (category, sub_category)

);



-- -----------------------------------------------------

-- ref_quad_periods  <- HQds tab

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_quad_periods (
    period_type  TEXT    NOT NULL,
    year         INT     NOT NULL,
    period_num   INT     NOT NULL,
    quad         TEXT,
    label        TEXT,
    quad1_pct    NUMERIC,
    quad2_pct    NUMERIC,
    quad3_pct    NUMERIC,
    quad4_pct    NUMERIC,
    loaded_at    TIMESTAMP NOT NULL DEFAULT now(),
    PRIMARY KEY  (period_type, year, period_num)
);



-- -----------------------------------------------------

-- ref_param  <- Parm tab (simple param lookups)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_accounts (
    account_number   TEXT PRIMARY KEY,
    short_name       TEXT,
    custom_name      TEXT,
    source           TEXT,
    notes            TEXT
);

-- 2026-07-18: Portfolio screen account grouping (one group per account) —
-- lets the screen default to one group's accounts and switch to others,
-- instead of always aggregating everyone together.
ALTER TABLE IF EXISTS ref_accounts ADD COLUMN IF NOT EXISTS group_name TEXT;
-- Human-readable label for group_name, shown in the UI wherever the group
-- code (A1/A2/...) is displayed. group_name stays the stable join/filter
-- key; group_desc is free-text and can change without breaking anything.
ALTER TABLE IF EXISTS ref_accounts ADD COLUMN IF NOT EXISTS group_desc TEXT;
UPDATE ref_accounts SET group_desc = group_name || '-Desc' WHERE group_name IS NOT NULL;

INSERT INTO ref_accounts (account_number, source, group_name) VALUES
    ('85911', 'F', 'A2')
ON CONFLICT (account_number) DO UPDATE SET group_name = EXCLUDED.group_name;

UPDATE ref_accounts SET group_name = v.grp
  FROM (VALUES
    ('Designated_Bene_Individual ...100', 'A1'),
    ('Designated_Bene_Individual ...254', 'A4'),
    ('Rollover_IRA ...892',               'A1'),
    ('HSA_Brokerage ...311',              'A1'),
    ('249118149',                         'A1'),
    ('261408079',                         'A3')
  ) AS v(account_number, grp)
 WHERE ref_accounts.account_number = v.account_number;

INSERT INTO ref_settings (setting_name, setting_value, description)
VALUES ('default_portfolio_group', 'A1', 'Portfolio screen: account group shown by default on load')
ON CONFLICT (setting_name) DO NOTHING;

-- 2026-08-08: default account exclusion. is_active=FALSE means the account
-- is excluded from every rollup/derive/screen by default (dashboard,
-- Cockpit exposure/risk, category-perf, realized gains, inferred actions) —
-- raw hist_f/hist_cs loading and mark_sales processing are NOT affected,
-- only aggregation/display. Toggle via the /ref admin screen (ref_accounts
-- row), no code change needed.
ALTER TABLE IF EXISTS ref_accounts ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
UPDATE ref_accounts SET is_active = FALSE WHERE account_number = '85911';

-- 2026-08-24: Schwab renamed the HSA account's export label from
-- "HSA_Brokerage ...311" to "HSA ...311" starting 2026-08-07 (same physical
-- account, no snapshot_date overlap between the two labels in hist_cs --
-- confirmed clean cutover). hist_cs.account is raw/immutable (never
-- rewritten), so both labels stay in hist_ts forever; this row gives the
-- new label the same short_name/group as the old one so every ref_accounts
-- join (Portfolio, Cockpit, realized gains, category-perf, inferred
-- actions, outlook actions) consolidates them into one logical account
-- instead of showing two.
INSERT INTO ref_accounts (account_number, short_name, source, notes, group_name, group_desc, is_active)
VALUES (
    'HSA ...311', 'HSA', 'CS',
    'hist_cs: HSA (Schwab renamed HSA_Brokerage ...311 -> HSA ...311 starting 2026-08-07; same physical account, no date overlap, same short_name as HSA_Brokerage ...311)',
    'A1', 'A1-Desc', TRUE
)
ON CONFLICT (account_number) DO UPDATE SET
    short_name = EXCLUDED.short_name,
    source     = EXCLUDED.source,
    notes      = EXCLUDED.notes,
    group_name = EXCLUDED.group_name,
    group_desc = EXCLUDED.group_desc,
    is_active  = EXCLUDED.is_active;

-- -----------------------------------------------------
-- ref_account_baseline — manual Total-value overrides used as a YTD/MTD
-- baseline fallback ONLY for accounts with no real hist_f/hist_cs snapshot
-- before the period start (e.g. a newly-tracked 401(k) with no Jan 1
-- position export). Never overrides a real snapshot delta — the API only
-- consults this when the account is otherwise missing from the baseline.
-- Values here are estimates (e.g. back-solved from a brokerage-reported
-- YTD% + known contributions), not real broker exports — do not treat as
-- authoritative history the way hist_* tables are.
-- 2026-07-18: added for Boeing 401(k) (85911), Jan 1 2026 value back-solved
-- from Fidelity's reported YTD 0.8% + $28,634.58 in 2026 contributions.
-- -----------------------------------------------------
CREATE TABLE IF NOT EXISTS ref_account_baseline (
    account_number   TEXT    NOT NULL,
    as_of_date       DATE    NOT NULL,
    total_value      NUMERIC NOT NULL,
    note             TEXT,
    created_at       TIMESTAMP NOT NULL DEFAULT now(),
    PRIMARY KEY (account_number, as_of_date)
);

-- -----------------------------------------------------
-- ref_account_cashflow — manually-recorded external cash flows (deposits/
-- withdrawals), for accounts where we have no automated transaction/transfer
-- feed to detect these (Schwab's hist_cst doesn't capture deposits/
-- transfers, only trades — same gap documented for hist_401k_contrib).
-- Positive amount = deposit, negative = withdrawal. `account` matches
-- hist_cs.account directly (CS) or hist_f.account_number (F) — the same key
-- convention used elsewhere for this account/source pair.
-- 2026-07-18: added Designated_Bene_Individual ...254 (C2) $2,500 deposit
-- 2025-01-23, the account's stated starting amount (predates all tracked
-- hist_cs snapshots, which begin 2025-09-26).
-- -----------------------------------------------------
CREATE TABLE IF NOT EXISTS ref_account_cashflow (
    source        TEXT    NOT NULL,        -- 'CS' or 'F'
    account       TEXT    NOT NULL,
    flow_date     DATE    NOT NULL,
    amount        NUMERIC NOT NULL,
    note          TEXT,
    created_at    TIMESTAMP NOT NULL DEFAULT now(),
    PRIMARY KEY (source, account, flow_date, amount)
);

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_param (

    sheet       TEXT NOT NULL,

    param_name  TEXT NOT NULL,

    value       TEXT,

    loaded_at   TIMESTAMP NOT NULL DEFAULT now(),

    PRIMARY KEY (sheet, param_name)

);



-- -----------------------------------------------------

-- ref_ismh  <- ISMH tab

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_ismh (

    for_month                TEXT NOT NULL,

    index_name               TEXT NOT NULL,

    series_index_cur_month   NUMERIC,

    series_index_prior_month NUMERIC,

    pct_point_change         NUMERIC,

    direction                TEXT,

    rate_of_change           TEXT,

    trend_months             NUMERIC,

    loaded_at                TIMESTAMP NOT NULL DEFAULT now(),

    PRIMARY KEY (for_month, index_name)

);

CREATE INDEX IF NOT EXISTS ix_ref_ismh_index ON ref_ismh(index_name);



-- -----------------------------------------------------

-- ref_load_files  <- LoadFiles.xlsx (drives ETL scheduler)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_load_files (

    source_dir   TEXT NOT NULL,

    file_type    TEXT NOT NULL,

    target_tab   TEXT NOT NULL,

    week_day     TEXT NOT NULL,

    file_time    TIME NOT NULL DEFAULT '00:00:00',

    enabled      BOOLEAN NOT NULL DEFAULT TRUE,

    loaded_at    TIMESTAMP NOT NULL DEFAULT now(),

    PRIMARY KEY (file_type, week_day, file_time)

);



-- 2026-05-17: existing DBs were created with PRIMARY KEY (file_type, week_day,

-- file_time). That composite PK was designed for hypothetical "same file_type

-- scheduled at multiple times" rows, but in practice every file_type has

-- exactly one schedule slot â€” and the composite PK prevents inline editing of

-- file_time / week_day via the Ref Data UI (ref.js renders PK columns as

-- read-only <td>). Migrate to PRIMARY KEY (file_type) so the Ref Data UI can

-- edit file_time and week_day in place.

--

-- Safe to re-run: dedups duplicate file_types first (keeping the most recent),

-- then swaps the constraint. The dedup is a no-op if no duplicates exist.

DO $do$

BEGIN

    -- Step 1: dedup any rows that would conflict with PRIMARY KEY (file_type).

    -- ROW_NUMBER over (file_type, loaded_at DESC) keeps the most recent row

    -- per file_type. Uses ctid (the row physical identifier) as a delete key

    -- so we don't depend on MAX(ctid) â€” which only works on PG 14+ and was

    -- the cause of confusion in the 2026-05-17 hand-off.

    DELETE FROM ref_load_files WHERE ctid IN (

        SELECT ctid FROM (

            SELECT ctid,

                   ROW_NUMBER() OVER (

                       PARTITION BY file_type

                       ORDER BY loaded_at DESC NULLS LAST, ctid DESC

                   ) AS rn

            FROM ref_load_files

        ) d WHERE d.rn > 1

    );

    -- Step 2: drop the old PK if it's the composite version, leave it alone

    -- if it's already file_type only (so re-runs are idempotent).

    IF EXISTS (

        SELECT 1 FROM information_schema.table_constraints tc

        JOIN information_schema.key_column_usage kcu

          ON tc.constraint_name = kcu.constraint_name

        WHERE tc.table_name = 'ref_load_files'

          AND tc.constraint_type = 'PRIMARY KEY'

          AND kcu.column_name = 'file_time'

    ) THEN

        ALTER TABLE ref_load_files DROP CONSTRAINT ref_load_files_pkey;

        ALTER TABLE ref_load_files ADD PRIMARY KEY (file_type);

    END IF;

END

$do$;



-- 2026-05-19: REVERT the 2026-05-17 single-column PK. We need multiple schedule

-- slots per file_type again (e.g., TOSL and YFiles run optionally several

-- times per day after 16:00). The 2026-05-17 migration above stays put for

-- historical / chronological completeness â€” this block is the explicit undo.

--

-- Tradeoff: the Ref Data UI (ref.js) renders PK columns as read-only, so

-- with the composite PK back, editing week_day or file_time of an existing

-- row requires delete + re-add via the UI. That was the pre-2026-05-17

-- behavior and it's acceptable for schedule rows.

--

-- Safe to re-run: each step is idempotent.

DO $do$

BEGIN

    -- Step 1: backfill any NULL file_time so the composite PK doesn't reject

    -- existing rows.

    UPDATE ref_load_files SET file_time = '00:00:00' WHERE file_time IS NULL;



    -- Step 2: ensure file_time is NOT NULL (composite PK requires it).

    ALTER TABLE ref_load_files ALTER COLUMN file_time SET NOT NULL;



    -- Step 3: if current PK does NOT include file_time, swap to composite.

    IF NOT EXISTS (

        SELECT 1 FROM information_schema.table_constraints tc

        JOIN information_schema.key_column_usage kcu

          ON tc.constraint_name = kcu.constraint_name

        WHERE tc.table_name = 'ref_load_files'

          AND tc.constraint_type = 'PRIMARY KEY'

          AND kcu.column_name = 'file_time'

    ) THEN

        ALTER TABLE ref_load_files DROP CONSTRAINT IF EXISTS ref_load_files_pkey;

        ALTER TABLE ref_load_files

            ADD PRIMARY KEY (file_type, week_day, file_time);

    END IF;

END

$do$;



ALTER TABLE IF EXISTS ref_load_files

    ADD COLUMN IF NOT EXISTS optional BOOLEAN DEFAULT FALSE;



ALTER TABLE IF EXISTS ref_load_files

    ADD COLUMN IF NOT EXISTS rows_should_match BOOLEAN DEFAULT TRUE;



-- target_table: the actual DB table that this file_type loads into.

-- Stored explicitly so the UI can deep-link from the schedule/ETL grids

-- into the Ref Data table picker.

ALTER TABLE IF EXISTS ref_load_files

    ADD COLUMN IF NOT EXISTS target_table TEXT;



-- Backfill target_table for existing rows based on target_tab.

-- Hist tabs follow the convention 'hist_' || lower(target_tab); known ref

-- tabs are mapped explicitly. The 'ref_tickers' file_type drives the

-- whole-workbook ref refresh and has no single target -> leave NULL.

UPDATE ref_load_files

   SET target_table = CASE

       WHEN LOWER(target_tab) = 'sctr'           THEN 'ref_sector'

       WHEN LOWER(target_tab) = 'rrt'            THEN 'ref_rrt'

       WHEN LOWER(target_tab) = 'desc'           THEN 'ref_rule_desc'

       WHEN LOWER(target_tab) = 'ismh'           THEN 'ref_ismh'

       WHEN LOWER(target_tab) = 'miss'           THEN 'drv_missing_symbols'

       WHEN LOWER(target_tab) IN ('ref_load_files','loadfiles') THEN 'ref_load_files'

       WHEN LOWER(file_type)  = 'ref_tickers'    THEN NULL

       ELSE 'hist_' || LOWER(target_tab)

   END

 WHERE target_table IS NULL;



-- -----------------------------------------------------

-- 2026-05-17: Seed CST + FT rows so they show on File Monitor "today's

-- schedule" immediately, without requiring an edit to LoadFiles.xlsx.

--

-- Schedule: SUN 16:00 (transaction CSVs are downloaded once a week).

-- optional=TRUE so the schedule shows them as "optional" instead of

-- "overdue" when a particular Sunday has no new download yet.

--

-- ON CONFLICT DO NOTHING preserves any manual edits made via the Ref

-- Data UI or via LoadFiles.xlsx.

-- -----------------------------------------------------

-- Clean up any earlier placeholder rows (from prior baseline) so re-runs

-- of init_db can move them to the new schedule cleanly.

DELETE FROM ref_load_files

 WHERE file_type IN ('CST', 'FT')

   AND source_dir = 'TODO_EDIT_VIA_REF_DATA_UI';



INSERT INTO ref_load_files

    (source_dir, file_type, target_tab, week_day, file_time,

     enabled, optional, rows_should_match, target_table)

VALUES

    ('C:\Ashok\Investing\Stocks\CST\Archive', 'CST',

     'cs_transactions', 'SUN', TIME '16:00:00',

     TRUE, TRUE, FALSE, 'hist_cst'),

    ('C:\Ashok\Investing\Stocks\FT\Archive',  'FT',

     'f_transactions',  'SUN', TIME '16:00:00',

     TRUE, TRUE, FALSE, 'hist_ft')

-- PK is composite (file_type, week_day, file_time) again as of 2026-05-19;

-- ON CONFLICT target must match.

ON CONFLICT (file_type, week_day, file_time) DO NOTHING;



-- -----------------------------------------------------

-- ref_ma_columns  <- 641 MA columns registry

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_ma_columns (

    column_name              TEXT PRIMARY KEY,

    excel_header            TEXT NOT NULL,

    excel_col_letter        TEXT NOT NULL,

    excel_col_idx           INT NOT NULL,

    pipeline_stage          TEXT NOT NULL,

    concept                 TEXT NOT NULL,

    drv_cat_table           TEXT NOT NULL,

    drv2_table              TEXT,

    color_island_id         INT,

    pg_type                 TEXT NOT NULL DEFAULT 'NUMERIC',

    source_kind             TEXT NOT NULL DEFAULT 'passthrough',

    source_table            TEXT,

    source_expr             TEXT,

    excel_formula           TEXT,

    exposed_to_rules        BOOLEAN DEFAULT FALSE,

    exposed_to_dashboard    BOOLEAN DEFAULT TRUE,

    display_label           TEXT,

    notes                   TEXT,

    loaded_at               TIMESTAMPTZ DEFAULT now()

);

CREATE INDEX IF NOT EXISTS ix_ref_ma_columns_cat     ON ref_ma_columns(drv_cat_table);

CREATE INDEX IF NOT EXISTS ix_ref_ma_columns_stage   ON ref_ma_columns(pipeline_stage);

CREATE INDEX IF NOT EXISTS ix_ref_ma_columns_drv2    ON ref_ma_columns(drv2_table);

CREATE INDEX IF NOT EXISTS ix_ref_ma_columns_concept ON ref_ma_columns(concept);



-- -----------------------------------------------------

-- ref_settings (rule-engine v2 outcome ETL configuration)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_settings (

    setting_name   TEXT PRIMARY KEY,

    setting_value  TEXT NOT NULL,

    description    TEXT,

    updated_at     TIMESTAMPTZ DEFAULT now()

);





-- =====================================================

-- 2. History tables (hist_*)

-- =====================================================



-- -----------------------------------------------------

-- hist_y  <- Y tab (Yahoo)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS hist_y (

    snapshot_date    DATE NOT NULL,

    symbol           TEXT NOT NULL,

    tos_symbol       TEXT,

    sequence         INTEGER NOT NULL DEFAULT 0,

    export_date      DATE,

    export_time      TEXT,

    company_name     TEXT,

    last_price       NUMERIC,

    change_amt       NUMERIC,

    change_pct       NUMERIC,

    open_price       NUMERIC,

    high_price       NUMERIC,

    low_price        NUMERIC,

    short_ratio      NUMERIC,

    float_str        TEXT,

    shares_out_str   TEXT,

    loaded_at        TIMESTAMP NOT NULL DEFAULT now(),

    source_file      TEXT,

    PRIMARY KEY (snapshot_date, symbol, sequence)

);

CREATE INDEX IF NOT EXISTS ix_hist_y_symbol ON hist_y(symbol, snapshot_date);

CREATE INDEX IF NOT EXISTS ix_hist_y_tos_symbol ON hist_y(tos_symbol, snapshot_date);



-- -----------------------------------------------------

-- hist_tl  <- TL tab (TOS Latest)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS hist_tl (

    snapshot_date        DATE NOT NULL,

    symbol               TEXT NOT NULL,

    tos_symbol           TEXT,

    sequence             INTEGER NOT NULL,

    export_date          DATE,

    export_time          TEXT,

    last_price           NUMERIC,

    net_chng             NUMERIC,

    change_pct           NUMERIC,

    open_price           NUMERIC,

    high_price           NUMERIC,

    low_price            NUMERIC,

    volume               BIGINT,

    rsi                  NUMERIC,

    imp_volatility_raw   NUMERIC,

    loaded_at            TIMESTAMP NOT NULL DEFAULT now(),

    source_file          TEXT,

    PRIMARY KEY (snapshot_date, symbol, sequence)

);

CREATE INDEX IF NOT EXISTS ix_hist_tl_symbol ON hist_tl(symbol, snapshot_date);



-- -----------------------------------------------------

-- hist_td  <- TD tab (TOS Daily)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS hist_td (

    snapshot_date       DATE NOT NULL,

    symbol              TEXT NOT NULL,

    tos_symbol          TEXT,

    sequence            INTEGER NOT NULL,

    export_date         DATE,

    export_time         TEXT,

    last_price          NUMERIC,

    net_chng            NUMERIC,

    change_pct          NUMERIC,

    open_price          NUMERIC,

    high_price          NUMERIC,

    low_price           NUMERIC,

    rsi                 NUMERIC,

    historical_vol      NUMERIC,

    imp_volatility      NUMERIC,

    a_trend_value       NUMERIC,

    a_trade_value       NUMERIC,

    a_bb_bottom         NUMERIC,

    a_bb_top            NUMERIC,

    a_bb_streak         NUMERIC,

    a_bb_high_low       NUMERIC,

    a_bb_high_low_days  NUMERIC,

    a_iv_percentile     NUMERIC,

    a_hv_percentile     NUMERIC,

    a_bb_top_slope      NUMERIC,

    a_bb_bot_slope      NUMERIC,

    loaded_at           TIMESTAMP NOT NULL DEFAULT now(),

    source_file         TEXT,

    PRIMARY KEY (snapshot_date, symbol, sequence)

);

CREATE INDEX IF NOT EXISTS ix_hist_td_symbol ON hist_td(symbol, snapshot_date);
-- 2026-12-15: MAX(export_date) (the anchor date) ran on every screen load as a 350 ms full scan
CREATE INDEX IF NOT EXISTS ix_hist_td_export_date ON hist_td(export_date);



-- -----------------------------------------------------

-- hist_tw  <- TW tab (TOS Weekly)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS hist_tw (

    snapshot_date       DATE NOT NULL,

    symbol              TEXT NOT NULL,

    tos_symbol          TEXT,

    sequence            INTEGER NOT NULL,

    export_date         DATE,

    export_time         TEXT,

    last_price          NUMERIC,

    change_pct          NUMERIC,

    standard_dev        NUMERIC,

    high_52             NUMERIC,

    low_52              NUMERIC,

    sma_20              NUMERIC,

    sma_50              NUMERIC,

    sma_200             NUMERIC,

    a_macdays_streak    NUMERIC,

    a_macd_brr          NUMERIC,

    a_macdh_d_brr       NUMERIC,

    volume              BIGINT,

    a_volume_spike      NUMERIC,

    volume_avg_10d      NUMERIC,

    volume_avg_3m       NUMERIC,

    volume_rate_change  NUMERIC,

    a_perf_2m           NUMERIC,

    a_perf_2wk          NUMERIC,

    a_perf_3d           NUMERIC,

    a_3mn_high          NUMERIC,

    a_3mn_low           NUMERIC,

    a_3mn_high_low      NUMERIC,

    a_3wk_high_low      NUMERIC,

    a_earnings_days     NUMERIC,

    loaded_at           TIMESTAMP NOT NULL DEFAULT now(),

    source_file         TEXT,

    PRIMARY KEY (snapshot_date, symbol, sequence)

);

CREATE INDEX IF NOT EXISTS ix_hist_tw_symbol ON hist_tw(symbol, snapshot_date);

CREATE INDEX IF NOT EXISTS ix_hist_tw_tos_symbol ON hist_tw(tos_symbol, snapshot_date);



-- 2026-05-28: Drop unused/duplicate columns from hist_tw.

-- Consolidate on hist_to as the single source for beta, market_cap, sector, fcf_per_share.

-- Note: This requires TO file_type to be scheduled in ref_load_files.

ALTER TABLE IF EXISTS hist_tw DROP COLUMN IF EXISTS sector;

ALTER TABLE IF EXISTS hist_tw DROP COLUMN IF EXISTS beta;

ALTER TABLE IF EXISTS hist_tw DROP COLUMN IF EXISTS fcf_per_share;

ALTER TABLE IF EXISTS hist_tw DROP COLUMN IF EXISTS market_cap_str;

ALTER TABLE IF EXISTS hist_to DROP COLUMN IF EXISTS market_cap_num;



-- 2026-05-28: Drop bb_bot_prev and bb_top_prev from hist_td.

-- These columns were removed from schema (commit 2e176da) but still exist in DB as 100% NULL.

-- They are now computed as intermediates (DU/DV) in derive_cat_atomic_input, not stored.

ALTER TABLE IF EXISTS hist_td DROP COLUMN IF EXISTS bb_bot_prev;

ALTER TABLE IF EXISTS hist_td DROP COLUMN IF EXISTS bb_top_prev;



-- -----------------------------------------------------

-- hist_to  <- TO tab (TOS Other - fundamentals)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS hist_to (

    snapshot_date    DATE NOT NULL,

    symbol           TEXT NOT NULL,

    tos_symbol       TEXT,

    sequence         INTEGER NOT NULL DEFAULT 0,

    export_date      DATE,

    export_time      TEXT,

    beta             NUMERIC,

    market_cap_str   TEXT,

    ltd_to_capital   NUMERIC,

    pe_ratio         NUMERIC,

    pb_ratio         NUMERIC,

    roe              NUMERIC,

    eps              NUMERIC,

    div_yield        NUMERIC,

    sector           TEXT,

    fcf_per_share    NUMERIC,

    loaded_at        TIMESTAMP NOT NULL DEFAULT now(),

    source_file      TEXT,

    PRIMARY KEY (snapshot_date, symbol, sequence)

);

CREATE INDEX IF NOT EXISTS ix_hist_to_symbol ON hist_to(symbol, snapshot_date);

CREATE INDEX IF NOT EXISTS ix_hist_to_tos_symbol ON hist_to(tos_symbol, snapshot_date);



-- -----------------------------------------------------

-- hist_call  <- call tab

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS hist_call (

    snapshot_date    DATE NOT NULL,

    symbol           TEXT NOT NULL,

    tos_symbol       TEXT,

    outlook          TEXT,

    outlook_modifier TEXT,

    loaded_at        TIMESTAMP NOT NULL DEFAULT now(),

    source_file      TEXT,

    PRIMARY KEY (snapshot_date, symbol)

);

CREATE INDEX IF NOT EXISTS ix_hist_call_symbol ON hist_call(symbol, snapshot_date);

CREATE INDEX IF NOT EXISTS ix_hist_call_tos_symbol ON hist_call(tos_symbol, snapshot_date);



-- -----------------------------------------------------

-- hist_etf  <- etf tab

-- (outlook/outlook_modifier added by 26; outlook_modifier dropped by 35;

--  include_flag never made it to final state.)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS hist_etf (

    snapshot_date    DATE NOT NULL,

    symbol           TEXT NOT NULL,

    tos_symbol       TEXT,

    sector           TEXT,

    date_added       DATE,

    recent_price     NUMERIC,

    brr              NUMERIC,

    trr              NUMERIC,

    asset_class      TEXT,

    outlook          TEXT,

    loaded_at        TIMESTAMP NOT NULL DEFAULT now(),

    source_file      TEXT,

    PRIMARY KEY (snapshot_date, symbol)

);

CREATE INDEX IF NOT EXISTS ix_hist_etf_symbol  ON hist_etf(symbol, snapshot_date);

CREATE INDEX IF NOT EXISTS ix_hist_etf_tos_symbol ON hist_etf(tos_symbol, snapshot_date);

CREATE INDEX IF NOT EXISTS ix_hist_etf_outlook ON hist_etf(outlook) WHERE outlook IS NOT NULL;



-- -----------------------------------------------------

-- hist_ii  <- II tab

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS hist_ii (

    snapshot_date    DATE NOT NULL,

    symbol           TEXT NOT NULL,

    tos_symbol       TEXT,

    outlook          TEXT,

    loaded_at        TIMESTAMP NOT NULL DEFAULT now(),

    source_file      TEXT,

    PRIMARY KEY (snapshot_date, symbol)

);

CREATE INDEX IF NOT EXISTS ix_hist_ii_symbol ON hist_ii(symbol, snapshot_date);

CREATE INDEX IF NOT EXISTS ix_hist_ii_tos_symbol ON hist_ii(tos_symbol, snapshot_date);



-- -----------------------------------------------------

-- hist_sss  <- SSS tab (Signal Strength Summary)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS hist_sss (

    snapshot_date         DATE NOT NULL,

    symbol                TEXT NOT NULL,

    tos_symbol            TEXT,

    days_on               INTEGER,

    signal_date           DATE,

    prior_close           NUMERIC,

    last_close            NUMERIC,

    pct_delta             NUMERIC,

    sector                TEXT,

    analyst               TEXT,

    anlst_best_idea_rank  TEXT,

    loaded_at             TIMESTAMP NOT NULL DEFAULT now(),

    source_file           TEXT,

    PRIMARY KEY (snapshot_date, symbol)

);

CREATE INDEX IF NOT EXISTS ix_hist_sss_symbol ON hist_sss(symbol, snapshot_date);

CREATE INDEX IF NOT EXISTS ix_hist_sss_tos_symbol ON hist_sss(tos_symbol, snapshot_date);



-- -----------------------------------------------------

-- hist_rr  <- RR tab (Risk Range)

-- (Many columns dropped by 35.)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS hist_rr (

    snapshot_date    DATE NOT NULL,

    symbol           TEXT NOT NULL,

    tos_symbol       TEXT,

    last_price       NUMERIC,

    buy_trade        NUMERIC,

    sell_trade       NUMERIC,

    name             TEXT,

    outlook          TEXT,

    market_close     TIMESTAMP,

    loaded_at        TIMESTAMP NOT NULL DEFAULT now(),

    source_file      TEXT,

    PRIMARY KEY (snapshot_date, symbol)

);

CREATE INDEX IF NOT EXISTS ix_hist_rr_symbol ON hist_rr(symbol, snapshot_date);

CREATE INDEX IF NOT EXISTS ix_hist_rr_tos_symbol ON hist_rr(tos_symbol, snapshot_date);

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_name='hist_rr' AND column_name='description') THEN
        ALTER TABLE hist_rr RENAME COLUMN description TO name;
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_name='hist_rr' AND column_name='outlook_modifier') THEN
        ALTER TABLE hist_rr RENAME COLUMN outlook_modifier TO outlook;
    END IF;
END $$;


-- -----------------------------------------------------

-- hist_f  <- F tab (Fidelity holdings)

-- (Several P/L columns dropped by 35.)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS hist_f (

    snapshot_date    DATE NOT NULL,

    account_number   TEXT NOT NULL,

    symbol           TEXT NOT NULL,

    qty              NUMERIC,

    current_value    NUMERIC,

    export_date      DATE,

    account_name     TEXT,

    description      TEXT,

    last_price       NUMERIC,

    last_price_change NUMERIC,

    today_gl_dollar  NUMERIC,

    today_gl_pct     NUMERIC,

    total_gl_dollar  NUMERIC,

    total_gl_pct     NUMERIC,

    pct_of_account   NUMERIC,

    cost_basis_total NUMERIC,

    avg_cost_basis   NUMERIC,

    type             TEXT,

    sold_date        DATE,

    shares_sold      NUMERIC,

    realized_gain_dollar NUMERIC,

    realized_gain_pct NUMERIC,

    loaded_at        TIMESTAMP NOT NULL DEFAULT now(),

    source_file      TEXT,

    PRIMARY KEY (snapshot_date, account_number, symbol)

);

CREATE INDEX IF NOT EXISTS ix_hist_f_symbol ON hist_f(symbol, snapshot_date);



-- -----------------------------------------------------

-- hist_cs  <- CS tab (Charles Schwab holdings)

-- (Several P/L columns dropped by 35.)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS hist_cs (

    snapshot_date     DATE NOT NULL,

    account           TEXT NOT NULL,

    symbol            TEXT NOT NULL,

    qty               NUMERIC,

    imported_date     DATE,

    description       TEXT,

    price             NUMERIC,

    price_chng_dollar NUMERIC,

    price_chng_pct    NUMERIC,

    market_value      NUMERIC,

    day_chng_dollar   NUMERIC,

    day_chng_pct      NUMERIC,

    cost_basis        NUMERIC,

    gain_dollar       NUMERIC,

    gain_pct          NUMERIC,

    reinvest          TEXT,

    reinvest_cap_gains TEXT,

    security_type     TEXT,

    sold_date         DATE,

    shares_sold       NUMERIC,

    realized_gain_dollar NUMERIC,

    realized_gain_pct NUMERIC,

    loaded_at         TIMESTAMP NOT NULL DEFAULT now(),

    source_file       TEXT,

    PRIMARY KEY (snapshot_date, account, symbol)

);

CREATE INDEX IF NOT EXISTS ix_hist_cs_symbol ON hist_cs(symbol, snapshot_date);



-- -----------------------------------------------------

-- hist_cst  <- Schwab transaction CSV exports

-- One row per trade (Buy/Sell). Idempotent via PK dedup.

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS hist_cst (

    account       TEXT    NOT NULL,

    trade_date    DATE    NOT NULL,

    action        TEXT    NOT NULL,

    symbol        TEXT    NOT NULL DEFAULT '',

    description   TEXT,

    quantity      NUMERIC,

    price         NUMERIC,

    fees          NUMERIC,

    amount        NUMERIC,

    source_file   TEXT,

    loaded_at     TIMESTAMP NOT NULL DEFAULT now(),

    PRIMARY KEY (account, trade_date, action, symbol, quantity, price)

);

CREATE INDEX IF NOT EXISTS ix_hist_cst_date ON hist_cst(trade_date, account);



-- -----------------------------------------------------

-- hist_ft  <- Fidelity Accounts_History.csv

-- One row per Fidelity activity record. Idempotent via PK dedup.

--

-- The Fidelity export bundles a lot of activity kinds into the same `Action`

-- text column: "YOU BOUGHTâ€¦", "YOU SOLDâ€¦", "PURCHASE INTO CORE ACCOUNTâ€¦",

-- "DIVIDEND RECEIVEDâ€¦", etc.  The loader extracts a normalized `kind` into

-- `action_kind` (BUY / SELL / DIV / INT / CASH / OTHER) so downstream

-- consumers (FIFO realized gain, the Activity tab) don't have to text-parse

-- every row.  The raw `action` text is preserved verbatim for audit.

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS hist_ft (

    account            TEXT    NOT NULL,

    account_number     TEXT,

    trade_date         DATE    NOT NULL,        -- Fidelity "Run Date"

    settlement_date    DATE,                    -- Fidelity "Settlement Date"

    action             TEXT    NOT NULL,        -- raw Fidelity Action text

    action_kind        TEXT    NOT NULL DEFAULT 'OTHER', -- BUY|SELL|DIV|INT|CASH|OTHER

    symbol             TEXT    NOT NULL DEFAULT '',

    description        TEXT,

    type               TEXT,                    -- Fidelity "Type" col (Cash/Margin)

    price              NUMERIC,

    quantity           NUMERIC,                 -- signed: + for buys, - for sells

    commission         NUMERIC,

    fees               NUMERIC,

    accrued_interest   NUMERIC,

    amount             NUMERIC,                 -- signed

    source_file        TEXT,

    loaded_at          TIMESTAMP NOT NULL DEFAULT now(),

    PRIMARY KEY (account, trade_date, action, symbol, quantity, price)

);

CREATE INDEX IF NOT EXISTS ix_hist_ft_date ON hist_ft(trade_date, account);

CREATE INDEX IF NOT EXISTS ix_hist_ft_sym  ON hist_ft(symbol, trade_date);

CREATE INDEX IF NOT EXISTS ix_hist_ft_kind ON hist_ft(action_kind, trade_date);

-- 2026-07-18: hist_ft's natural-key dedup constraint keyed on `account`
-- (raw Fidelity text — "Rollover IRA" from one export, "249118149" from
-- another, for the SAME physical account), so the same trade loaded from two
-- overlapping Fidelity export files ("Accounts_History" vs
-- "History_for_Account_*") wasn't recognized as a duplicate and both copies
-- were inserted (188 duplicated trades found + removed, keeping the earliest
-- load of each). account_number is reliably populated and consistent across
-- exports — re-key the dedup constraint on that instead so this can't
-- recur. (The live table's PK was previously migrated to a surrogate `id`
-- BIGSERIAL with this as a plain UNIQUE constraint; DROP/CREATE here is
-- idempotent regardless of what the constraint was named.)
ALTER TABLE IF EXISTS hist_ft DROP CONSTRAINT IF EXISTS uq_hist_f_transactions_natural;
-- 2026-10-01: identical fills on one day (same date/action/symbol/qty/price,
-- e.g. two 100-share DT sells @ 58.62) were collapsed into one row by the key
-- above. dup_seq = occurrence number within a file (1 for every pre-existing
-- row) is added to the key so both fills load; the same trade in overlapping
-- files still dedups because it gets the same number each time. Same change
-- on hist_cst below.
ALTER TABLE IF EXISTS hist_ft  ADD COLUMN IF NOT EXISTS dup_seq SMALLINT NOT NULL DEFAULT 1;
ALTER TABLE IF EXISTS hist_cst ADD COLUMN IF NOT EXISTS dup_seq SMALLINT NOT NULL DEFAULT 1;
DROP INDEX IF EXISTS ux_hist_ft_natural_key;
ALTER TABLE IF EXISTS hist_ft DROP CONSTRAINT IF EXISTS hist_ft_pkey;
-- NULLS NOT DISTINCT (v3): rows with no price/quantity (401(k) lines, zero-qty
-- dividends) were treated as always-different, so every reload of a file added
-- another copy (16 duplicate groups removed 2026-10-01). hist_cst already did this.
DROP INDEX IF EXISTS ux_hist_ft_natural_key_v2;
CREATE UNIQUE INDEX IF NOT EXISTS ux_hist_ft_natural_key_v3
    ON hist_ft (account_number, trade_date, action, symbol, quantity, price, dup_seq) NULLS NOT DISTINCT;
ALTER TABLE IF EXISTS hist_cst DROP CONSTRAINT IF EXISTS uq_hist_cs_transactions_natural;
ALTER TABLE IF EXISTS hist_cst DROP CONSTRAINT IF EXISTS hist_cst_pkey;
CREATE UNIQUE INDEX IF NOT EXISTS ux_hist_cst_natural_key
    ON hist_cst (account, trade_date, action, symbol, quantity, price, dup_seq) NULLS NOT DISTINCT;

-- -----------------------------------------------------
-- hist_401k_contrib  <- 401(k) "Contribution History" export (file_type F401K)
-- One row per (fund, transaction) line. Distinct from hist_ft: this report
-- has no ticker/price/account-number columns, just plan name + fund name +
-- transaction type + dollar amount + units. Exported ad hoc with overlapping
-- date ranges (e.g. re-exporting "since Jan 1" every month), so dedup is via
-- a natural-key unique index + ON CONFLICT, same pattern as hist_ft.
-- 2026-07-18: added to let YTD/MTD net out 401(k) contributions from the
-- Total-delta gain calc (currently misattributes contributions as gain).
-- -----------------------------------------------------
CREATE TABLE IF NOT EXISTS hist_401k_contrib (
    id                 BIGSERIAL PRIMARY KEY,
    plan_name          TEXT    NOT NULL,        -- "Plan name:" header line, e.g. "BOEING 401(K)"
    account_number     TEXT,                    -- resolved from hist_f.account_name at load time
    trade_date         DATE    NOT NULL,         -- "Date" column
    investment         TEXT    NOT NULL,         -- fund name, e.g. "TARGET DATE 2035"
    transaction_type   TEXT    NOT NULL,         -- "Contributions", etc.
    amount             NUMERIC,
    shares              NUMERIC,                 -- "Shares/Unit" column
    source_file        TEXT,
    loaded_at          TIMESTAMP NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_hist_401k_contrib_natural_key
    ON hist_401k_contrib (plan_name, trade_date, investment, transaction_type, amount, shares);
CREATE INDEX IF NOT EXISTS ix_hist_401k_contrib_acct ON hist_401k_contrib(account_number, trade_date);

INSERT INTO ref_load_files
    (source_dir, file_type, target_tab, week_day, file_time,
     enabled, optional, rows_should_match, target_table)
VALUES
    ('C:\Ashok\Investing\Stocks\F401K\Archive', 'F401K',
     '401k_contrib', 'SUN', TIME '16:00:00',
     TRUE, TRUE, FALSE, 'hist_401k_contrib')
ON CONFLICT (file_type, week_day, file_time) DO NOTHING;



-- -----------------------------------------------------

-- drv_realized_gain - FIFO-matched realized gain per sell event.

-- One row per sell event in {hist_cst, hist_ft}; the

-- `lots_consumed` JSONB column carries the per-lot detail (buy_date, shares,

-- cost_per_share) so audits can drill into how the gain was computed.

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS drv_realized_gain (

    source             TEXT NOT NULL,           -- 'CS' or 'F'

    account            TEXT NOT NULL,

    symbol             TEXT NOT NULL,

    sell_date          DATE NOT NULL,

    shares_sold        NUMERIC NOT NULL,

    sell_proceeds      NUMERIC,                 -- net of fees / commission

    cost_basis         NUMERIC,                 -- sum of matched buy lot costs

    realized_gain      NUMERIC,                 -- proceeds - cost_basis

    realized_gain_pct  NUMERIC,

    holding_days_avg   NUMERIC,                 -- avg holding period (weighted by shares)

    is_long_term       BOOLEAN,                 -- TRUE iff every matched lot held > 365 days

    lots_consumed      JSONB,                   -- [{buy_date, shares, cost_per_share, src_file}, ...]

    computed_at        TIMESTAMP NOT NULL DEFAULT now(),

    PRIMARY KEY (source, account, symbol, sell_date, shares_sold)

);

-- MIGRATED TO tos_symbol: CREATE INDEX IF NOT EXISTS ix_drv_realized_gain_sym  ON drv_realized_gain(symbol, sell_date);

CREATE INDEX IF NOT EXISTS ix_drv_realized_gain_date ON drv_realized_gain(sell_date);

CREATE INDEX IF NOT EXISTS ix_drv_realized_gain_acct ON drv_realized_gain(account, sell_date);



-- -----------------------------------------------------
-- drv_realized_gain_estimate  <- PROVISIONAL partial-sale gain/loss,
-- computed from CS/F snapshot qty diffs (etl/mark_sales.py) for the gap
-- between "position size dropped" and "the real CST/FT transaction file
-- confirms the sale". NOT FIFO — avg cost basis x that day's last price (was LOW until 2026-10-19)
-- (conservative fill proxy), so this number will NOT exactly match the
-- real drv_realized_gain figure. Auto-purged (etl/derive_realized.py) once
-- a real drv_realized_gain row covers the same account/symbol/date gap —
-- never mixed into drv_realized_gain itself.
-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS drv_realized_gain_estimate (

    source                 TEXT NOT NULL,           -- 'CS' or 'F'

    account                TEXT NOT NULL,

    tos_symbol             TEXT NOT NULL,

    snapshot_date          DATE NOT NULL,            -- snapshot that first showed the qty drop

    prev_snapshot_date     DATE NOT NULL,

    shares_sold_est        NUMERIC NOT NULL,         -- qty_prev - qty_curr

    cost_per_share_prev    NUMERIC,                  -- prior snapshot's avg cost basis per share

    low_price              NUMERIC,                  -- sale price used (day's last price; was low)

    proceeds_est           NUMERIC,                  -- shares_sold_est * low_price

    cost_basis_est         NUMERIC,                  -- shares_sold_est * cost_per_share_prev

    realized_gain_est      NUMERIC,                  -- proceeds_est - cost_basis_est

    realized_gain_pct_est  NUMERIC,

    computed_at            TIMESTAMP NOT NULL DEFAULT now(),

    PRIMARY KEY (source, account, tos_symbol, snapshot_date)

);

CREATE INDEX IF NOT EXISTS ix_drv_realized_gain_estimate_date ON drv_realized_gain_estimate(snapshot_date);

CREATE INDEX IF NOT EXISTS ix_drv_realized_gain_estimate_acct ON drv_realized_gain_estimate(account, snapshot_date);

-- prev_mark_price/sold_move_est added 2026-08-27: the "Today's Gain" KPI and
-- Dashboard Cumulative P&L chart use a DIFFERENT figure than realized_gain_est
-- -- the day's mark-to-market move on shares no longer held (sell price vs.
-- YESTERDAY's price, not vs. cost basis) -- mirroring get_portfolio_summary's
-- real cs_sold_move CTE (api/routers/dash.py). prev_mark_price is that prior
-- snapshot's own price/last_price; sold_move_est = shares_sold_est *
-- (low_price - prev_mark_price).
ALTER TABLE drv_realized_gain_estimate ADD COLUMN IF NOT EXISTS prev_mark_price NUMERIC;
ALTER TABLE drv_realized_gain_estimate ADD COLUMN IF NOT EXISTS sold_move_est   NUMERIC;


-- -----------------------------------------------------
-- drv_dividend_income  <- gross dividend income per (source, account,
-- symbol, pay_date, leg), derived from {hist_cst, hist_ft} the same way
-- drv_realized_gain is (etl/derive_dividend_income.py, triggered right
-- alongside derive_realized_gain in etl/etl_load.py). Not FIFO -- a
-- straight filter+classify of the transaction tables, no lot matching.
--
-- "Gross" = cash-received dividends PLUS dividend-reinvestment (DRIP)
-- amounts. Both brokers record a DRIP leg as a BUY-tagged row (never
-- tagged as a dividend), so summing only dividend-tagged rows silently
-- undercounts income for any symbol with DRIP on. Each leg is its own row
-- (is_reinvested flag) so the cash-vs-reinvested split stays auditable;
-- summing both gives the figure a 1099-DIV would report. User: "track it"
-- (dividends), confirmed "gross income" over "cash-received only" --
-- 2026-09-05.
-- -----------------------------------------------------
CREATE TABLE IF NOT EXISTS drv_dividend_income (
    source         TEXT NOT NULL,           -- 'CS' or 'F'
    account        TEXT NOT NULL,
    tos_symbol     TEXT NOT NULL,
    pay_date       DATE NOT NULL,
    amount         NUMERIC NOT NULL,        -- gross $ for this leg (always > 0)
    is_reinvested  BOOLEAN NOT NULL DEFAULT FALSE,  -- TRUE = DRIP leg, FALSE = cash-received
    raw_action     TEXT,                    -- original broker action text, for audit
    computed_at    TIMESTAMP NOT NULL DEFAULT now(),
    PRIMARY KEY (source, account, tos_symbol, pay_date, amount, is_reinvested)
);
CREATE INDEX IF NOT EXISTS ix_drv_dividend_income_date ON drv_dividend_income(pay_date);
CREATE INDEX IF NOT EXISTS ix_drv_dividend_income_acct ON drv_dividend_income(account, pay_date);
CREATE INDEX IF NOT EXISTS ix_drv_dividend_income_sym  ON drv_dividend_income(tos_symbol, pay_date);


-- -----------------------------------------------------

-- hist_etfchg  <- etfchg tab

-- (action / chg / wt / date2 / wt2 / ma_ref / imported_date dropped by 35.)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS hist_etfchg (

    event_date    DATE NOT NULL,

    symbol        TEXT NOT NULL,

    tos_symbol    TEXT,

    description   TEXT,

    outlook       TEXT,

    change_str    TEXT,

    loaded_at     TIMESTAMP NOT NULL DEFAULT now(),

    source_file   TEXT,

    PRIMARY KEY (event_date, symbol)

);

ALTER TABLE hist_etfchg ADD COLUMN IF NOT EXISTS tos_symbol TEXT;


-- -----------------------------------------------------

-- hist_iichg  <- IIchg tab

-- (action / chg / miss / mos / imported_date dropped by 35.)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS hist_iichg (

    event_date    DATE NOT NULL,

    symbol        TEXT NOT NULL,

    tos_symbol    TEXT,

    outlook       TEXT,

    description   TEXT,

    change_str    TEXT,

    loaded_at     TIMESTAMP NOT NULL DEFAULT now(),

    source_file   TEXT,

    PRIMARY KEY (event_date, symbol)

);

ALTER TABLE hist_iichg ADD COLUMN IF NOT EXISTS tos_symbol TEXT;


-- -----------------------------------------------------

-- hist_ps  <- ps tab

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS hist_ps (

    snapshot_date    DATE NOT NULL,

    ticker           TEXT NOT NULL,

    tos_symbol       TEXT,

    rank             NUMERIC,

    wk_ago           NUMERIC,

    mn_ago           NUMERIC,

    date_added       DATE,

    asset_class      TEXT,

    position_sizing  TEXT,

    loaded_at        TIMESTAMP NOT NULL DEFAULT now(),

    source_file      TEXT,

    PRIMARY KEY (snapshot_date, ticker)

);

ALTER TABLE hist_ps ADD COLUMN IF NOT EXISTS tos_symbol TEXT;

-- hist_goany  <- Hedgeye "10 ETF Go-Anywhere Portfolio" email (email-only feed).
-- One row per ETF per email-date; status 'open' (current positions) or 'closed'
-- (last-90-days). Behaves like PS: membership of the open list drives the
-- source action (new -> ADD, dropped -> REMOVE). slot_no is display only.
CREATE TABLE IF NOT EXISTS hist_goany (
    snapshot_date    DATE NOT NULL,
    symbol           TEXT NOT NULL,
    status           TEXT NOT NULL,          -- 'open' | 'closed'
    tos_symbol       TEXT,
    slot_no          INTEGER,
    name             TEXT,
    asset_class      TEXT,
    entry_price      NUMERIC,
    total_return     NUMERIC,                -- percent, e.g. 7.78
    date_added       DATE,
    date_removed     DATE,
    message_id       TEXT,
    loaded_at        TIMESTAMP NOT NULL DEFAULT now(),
    source_file      TEXT,
    PRIMARY KEY (snapshot_date, symbol, status)
);
CREATE INDEX IF NOT EXISTS ix_hist_goany_tos_symbol ON hist_goany(tos_symbol, snapshot_date);





-- =====================================================

-- 3. Meta tables (meta_*)

-- =====================================================



-- -----------------------------------------------------

-- meta_etl_run

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS meta_etl_run (

    run_id        BIGSERIAL PRIMARY KEY,

    started_at    TIMESTAMP NOT NULL DEFAULT now(),

    finished_at   TIMESTAMP,

    file_path     TEXT,

    file_type     TEXT,

    target_tab    TEXT,

    rows_read     INTEGER,

    rows_inserted INTEGER,

    rows_skipped  INTEGER,

    skip_reasons  JSONB,

    status        TEXT,

    error_msg     TEXT

);

CREATE INDEX IF NOT EXISTS ix_meta_etl_run_started ON meta_etl_run(started_at DESC);

CREATE INDEX IF NOT EXISTS ix_meta_etl_run_file    ON meta_etl_run(file_path);



-- -----------------------------------------------------

-- meta_file_processed

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS meta_file_processed (

    file_path     TEXT PRIMARY KEY,

    file_mtime    REAL NOT NULL,

    file_type     TEXT,

    target_tab    TEXT,

    file_date     DATE,

    processed_at  TIMESTAMP NOT NULL DEFAULT now(),

    last_run_id   BIGINT REFERENCES meta_etl_run(run_id) ON DELETE SET NULL

);

ALTER TABLE IF EXISTS meta_file_processed

    DROP COLUMN IF EXISTS file_hash;

ALTER TABLE IF EXISTS meta_file_processed

    ADD COLUMN IF NOT EXISTS source_kind TEXT NOT NULL DEFAULT 'file';



-- -----------------------------------------------------

-- meta_file_origin  (email-rendered files registry)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS meta_file_origin (

    file_path   TEXT PRIMARY KEY,

    source_kind TEXT NOT NULL DEFAULT 'email',

    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()

);



-- -----------------------------------------------------

-- meta_cleanup_policy

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS meta_cleanup_policy (

    table_name      TEXT PRIMARY KEY,

    date_column     TEXT NOT NULL,

    retention_days  INTEGER NOT NULL DEFAULT 365,

    enabled         BOOLEAN NOT NULL DEFAULT TRUE,

    notes           TEXT,

    updated_at      TIMESTAMP NOT NULL DEFAULT now()

);



-- -----------------------------------------------------

-- meta_cleanup_history

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS meta_cleanup_history (

    cleanup_id          BIGSERIAL PRIMARY KEY,

    table_name          TEXT NOT NULL,

    deleted_before_date DATE NOT NULL,

    rows_deleted        INTEGER NOT NULL,

    run_at              TIMESTAMP NOT NULL DEFAULT now()

);

CREATE INDEX IF NOT EXISTS ix_meta_cleanup_history_table ON meta_cleanup_history(table_name, run_at DESC);



-- -----------------------------------------------------

-- meta_derived_run

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS meta_derived_run (

    run_id        BIGSERIAL PRIMARY KEY,

    started_at    TIMESTAMP NOT NULL DEFAULT now(),

    finished_at   TIMESTAMP,

    as_of_date    DATE NOT NULL,

    target_table  TEXT NOT NULL,

    rows_built    INTEGER,

    status        TEXT,

    error_msg     TEXT,

    parent_run_id BIGINT REFERENCES meta_etl_run(run_id) ON DELETE SET NULL

);

CREATE INDEX IF NOT EXISTS ix_meta_derived_run_date ON meta_derived_run(as_of_date, target_table);



-- -----------------------------------------------------

-- meta_scheduler_log

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS meta_scheduler_log (

    log_id        BIGSERIAL PRIMARY KEY,

    logged_at     TIMESTAMP NOT NULL DEFAULT now(),

    message       TEXT NOT NULL,

    log_level     TEXT DEFAULT 'INFO',

    file_name     TEXT

);

CREATE INDEX IF NOT EXISTS ix_meta_scheduler_log_logged_at ON meta_scheduler_log(logged_at DESC);



-- Add file_name column to existing installs

ALTER TABLE IF EXISTS meta_scheduler_log

    ADD COLUMN IF NOT EXISTS file_name TEXT;



-- -----------------------------------------------------

-- meta_warning - per-screen UI warnings (notification bar)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS meta_warning (

    id          BIGSERIAL PRIMARY KEY,

    screen      TEXT      NOT NULL,

    as_of_date  DATE,

    symbol      TEXT,

    severity    TEXT      NOT NULL DEFAULT 'warning',

    code        TEXT,

    message     TEXT      NOT NULL,

    created_at  TIMESTAMP NOT NULL DEFAULT now()

);

CREATE INDEX IF NOT EXISTS ix_meta_warning_screen

    ON meta_warning(screen, as_of_date);

ALTER TABLE meta_warning ADD COLUMN IF NOT EXISTS tos_symbol TEXT;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'meta_warning' AND column_name = 'symbol') THEN
        UPDATE meta_warning SET tos_symbol = symbol WHERE tos_symbol IS NULL AND symbol IS NOT NULL;
        ALTER TABLE meta_warning DROP COLUMN symbol;
    END IF;
END $$;


-- =====================================================

-- 4. Derived tables (drv_*)

-- (Only the tables still alive after migrations 28-34.)

-- =====================================================



-- -----------------------------------------------------

-- drv_td - per-row derivations from TD

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS drv_td (

    snapshot_date     DATE NOT NULL,

    symbol            TEXT NOT NULL,

    sequence          INTEGER NOT NULL,

    bb_bot_15d        NUMERIC,

    bb_bot_7d         NUMERIC,

    bb_bot_3d         NUMERIC,

    bb_bot_prev       NUMERIC,

    bb_top_15d        NUMERIC,

    bb_top_7d         NUMERIC,

    bb_top_3d         NUMERIC,

    bb_top_prev       NUMERIC,

    iv_percentile     NUMERIC,

    hv_percentile     NUMERIC,

    range_compression NUMERIC,

    d_rsi             NUMERIC,

    d_rsi3            NUMERIC,

    d_rsi7            NUMERIC,

    d_rsi_direction   NUMERIC,

    d_hv              NUMERIC,

    d_hv3             NUMERIC,

    d_hv7             NUMERIC,

    d_hv_direction    NUMERIC,

    d_iv              NUMERIC,

    d_iv3             NUMERIC,

    d_iv7             NUMERIC,

    d_iv_direction    NUMERIC,

    d_ivp3            NUMERIC,

    d_ivp7            NUMERIC,

    d_ivp_direction   NUMERIC,

    d_ivp_max10       NUMERIC,

    d_iv_to_hv        NUMERIC,

    d_vlt_rule_code   TEXT,

    d_vlt_caution     TEXT,

    computed_at       TIMESTAMP NOT NULL DEFAULT now(),

    source_run_id     BIGINT,

    PRIMARY KEY (snapshot_date, symbol, sequence),

    FOREIGN KEY (snapshot_date, symbol, sequence)

        REFERENCES hist_td(snapshot_date, symbol, sequence)

        ON DELETE CASCADE

);

-- MIGRATED TO tos_symbol: CREATE INDEX IF NOT EXISTS ix_drv_td_symbol ON drv_td(symbol, snapshot_date);



-- -----------------------------------------------------

-- drv_tw - per-row derivations from TW

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS drv_tw (

    snapshot_date              DATE NOT NULL,

    symbol                     TEXT NOT NULL,

    sequence                   INTEGER NOT NULL,

    fcf                        NUMERIC,

    sma_20_d                   NUMERIC,

    sma_50_d                   NUMERIC,

    sma_200_d                  NUMERIC,

    w_volume                   BIGINT,

    avg_vlm_10d_d              NUMERIC,

    avg_vlm_3m_d               NUMERIC,

    vlm_rate_change_d          NUMERIC,

    w_vlm_expn_ratio           NUMERIC,

    w_prior_day_vlm_expn_ratio NUMERIC,

    change_pct_d               NUMERIC,

    last_price_d               NUMERIC,

    w_price_wk_ago             NUMERIC,

    w_pct_change_wk            NUMERIC,

    w_vlm_rule_desc            TEXT,

    a_macd_brr                 NUMERIC,

    a_macdh_d_brr              NUMERIC,

    earnings_days_d            NUMERIC,

    computed_at                TIMESTAMP NOT NULL DEFAULT now(),

    source_run_id              BIGINT,

    PRIMARY KEY (snapshot_date, symbol, sequence),

    FOREIGN KEY (snapshot_date, symbol, sequence)

        REFERENCES hist_tw(snapshot_date, symbol, sequence)

        ON DELETE CASCADE

);

-- MIGRATED TO tos_symbol: CREATE INDEX IF NOT EXISTS ix_drv_tw_symbol ON drv_tw(symbol, snapshot_date);



-- -----------------------------------------------------

-- drv_to - per-row derivations from TO (TOS Other - fundamentals)

-- 2026-05-28: Computes market_cap_num from hist_to.market_cap_str

-- Format: "71,783 M" → 71783000000 (value in dollars)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS drv_to (

    snapshot_date     DATE NOT NULL,

    symbol            TEXT NOT NULL,

    sequence          INTEGER NOT NULL DEFAULT 0,

    market_cap_num    NUMERIC,

    computed_at       TIMESTAMP NOT NULL DEFAULT now(),

    source_run_id     BIGINT,

    PRIMARY KEY (snapshot_date, symbol, sequence),

    FOREIGN KEY (snapshot_date, symbol, sequence)

        REFERENCES hist_to(snapshot_date, symbol, sequence)

        ON DELETE CASCADE

);

-- MIGRATED TO tos_symbol: CREATE INDEX IF NOT EXISTS ix_drv_to_symbol ON drv_to(symbol, snapshot_date);



-- -----------------------------------------------------

-- drv_source_standing — canonical per-source standing layer (2026-06-13)
-- One row per (as_of_date, source_code, tos_symbol). Only on_list=TRUE rows
-- are written (absence = removed). Built by etl/derive_source_standing.py
-- BEFORE the action and signal consumers. Idempotent per as_of_date.
-- Sources: SSS | ETF | II | PS | RR | CALL

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS drv_source_standing (

    as_of_date    DATE     NOT NULL,
    source_code   TEXT     NOT NULL,
    tos_symbol    TEXT     NOT NULL,
    snapshot_date DATE,
    on_list       BOOLEAN  NOT NULL DEFAULT TRUE,
    weight        NUMERIC,
    rank          NUMERIC,
    raw_value     NUMERIC,
    signal_sign   INTEGER,
    rank_hl       NUMERIC,
    outlook       TEXT,
    modifier      TEXT,
    source_run_id BIGINT,

    PRIMARY KEY (as_of_date, source_code, tos_symbol)

);

CREATE INDEX IF NOT EXISTS ix_drv_src_standing_date
    ON drv_source_standing(as_of_date, source_code);

CREATE INDEX IF NOT EXISTS ix_drv_src_standing_sym
    ON drv_source_standing(tos_symbol, as_of_date);



-- drv_sss RETIRED 2026-06-13 — table dropped; data now in drv_source_standing.

-- Migration: drop drv_sss if it still exists on older databases.

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
             WHERE table_name = 'drv_sss' AND table_type = 'BASE TABLE') THEN
    DROP TABLE drv_sss CASCADE;
    RAISE NOTICE 'drv_sss dropped (retired 2026-06-13)';
  END IF;
END $$;



-- -----------------------------------------------------

-- drv_y - converted float and shares outstanding from hist_y strings

-- Converts hist_y.float_str and hist_y.shares_out_str from text to NUMERIC.
-- Built by etl/derive.py::derive_y, idempotent per snapshot_date.

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS drv_y (

    snapshot_date   DATE NOT NULL,

    tos_symbol      TEXT NOT NULL,

    float           NUMERIC,

    shares_out      NUMERIC,

    computed_at     TIMESTAMP NOT NULL DEFAULT now(),

    source_run_id   BIGINT,

    PRIMARY KEY (snapshot_date, tos_symbol)

);

CREATE INDEX IF NOT EXISTS ix_drv_y_date ON drv_y(snapshot_date);

-- drv_quote - latest-source-wins consolidation of common quote fields.

-- For each (as_of_date, symbol) we merge candidate rows from hist_y,

-- hist_tl, hist_td. Per field, the row with the highest loaded_at and a

-- non-NULL value wins; NULL falls through to the next-latest source.

-- Built by etl/derive.py::derive_quote, idempotent per as_of_date.

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS drv_quote (

    as_of_date      DATE NOT NULL,

    symbol          TEXT NOT NULL,

    last_price      NUMERIC,

    net_chng        NUMERIC,

    pct_change      NUMERIC,

    open_price      NUMERIC,

    high_price      NUMERIC,

    low_price       NUMERIC,

    rsi             NUMERIC,

    imp_volatility  NUMERIC,

    iv_to_hv_discount INTEGER,      -- (1 - IV/HV)*100: positive = IV cheap vs HV, negative = IV expensive

    export_date     DATE,

    export_time     TEXT,

    loaded_at       TIMESTAMP,

    source          TEXT,           -- feed that provided last_price: 'Y' | 'TL' | 'TD'

    derived_at      TIMESTAMP NOT NULL DEFAULT now(),

    PRIMARY KEY (as_of_date, symbol)

);

-- drv_quote.source added 2026-06-05 — which feed won last_price (debug 0 high/log etc.)
ALTER TABLE drv_quote ADD COLUMN IF NOT EXISTS source TEXT;
-- drv_quote.iv_to_hv renamed to iv_to_hv_discount 2026-06-17; formula changed to (1-IV/HV)*100
ALTER TABLE drv_quote ADD COLUMN IF NOT EXISTS iv_to_hv_discount INTEGER;
ALTER TABLE drv_quote DROP COLUMN IF EXISTS iv_to_hv;

-- drv_rr: derived risk range — hist_rr preferred, hist_td BB bands as fallback
CREATE TABLE IF NOT EXISTS drv_rr (
    as_of_date      DATE        NOT NULL,
    tos_symbol      TEXT        NOT NULL,
    lrr             NUMERIC,        -- Lower Risk Range (buy_trade or a_bb_bottom)
    trr             NUMERIC,        -- Top Risk Range  (sell_trade or a_bb_top)
    mrr             NUMERIC,        -- Midpoint (lrr + trr) / 2
    outlook         TEXT,           -- outlook from hist_rr (Bullish/Bearish/Neutral); NULL when BB fallback
    source          TEXT,           -- 'RR' or 'BB'
    source_run_id   BIGINT,
    derived_at      TIMESTAMP NOT NULL DEFAULT now(),
    PRIMARY KEY (as_of_date, tos_symbol)
);

CREATE INDEX IF NOT EXISTS ix_drv_rr_sym ON drv_rr(tos_symbol, as_of_date);

ALTER TABLE drv_rr ADD COLUMN IF NOT EXISTS outlook TEXT;

-- Add export_date, export_time, and loaded_at columns if they don't exist (migration for existing tables)

DO $$

BEGIN

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns

                  WHERE table_name='drv_quote' AND column_name='export_date') THEN

    ALTER TABLE drv_quote ADD COLUMN export_date DATE;

  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns

                  WHERE table_name='drv_quote' AND column_name='export_time') THEN

    ALTER TABLE drv_quote ADD COLUMN export_time TEXT;

  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns

                  WHERE table_name='drv_quote' AND column_name='loaded_at') THEN

    ALTER TABLE drv_quote ADD COLUMN loaded_at TIMESTAMP;

  END IF;

END $$;



-- Drop snapshot_date column if it exists (was added outside baseline.sql, not used)

ALTER TABLE drv_quote DROP COLUMN IF EXISTS snapshot_date;



-- Add tos_symbol to drv_quote (migration for tos_symbol normalization)

DO $$

BEGIN

  IF NOT EXISTS (SELECT 1 FROM information_schema.columns

                  WHERE table_name='drv_quote' AND column_name='tos_symbol') THEN

    ALTER TABLE drv_quote ADD COLUMN tos_symbol TEXT;

  END IF;

END $$;



-- MIGRATED TO tos_symbol: CREATE INDEX IF NOT EXISTS ix_drv_quote_symbol ON drv_quote(symbol);

CREATE INDEX IF NOT EXISTS ix_drv_quote_tos_symbol ON drv_quote(tos_symbol);



-- -----------------------------------------------------

-- drv_ma - master aggregation per (as_of_date, symbol)

-- (Migration 16 rolled back the experimental JG..NO atomic-input columns;

--  those live in drv_cat_atomic_input.)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS drv_ma (

    as_of_date         DATE NOT NULL,

    symbol             TEXT NOT NULL,

    description        TEXT,

    sector             TEXT,

    asset_class        TEXT,

    sub_asset_class    TEXT,

    equity_sector      TEXT,

    tl_date            DATE,

    last_price         NUMERIC,

    rsi                NUMERIC,

    imp_volatility     NUMERIC,

    volume             BIGINT,

    vlm_projected      NUMERIC,

    td_date            DATE,

    iv_percentile      NUMERIC,

    hv_percentile      NUMERIC,

    range_compression  NUMERIC,

    d_iv_to_hv         NUMERIC,

    d_vlt_caution      TEXT,

    a_trend_value      NUMERIC,

    a_trade_value      NUMERIC,

    a_bb_top           NUMERIC,

    a_bb_bottom        NUMERIC,

    a_bb_streak        NUMERIC,

    tw_date            DATE,

    a_macd_brr         NUMERIC,

    a_macdh_d_brr      NUMERIC,

    earnings_days      NUMERIC,

    sma_20             NUMERIC,

    sma_50             NUMERIC,

    sma_200            NUMERIC,

    market_cap_str     TEXT,

    beta               NUMERIC,

    pe_ratio           NUMERIC,

    eps                NUMERIC,

    div_yield          NUMERIC,

    rr_date            DATE,

    rr_buy_trade       NUMERIC,

    rr_sell_trade      NUMERIC,

    rr_outlook         TEXT,

    rr_brr             NUMERIC,

    call_outlook       TEXT,

    call_modifier      TEXT,

    call_weight        NUMERIC,

    etf_outlook        TEXT,

    etf_brr            NUMERIC,

    etf_trr            NUMERIC,

    ii_outlook         TEXT,

    ii_weight          NUMERIC,

    SSS_signal         NUMERIC,

    SSS_signal_sign    NUMERIC,

    SSS_rank_hl        NUMERIC,

    held_qty_fid       NUMERIC,

    held_qty_cs        NUMERIC,

    pct_brr            NUMERIC,

    macdh_direction    NUMERIC,

    macd_direction     NUMERIC,

    bb_direction       NUMERIC,

    bbthresh_crossover NUMERIC,

    trade_cross_over   NUMERIC,

    trade_rule         NUMERIC,

    trend_cross_over   NUMERIC,

    trend_rule         NUMERIC,

    trend_trade_dep_rule NUMERIC,

    trade_trend_relation NUMERIC,

    trade_trend_relation_neg NUMERIC,

    brr_pct_dir        NUMERIC,

    trend_below_trr    NUMERIC,

    lrr_above_trade    NUMERIC,

    ivrule             NUMERIC,

    three_m_long       NUMERIC,

    perf1d_sd_neg      NUMERIC,

    perf_sd_rule       NUMERIC,

    perf_sd_rule_neg   NUMERIC,

    perf3d_rule_neg    NUMERIC,

    bb_bull_rule       NUMERIC,

    bb_bull_puts       NUMERIC,

    macd_and_h_rule    NUMERIC,

    macd_and_h_rule_puts NUMERIC,

    overbought_neg     NUMERIC,

    outlook_3wk_neg    NUMERIC,

    outlook_3wk_days_neg NUMERIC,

    bull_rule          NUMERIC,

    bull_rule_neg      NUMERIC,

    perfourbull_rule   NUMERIC,

    perfourbull_rule_neg NUMERIC,

    dma_50_crossover   NUMERIC,

    dma_200_crossover  NUMERIC,

    trade_close_to_brr NUMERIC,

    trade_close_to_trr NUMERIC,

    up_resistance      NUMERIC,

    down_resistance    NUMERIC,

    vs_lt_outlook_rule NUMERIC,

    short_term_outlook_bullish NUMERIC,

    short_term_outlook_bearish NUMERIC,

    overbought         NUMERIC,

    computed_at        TIMESTAMP NOT NULL DEFAULT now(),

    source_run_id      BIGINT,

    PRIMARY KEY (as_of_date, symbol)

);

-- MIGRATED TO tos_symbol: CREATE INDEX IF NOT EXISTS ix_drv_ma_symbol ON drv_ma(symbol, as_of_date);



-- -----------------------------------------------------

-- drv_dash - mirrors Dash tab

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS drv_dash (

    as_of_date       DATE NOT NULL,

    section          TEXT NOT NULL,

    symbol           TEXT NOT NULL,

    description      TEXT,

    last_price       NUMERIC,

    a_trend_value    NUMERIC,

    a_trade_value    NUMERIC,

    pct_brr          NUMERIC,

    rr_outlook       TEXT,

    rr_brr           NUMERIC,

    call_outlook     TEXT,

    sector           TEXT,

    asset_class      TEXT,

    threshold_low    NUMERIC,

    threshold_high   NUMERIC,

    zone_signal      TEXT,

    computed_at      TIMESTAMP NOT NULL DEFAULT now(),

    source_run_id    BIGINT,

    PRIMARY KEY (as_of_date, section, symbol)

);

CREATE INDEX IF NOT EXISTS ix_drv_dash_date ON drv_dash(as_of_date);

ALTER TABLE drv_dash ADD COLUMN IF NOT EXISTS tos_symbol TEXT;


-- -----------------------------------------------------

-- drv_stks - per-symbol actionable rollup

-- (Migration 10 added triggered_atomic_ids / triggered_composite_ids /

--  triggered_group_ids columns.)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS drv_stks (

    as_of_date              DATE NOT NULL,

    symbol                  TEXT NOT NULL,

    description             TEXT,

    sector                  TEXT,

    asset_class             TEXT,

    last_price              NUMERIC,

    a_trend_value           NUMERIC,

    a_trade_value           NUMERIC,

    pct_brr                 NUMERIC,

    rr_outlook              TEXT,

    rr_brr                  NUMERIC,

    call_outlook            TEXT,

    call_modifier           TEXT,

    etf_outlook             TEXT,

    ii_outlook              TEXT,

    SSS_signal_sign         NUMERIC,

    iv_percentile           NUMERIC,

    rsi                     NUMERIC,

    earnings_days           NUMERIC,

    market_cap_str          TEXT,

    composite_outlook       NUMERIC,

    composite_label         TEXT,

    triggered_atomic_ids    JSONB,

    triggered_composite_ids JSONB,

    triggered_group_ids     JSONB,

    computed_at             TIMESTAMP NOT NULL DEFAULT now(),

    source_run_id           BIGINT,

    PRIMARY KEY (as_of_date, symbol)

);

CREATE INDEX IF NOT EXISTS ix_drv_stks_date ON drv_stks(as_of_date);

ALTER TABLE drv_stks ADD COLUMN IF NOT EXISTS tos_symbol TEXT;

-- -----------------------------------------------------

-- drv_dash_summary - one row per as_of_date

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS drv_dash_summary (

    as_of_date          DATE PRIMARY KEY,

    total_symbols       INTEGER,

    n_bullish           INTEGER,

    n_bearish           INTEGER,

    n_neutral           INTEGER,

    avg_brr             NUMERIC,

    n_in_zone           INTEGER,

    n_out_of_zone       INTEGER,

    n_above_trend       INTEGER,

    n_below_trend       INTEGER,

    next_econ_event     TEXT,

    next_econ_event_dt  DATE,

    next_holiday        TEXT,

    next_holiday_dt     DATE,

    computed_at         TIMESTAMP NOT NULL DEFAULT now(),

    source_run_id       BIGINT

);



-- -----------------------------------------------------

-- drv_missing_symbols

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS drv_missing_symbols (

    as_of_date    DATE NOT NULL,

    symbol        TEXT NOT NULL,

    found_in      TEXT,

    computed_at   TIMESTAMP NOT NULL DEFAULT now(),

    source_run_id BIGINT,

    PRIMARY KEY (as_of_date, symbol)

);

CREATE INDEX IF NOT EXISTS ix_drv_missing_date ON drv_missing_symbols(as_of_date);

ALTER TABLE drv_missing_symbols ADD COLUMN IF NOT EXISTS tos_symbol TEXT;


-- -----------------------------------------------------

-- drv_cat_atomic_input - the rule-engine atomic-input layer.

-- (Sole survivor of the drv_cat_* sweep in migrations 33 and 34.)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS drv_cat_atomic_input (

    as_of_date         DATE NOT NULL,

    symbol             TEXT NOT NULL,

    macdh_direction                          NUMERIC,

    macd_direction                           NUMERIC,

    bb_direction                             NUMERIC,

    bb_threshold                             NUMERIC,

    bbthresh_co_days                         NUMERIC,

    bbthresh_co_days2                        NUMERIC,

    trade_cross_over                         NUMERIC,

    trade_rule                               NUMERIC,

    not_trade_rule                           NUMERIC,

    trend_cross_over                         NUMERIC,

    trend_rule                               NUMERIC,

    not_trend_rule                           NUMERIC,

    trend_trade_dep_rule                     NUMERIC,

    trtn_relation                            NUMERIC,

    not_trtn_relation                        NUMERIC,

    trade_trend_sd_rule                      NUMERIC,

    bb_rng_strk_rule                         NUMERIC,

    bull_rr_action                           NUMERIC,

    not_bull_rr_action                       NUMERIC,

    td_tn_bb_rr_action                       NUMERIC,

    brrpct_rule                              NUMERIC,

    brrpct_lrr                               NUMERIC,

    brrpct_r2                                NUMERIC,

    brrpct_lrr2                              NUMERIC,

    brrpct_trr                               NUMERIC,

    brrpct_puts                              NUMERIC,

    brrpct_trr_puts                          NUMERIC,

    brrpct_dir                               NUMERIC,

    high_trr                                 NUMERIC,

    low_lrr                                  NUMERIC,

    trend_below_trr                          NUMERIC,

    lrr_above_trade                          NUMERIC,

    trr_idx                                  NUMERIC,

    mrr_idx                                  NUMERIC,

    lrr_idx                                  NUMERIC,

    hvabsolute                               NUMERIC,

    ivabsolute                               NUMERIC,

    ivpercentile                             NUMERIC,

    ivpercentile_puts                        NUMERIC,

    hvpercentile                             NUMERIC,

    hvpercentile_puts                        NUMERIC,

    ivhv                                     NUMERIC,

    ivhv_puts                                NUMERIC,

    ivrule                                   NUMERIC,

    rsi_rule                                 NUMERIC,

    rsi_top                                  NUMERIC,

    rsi_puts                                 NUMERIC,

    "3m_low_rule"                            NUMERIC,

    "3m_low_days_rule"                       NUMERIC,

    "3mn_high_rule"                          NUMERIC,

    "3mn_high_days_rule"                     NUMERIC,

    "3m_long"                                NUMERIC,

    perf3mn_sd_rule                          NUMERIC,

    perf2m_sd_rule                           NUMERIC,

    perf3wk_sd_rule                          NUMERIC,

    perf2wk_sd_rule                          NUMERIC,

    perf3d_sd_rule                           NUMERIC,

    perf1d_sd_rule                           NUMERIC,

    not_perf1d_sd                            NUMERIC,

    perf3d_sd_1off                           NUMERIC,

    perf_sd_rule                             NUMERIC,

    not_perf_sd_rule                         NUMERIC,

    not_perf3d_rule                          NUMERIC,

    bbhighlow_sd_rule                        NUMERIC,

    bbhighlow_days_rule                      NUMERIC,

    bbstreak_rule                            NUMERIC,

    bbstreakrule1                            NUMERIC,

    bbstreak_rule2                           NUMERIC,

    bbstreak_days_rule                       NUMERIC,

    bbstreak_days_rule2                      NUMERIC,

    bbstreak_days_rule3                      NUMERIC,

    bbstreak_days_rule4                      NUMERIC,

    bb_bull_rule                             NUMERIC,

    bb_bull_puts                             NUMERIC,

    bbhighdays                               NUMERIC,

    bblowdays                                NUMERIC,

    macd_rule                                NUMERIC,

    macdh_rule                               NUMERIC,

    macd_and_h_rule                          NUMERIC,

    macd_brr_puts                            NUMERIC,

    macdh_brr_puts                           NUMERIC,

    macd_and_h_rule_puts                     NUMERIC,

    macdh_days                               NUMERIC,

    macdh_days2                              NUMERIC,

    overbought                               NUMERIC,

    not_overbought                           NUMERIC,

    "3mn_outlook"                            NUMERIC,

    "3mn_outlook_days"                       NUMERIC,

    "3wk_outlook"                            NUMERIC,

    "3wk_outlook_days"                       NUMERIC,

    not_3wk_ol                               NUMERIC,

    not_3wk_ol_days                          NUMERIC,

    bull                                     NUMERIC,

    not_bull                                 NUMERIC,

    perforbull                               NUMERIC,

    not_perforbull                           NUMERIC,

    "50_dma_rule"                            NUMERIC,

    "50_dma_crossover"                       NUMERIC,

    "200_dma_rule"                           NUMERIC,

    "200_dma_crossover"                      NUMERIC,

    "52_wk_low_rule"                         NUMERIC,

    "52_wk_high_rule"                        NUMERIC,

    brrtrade                                 NUMERIC,

    trrtrade                                 NUMERIC,

    up_resistance                            NUMERIC,

    down_resistance                          NUMERIC,

    earnings                                 NUMERIC,

    vs_price                                 NUMERIC,

    vs_volume_spike                          NUMERIC,

    vs_volatility                            NUMERIC,

    vs_days                                  NUMERIC,

    vs_lt_outlook_rule                       NUMERIC,

    current_price_sd_rule                    NUMERIC,

    current_volume_rule                      NUMERIC,

    current_volatility_rule                  NUMERIC,

    short_term_oulook_if_lt_bullish          NUMERIC,

    short_term_oulook_if_lt_bearish          NUMERIC,

    source_run_id      BIGINT,

    computed_at        TIMESTAMPTZ DEFAULT now(),

    PRIMARY KEY (as_of_date, symbol)

);





-- =====================================================

-- 5. Param / lookup tables

-- =====================================================



-- -----------------------------------------------------

-- ref_param_lookup - multi-column lookup tables

-- (see comments in 07_schema_param.sql for table_name discriminators)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_param_lookup (

    table_name   TEXT NOT NULL,

    code         TEXT NOT NULL,

    short_name   TEXT,

    action       TEXT,

    seq          NUMERIC,

    description  TEXT,

    extra1       TEXT,

    extra2       TEXT,

    loaded_at    TIMESTAMP NOT NULL DEFAULT now(),

    PRIMARY KEY (table_name, code)

);

CREATE INDEX IF NOT EXISTS ix_ref_param_lookup_action ON ref_param_lookup(action);

-- td_tn_bb_rr_action: QR numeric value -> QS (action code) + QT (sort seq)
-- Source: Parm!AO (code), AQ (description/action), AR (seq). First match per code.
INSERT INTO ref_param_lookup (table_name, code, description, seq) VALUES
    ('td_tn_bb_rr_action', '-10', 'SA',  21),
    ('td_tn_bb_rr_action', '-9',  'STM', 20),
    ('td_tn_bb_rr_action', '-8',  'SS',  19),
    ('td_tn_bb_rr_action', '-7',  'SO',  12),
    ('td_tn_bb_rr_action', '-6',  'SW',  11),
    ('td_tn_bb_rr_action', '-5',  'SWW',  5),
    ('td_tn_bb_rr_action', '-1',  'SN',   3),
    ('td_tn_bb_rr_action', '0',   'N',    3),
    ('td_tn_bb_rr_action', '1',   'BN',   3),
    ('td_tn_bb_rr_action', '3',   'BC',  14),
    ('td_tn_bb_rr_action', '4',   'BRW',  5),
    ('td_tn_bb_rr_action', '5',   'BSW',  9),
    ('td_tn_bb_rr_action', '6',   'BW',  10),
    ('td_tn_bb_rr_action', '7',   'BR',  13),
    ('td_tn_bb_rr_action', '8',   'BMN', 15),
    ('td_tn_bb_rr_action', '9',   'BS',  16),
    ('td_tn_bb_rr_action', '10',  'BM',  18)
ON CONFLICT (table_name, code) DO NOTHING;


-- -----------------------------------------------------

-- ref_asset_allocation - Parm AF-AK

-- (units + maintain_min_position added by 21_actionable.)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_asset_allocation (

    category               TEXT PRIMARY KEY,

    min_pct                NUMERIC,

    max_pct                NUMERIC,

    min_dollar             NUMERIC,

    max_dollar             NUMERIC,

    units                  NUMERIC,

    maintain_min_position  BOOLEAN NOT NULL DEFAULT FALSE,

    loaded_at              TIMESTAMP NOT NULL DEFAULT now()

);





-- =====================================================

-- 6. Rule engine v2 tables (atomic + composite + outcome)

-- =====================================================



-- -----------------------------------------------------

-- ref_trig_atomic_rule

-- (Post 10..13: name_a/name_b/ma_source_sheet dropped, rule_name added,

--  category/intent_text/scoring_mode/score_params/deprecated_at added.)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_trig_atomic_rule (

    atomic_rule_id    INTEGER PRIMARY KEY,

    rule_name         TEXT,

    brkeout_from      NUMERIC,

    brkeout_to        NUMERIC,

    wt_below          NUMERIC,

    wt_between        NUMERIC,

    wt_above          NUMERIC,

    ma_column_name    TEXT,

    notes             TEXT,

    category          TEXT,

    intent_text       TEXT,

    scoring_mode      TEXT NOT NULL DEFAULT 'jump',

    score_params      JSONB,

    deprecated_at     TIMESTAMPTZ,

    loaded_at         TIMESTAMP NOT NULL DEFAULT now()

);



-- -----------------------------------------------------

-- ref_trig_composite_mapping

-- (10 added category/intent_text/precondition_expr/deprecated_at;

--  19 added member_kind/data_*/nested_composite_code/member_multiplier

--  and made atomic_rule_id nullable.)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_trig_composite_mapping (

    composite_rule_code   TEXT NOT NULL,

    atomic_rule_id        INTEGER,

    weight_override       NUMERIC,

    category              TEXT,

    intent_text           TEXT,

    precondition_expr     TEXT,

    deprecated_at         TIMESTAMPTZ,

    member_kind           TEXT NOT NULL DEFAULT 'atomic',

    data_column           TEXT,

    data_brkeout_from     NUMERIC,

    data_brkeout_to       NUMERIC,

    data_wt_below         NUMERIC,

    data_wt_between       NUMERIC,

    data_wt_above         NUMERIC,

    data_scoring_mode     TEXT DEFAULT 'jump',

    data_score_params     JSONB,

    nested_composite_code TEXT,

    member_multiplier     NUMERIC,

    active                BOOLEAN NOT NULL DEFAULT TRUE,

    condition_operator    VARCHAR(2),

    loaded_at             TIMESTAMP NOT NULL DEFAULT now(),

    PRIMARY KEY (composite_rule_code, atomic_rule_id),

    FOREIGN KEY (atomic_rule_id) REFERENCES ref_trig_atomic_rule(atomic_rule_id) ON DELETE CASCADE,

    CONSTRAINT member_kind_value_check CHECK (

        member_kind IN ('atomic', 'data', 'composite')

    ),

    CONSTRAINT member_kind_shape_check CHECK (

        (member_kind = 'atomic'    AND atomic_rule_id IS NOT NULL

                                   AND data_column IS NULL

                                   AND nested_composite_code IS NULL) OR

        (member_kind = 'data'      AND data_column IS NOT NULL

                                   AND atomic_rule_id IS NULL

                                   AND nested_composite_code IS NULL) OR

        (member_kind = 'composite' AND nested_composite_code IS NOT NULL

                                   AND atomic_rule_id IS NULL

                                   AND data_column IS NULL)

    )

);

ALTER TABLE ref_trig_composite_mapping ADD COLUMN IF NOT EXISTS condition_operator VARCHAR(2)
    CHECK (condition_operator IN ('>=','<=','>','<','='));

-- Gate / WATCH member roles (2026-06-03). A 'gate' member is mandatory (strict
-- AND, the legacy behavior); a 'watch' member is corroborating evidence that
-- contributes to score/display but does not by itself block firing. A composite
-- fires when ALL gates pass AND the watch evidence clears evidence_cutoff
-- (NULL cutoff = watch never blocks). evidence_cutoff is composite-level, stored
-- on every member row like the other shared composite metadata.
-- DEFAULT 'gate' on every existing row → zero behavior change until members are
-- reclassified (see db/migrate_member_watch_roles.sql). See docs/rule_engine_redesign.md.
ALTER TABLE ref_trig_composite_mapping ADD COLUMN IF NOT EXISTS member_role TEXT NOT NULL DEFAULT 'gate'
    CHECK (member_role IN ('gate','watch'));
ALTER TABLE ref_trig_composite_mapping ADD COLUMN IF NOT EXISTS evidence_cutoff NUMERIC;

-- Surrogate primary key (2026-06-03). The original PK (composite_rule_code,
-- atomic_rule_id) made atomic_rule_id implicitly NOT NULL, which blocked
-- 'data' and nested-'composite' members (both have atomic_rule_id = NULL).
-- Replace it with a surrogate mapping_id PK, and keep a NULL-permissive UNIQUE
-- on (composite_rule_code, atomic_rule_id) so the workbook loader's ON CONFLICT
-- upsert + dedup still work for atomic members. Postgres treats NULLs as
-- distinct, so the many (code, NULL) rows from non-atomic members are allowed.
-- Idempotent: the PK is dropped + re-added each run (nothing references it); the
-- unique index uses IF NOT EXISTS. Existing rows are all atomic (the old PK
-- forbade NULL), so they remain unique under the new index.
ALTER TABLE ref_trig_composite_mapping DROP CONSTRAINT IF EXISTS ref_trig_composite_mapping_pkey;
ALTER TABLE ref_trig_composite_mapping ADD COLUMN IF NOT EXISTS mapping_id BIGSERIAL;
ALTER TABLE ref_trig_composite_mapping ADD PRIMARY KEY (mapping_id);
ALTER TABLE ref_trig_composite_mapping ALTER COLUMN atomic_rule_id DROP NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_ctm_code_atomic
    ON ref_trig_composite_mapping(composite_rule_code, atomic_rule_id);

-- Backfill: BUY rules → >=, SELL rules → <=
UPDATE ref_trig_composite_mapping
SET condition_operator = '>='
WHERE condition_operator IS NULL
  AND composite_rule_code ~ '^\d+-(B|BS|BR|BW|BM|BMN)-';

UPDATE ref_trig_composite_mapping
SET condition_operator = '<='
WHERE condition_operator IS NULL
  AND composite_rule_code ~ '^\d+-(SA|SS|STM|SW|SH)-';

CREATE INDEX IF NOT EXISTS ix_ref_trig_composite_atom ON ref_trig_composite_mapping(atomic_rule_id);

CREATE INDEX IF NOT EXISTS ix_composite_mapping_nested

    ON ref_trig_composite_mapping(nested_composite_code)

    WHERE nested_composite_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS ix_composite_mapping_kind ON ref_trig_composite_mapping(member_kind);



-- -----------------------------------------------------

-- ref_trig_param_set / ref_trig_param_value (Phase 3, 2026-06-03)

-- Separates rule STRUCTURE (ref_trig_*) from tunable PARAMETERS (thresholds,

-- weights, sigmoid k/x0). A parameter set is a named, versioned overlay applied

-- at scoring time (etl/param_sets.py, consumed by load_trig_rules). The active

-- set (is_active=TRUE) overrides the base values; with no active set the engine

-- uses the values stored directly on ref_trig_atomic_rule (zero change).

-- ML (etl/ml_tune_thresholds.py) proposes a new set, you backtest, then activate.

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_trig_param_set (

    param_set_id   SERIAL PRIMARY KEY,

    label          TEXT NOT NULL,

    provenance     TEXT,                 -- 'manual' | 'ml:<model>' | 'backtest'

    is_active      BOOLEAN NOT NULL DEFAULT FALSE,

    notes          TEXT,

    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()

);

-- At most one active set.

CREATE UNIQUE INDEX IF NOT EXISTS ux_param_set_active

    ON ref_trig_param_set(is_active) WHERE is_active = TRUE;

CREATE TABLE IF NOT EXISTS ref_trig_param_value (

    param_set_id   INTEGER NOT NULL REFERENCES ref_trig_param_set(param_set_id) ON DELETE CASCADE,

    target_kind    TEXT NOT NULL,        -- 'atomic' | 'composite_member' | 'composite'

    target_id      TEXT NOT NULL,        -- atomic_rule_id, or 'code|atomic_id', or composite code

    param_name     TEXT NOT NULL,        -- brkeout_from|brkeout_to|wt_below|wt_between|wt_above|x0|k|evidence_cutoff

    param_value    NUMERIC,

    PRIMARY KEY (param_set_id, target_kind, target_id, param_name)

);

-- ref_rrt seed: non-equity index/volatility instruments (2026-06-03)
INSERT INTO ref_rrt (rr_name, y_ticker, tos_ticker, reverse) VALUES
    ('GVZ',  '^GVZ',       '$GVZ',  'N'),
    ('INDU', '^DJI',       '$INDU', 'N'),
    ('MOVE', '^MOVE',      '$MOVE', 'N'),
    ('OVX',  '^OVX',       '$OVX',  'N'),
    ('VOLQ', '^VOLQ',      '$VOLQ', 'N'),
    ('VXN',  '^VXN',       '$VXN',  'N'),
    ('BTC',    'BTC=F',   '/BTC',    'N'),
    ('DXY',    'DX=F',    'DXY',    'N'),
    ('NYICDX', '^NYICDX', '$DXY',   'N'),
    ('JPYUSD', 'JPY=X',   'JPYUSD', 'N')
ON CONFLICT (rr_name) DO UPDATE
    SET y_ticker   = EXCLUDED.y_ticker,
        tos_ticker = EXCLUDED.tos_ticker;

UPDATE ref_rrt SET tos_ticker = '$SSEC'
WHERE rr_name = 'SSEC' AND (tos_ticker IS NULL OR tos_ticker = '');

CREATE INDEX IF NOT EXISTS ix_param_value_set ON ref_trig_param_value(param_set_id);



-- -----------------------------------------------------

-- drv_trig - per-stock per-composite-rule scores

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS drv_trig (

    as_of_date          DATE NOT NULL,

    symbol              TEXT NOT NULL,

    composite_rule_code TEXT NOT NULL,

    score               NUMERIC,

    triggered           BOOLEAN,

    n_atomic_hit        INTEGER,

    computed_at         TIMESTAMP NOT NULL DEFAULT now(),

    source_run_id       BIGINT,

    PRIMARY KEY (as_of_date, symbol, composite_rule_code)

);

ALTER TABLE drv_trig ADD COLUMN IF NOT EXISTS tos_symbol TEXT;

-- MIGRATED TO tos_symbol: CREATE INDEX IF NOT EXISTS ix_drv_trig_symbol    ON drv_trig(symbol, as_of_date);

CREATE INDEX IF NOT EXISTS ix_drv_trig_rule      ON drv_trig(composite_rule_code, as_of_date);

CREATE INDEX IF NOT EXISTS ix_drv_trig_triggered ON drv_trig(as_of_date, triggered) WHERE triggered = TRUE;



-- -----------------------------------------------------

-- drv_rule_outcome - forward-return audit per rule fire

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS drv_rule_outcome (

    rule_id        TEXT NOT NULL,

    rule_kind      TEXT NOT NULL,

    as_of_date     DATE NOT NULL,

    tos_symbol     TEXT NOT NULL,

    action_code    TEXT,

    fwd_5d_pct     NUMERIC,

    fwd_20d_pct    NUMERIC,

    hit            BOOLEAN,

    computed_at    TIMESTAMPTZ DEFAULT now(),

    PRIMARY KEY (rule_id, as_of_date, tos_symbol)

);

CREATE INDEX IF NOT EXISTS ix_drv_rule_outcome_date    ON drv_rule_outcome(as_of_date);

CREATE INDEX IF NOT EXISTS ix_drv_rule_outcome_rule_id ON drv_rule_outcome(rule_id);

-- A4 (2026-11-08): return minus the median of all stocks that day (composite rows only).
ALTER TABLE drv_rule_outcome ADD COLUMN IF NOT EXISTS xs_20d_pct NUMERIC;



-- drv_cs_realized_gain - Realized P&L from Schwab sales

-- For each sell on as_of_date, computes realized gain using prior-day avg cost

CREATE TABLE IF NOT EXISTS drv_cs_realized_gain (

    as_of_date         DATE    NOT NULL,

    account            TEXT    NOT NULL,

    symbol             TEXT    NOT NULL,

    realized_gain      NUMERIC,

    shares_sold        NUMERIC,

    avg_cost_per_share NUMERIC,

    proceeds           NUMERIC,

    computed_at        TIMESTAMP NOT NULL DEFAULT now(),

    PRIMARY KEY (as_of_date, account, symbol)

);

CREATE INDEX IF NOT EXISTS ix_drv_cs_realized_gain_date ON drv_cs_realized_gain(as_of_date);

-- drv_macro_score: per-symbol MacroNet = 0.65*M + 0.35*Q
CREATE TABLE IF NOT EXISTS drv_macro_score (
    as_of_date      DATE        NOT NULL,
    tos_symbol      TEXT        NOT NULL,
    month_now_net   NUMERIC,
    month_next_net  NUMERIC,
    month_weight    NUMERIC,
    monthly_score   NUMERIC,
    qtr_now_net     NUMERIC,
    qtr_next_net    NUMERIC,
    qtr_weight      NUMERIC,
    quarterly_score NUMERIC,
    macronet             NUMERIC,
    macro_action         TEXT,
    monthly_scores_json  JSONB,
    PRIMARY KEY (as_of_date, tos_symbol)
);
CREATE INDEX IF NOT EXISTS ix_drv_macro_score_date
    ON drv_macro_score(as_of_date);





-- =====================================================

-- 7. Rule group tables (composite-of-composites)

-- =====================================================



-- -----------------------------------------------------

-- ref_trig_rule_group

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_trig_rule_group (

    rule_group_code VARCHAR(50) PRIMARY KEY,

    group_type      VARCHAR(20) NOT NULL DEFAULT 'action',

    action_label    VARCHAR(20),

    priority        INT,

    category        VARCHAR(50),

    intent_text     TEXT,

    deprecated_at   TIMESTAMP,

    created_at      TIMESTAMP NOT NULL DEFAULT now(),

    CONSTRAINT action_label_check CHECK (

        (group_type = 'action'  AND action_label IS NOT NULL) OR

        (group_type = 'logical' AND action_label IS NULL)

    )

);



-- -----------------------------------------------------

-- ref_trig_group_member

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_trig_group_member (

    rule_group_code VARCHAR(50) NOT NULL,

    member_code     VARCHAR(50) NOT NULL,

    member_type     VARCHAR(20) NOT NULL,

    logic_operator  VARCHAR(5)  NOT NULL DEFAULT 'AND',

    sequence        INT NOT NULL,

    FOREIGN KEY (rule_group_code) REFERENCES ref_trig_rule_group(rule_group_code) ON DELETE CASCADE,

    PRIMARY KEY (rule_group_code, member_code, sequence),

    CONSTRAINT logic_operator_check CHECK (logic_operator IN ('AND', 'OR'))

);





-- =====================================================

-- 8. Actionable / data-filter / user-log tables

-- =====================================================



-- -----------------------------------------------------

-- ref_data_filter_logic

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_data_filter_logic (

    table_name   TEXT PRIMARY KEY,

    filter_type  TEXT NOT NULL,

    date_column  TEXT,

    window_days  INTEGER,

    description  TEXT,

    loaded_at    TIMESTAMP NOT NULL DEFAULT now(),

    CONSTRAINT filter_type_check CHECK (

        filter_type IN ('EXACT_MATCH','LATEST_BEFORE','LATEST_ON_OR_BEFORE',

                        'WINDOW_14_DAYS','WINDOW_30_DAYS','WINDOW_90_DAYS',

                        'WINDOW_180_DAYS','WINDOW_365_DAYS','NO_FILTER')

    )

);



-- 2026-05-17: Existing DBs created against the old 6-value CHECK still have

-- the narrower constraint. Drop+recreate so the new transaction policies fit.

ALTER TABLE IF EXISTS ref_data_filter_logic

    DROP CONSTRAINT IF EXISTS filter_type_check;

ALTER TABLE IF EXISTS ref_data_filter_logic

    ADD CONSTRAINT filter_type_check CHECK (

        filter_type IN ('EXACT_MATCH','LATEST_BEFORE','LATEST_ON_OR_BEFORE',

                        'WINDOW_14_DAYS','WINDOW_30_DAYS','WINDOW_90_DAYS',

                        'WINDOW_180_DAYS','WINDOW_365_DAYS','NO_FILTER')

    );



-- -----------------------------------------------------

-- ref_my_stocks - user's watchlist

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_my_stocks (

    tos_symbol TEXT       PRIMARY KEY,

    added_at   TIMESTAMP  NOT NULL DEFAULT now(),

    active     CHAR(1)    NOT NULL DEFAULT 'Y',

    notes      TEXT

);

-- Migrate from symbol PK to tos_symbol PK
DO $$
BEGIN
    -- If old schema still has symbol as PK, migrate
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'ref_my_stocks' AND column_name = 'symbol') THEN
        -- Populate tos_symbol from symbol
        UPDATE ref_my_stocks SET tos_symbol = symbol WHERE tos_symbol IS NULL;
        -- Drop old PK and symbol column
        ALTER TABLE ref_my_stocks DROP CONSTRAINT ref_my_stocks_pkey;
        ALTER TABLE ref_my_stocks DROP COLUMN symbol;
        -- Add new PK on tos_symbol
        ALTER TABLE ref_my_stocks ADD PRIMARY KEY (tos_symbol);
    END IF;
END $$;

-- Note: symbol remains as PK for backward compat; tos_symbol is the normalized key

-- 2026-08-18: sticky_tier1 -- user-pinned symbols that stay tier=1 in
-- drv_symbol_tier regardless of held/active_90d/hedgeye/dashboard-
-- dependency status. User: "i want to have a list my own symbols to be
-- added to tier1 (they are going to be sticky) so i can see them always
-- regardless of HE". Editable via the generic /ref screen like `active`.
ALTER TABLE ref_my_stocks ADD COLUMN IF NOT EXISTS sticky_tier1 CHAR(1) NOT NULL DEFAULT 'N';

-- -----------------------------------------------------

-- ref_outlook_source - 8 sources from Requirements matrix

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_outlook_source (

    source_code          TEXT        PRIMARY KEY,

    source_table         TEXT        NOT NULL,

    investment_priority  INTEGER     NOT NULL,

    base_weight_method   TEXT        NOT NULL CHECK (base_weight_method IN ('outlook_modifier','rank','rank_pct_delta','rta_alert')),

    base_weight_param    NUMERIC,

    position_category    TEXT,

    show_in_actionable   BOOLEAN     NOT NULL DEFAULT TRUE,

    deprecated_at        TIMESTAMP,

    notes                TEXT,

    -- For sparse sources (e.g. CALL): use the per-symbol most-recent prior

    -- snapshot within this many days as `prev` instead of the single

    -- global MAX(date < as_of_date). NULL = old behavior (global prev).

    lookback_days        INTEGER,

    loads_prior_day_data BOOLEAN     NOT NULL DEFAULT FALSE,

    loaded_at            TIMESTAMP   NOT NULL DEFAULT now()

);



-- Add loaded_at + lookback_days + loads_prior_day_data columns if missing (for existing deployments)

ALTER TABLE IF EXISTS ref_outlook_source

ADD COLUMN IF NOT EXISTS loaded_at TIMESTAMP NOT NULL DEFAULT now();

ALTER TABLE IF EXISTS ref_outlook_source

ADD COLUMN IF NOT EXISTS lookback_days INTEGER;

ALTER TABLE IF EXISTS ref_outlook_source

ADD COLUMN IF NOT EXISTS loads_prior_day_data BOOLEAN NOT NULL DEFAULT FALSE;



-- -----------------------------------------------------

-- drv_outlook_action - per (date, symbol, source) granular result

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS drv_outlook_action (

    as_of_date     DATE       NOT NULL,

    symbol         TEXT       NOT NULL,

    source_code    TEXT       NOT NULL REFERENCES ref_outlook_source(source_code),

    base_weight    NUMERIC,

    prev_weight    NUMERIC,

    prev_date      DATE,

    weight_delta   NUMERIC,

    held_today     BOOLEAN    NOT NULL,

    action         TEXT,

    action_reason  TEXT,

    category       TEXT,

    analyst_rank   TEXT,

    computed_at    TIMESTAMP  NOT NULL DEFAULT now(),

    source_run_id  BIGINT,

    PRIMARY KEY (as_of_date, symbol, source_code),

    CONSTRAINT ck_drv_outlook_action_action

        CHECK (action IS NULL OR action IN ('REMOVE','REDUCE','INCREASE','ADD','HOLD'))

);

-- analyst_rank added 2026-05 (SSS Analyst Best Idea Rank, display-only)

ALTER TABLE IF EXISTS drv_outlook_action

ADD COLUMN IF NOT EXISTS analyst_rank TEXT;

-- source_snapshot_date added 2026-05-26: actual hist_* row date for the

-- per-source action. For periodic sources this equals as_of_date, but for

-- CALL/RR/sparse it captures the real data load date (see derive_outlook_action.py).

ALTER TABLE IF EXISTS drv_outlook_action

ADD COLUMN IF NOT EXISTS source_snapshot_date DATE;

CREATE INDEX IF NOT EXISTS ix_drv_outlook_action_date ON drv_outlook_action(as_of_date);

-- MIGRATED TO tos_symbol: CREATE INDEX IF NOT EXISTS ix_drv_outlook_action_sym  ON drv_outlook_action(symbol, as_of_date);



-- -----------------------------------------------------

-- drv_actionable - unified decision per (date, symbol)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS drv_actionable (

    as_of_date              DATE NOT NULL,

    symbol                  TEXT NOT NULL,

    description             TEXT,

    sector                  TEXT,

    consolidated_action     TEXT,

    winning_source          TEXT,

    winning_priority        INTEGER,

    position_category       TEXT,

    target_min_dollar       NUMERIC,

    target_max_dollar       NUMERIC,

    units_dollar            NUMERIC,

    maintain_min            BOOLEAN,

    suggested_target_dollar NUMERIC,

    held_today              BOOLEAN NOT NULL,

    current_position_dollar NUMERIC,

    in_my_list              BOOLEAN NOT NULL,

    rules_engine_fires      JSONB,

    source_actions          JSONB,

    suppressed_reason       TEXT,

    computed_at             TIMESTAMP NOT NULL DEFAULT now(),

    source_run_id           BIGINT,

    PRIMARY KEY (as_of_date, symbol),

    CONSTRAINT ck_drv_actionable_consolidated

        CHECK (consolidated_action IS NULL OR consolidated_action IN ('REMOVE','REDUCE','INCREASE','ADD','HOLD'))

);

CREATE INDEX IF NOT EXISTS ix_drv_actionable_action ON drv_actionable(as_of_date, consolidated_action);

CREATE INDEX IF NOT EXISTS ix_drv_actionable_mylist ON drv_actionable(in_my_list) WHERE in_my_list IS TRUE;



-- 2026-05-17: rule-group attribution column.

ALTER TABLE IF EXISTS drv_actionable

ADD COLUMN IF NOT EXISTS triggered_group_ids JSONB;



-- 2026-05-26: asset_class column (resolved category used for min/max/units lookup).

ALTER TABLE IF EXISTS drv_actionable

ADD COLUMN IF NOT EXISTS asset_class TEXT;



-- 2026-05-26: source_asset_class column (actual asset class from source, e.g., Equities, Gold, Growth).

ALTER TABLE IF EXISTS drv_actionable

ADD COLUMN IF NOT EXISTS source_asset_class TEXT;

-- 2026-05-31: trig_action — best action from fired rule groups (SA/STM/SS/BM vocabulary).
-- Derived from drv_actionable.triggered_group_ids: most aggressive BuySell score wins
-- (most negative = most bearish; most positive if no bearish signals).

ALTER TABLE IF EXISTS drv_actionable

ADD COLUMN IF NOT EXISTS trig_action TEXT;


-- neg_multiplier: scales the negative-side zone thresholds in _eval_trig_ifs.
-- Default 1.0 = symmetric (negative side mirrors positive).
ALTER TABLE IF EXISTS ref_trig_atomic_rule
ADD COLUMN IF NOT EXISTS neg_multiplier NUMERIC NOT NULL DEFAULT 1.0;

-- neg_brkeout_from / neg_brkeout_to: explicit negative-side thresholds.
-- When set, _eval_trig_ifs uses these directly (not neg_multiplier * brkeout_*).
-- current_volume_rule uses 25/50 (= 100/200 * 0.25) per Excel formula.
ALTER TABLE IF EXISTS ref_trig_atomic_rule
ADD COLUMN IF NOT EXISTS neg_brkeout_from NUMERIC;

ALTER TABLE IF EXISTS ref_trig_atomic_rule
ADD COLUMN IF NOT EXISTS neg_brkeout_to NUMERIC;

UPDATE ref_trig_atomic_rule
SET neg_brkeout_from = 25, neg_brkeout_to = 50
WHERE rule_name = 'current_volume_rule';

-- source_column: table.column reference for the raw hist_* value this rule evaluates
-- (e.g. hist_td.brr_pct). Multiple rules sharing the same raw value use the same ref.
ALTER TABLE IF EXISTS ref_trig_atomic_rule
ADD COLUMN IF NOT EXISTS source_column TEXT;

ALTER TABLE IF EXISTS ref_trig_atomic_rule
ADD COLUMN IF NOT EXISTS source_table TEXT;

-- Seed source_column (label) from Excel column mapping. Re-runnable.
UPDATE ref_trig_atomic_rule AS r
SET source_column = v.col
FROM (VALUES
    ('BBThresh Crossover',                   'BB_Threshold_Crossover'),
    ('BBThresh CO Days',                     'BBThresh_CO_Days'),
    ('BBThresh CO Days2',                    'BBThresh_CO_Days'),
    ('Trade-Rule',                           'Trade_sd'),
    ('Trend-Rule',                           'Trend_sd'),
    ('Trade Trend SD Rule',                  'Trade_Trend_Sd'),
    ('BRR% Rule',                            'BRR%'),
    ('BRR% LRR',                             'BRR%'),
    ('BRR% R2',                              'BRR%'),
    ('BRR% LRR2',                            'BRR%'),
    ('BRR% TRR',                             'BRR%'),
    ('BRR% Puts',                            'BRR%'),
    ('BRR% TRR Puts',                        'BRR%'),
    ('High above TRR',                       'High TRR'),
    ('Low below LRR',                        'Low LRR'),
    ('TRR_Idx',                              'Sd TRR'),
    ('MRR_Idx',                              'Sd MRR'),
    ('LRR_Idx',                              'Sd LRR'),
    ('HVAbsolute',                           'D_HV'),
    ('IVAbsolute',                           'ImpVolatility'),
    ('IVPercentile',                         'IVPercentile'),
    ('IVPercentile Puts',                    'IVPercentile'),
    ('HVPercentile',                         'HVPercentile'),
    ('HVPercentile Puts',                    'HVPercentile'),
    ('IVHV Rule (modified)',                 'IVHV'),
    ('IVHV Puts (modified)',                 'IVHV'),
    ('RSI Rule',                             'RSI'),
    ('RSI Top',                              'RSI'),
    ('RSI Puts',                             'RSI'),
    ('3m-Low-Rule',                          '3mnLow_sd'),
    ('3m-Low-Days Rule',                     '3mnLowDays'),
    ('3mn-High-Rule',                        '3mnHigh_sd'),
    ('3mn-High-Dyas Rule',                   '3mnHighDays'),
    ('Perf3mn SD Rule',                      'Perf3M_sd'),
    ('Perf2M SD Rule',                       'Perf2M_sd'),
    ('Perf3wk SD Rule',                      'Perf3W_sd'),
    ('Perf2wk SD Rule',                      'Perf2Wk_sd'),
    ('Perf3D SD Rule',                       'Perf3D_sd'),
    ('Perf1D SD Rule',                       'Perf1D_sd'),
    ('Perf3D 1Off Rule',                     'Perf3D_sd'),
    ('BBHighLow_SD Rule',                    'BBHighLow_SD'),
    ('BBHighLow Days Rule',                  'BBHighLowDays'),
    ('BBStreak Rule',                        'BB_Streak'),
    ('BBStreak Rule1',                       'BBStreakRule1'),
    ('BBStreak Rule2',                       'BB_Streak'),
    ('BBStreak Days Rule',                   'BB_Streak_Days'),
    ('BBStreak Days Up Rule',                'BB_Streak_Days'),
    ('BBStreak Days Rule2',                  'BB_Streak_Days'),
    ('BBStreak Days Up Rule2',               'BB_Streak_Days'),
    ('BBHighDays',                           'BBHighDays'),
    ('BBLowDays',                            'BBLowDays'),
    ('MACD Rule',                            'MACD_BRR'),
    ('MACDH Rule',                           'MACDH_BRR'),
    ('MACD_BRR Puts',                        'MACD_BRR'),
    ('MACDH_BRR Puts',                       'MACDH_BRR'),
    ('MACDH Days',                           'A_MACDays_Streak'),
    ('MACDH Days2',                          'A_MACDays_Streak'),
    ('Overbought',                           'Overbought'),
    ('3mn Outlook',                          '3mn_stk_outlook_sd'),
    ('3mn Outlook Days',                     '3mnHighLowDays'),
    ('3wk Outlook',                          '3w_stk_outlook_sd'),
    ('3wk Outlook Days',                     '3wkHighLowDays'),
    ('50-DMA-Rule',                          '50 DMA'),
    ('200-DMA-Rule',                         '200 DMA'),
    ('52-Wk Low Rule',                       '52Low'),
    ('52-Wk High Rule',                      '52High'),
    ('Earnings Days',                        'EarningsDays'),
    ('VS Price Rule',                        'VS Price Change SD'),
    ('VS Volume Spike Rule',                 'VS Volume Spike'),
    ('VS Volatility Rule',                   'VS Volatility'),
    ('VS Days',                              'VS Days'),
    ('VS LT Outlook Rule',                   'VS LT Outlook Rule'),
    ('Current Price Rule',                   'Current Price SD Rule'),
    ('Current Volume Rule',                  'Current Volume Rule'),
    ('Current Volatility Rule',              'Current Volatility Rule'),
    ('Short Term Oulook (If LT Bullish)',    'Short Term Oulook (If LT Bullish)'),
    ('Short Term Oulook (If LT Bearish)',    'Short Term Oulook (If LT Bearish)')
) AS v(rname, col)
WHERE r.rule_name = v.rname;

-- Set source_table + actual DB column name for rules with known DB locations.
-- These overwrite the Excel-label source_column with the real column name.
UPDATE ref_trig_atomic_rule AS r
SET source_table = 'drv_ma', source_column = v.col
FROM (VALUES
    ('200-DMA-Rule',            'sma_200'),
    ('50-DMA-Rule',             'sma_50'),
    ('RSI Rule',                'rsi'),
    ('RSI Top',                 'rsi'),
    ('RSI Puts',                'rsi'),
    ('IVPercentile',            'iv_percentile'),
    ('IVPercentile Puts',       'iv_percentile'),
    ('HVPercentile',            'hv_percentile'),
    ('HVPercentile Puts',       'hv_percentile'),
    ('IVAbsolute',              'imp_volatility'),
    ('IVHV Rule (modified)',    'd_iv_to_hv'),
    ('IVHV Puts (modified)',    'd_iv_to_hv'),
    ('MACD Rule',               'a_macd_brr'),
    ('MACDH Rule',              'a_macdh_d_brr'),
    ('MACD_BRR Puts',           'a_macd_brr'),
    ('MACDH_BRR Puts',          'a_macdh_d_brr'),
    ('BRR% Rule',               'pct_brr'),
    ('BRR% LRR',                'pct_brr'),
    ('BRR% R2',                 'pct_brr'),
    ('BRR% LRR2',               'pct_brr'),
    ('BRR% TRR',                'pct_brr'),
    ('BRR% Puts',               'pct_brr'),
    ('BRR% TRR Puts',           'pct_brr'),
    ('Earnings Days',           'earnings_days'),
    ('BBStreak Rule',           'a_bb_streak'),
    ('BBStreak Rule1',          'a_bb_streak'),
    ('BBStreak Rule2',          'a_bb_streak'),
    ('BBStreak Days Rule',      'a_bb_streak'),
    ('BBStreak Days Up Rule',   'a_bb_streak'),
    ('BBStreak Days Rule2',     'a_bb_streak'),
    ('BBStreak Days Up Rule2',  'a_bb_streak')
) AS v(rname, col)
WHERE r.rule_name = v.rname;

UPDATE ref_trig_atomic_rule AS r
SET source_table = 'drv_cat_atomic_input', source_column = v.col
FROM (VALUES
    ('BBThresh Crossover', 'bbthresh_crossover'),
    ('TRR_Idx',            'trr_idx'),
    ('MRR_Idx',            'mrr_idx'),
    ('LRR_Idx',            'lrr_idx')
) AS v(rname, col)
WHERE r.rule_name = v.rname;

UPDATE ref_trig_atomic_rule AS r
SET source_table = 'hist_tw', source_column = v.col
FROM (VALUES
    ('VS Price Rule',         'a_volume_spike'),
    ('VS Volume Spike Rule',  'a_volume_spike'),
    ('VS Volatility Rule',    'a_volume_spike'),
    ('VS Days',               'a_volume_spike'),
    ('VS LT Outlook Rule',    'a_volume_spike')
) AS v(rname, col)
WHERE r.rule_name = v.rname;

-- v2: corrected source_table + source_column derived from full working-set analysis.
-- These override the partial/wrong seeds above. Each rule points to the actual
-- raw hist_*/drv_* column that is read into compute_intermediates().

UPDATE ref_trig_atomic_rule AS r
SET source_table = 'hist_td', source_column = v.col
FROM (VALUES
    ('BBThresh Crossover',     'a_bb_streak'),
    ('BBThresh CO Days',       'a_bb_streak'),
    ('BBThresh CO Days2',      'a_bb_streak'),
    ('Trade-Rule',             'a_trade_value'),
    ('Trend-Rule',             'a_trend_value'),
    ('Trade Trend SD Rule',    'a_trade_value'),
    ('HVAbsolute',             'historical_vol'),
    ('IVPercentile',           'a_iv_percentile'),
    ('IVPercentile Puts',      'a_iv_percentile'),
    ('HVPercentile',           'a_hv_percentile'),
    ('HVPercentile Puts',      'a_hv_percentile'),
    ('BBHighLow_SD Rule',      'a_bb_high_low'),
    ('BBHighLow Days Rule',    'a_bb_high_low'),
    ('BBStreak Rule',          'a_bb_streak'),
    ('BBStreak Rule1',         'a_bb_streak'),
    ('BBStreak Rule2',         'a_bb_streak'),
    ('BBStreak Days Rule',     'a_bb_streak'),
    ('BBStreak Days Up Rule',  'a_bb_streak'),
    ('BBStreak Days Rule2',    'a_bb_streak'),
    ('BBStreak Days Up Rule2', 'a_bb_streak'),
    ('BBHighDays',             'a_bb_high_low_days'),
    ('BBLowDays',              'a_bb_high_low_days'),
    ('Perf3mn SD Rule',        'a_trend_value'),
    ('Perf3wk SD Rule',        'a_trade_value')
) AS v(rname, col)
WHERE r.rule_name = v.rname;

UPDATE ref_trig_atomic_rule AS r
SET source_table = 'hist_tw', source_column = v.col
FROM (VALUES
    ('200-DMA-Rule',          'sma_200'),
    ('50-DMA-Rule',           'sma_50'),
    ('52-Wk Low Rule',        'low_52'),
    ('52-Wk High Rule',       'high_52'),
    ('Earnings Days',         'a_earnings_days'),
    ('MACD Rule',             'a_macd_brr'),
    ('MACD_BRR Puts',         'a_macd_brr'),
    ('MACDH Rule',            'a_macdh_d_brr'),
    ('MACDH_BRR Puts',        'a_macdh_d_brr'),
    ('MACDH Days',            'a_macdays_streak'),
    ('MACDH Days2',           'a_macdays_streak'),
    ('3m-Low-Rule',           'a_3mn_low'),
    ('3m-Low-Days Rule',      'a_3mn_low'),
    ('3mn-High-Rule',         'a_3mn_high'),
    ('3mn-High-Dyas Rule',    'a_3mn_high'),
    ('Perf2M SD Rule',        'a_perf_2m'),
    ('Perf2wk SD Rule',       'a_perf_2wk'),
    ('Perf3D SD Rule',        'a_perf_3d'),
    ('Perf3D 1Off Rule',      'a_perf_3d'),
    ('3mn Outlook',           'a_3mn_high_low'),
    ('3mn Outlook Days',      'a_3mn_high_low'),
    ('3wk Outlook',           'a_3wk_high_low'),
    ('3wk Outlook Days',      'a_3wk_high_low')
) AS v(rname, col)
WHERE r.rule_name = v.rname;

UPDATE ref_trig_atomic_rule AS r
SET source_table = 'drv_quote', source_column = v.col
FROM (VALUES
    ('RSI Rule',                'rsi'),
    ('RSI Top',                 'rsi'),
    ('RSI Puts',                'rsi'),
    ('IVAbsolute',              'imp_volatility'),
    ('IVHV Rule (modified)',    'imp_volatility'),
    ('IVHV Puts (modified)',    'imp_volatility'),
    ('Perf1D SD Rule',          'net_chng'),
    ('Current Price Rule',      'net_chng'),
    ('Current Volatility Rule', 'imp_volatility')
) AS v(rname, col)
WHERE r.rule_name = v.rname;

UPDATE ref_trig_atomic_rule AS r
SET source_table = 'drv_rr', source_column = v.col
FROM (VALUES
    ('BRR% Rule',      'lrr'),
    ('BRR% LRR',       'lrr'),
    ('BRR% R2',        'lrr'),
    ('BRR% LRR2',      'lrr'),
    ('BRR% TRR',       'lrr'),
    ('BRR% Puts',      'lrr'),
    ('BRR% TRR Puts',  'lrr'),
    ('High above TRR', 'trr'),
    ('Low below LRR',  'lrr'),
    ('TRR_Idx',        'trr'),
    ('MRR_Idx',        'lrr'),
    ('LRR_Idx',        'lrr')
) AS v(rname, col)
WHERE r.rule_name = v.rname;

UPDATE ref_trig_atomic_rule
SET source_table = 'hist_tl', source_column = 'volume'
WHERE rule_name = 'Current Volume Rule';



-- -----------------------------------------------------

-- user_action_log - forensic snapshot of user decisions.

-- (Collision between 10's first definition and 21's full one was patched

--  by 22; this is the fully merged final schema.)

-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS user_action_log (

    id                         BIGSERIAL PRIMARY KEY,

    user_id                    TEXT NOT NULL DEFAULT 'default',

    acted_at                   TIMESTAMP NOT NULL DEFAULT now(),

    as_of_date                 DATE NOT NULL,

    tos_symbol                 TEXT NOT NULL,

    action_code                TEXT,

    user_action                TEXT,

    user_action_target         TEXT,

    snooze_until               DATE,

    user_notes                 TEXT,

    notes                      TEXT,

    consolidated_action        TEXT,

    winning_source             TEXT,

    winning_priority           INTEGER,

    position_category          TEXT,

    target_min_dollar          NUMERIC,

    target_max_dollar          NUMERIC,

    units_dollar               NUMERIC,

    maintain_min               BOOLEAN,

    suggested_target_dollar    NUMERIC,

    held_at_action             BOOLEAN,

    position_dollar_at_action  NUMERIC,

    in_my_list                 BOOLEAN,

    triggered_rules            JSONB,

    source_actions             JSONB,

    rules_engine_fires         JSONB,

    source_raw_snapshot        JSONB,

    user_email                 TEXT,

    created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT user_action_log_user_action_check

        CHECK (user_action IS NULL OR user_action IN ('DONE','SKIPPED','SNOOZED','OVERRIDDEN'))

);



-- action_code / triggered_rules were NOT NULL in migration 10's first

-- definition of this table; the merged schema above makes both optional.

-- Existing DBs created from 10 still carry the old constraints, which break

-- the Actionable Suppress INSERT (it supplies neither column). DROP NOT NULL

-- is a no-op on an already-nullable column, so this is safe to re-run.

ALTER TABLE user_action_log ALTER COLUMN action_code     DROP NOT NULL;

ALTER TABLE user_action_log ALTER COLUMN triggered_rules DROP NOT NULL;
-- 2026-12-15: the Final Call at the moment of the click. A stock marked Done / Skipped comes back on the same day only if its Final Call changes.
ALTER TABLE user_action_log ADD COLUMN IF NOT EXISTS call_code TEXT;
-- 2026-12-15: the account a Done was marked for (short_name). NULL for older rows and for Skip / Snooze.
ALTER TABLE user_action_log ADD COLUMN IF NOT EXISTS account TEXT;



-- Add tos_symbol to user_action_log for consistency with tos_symbol migration

DO $$

BEGIN

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns

                  WHERE table_name = 'user_action_log' AND column_name = 'tos_symbol') THEN

        ALTER TABLE user_action_log ADD COLUMN tos_symbol TEXT;

    END IF;

END $$;



-- Populate tos_symbol from symbol for existing rows (only if symbol column exists)

DO $$

BEGIN

    IF EXISTS (SELECT 1 FROM information_schema.columns

               WHERE table_name = 'user_action_log' AND column_name = 'symbol') THEN

        UPDATE user_action_log SET tos_symbol = symbol WHERE tos_symbol IS NULL;

    END IF;

END $$;



-- Create indexes (only symbol-based if the column exists)

DO $$

BEGIN

    IF EXISTS (SELECT 1 FROM information_schema.columns

               WHERE table_name = 'user_action_log' AND column_name = 'symbol') THEN

        EXECUTE 'CREATE INDEX IF NOT EXISTS ix_user_action_log_symbol_date ON user_action_log(symbol, as_of_date)';

        EXECUTE 'CREATE INDEX IF NOT EXISTS ix_user_action_log_date_sym ON user_action_log(as_of_date, symbol)';

    END IF;

END $$;



CREATE INDEX IF NOT EXISTS ix_user_action_log_tos_symbol_date ON user_action_log(tos_symbol, as_of_date);

CREATE INDEX IF NOT EXISTS ix_user_action_log_date        ON user_action_log(as_of_date);

CREATE INDEX IF NOT EXISTS ix_user_action_log_date_tos_sym ON user_action_log(as_of_date, tos_symbol);

CREATE INDEX IF NOT EXISTS ix_user_action_log_acted       ON user_action_log(acted_at DESC);



-- =====================================================

-- Migration: Add tos_symbol to all hist and derived tables

-- Migrate user_action_log from symbol to tos_symbol
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'user_action_log' AND column_name = 'symbol') THEN
        UPDATE user_action_log SET tos_symbol = symbol WHERE tos_symbol IS NULL AND symbol IS NOT NULL;
        ALTER TABLE user_action_log DROP COLUMN symbol;
    END IF;
END $$;

-- =====================================================

DO $$

DECLARE

    hist_tables TEXT[] := ARRAY['hist_cs', 'hist_cst', 'hist_f', 'hist_ft'];

    drv_tables TEXT[] := ARRAY['drv_ma', 'drv_dash', 'drv_stks', 'drv_dash_summary',

                                'drv_trig', 'drv_rule_outcome', 'drv_actionable',

                                'drv_cat_atomic_input', 'drv_realized_gain', 'drv_cs_realized_gain',

                                'drv_td', 'drv_tw', 'drv_to', 'drv_outlook_action'];

    all_tables TEXT[];

    tbl TEXT;

BEGIN

    all_tables := hist_tables || drv_tables;

    FOREACH tbl IN ARRAY all_tables LOOP

        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = tbl AND table_type = 'BASE TABLE') THEN

            IF NOT EXISTS (SELECT 1 FROM information_schema.columns

                          WHERE table_name = tbl AND column_name = 'tos_symbol') THEN

                EXECUTE 'ALTER TABLE ' || tbl || ' ADD COLUMN tos_symbol TEXT';

            END IF;

        END IF;

    END LOOP;

END $$;



-- Create indexes on tos_symbol for hist tables

CREATE INDEX IF NOT EXISTS ix_hist_cs_tos_symbol ON hist_cs(tos_symbol, snapshot_date);

CREATE INDEX IF NOT EXISTS ix_hist_cst_tos_symbol ON hist_cst(tos_symbol, trade_date);



-- Create indexes on tos_symbol for main derived tables

-- drv_ma index: only valid when drv_ma is still a TABLE (pre-migration)
DO $$ BEGIN
  IF (SELECT relkind FROM pg_class WHERE relname='drv_ma') = 'r' THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS ix_drv_ma_tos_symbol ON drv_ma(tos_symbol)';
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS ix_drv_dash_tos_symbol ON drv_dash(tos_symbol);

CREATE INDEX IF NOT EXISTS ix_drv_stks_tos_symbol ON drv_stks(tos_symbol);

CREATE INDEX IF NOT EXISTS ix_drv_cat_atomic_input_tos_symbol ON drv_cat_atomic_input(tos_symbol);

CREATE INDEX IF NOT EXISTS ix_drv_actionable_tos_symbol ON drv_actionable(tos_symbol);



-- =====================================================

-- [REMOVED STALE CODE] Migration block for symbol column removal already completed


-- Drop symbol column from all drv_* tables

DO $$

DECLARE

    drv_tables TEXT[] := ARRAY['drv_ma', 'drv_dash', 'drv_stks', 'drv_dash_summary',

                                'drv_trig', 'drv_rule_outcome', 'drv_actionable',

                                'drv_cat_atomic_input', 'drv_realized_gain', 'drv_cs_realized_gain',

                                'drv_td', 'drv_tw', 'drv_to', 'drv_outlook_action',

                                'drv_quote', 'drv_missing_symbols'];

    tbl TEXT;

BEGIN

    FOREACH tbl IN ARRAY drv_tables LOOP

        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = tbl AND table_type = 'BASE TABLE') THEN

            IF EXISTS (SELECT 1 FROM information_schema.columns

                      WHERE table_name = tbl AND column_name = 'symbol') THEN

                EXECUTE 'ALTER TABLE ' || tbl || ' DROP COLUMN symbol';

            END IF;

        END IF;

    END LOOP;

END $$;



-- [REMOVED] Stale PK migration code - tables are created with correct tos_symbol PKs



-- Recreate indexes on tos_symbol for all drv_* tables (originals on `symbol`

-- were cascade-dropped by the DROP COLUMN above)

CREATE INDEX IF NOT EXISTS ix_drv_realized_gain_tos_sym ON drv_realized_gain(tos_symbol, sell_date);

-- 2026-07-18: restore the natural-key unique constraint on drv_realized_gain
-- lost when `symbol` was renamed to `tos_symbol` (the DROP COLUMN ... CASCADE
-- above dropped the original PRIMARY KEY along with it; only a plain index
-- was ever recreated). derive_realized_gain()'s INSERT ... ON CONFLICT
-- (source, account, tos_symbol, sell_date, shares_sold) requires a matching
-- unique index/constraint to target — without one, every insert has failed
-- with "no unique or exclusion constraint matching the ON CONFLICT
-- specification", which is why this table has been silently empty (0 rows)
-- since the rename.
CREATE UNIQUE INDEX IF NOT EXISTS ux_drv_realized_gain_natural_key
    ON drv_realized_gain (source, account, tos_symbol, sell_date, shares_sold);

CREATE INDEX IF NOT EXISTS ix_drv_td_tos_symbol         ON drv_td(tos_symbol, snapshot_date);

CREATE INDEX IF NOT EXISTS ix_drv_tw_tos_symbol         ON drv_tw(tos_symbol, snapshot_date);

CREATE INDEX IF NOT EXISTS ix_drv_to_tos_symbol         ON drv_to(tos_symbol, snapshot_date);

-- ix_drv_sss_tos_symbol RETIRED 2026-06-13 (drv_sss table dropped)

CREATE INDEX IF NOT EXISTS ix_drv_quote_tos_symbol      ON drv_quote(tos_symbol);
CREATE INDEX IF NOT EXISTS ix_drv_quote_tos_symbol_date ON drv_quote(tos_symbol, as_of_date);

-- drv_ma index: only valid when drv_ma is still a TABLE (pre-migration)
DO $$ BEGIN
  IF (SELECT relkind FROM pg_class WHERE relname='drv_ma') = 'r' THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS ix_drv_ma_tos_symbol ON drv_ma(tos_symbol, as_of_date)';
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS ix_drv_trig_tos_symbol       ON drv_trig(tos_symbol, as_of_date);

CREATE INDEX IF NOT EXISTS ix_drv_outlook_action_tos_sym ON drv_outlook_action(tos_symbol, as_of_date);



-- =====================================================

-- 9. Views and functions

-- =====================================================



-- -----------------------------------------------------

-- v_dash(p_as_of_date)

-- -----------------------------------------------------

CREATE OR REPLACE FUNCTION v_dash(p_as_of_date DATE)

RETURNS SETOF drv_dash LANGUAGE sql STABLE AS $$

    SELECT * FROM drv_dash WHERE as_of_date = p_as_of_date

    ORDER BY section, tos_symbol;

$$;



-- -----------------------------------------------------

-- v_stks(p_as_of_date)

-- -----------------------------------------------------

CREATE OR REPLACE FUNCTION v_stks(p_as_of_date DATE)

RETURNS SETOF drv_stks LANGUAGE sql STABLE AS $$

    SELECT * FROM drv_stks WHERE as_of_date = p_as_of_date ORDER BY tos_symbol;

$$;



-- -----------------------------------------------------

-- v_ma(p_as_of_date)

-- -----------------------------------------------------

CREATE OR REPLACE FUNCTION v_ma(p_as_of_date DATE)

RETURNS SETOF drv_ma LANGUAGE sql STABLE AS $$

    SELECT * FROM drv_ma WHERE as_of_date = p_as_of_date ORDER BY tos_symbol;

$$;



-- -----------------------------------------------------

-- v_dash_summary(p_as_of_date)

-- -----------------------------------------------------

CREATE OR REPLACE FUNCTION v_dash_summary(p_as_of_date DATE)

RETURNS SETOF drv_dash_summary LANGUAGE sql STABLE AS $$

    SELECT * FROM drv_dash_summary WHERE as_of_date = p_as_of_date;

$$;



-- -----------------------------------------------------

-- v_symbol_history(p_symbol) - all snapshots for a single tos_symbol from drv_ma

-- -----------------------------------------------------

CREATE OR REPLACE FUNCTION v_symbol_history(p_symbol TEXT)

RETURNS SETOF drv_ma LANGUAGE sql STABLE AS $$

    SELECT * FROM drv_ma WHERE tos_symbol = p_symbol ORDER BY as_of_date DESC;

$$;



-- -----------------------------------------------------

-- v_available_dates - distinct as_of_dates with drv_dash/drv_stks rows

-- -----------------------------------------------------

-- Capped at the anchor date D = MAX(export_date) FROM hist_td (TOSD market
-- close), so the latest available date — used as the default on every screen
-- (dates[0]) and by _resolve_date() — is always the anchor, never a stray
-- post-migration future-dated derive. COALESCE keeps it open when hist_td is
-- empty. See docs/derive_date_logic.md.
CREATE OR REPLACE VIEW v_available_dates AS

    SELECT as_of_date FROM (
        SELECT as_of_date FROM drv_dash
        UNION
        SELECT as_of_date FROM drv_stks
    ) u

    WHERE as_of_date <= COALESCE((SELECT MAX(export_date) FROM hist_td), as_of_date)

    ORDER BY 1 DESC;



-- -----------------------------------------------------

-- v_outlook_changes(p_as_of_date) - per-symbol outlook-change roll-up

--

-- One row per symbol that had at least one actionable change in

-- drv_outlook_action on the given date. The dominant_action column

-- prioritizes REMOVE > REDUCE > ADD > INCREASE so the Dashboard banner

-- can show a single tag per symbol.

--

-- For periodic sources (ETF/II), actions are valid for the entire period

-- (week), so this query maps the requested date to the period's snapshot date:

-- - ETF (SUN): if queried date is Sun-Sat, use that week's Sunday snapshot

-- - II (MON): if queried date is Mon-Sun, use that week's Monday snapshot

-- - Others (RR, CALL, etc.): use the queried date as-is

-- -----------------------------------------------------

DROP FUNCTION IF EXISTS v_outlook_changes(DATE) CASCADE;

CREATE OR REPLACE FUNCTION v_outlook_changes(p_as_of_date DATE)

RETURNS TABLE (

    tos_symbol        TEXT,

    n_sources_changed INTEGER,

    sources           TEXT[],

    actions           TEXT[],

    dominant_action   TEXT,

    held_today        BOOLEAN,

    total_delta       NUMERIC,

    reasons           TEXT[]

) LANGUAGE sql STABLE AS $$

    WITH source_snapshot_dates AS (

        -- For each source, determine the effective snapshot date to query.

        -- Periodic sources (ETF/II/SSS/PS) have actions valid for their period (week),

        -- so we map any queried date to that period's snapshot date.

        SELECT DISTINCT source_code,

               CASE

                   -- ETF: weekly; rows keyed on the week's latest snapshot

                   -- date - take the newest period on/before p_as_of_date.

                   WHEN source_code = 'ETF' THEN

                       (SELECT MAX(as_of_date) FROM drv_outlook_action doa1

                        WHERE doa1.source_code = 'ETF'

                          AND as_of_date <= p_as_of_date)

                   -- II: weekly; rows keyed on the week's latest snapshot

                   -- date - take the newest period on/before p_as_of_date.

                   WHEN source_code = 'II' THEN

                       (SELECT MAX(as_of_date) FROM drv_outlook_action doa2

                        WHERE doa2.source_code = 'II'

                          AND as_of_date <= p_as_of_date)

                   -- SSS: weekly; rows keyed on the week's latest snapshot

                   -- date - take the newest period on/before p_as_of_date.

                   WHEN source_code = 'SSS' THEN

                       (SELECT MAX(as_of_date) FROM drv_outlook_action doa3

                        WHERE doa3.source_code = 'SSS'

                          AND as_of_date <= p_as_of_date)

                   -- PS: weekly; PS rows are keyed on the week's latest

                   -- snapshot date (any weekday), so take the newest PS

                   -- period on/before p_as_of_date - no day-of-week filter.

                   WHEN source_code = 'PS' THEN

                       (SELECT MAX(as_of_date) FROM drv_outlook_action doa4

                        WHERE doa4.source_code = 'PS'

                          AND as_of_date <= p_as_of_date)

                   -- GOANY: email-fed, PS-style; same newest-period rule.

                   WHEN source_code = 'GOANY' THEN

                       (SELECT MAX(as_of_date) FROM drv_outlook_action doa6

                        WHERE doa6.source_code = 'GOANY'

                          AND as_of_date <= p_as_of_date)

                   -- Others (RR, CALL, etc.): use queried date as-is

                   ELSE p_as_of_date

               END AS effective_date

        FROM drv_outlook_action

    ),

    ranked AS (

        SELECT doa.tos_symbol, doa.source_code, doa.action, doa.action_reason, doa.weight_delta, doa.held_today,

               CASE doa.action

                   WHEN 'REMOVE'   THEN 1

                   WHEN 'REDUCE'   THEN 2

                   WHEN 'ADD'      THEN 3

                   WHEN 'INCREASE' THEN 4

                   ELSE 9

               END AS prio

        FROM drv_outlook_action doa

        JOIN source_snapshot_dates ssd ON doa.source_code = ssd.source_code

        WHERE doa.as_of_date = ssd.effective_date

          AND doa.action IS NOT NULL

          AND doa.action <> 'HOLD'

    ),

    dominant AS (

        SELECT DISTINCT ON (tos_symbol) tos_symbol, action AS dominant_action

        FROM ranked ORDER BY tos_symbol, prio, source_code

    )

    SELECT r.tos_symbol,

           COUNT(*)::int                AS n_sources_changed,

           array_agg(r.source_code

                     ORDER BY r.prio, r.source_code) AS sources,

           array_agg(r.action

                     ORDER BY r.prio, r.source_code) AS actions,

           d.dominant_action,

           bool_or(r.held_today)        AS held_today,

           SUM(COALESCE(r.weight_delta, 0)) AS total_delta,

           array_agg(r.action_reason

                     ORDER BY r.prio, r.source_code) AS reasons

    FROM ranked r

    JOIN dominant d USING (tos_symbol)

    GROUP BY r.tos_symbol, d.dominant_action

    ORDER BY n_sources_changed DESC, r.tos_symbol;

$$;



-- -----------------------------------------------------

-- v_rule_performance - rolling 180-day rule efficacy summary

-- (kept for backward compat; new code should use v_rule_performance_window).

-- -----------------------------------------------------

CREATE OR REPLACE VIEW v_rule_performance AS

SELECT

    rule_id,

    rule_kind,

    COUNT(*)                                                    AS sample_size,

    ROUND(AVG(CASE WHEN hit     THEN 1 ELSE 0 END)::numeric, 4) AS hit_rate,

    ROUND(AVG(CASE WHEN NOT hit THEN 1 ELSE 0 END)::numeric, 4) AS false_positive_rate,

    ROUND(AVG(fwd_5d_pct)::numeric, 4)                          AS avg_fwd_5d,

    ROUND(AVG(fwd_20d_pct)::numeric, 4)                         AS avg_fwd_20d,

    MIN(as_of_date)                                             AS first_seen,

    MAX(as_of_date)                                             AS last_seen

FROM drv_rule_outcome

WHERE as_of_date >= CURRENT_DATE - INTERVAL '180 days'

GROUP BY rule_id, rule_kind;


-- -----------------------------------------------------
-- v_rule_scorecard - DIRECTION-ADJUSTED composite rule efficacy (Phase 4).
-- edge_20d > 0  => the rule's signal was correct on average. BUY rules want the
-- stock to rise (+fwd_20d); SELL rules want it to fall (-fwd_20d), so edge_20d
-- flips the sign for SELL codes. Rank by edge_20d DESC = best rules first.
-- A4 (2026-11-08): edge = return minus the MEDIAN of all stocks that day (xs_20d_pct), direction-adjusted.
-- win_rate = share of fires with direction-adjusted excess > 0 (exact 0 left out). BASE-* excluded.
-- n_fires / ci_low / ci_high: 95% CI = edge ± 1.96*stddev_samp/sqrt(n).
-- confidence: 'proven' n>=100 AND ci_low>0; 'promising' n>=30 AND edge>0;
--             else 'unproven'. Diagnostic — one market regime only.
-- -----------------------------------------------------
DROP VIEW IF EXISTS v_rule_scorecard CASCADE;
CREATE VIEW v_rule_scorecard AS
WITH base AS (
    SELECT rule_id, (da > 0) AS hit, fwd_20d_pct, as_of_date, da
    FROM (
        SELECT rule_id, fwd_20d_pct, as_of_date,
               CASE WHEN rule_id ~ '^\d+-(B|BS|BR|BW|BM|BMN|BSW|BC|BRW)-'
                    THEN xs_20d_pct ELSE -xs_20d_pct END AS da
        FROM drv_rule_outcome
        WHERE rule_kind = 'composite' AND xs_20d_pct IS NOT NULL
          AND rule_id NOT LIKE 'BASE-%'
    ) o
    WHERE da <> 0
),
agg AS (
    SELECT rule_id,
           COUNT(*)                          AS n,
           AVG(da)                           AS e,
           STDDEV_SAMP(da)                   AS sd,
           AVG(hit::int)                     AS wr,
           AVG(fwd_20d_pct)                  AS raw,
           MIN(as_of_date)                   AS fs,
           MAX(as_of_date)                   AS ls
    FROM base GROUP BY rule_id
)
SELECT
    rule_id,
    CASE WHEN rule_id ~ '^\d+-(B|BS|BR|BW|BM|BMN|BSW|BC|BRW)-'
         THEN 'BUY' ELSE 'SELL' END              AS direction,
    n                                             AS fires,
    n                                             AS n_fires,
    ROUND(e::numeric, 3)                          AS edge_20d,
    ROUND((e - 1.96*sd/NULLIF(SQRT(n),0))::numeric,3)
                                                  AS edge_20d_ci_low,
    ROUND((e + 1.96*sd/NULLIF(SQRT(n),0))::numeric,3)
                                                  AS edge_20d_ci_high,
    CASE
        WHEN n >= 100
             AND (e - 1.96*sd/NULLIF(SQRT(n),0)) > 0 THEN 'proven'
        WHEN n >= 30 AND e > 0                        THEN 'promising'
        ELSE 'unproven'
    END                                           AS confidence,
    ROUND(wr::numeric, 3)                         AS win_rate,
    ROUND(raw::numeric, 3)                        AS raw_avg_fwd20,
    fs AS first_seen, ls AS last_seen
FROM agg;


-- -----------------------------------------------------
-- v_atomic_rule_scorecard - raw forward-return efficacy per atomic rule.
-- No direction adjustment (atomic features aren't BUY/SELL).
-- Joins ref_trig_atomic_rule for rule_name/intent_text.
-- confidence: 'proven' n>=100 AND ci_low>0; 'promising' n>=30 AND avg>0.
-- -----------------------------------------------------
DROP VIEW IF EXISTS v_atomic_rule_scorecard CASCADE;
CREATE VIEW v_atomic_rule_scorecard AS
WITH agg AS (
    SELECT rule_id,
           COUNT(*)              AS n,
           AVG(fwd_20d_pct)      AS e,
           STDDEV_SAMP(fwd_20d_pct) AS sd,
           AVG(fwd_5d_pct)       AS e5,
           AVG(hit::int)         AS wr,
           MIN(as_of_date)       AS fs,
           MAX(as_of_date)       AS ls
    FROM drv_rule_outcome
    WHERE rule_kind = 'atomic' AND fwd_20d_pct IS NOT NULL
    GROUP BY rule_id
)
SELECT
    a.rule_id,
    r.rule_name,
    r.intent_text,
    a.n,
    ROUND(a.e5::numeric, 3)                          AS avg_fwd_5d,
    ROUND(a.e::numeric, 3)                           AS avg_fwd_20d,
    ROUND(a.wr::numeric, 3)                          AS win_rate,
    ROUND((a.e - 1.96*a.sd/NULLIF(SQRT(a.n),0))::numeric,3)
                                                     AS ci_low,
    ROUND((a.e + 1.96*a.sd/NULLIF(SQRT(a.n),0))::numeric,3)
                                                     AS ci_high,
    CASE
        WHEN a.n >= 100
             AND (a.e - 1.96*a.sd/NULLIF(SQRT(a.n),0)) > 0
             THEN 'proven'
        WHEN a.n >= 30 AND a.e > 0 THEN 'promising'
        ELSE 'unproven'
    END                                              AS confidence,
    a.fs AS first_seen, a.ls AS last_seen
FROM agg a
LEFT JOIN ref_trig_atomic_rule r ON r.atomic_rule_id::text = a.rule_id;


-- -----------------------------------------------------
-- v_user_action_performance - YOUR decisions vs what the stock then did.
-- One row per DONE action in user_action_log, joined to the 5d/20d forward
-- return of the symbol from that date (same LEAD-over-drv_ma basis as the rule
-- outcomes). This is the personal feedback loop — distinct from the rule
-- scorecard. Empty until you start logging actions on the Actionable screen;
-- recent dates won't have a 20d return until 20 trading days pass.
-- NOTE: superseded later in this file (after v_unified_track_record) by TASK_71
-- to include inferred-from-position actions. This definition is a placeholder
-- that works on a fresh DB before drv_position_action exists.
DROP VIEW IF EXISTS v_user_action_performance CASCADE;
CREATE OR REPLACE VIEW v_user_action_performance AS
WITH px AS (
    SELECT tos_symbol, as_of_date, last_price,
           LEAD(last_price, 5)  OVER w AS p5,
           LEAD(last_price, 20) OVER w AS p20
    FROM drv_ma
    WHERE last_price IS NOT NULL
    WINDOW w AS (PARTITION BY tos_symbol ORDER BY as_of_date)
),
fwd AS (
    SELECT tos_symbol, as_of_date,
           CASE WHEN last_price > 0 AND p5  IS NOT NULL
                THEN (p5  - last_price) / last_price * 100 END AS fwd5,
           CASE WHEN last_price > 0 AND p20 IS NOT NULL
                THEN (p20 - last_price) / last_price * 100 END AS fwd20
    FROM px
)
SELECT u.id, u.acted_at, u.as_of_date,
       u.tos_symbol,
       u.user_action, u.consolidated_action,
       NULL::TEXT      AS change_type,
       NULL::NUMERIC   AS shares_delta,
       'rule'::TEXT    AS attribution,
       'manual'::TEXT  AS source_kind,
       NULL::JSONB     AS attributed_rule_ids,
       ROUND(f.fwd5::numeric, 2)                   AS fwd_5d_pct,
       ROUND(f.fwd20::numeric, 2)                  AS fwd_20d_pct
FROM user_action_log u
LEFT JOIN fwd f
       ON f.tos_symbol = u.tos_symbol
      AND f.as_of_date = u.as_of_date
WHERE u.user_action = 'DONE';



-- -----------------------------------------------------

-- v_rule_performance_window(p_window_days, p_from, p_to)

--   window scoring + median fwd return; either bounds can be NULL

--   (p_from defaults to CURRENT_DATE - p_window_days; p_to defaults to today)

-- -----------------------------------------------------

CREATE OR REPLACE FUNCTION v_rule_performance_window(

    p_window_days INTEGER DEFAULT 180,

    p_from        DATE    DEFAULT NULL,

    p_to          DATE    DEFAULT NULL

) RETURNS TABLE (

    rule_id              TEXT,

    rule_kind            TEXT,

    sample_size          INTEGER,

    hit_rate             NUMERIC,

    false_positive_rate  NUMERIC,

    avg_fwd_5d           NUMERIC,

    avg_fwd_20d          NUMERIC,

    median_fwd_5d        NUMERIC,

    median_fwd_20d       NUMERIC,

    first_seen           DATE,

    last_seen            DATE

) LANGUAGE sql STABLE AS $$

    WITH bounds AS (

        SELECT

            COALESCE(p_to,   (SELECT MAX(as_of_date) FROM drv_rule_outcome), CURRENT_DATE) AS hi,

            COALESCE(p_from, COALESCE((SELECT MAX(as_of_date) FROM drv_rule_outcome), CURRENT_DATE) - (p_window_days || ' days')::interval) AS lo

    )

    SELECT

        o.rule_id,

        o.rule_kind,

        COUNT(*)::int                                               AS sample_size,

        ROUND(AVG(CASE WHEN o.hit THEN 1 ELSE 0 END)::numeric, 4)   AS hit_rate,

        ROUND(AVG(CASE WHEN NOT o.hit THEN 1 ELSE 0 END)::numeric, 4) AS false_positive_rate,

        ROUND(AVG(o.fwd_5d_pct)::numeric, 4)                        AS avg_fwd_5d,

        ROUND(AVG(o.fwd_20d_pct)::numeric, 4)                       AS avg_fwd_20d,

        ROUND(percentile_cont(0.5) WITHIN GROUP (ORDER BY o.fwd_5d_pct)::numeric, 4) AS median_fwd_5d,

        ROUND(percentile_cont(0.5) WITHIN GROUP (ORDER BY o.fwd_20d_pct)::numeric, 4) AS median_fwd_20d,

        MIN(o.as_of_date)                                           AS first_seen,

        MAX(o.as_of_date)                                           AS last_seen

    FROM drv_rule_outcome o, bounds b

    WHERE o.as_of_date >= b.lo AND o.as_of_date <= b.hi

    GROUP BY o.rule_id, o.rule_kind;

$$;





-- =====================================================

-- 10. Reference seeds and COMMENTs

-- =====================================================



-- -----------------------------------------------------

-- ref_calendar_event categories (documentation only)

-- -----------------------------------------------------

COMMENT ON TABLE ref_calendar_event IS

    'Categories sourced from Tickers Data tab headers: '

    'Vix Expiration, Fed Meeting, FMOC Minutes, Beige Book, Monthly Exp, Qtly Exp, '

    'CPI YOY, CPI MoM, CPI Core MoM, CPI Core YoY, PPI, PCE, GDP, Durable Goods, '

    'Factory Orders, ISM Mfg, ISM Svcs, ADP NFP, NFP, Unemp Rate, JOLTS, UM Cons, '

    'NAHB, Building Permits, MoM Building Permits, New Home Sales, '

    'Pending Home Sales, Existing Home Sales, Retail Sales, Wholesale Inventories, '

    'Jackson hole fed speech';



-- -----------------------------------------------------

-- meta_cleanup_policy seeds

-- (drv_ssl/drv_sss cleanup policies omitted: drv_ssl retired by migration 28; drv_sss retired 2026-06-13.)

-- -----------------------------------------------------

INSERT INTO meta_cleanup_policy (table_name, date_column, retention_days, enabled, notes) VALUES

    ('hist_y',        'snapshot_date', 365,  TRUE,  'Yahoo daily quotes'),

    ('hist_tl',       'snapshot_date', 365,  TRUE,  'TOS Latest'),

    ('hist_td',       'snapshot_date', 365,  TRUE,  'TOS Daily'),

    ('hist_tw',       'snapshot_date', 365,  TRUE,  'TOS Weekly'),

    ('hist_to',       'snapshot_date', 730,  TRUE,  'TOS Other (fundamentals - 2 years)'),

    ('hist_rr',       'snapshot_date', 365,  TRUE,  'Risk Range'),

    ('hist_call',     'snapshot_date', 365,  TRUE,  'Call signals'),

    ('hist_etf',      'snapshot_date', 730,  TRUE,  'ETF outlook (2 years)'),

    ('hist_etfchg',   'event_date',    1825, TRUE,  'ETF change events (5 years)'),

    ('hist_ii',       'snapshot_date', 730,  TRUE,  'Investment Ideas (2 years)'),

    ('hist_iichg',    'event_date',    1825, TRUE,  'II change events (5 years)'),

    ('hist_sss',      'snapshot_date', 365,  TRUE,  'Signal Strength Summary'),

    ('hist_ps',       'snapshot_date', 730,  TRUE,  'Price strength rank'),

    ('hist_goany',    'snapshot_date', 730,  TRUE,  'Hedgeye Go-Anywhere ETF portfolio'),

    ('hist_f',        'snapshot_date', 1825, TRUE,  'Fidelity holdings (5 years)'),

    ('hist_cs',       'snapshot_date', 1825, TRUE,  'Schwab holdings (5 years)'),

    ('meta_scheduler_log', 'logged_at', 30,   TRUE,  'Scheduler output logs (30 days)')

ON CONFLICT (table_name) DO NOTHING;



-- -----------------------------------------------------

-- ref_settings seeds (outcome ETL configuration)

-- -----------------------------------------------------

INSERT INTO ref_settings (setting_name, setting_value, description) VALUES

    ('outcome_fwd_window_5d',      '5',    'Days forward for 5-day outcome window'),

    ('outcome_fwd_window_20d',     '20',   'Days forward for 20-day outcome window'),

    ('outcome_hit_threshold_buy',  '0.5',  'Minimum % return to count as hit for BM actions'),

    ('outcome_hit_threshold_sell', '-0.5', 'Maximum % return to count as hit for SA/STM/SS actions'),

    ('outcome_hold_threshold',     '1.0',  'Maximum abs % return to count as hit for HOLD actions'),

    ('dash_threshold_low_pct',     '-10',  'drv_dash zone_signal=Y when pct_brr <= this'),

    ('dash_threshold_high_pct',    '10',   'drv_dash zone_signal=N when pct_brr >= this'),

    ('outcomes_compute_hour',      '23',   'Local hour (0-23) the scheduler runs compute_outcomes'),

    ('staleness_lookback_days',    '30',   'Days back the auto-heal scans drv_actionable for staleness')

ON CONFLICT (setting_name) DO NOTHING;

-- 2026-08-25, user-directed: "change the scheduler time to 11 PM" -- the
-- INSERT above only seeds '22' as the fresh-install default (ON CONFLICT
-- DO NOTHING never touches an existing row); UPDATE so an already-
-- initialized DB actually picks up the new hour. Idempotent -- no-op once
-- already '23'.
UPDATE ref_settings SET setting_value = '23' WHERE setting_name = 'outcomes_compute_hour';

INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('brief_morning_time', '08:30', 'ET time (HH:MM, before 09:30) the morning daily brief email is sent')
ON CONFLICT (setting_name) DO NOTHING;



-- -----------------------------------------------------

-- ref_outlook_source seeds (8 sources from Requirements matrix).

-- ETF source_table reflects the final state from migration 27 (hist_etf,

-- after the hist_etf.outlook column was added in 26).

-- -----------------------------------------------------

INSERT INTO ref_outlook_source

    (source_code, source_table, investment_priority, base_weight_method, base_weight_param, position_category, loads_prior_day_data, notes)

VALUES

    ('RR',     'hist_rr',     2, 'outlook_modifier', NULL, 'RR',   TRUE,  'Risk Range outlook'),

    ('CALL',   'hist_call',   1, 'outlook_modifier', NULL, 'Call', FALSE, 'Manual call sheet'),

    ('ETF',    'hist_etf',    1, 'outlook_modifier', NULL, 'etf',  FALSE, 'ETF entries (outlook now on hist_etf)'),

    ('ETFCHG', 'hist_etfchg', 1, 'outlook_modifier', NULL, 'etf',  FALSE, 'ETF change events'),

    ('II',     'hist_ii',     1, 'outlook_modifier', NULL, 'II',   FALSE, 'Investment Ideas'),

    ('IICHG',  'hist_iichg',  1, 'outlook_modifier', NULL, 'II',   FALSE, 'II change events'),

    ('SSS',    'hist_sss',    2, 'rank_pct_delta',     2, 'Sig',  FALSE, 'Signal Strength Summary'),

    ('PS',     'hist_ps',     1, 'rank',               3, 'PS',   FALSE, 'Price Strength Rank'),

    ('GOANY',  'hist_goany',  1, 'rank',            NULL, 'PS',   FALSE, 'Hedgeye 10 ETF Go-Anywhere Portfolio (PS-style membership)')

ON CONFLICT (source_code) DO NOTHING;



-- -----------------------------------------------------

-- ref_data_filter_logic seeds

-- (Entries for retired tables drv_ssl/drv_sss/drv_etf/drv_call/drv_ii/drv_ps

--  and the drv_cat_* sweep are intentionally omitted.)

-- -----------------------------------------------------

INSERT INTO ref_data_filter_logic (table_name, filter_type, date_column, window_days, description) VALUES

    ('hist_y',             'EXACT_MATCH',         'snapshot_date', NULL, 'Yahoo quote snapshot - one row per day'),

    ('hist_tl',            'EXACT_MATCH',         'snapshot_date', NULL, 'TOS Latest intra-day quotes'),

    ('hist_td',            'EXACT_MATCH',         'snapshot_date', NULL, 'TOS Daily snapshot'),

    ('hist_tw',            'EXACT_MATCH',         'snapshot_date', NULL, 'TOS Weekly snapshot'),

    ('drv_td',             'EXACT_MATCH',         'snapshot_date', NULL, 'Derived from hist_td'),

    ('drv_tw',             'EXACT_MATCH',         'snapshot_date', NULL, 'Derived from hist_tw'),

    ('hist_to',            'EXACT_MATCH',         'snapshot_date', NULL, 'TOS Other / fundamentals - exact date match'),

    ('hist_rr',            'EXACT_MATCH',         'snapshot_date', NULL, 'Risk Range - weekly update'),

    ('hist_f',             'EXACT_MATCH',         'snapshot_date', NULL, 'Fidelity holdings'),

    ('hist_cs',            'EXACT_MATCH',         'snapshot_date', NULL, 'Schwab holdings'),

    ('hist_etf',           'EXACT_MATCH',         'snapshot_date', NULL, 'ETF entries'),

    ('hist_ii',            'EXACT_MATCH',         'snapshot_date', NULL, 'Investment Ideas'),

    ('hist_ps',            'EXACT_MATCH',         'snapshot_date', NULL, 'Price Strength Rank'),

    ('hist_goany',         'EXACT_MATCH',         'snapshot_date', NULL, 'Hedgeye Go-Anywhere ETF portfolio'),

    ('hist_sss',           'EXACT_MATCH',         'snapshot_date', NULL, 'Signal Strength Summary'),

    ('hist_psrk',          'EXACT_MATCH',         'snapshot_date', NULL, 'Price Strength Rank (PSRK format)'),

    ('hist_etfchg',        'LATEST_BEFORE',       'event_date',    NULL, 'ETF change events'),

    ('hist_iichg',         'LATEST_BEFORE',       'event_date',    NULL, 'II change events'),

    ('hist_call',          'EXACT_MATCH',         'snapshot_date', NULL, 'Manual call sheet - exact date match'),

    ('drv_source_standing','EXACT_MATCH',         'as_of_date',    NULL, 'Canonical per-source standing layer'),

    ('drv_outlook_action',   'EXACT_MATCH',         'as_of_date',    NULL, 'Per-source action per (date, symbol)'),

    ('drv_actionable',       'EXACT_MATCH',         'as_of_date',    NULL, 'Unified actionable decision per (date, symbol)'),

    ('user_action_log',      'LATEST_ON_OR_BEFORE', 'as_of_date',    NULL, 'User decisions; latest per snapshot'),

    ('hist_cst', 'WINDOW_30_DAYS',      'trade_date',    30,   'Schwab transaction history - rolling 30 days'),

    ('hist_ft',  'WINDOW_365_DAYS',     'trade_date',    365,  'Fidelity transaction history - rolling 1 year (extend as needed)'),

    ('drv_cs_realized_gain', 'EXACT_MATCH',         'as_of_date',    NULL, 'Realized P&L from Schwab sales')

ON CONFLICT (table_name) DO UPDATE SET filter_type = EXCLUDED.filter_type, description = EXCLUDED.description;





-- -----------------------------------------------------

-- 2026-05-27 cleanup: drop legacy "!..."-quoted duplicate columns in

-- drv_cat_atomic_input.  Each had a not_X twin already declared above;

-- the "!..." form was the original Excel header convention.  Idempotent.

-- -----------------------------------------------------

ALTER TABLE drv_cat_atomic_input

    DROP COLUMN IF EXISTS "!trade_rule",

    DROP COLUMN IF EXISTS "!trend_rule",

    DROP COLUMN IF EXISTS "!trtn_relation",

    DROP COLUMN IF EXISTS "!perf1d_sd",

    DROP COLUMN IF EXISTS "!perf_sd_rule",

    DROP COLUMN IF EXISTS "!perf3d_rule",

    DROP COLUMN IF EXISTS "!overbought",

    DROP COLUMN IF EXISTS "!3wk_ol",

    DROP COLUMN IF EXISTS "!3wk_ol_days",

    DROP COLUMN IF EXISTS "!bull",

    DROP COLUMN IF EXISTS "!perforbull";



-- -----------------------------------------------------

-- 2026-05-27: targets for MA-tab rule columns QE, QJ, QM, QN, QR.

-- drv_tn_td_bb_rr: Action/lookup columns computed by _derive_trend_trade_rules_impl
-- and PARM_LOOKUP_SQL.  Separated from drv_cat_atomic_input (which holds atomic
-- rule inputs JF..NP) to keep the two concerns distinct.
-- PK: (as_of_date, tos_symbol) — same pattern as all drv_* tables.

CREATE TABLE IF NOT EXISTS drv_tn_td_bb_rr (
    as_of_date             DATE    NOT NULL,
    tos_symbol             TEXT    NOT NULL,
    -- QE–QN computed by _derive_trend_trade_rules_impl Pass 1
    trend_trade_rule       INTEGER,          -- QE  CASE on trend_sd/trade_sd (1-4)
    a_bb_top_slope         NUMERIC,          -- QH  hist_td.a_bb_top_slope
    a_bb_bot_slope         NUMERIC,          -- QI  hist_td.a_bb_bot_slope
    bb_rng_strk_rule       NUMERIC,          -- QJ  BBRngStrkRule
    bull_rr_action         NUMERIC,          -- QM  BullRiskRng-Action
    not_bull_rr_action     NUMERIC,          -- QN  !BullRiskRng-Action
    -- QR computed by _derive_trend_trade_rules_impl Pass 2
    td_tn_bb_rr_action     NUMERIC,          -- QR  combined TD/TN/BB/RR action code
    -- QF/QG/QK/QL/QO-QR/QS/QT computed by PARM_LOOKUP_SQL
    tn_td_rule_action      NUMERIC,          -- QF  XLOOKUP(QE, tn_td_rule -> seq)
    tn_td_rule_desc        TEXT,             -- QG  XLOOKUP(QE, tn_td_rule -> desc)
    bb_rng_strk_action     NUMERIC,          -- QK  XLOOKUP(QJ, bb_range -> seq)
    bb_rng_strk_desc       TEXT,             -- QL  XLOOKUP(QJ, bb_range -> desc)
    risk_rng_longs_action  NUMERIC,          -- QO  conditional via QJ/QM/QN
    rr_bull_bear           TEXT,             -- QP  'B' / '!B'
    rr_desc                TEXT,             -- QQ  lookup description
    td_tn_bb_action_desc   TEXT,             -- QS  XLOOKUP(QR, td_tn_bb_rr_action -> desc)
    td_tn_bb_action_seq    NUMERIC,          -- QT  XLOOKUP(QR, td_tn_bb_rr_action -> seq)
    computed_at            TIMESTAMP NOT NULL DEFAULT now(),
    source_run_id          BIGINT,
    PRIMARY KEY (as_of_date, tos_symbol)
);

-- 2026-10-01: plain-English reason for the Technical signal (etl/technical_why.py)
ALTER TABLE IF EXISTS drv_tn_td_bb_rr ADD COLUMN IF NOT EXISTS rr_why TEXT;
-- 2026-10-01: effective LRR-support-break index (latest price, not the day's low)
ALTER TABLE IF EXISTS drv_tn_td_bb_rr ADD COLUMN IF NOT EXISTS lrr_idx_eff NUMERIC;

-- Drop the same columns from drv_cat_atomic_input (they now live in drv_tn_td_bb_rr)
ALTER TABLE IF EXISTS drv_cat_atomic_input
    DROP COLUMN IF EXISTS bb_rng_strk_rule,
    DROP COLUMN IF EXISTS bull_rr_action,
    DROP COLUMN IF EXISTS not_bull_rr_action,
    DROP COLUMN IF EXISTS td_tn_bb_rr_action;



-- -----------------------------------------------------

-- 2026-05-27 (v2): JF–NP / QE–QT columns populated by the new

-- etl/derive_cat_atomic_input.py module.  See docs/drv_cat_atomic_input_logic.md.

-- Adds QH/QI (raw hist_td slopes, exposed for trace) and the seven QE–QT tail

-- Parm-lookup columns (action codes + descriptions + seq).  Idempotent.

-- -----------------------------------------------------

-- All QE-QT columns now live in drv_tn_td_bb_rr (see above).
-- Drop them from drv_cat_atomic_input if still present from older migrations.
ALTER TABLE IF EXISTS drv_cat_atomic_input
    DROP COLUMN IF EXISTS trend_trade_rule,
    DROP COLUMN IF EXISTS a_bb_bot_slope,
    DROP COLUMN IF EXISTS a_bb_top_slope,
    DROP COLUMN IF EXISTS tn_td_rule_action,
    DROP COLUMN IF EXISTS tn_td_rule_desc,
    DROP COLUMN IF EXISTS bb_rng_strk_action,
    DROP COLUMN IF EXISTS bb_rng_strk_desc,
    DROP COLUMN IF EXISTS risk_rng_longs_action,
    DROP COLUMN IF EXISTS rr_bull_bear,
    DROP COLUMN IF EXISTS rr_desc,
    DROP COLUMN IF EXISTS td_tn_bb_action_desc,
    DROP COLUMN IF EXISTS td_tn_bb_action_seq;



-- -----------------------------------------------------

-- 2026-05-27 (v2): REMOVED — bb_bot_prev/bb_top_prev no longer loaded from hist_td.

-- They're now computed in derive_cat_atomic_input from prior snapshot's a_bb_bottom/a_bb_top.

-- The ALTER TABLE that added these columns to hist_td has been removed; they're only in

-- drv_cat_atomic_input as derived output.



-- 2026-05-28: Drop bb_bot_prev/bb_top_prev from drv_td (they're moved to drv_cat_atomic_input

-- via derive_cat_atomic_input computation). drv_td no longer needs to store them.

ALTER TABLE IF EXISTS drv_td DROP COLUMN IF EXISTS bb_bot_prev;

ALTER TABLE IF EXISTS drv_td DROP COLUMN IF EXISTS bb_top_prev;



-- 2026-05-27 (v3): dashboard single-cell scalars seeded into ref_param

-- under sheet='dash'.  Pattern lets future derivers read scalars by name

-- via `SELECT value FROM ref_param WHERE sheet='dash' AND param_name=...`.

-- Covers Excel cells like Dash!$AB$24 (intraday-vs-daily toggle).

-- See docs/drv_cat_atomic_input_logic.md § Dashboard scalars.

-- Idempotent via ON CONFLICT DO NOTHING.

-- -----------------------------------------------------

INSERT INTO ref_param (sheet, param_name, value) VALUES

    ('dash', 'intraday_toggle', 'Y')           -- Dash!$AB$24: 'Y' = use intraday DG/DK/DL,

                                               -- 'N' = use daily CY/DC/DD.

ON CONFLICT (sheet, param_name) DO NOTHING;



-- 2026-05-28: Add tos_symbol to all hist_* tables for symbol normalization

-- Maps each table's symbol to TOS/thinkOrSwim symbol via RRT (ref_rrt).

-- COALESCE(tos_symbol, symbol) used throughout derive layer for consistency.

-- =====================================================

ALTER TABLE IF EXISTS hist_tl  ADD COLUMN IF NOT EXISTS tos_symbol TEXT;

ALTER TABLE IF EXISTS hist_td  ADD COLUMN IF NOT EXISTS tos_symbol TEXT;

ALTER TABLE IF EXISTS hist_tw  ADD COLUMN IF NOT EXISTS tos_symbol TEXT;

ALTER TABLE IF EXISTS hist_to  ADD COLUMN IF NOT EXISTS tos_symbol TEXT;

ALTER TABLE IF EXISTS hist_call ADD COLUMN IF NOT EXISTS tos_symbol TEXT;

ALTER TABLE IF EXISTS hist_etf ADD COLUMN IF NOT EXISTS tos_symbol TEXT;

ALTER TABLE IF EXISTS hist_ii  ADD COLUMN IF NOT EXISTS tos_symbol TEXT;

ALTER TABLE IF EXISTS hist_sss ADD COLUMN IF NOT EXISTS tos_symbol TEXT;



CREATE INDEX IF NOT EXISTS ix_hist_tl_tos_symbol ON hist_tl(tos_symbol, snapshot_date);

CREATE INDEX IF NOT EXISTS ix_hist_tw_tos_symbol ON hist_tw(tos_symbol, snapshot_date);

CREATE INDEX IF NOT EXISTS ix_hist_to_tos_symbol ON hist_to(tos_symbol, snapshot_date);

CREATE INDEX IF NOT EXISTS ix_hist_call_tos_symbol ON hist_call(tos_symbol, snapshot_date);

CREATE INDEX IF NOT EXISTS ix_hist_etf_tos_symbol ON hist_etf(tos_symbol, snapshot_date);

CREATE INDEX IF NOT EXISTS ix_hist_ii_tos_symbol ON hist_ii(tos_symbol, snapshot_date);

CREATE INDEX IF NOT EXISTS ix_hist_sss_tos_symbol ON hist_sss(tos_symbol, snapshot_date);



-- =====================================================

-- End of baseline.sql

-- =====================================================







-- =====================================================
-- drv_ma decomposition: 5 component tables (2026-05-31)
-- drv_ma TABLE is replaced by a compatibility VIEW below.
-- =====================================================

-- -----------------------------------------------------
-- drv_symbols — master ticker universe for a date
-- -----------------------------------------------------
CREATE TABLE IF NOT EXISTS drv_symbols (
    as_of_date   DATE NOT NULL,
    tos_symbol   TEXT NOT NULL,
    PRIMARY KEY (as_of_date, tos_symbol)
);
CREATE INDEX IF NOT EXISTS ix_drv_symbols_tos_symbol
    ON drv_symbols(tos_symbol, as_of_date);

-- -----------------------------------------------------
-- drv_technicals — price, technicals, MACD, SMAs
-- -----------------------------------------------------
CREATE TABLE IF NOT EXISTS drv_technicals (
    as_of_date        DATE    NOT NULL,
    tos_symbol        TEXT    NOT NULL,
    description       TEXT,
    sector            TEXT,
    asset_class       TEXT,
    sub_asset_class   TEXT,
    equity_sector     TEXT,
    tl_date           DATE,
    last_price        NUMERIC,
    rsi               NUMERIC,
    imp_volatility    NUMERIC,
    volume            BIGINT,
    vlm_projected     NUMERIC,
    td_date           DATE,
    iv_percentile     NUMERIC,
    hv_percentile     NUMERIC,
    range_compression NUMERIC,
    d_iv_to_hv        NUMERIC,
    d_vlt_caution     TEXT,
    a_trend_value     NUMERIC,
    a_trade_value     NUMERIC,
    a_bb_top          NUMERIC,
    a_bb_bottom       NUMERIC,
    a_bb_streak       NUMERIC,
    tw_date           DATE,
    a_macd_brr        NUMERIC,
    a_macdh_d_brr     NUMERIC,
    earnings_days     NUMERIC,
    sma_20            NUMERIC,
    sma_50            NUMERIC,
    sma_200           NUMERIC,
    source_run_id     BIGINT,
    PRIMARY KEY (as_of_date, tos_symbol)
);
CREATE INDEX IF NOT EXISTS ix_drv_technicals_tos_symbol
    ON drv_technicals(tos_symbol, as_of_date);

-- -----------------------------------------------------
-- drv_fundamentals — fundamental data
-- -----------------------------------------------------
CREATE TABLE IF NOT EXISTS drv_fundamentals (
    as_of_date    DATE    NOT NULL,
    tos_symbol    TEXT    NOT NULL,
    market_cap_str TEXT,
    beta          NUMERIC,
    pe_ratio      NUMERIC,
    eps           NUMERIC,
    div_yield     NUMERIC,
    source_run_id BIGINT,
    PRIMARY KEY (as_of_date, tos_symbol)
);
CREATE INDEX IF NOT EXISTS ix_drv_fundamentals_tos_symbol
    ON drv_fundamentals(tos_symbol, as_of_date);

-- -----------------------------------------------------
-- drv_outlooks — all outlook source signals
-- -----------------------------------------------------
CREATE TABLE IF NOT EXISTS drv_outlooks (
    as_of_date      DATE    NOT NULL,
    tos_symbol      TEXT    NOT NULL,
    rr_date         DATE,
    rr_buy_trade    NUMERIC,
    rr_sell_trade   NUMERIC,
    rr_outlook      TEXT,
    call_outlook    TEXT,
    call_modifier   TEXT,
    call_weight     NUMERIC,
    etf_outlook     TEXT,
    etf_brr         NUMERIC,
    etf_trr         NUMERIC,
    ii_outlook      TEXT,
    ii_weight       NUMERIC,
    SSS_signal      NUMERIC,
    SSS_signal_sign NUMERIC,
    SSS_rank_hl     NUMERIC,
    pct_brr         NUMERIC,
    source_run_id   BIGINT,
    PRIMARY KEY (as_of_date, tos_symbol)
);
CREATE INDEX IF NOT EXISTS ix_drv_outlooks_tos_symbol
    ON drv_outlooks(tos_symbol, as_of_date);

-- -----------------------------------------------------
-- drv_portfolio — holdings snapshot
-- -----------------------------------------------------
CREATE TABLE IF NOT EXISTS drv_portfolio (
    as_of_date    DATE    NOT NULL,
    tos_symbol    TEXT    NOT NULL,
    held_qty_fid  NUMERIC,
    held_qty_cs   NUMERIC,
    source_run_id BIGINT,
    PRIMARY KEY (as_of_date, tos_symbol)
);
CREATE INDEX IF NOT EXISTS ix_drv_portfolio_tos_symbol
    ON drv_portfolio(tos_symbol, as_of_date);

-- =====================================================
-- Migrate drv_ma from TABLE to VIEW (2026-05-31)
-- On existing DBs: drops the old wide table and
-- replaces it with a JOIN view over the 5 components.
-- On fresh installs: the CREATE TABLE above already
-- ran; this DO block converts it to the view.
-- =====================================================
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relname = 'drv_ma' AND c.relkind = 'r'
          AND n.nspname = 'public'
    ) THEN
        DROP TABLE drv_ma CASCADE;
    END IF;
END$$;

CREATE OR REPLACE VIEW drv_ma AS
SELECT
    s.as_of_date,
    s.tos_symbol,
    t.description,
    t.sector,
    t.asset_class,
    t.sub_asset_class,
    t.equity_sector,
    t.tl_date,
    t.last_price,
    t.rsi,
    t.imp_volatility,
    t.volume,
    t.vlm_projected,
    t.td_date,
    t.iv_percentile,
    t.hv_percentile,
    t.range_compression,
    t.d_iv_to_hv,
    t.d_vlt_caution,
    t.a_trend_value,
    t.a_trade_value,
    t.a_bb_top,
    t.a_bb_bottom,
    t.a_bb_streak,
    t.tw_date,
    t.a_macd_brr,
    t.a_macdh_d_brr,
    t.earnings_days,
    t.sma_20,
    t.sma_50,
    t.sma_200,
    f.market_cap_str,
    f.beta,
    f.pe_ratio,
    f.eps,
    f.div_yield,
    o.rr_date,
    o.rr_buy_trade,
    o.rr_sell_trade,
    o.rr_outlook,
    NULL::NUMERIC AS rr_brr,
    o.call_outlook,
    o.call_modifier,
    o.call_weight,
    o.etf_outlook,
    o.etf_brr,
    o.etf_trr,
    o.ii_outlook,
    o.ii_weight,
    o.SSS_signal,
    o.SSS_signal_sign,
    o.SSS_rank_hl,
    p.held_qty_fid,
    p.held_qty_cs,
    o.pct_brr,
    NULL::NUMERIC AS macdh_direction,
    NULL::NUMERIC AS macd_direction,
    NULL::NUMERIC AS bb_direction,
    NULL::NUMERIC AS bbthresh_crossover,
    NULL::NUMERIC AS trade_cross_over,
    NULL::NUMERIC AS trade_rule,
    NULL::NUMERIC AS trend_cross_over,
    NULL::NUMERIC AS trend_rule,
    NULL::NUMERIC AS trend_trade_dep_rule,
    NULL::NUMERIC AS trade_trend_relation,
    NULL::NUMERIC AS trade_trend_relation_neg,
    NULL::NUMERIC AS brr_pct_dir,
    NULL::NUMERIC AS trend_below_trr,
    NULL::NUMERIC AS lrr_above_trade,
    NULL::NUMERIC AS ivrule,
    NULL::NUMERIC AS three_m_long,
    NULL::NUMERIC AS perf1d_sd_neg,
    NULL::NUMERIC AS perf_sd_rule,
    NULL::NUMERIC AS perf_sd_rule_neg,
    NULL::NUMERIC AS perf3d_rule_neg,
    NULL::NUMERIC AS bb_bull_rule,
    NULL::NUMERIC AS bb_bull_puts,
    NULL::NUMERIC AS macd_and_h_rule,
    NULL::NUMERIC AS macd_and_h_rule_puts,
    NULL::NUMERIC AS overbought_neg,
    NULL::NUMERIC AS outlook_3wk_neg,
    NULL::NUMERIC AS outlook_3wk_days_neg,
    NULL::NUMERIC AS bull_rule,
    NULL::NUMERIC AS bull_rule_neg,
    NULL::NUMERIC AS perfourbull_rule,
    NULL::NUMERIC AS perfourbull_rule_neg,
    NULL::NUMERIC AS dma_50_crossover,
    NULL::NUMERIC AS dma_200_crossover,
    NULL::NUMERIC AS trade_close_to_brr,
    NULL::NUMERIC AS trade_close_to_trr,
    NULL::NUMERIC AS up_resistance,
    NULL::NUMERIC AS down_resistance,
    NULL::NUMERIC AS vs_lt_outlook_rule,
    NULL::NUMERIC AS short_term_outlook_bullish,
    NULL::NUMERIC AS short_term_outlook_bearish,
    NULL::NUMERIC AS overbought,
    NULL::TIMESTAMP AS computed_at,
    NULL::BIGINT AS source_run_id
FROM drv_symbols s
LEFT JOIN drv_technicals  t USING (as_of_date, tos_symbol)
LEFT JOIN drv_fundamentals f USING (as_of_date, tos_symbol)
LEFT JOIN drv_outlooks    o USING (as_of_date, tos_symbol)
LEFT JOIN drv_portfolio   p USING (as_of_date, tos_symbol);


-- =====================================================
-- MACRO FEED (FRED) — 2026-06-07
-- Economic data + EOD index levels pulled from the St. Louis Fed
-- FRED API (etl/fetch_macro.py). Independent of the per-symbol
-- derive pipeline (no tos_symbol / anchor machinery). Complements the
-- workbook-sourced ref_econ_indicator / ref_calendar_event (which hold
-- *which* events + expected values); this holds *observed* time series.
-- See docs/macro_feed_logic.md.
-- =====================================================

-- ref_macro_series — tunable catalog: which FRED series to pull + how to show.
-- Refresh labels/groups by editing db/seeds_macro.sql then `python -m db.init_db`.
CREATE TABLE IF NOT EXISTS ref_macro_series (
    series_id   TEXT PRIMARY KEY,                 -- FRED series id, e.g. DGS10
    label       TEXT NOT NULL,                    -- display label, e.g. "10Y Treasury"
    grp         TEXT NOT NULL,                    -- rates|inflation|jobs|risk|index|fx_cmdty
    unit        TEXT,                             -- display unit hint: %, index, $, k
    sort_order  INTEGER NOT NULL DEFAULT 100,     -- order within group
    enabled     BOOLEAN NOT NULL DEFAULT TRUE,
    loaded_at   TIMESTAMP NOT NULL DEFAULT now()
);

-- hist_macro — raw observations, append-only (convention 1: ON CONFLICT DO NOTHING).
-- One row per (series_id, obs_date). value NULL when FRED reports "." (no data).
CREATE TABLE IF NOT EXISTS hist_macro (
    series_id   TEXT NOT NULL,
    obs_date    DATE NOT NULL,
    value       DOUBLE PRECISION,
    source      TEXT NOT NULL DEFAULT 'FRED',
    fetched_at  TIMESTAMP NOT NULL DEFAULT now(),
    PRIMARY KEY (series_id, obs_date)
);
CREATE INDEX IF NOT EXISTS ix_hist_macro_date ON hist_macro(obs_date);

-- v_macro_latest — latest + prior non-null observation per enabled series,
-- with absolute and percent change. Consumed by GET /api/macro.
CREATE OR REPLACE VIEW v_macro_latest AS
SELECT s.series_id,
       s.label,
       s.grp,
       s.unit,
       s.sort_order,
       cur.value     AS latest_value,
       cur.obs_date  AS latest_date,
       prv.value     AS prior_value,
       prv.obs_date  AS prior_date,
       (cur.value - prv.value) AS chg_abs,
       CASE WHEN prv.value IS NULL OR prv.value = 0 THEN NULL
            ELSE (cur.value - prv.value) / abs(prv.value) * 100.0
       END AS chg_pct
FROM ref_macro_series s
-- 2026-12-15: two index lookups per series (hist_macro primary key) instead of ranking all 160k rows on every call
LEFT JOIN LATERAL (SELECT h.value, h.obs_date FROM hist_macro h
                   WHERE h.series_id = s.series_id AND h.value IS NOT NULL
                   ORDER BY h.obs_date DESC LIMIT 1) cur ON TRUE
LEFT JOIN LATERAL (SELECT h.value, h.obs_date FROM hist_macro h
                   WHERE h.series_id = s.series_id AND h.value IS NOT NULL
                   ORDER BY h.obs_date DESC OFFSET 1 LIMIT 1) prv ON TRUE
WHERE s.enabled
ORDER BY s.grp, s.sort_order, s.series_id;

-- meta_macro_fetch — one row per real FRED fetch run (skipped/throttled runs are
-- NOT logged). Drives the fetch throttle (etl/fetch_macro.py refuses to call
-- FRED if the last run started within the throttle window) and the "last
-- fetched" stamp shown next to the manual Refresh button.
CREATE TABLE IF NOT EXISTS meta_macro_fetch (
    id            BIGSERIAL PRIMARY KEY,
    started_at    TIMESTAMP NOT NULL DEFAULT now(),
    finished_at   TIMESTAMP,
    trigger       TEXT NOT NULL DEFAULT 'cli',   -- cli | api | scheduler
    status        TEXT NOT NULL,                 -- ok | partial | error
    series_ok     INTEGER NOT NULL DEFAULT 0,
    series_failed INTEGER NOT NULL DEFAULT 0,
    rows_inserted INTEGER NOT NULL DEFAULT 0,
    note          TEXT
);
CREATE INDEX IF NOT EXISTS ix_meta_macro_fetch_started
    ON meta_macro_fetch(started_at DESC);

-- =====================================================
-- ECON CALENDAR FEED (FRED release/dates) — 2026-07-02
-- Upcoming economic release *dates* pulled from FRED's release/dates API
-- (etl/fetch_econ_calendar.py). Complements the FRED value pull above (this
-- is *when*, not *what value*) and the workbook-sourced ref_calendar_event /
-- ref_econ_indicator loaders (etl/load_raw.py) — writes into the SAME
-- ref_calendar_event table (ON CONFLICT DO NOTHING on its (category,
-- event_date) PK), so both sources coexist harmlessly. Not every category in
-- ref_calendar_event has a FRED release_id (e.g. ISM, Michigan Consumer
-- Sentiment, NAHB, Fed Meeting/FOMC/Beige Book aren't in FRED's release
-- catalog) — those stay workbook-only. See ref_econ_release for the mapping.
-- =====================================================

-- ref_econ_release — tunable catalog: which FRED release_id maps to which
-- ref_calendar_event.category name(s). One release_id can cover several
-- categories that publish on the same date (e.g. release_id 10 = Consumer
-- Price Index covers "CPI YOY", "CPI MoM", "CPI Core YoY", "CPI Core MoM").
-- Add/remove rows here + `python -m db.init_db` — no code change needed.
CREATE TABLE IF NOT EXISTS ref_econ_release (
    release_id    INTEGER NOT NULL,        -- FRED release_id, e.g. 10 = Consumer Price Index
    category      TEXT NOT NULL,           -- ref_calendar_event.category to write
    release_name  TEXT,                    -- FRED release name, for reference/debugging
    enabled       BOOLEAN NOT NULL DEFAULT TRUE,
    loaded_at     TIMESTAMP NOT NULL DEFAULT now(),
    PRIMARY KEY (release_id, category)
);

-- meta_econ_calendar_fetch — one row per real FRED release/dates fetch run
-- (skipped/throttled runs are NOT logged). Drives the fetch throttle
-- (etl/fetch_econ_calendar.py) and the "last fetched" stamp in File Monitor.
CREATE TABLE IF NOT EXISTS meta_econ_calendar_fetch (
    id              BIGSERIAL PRIMARY KEY,
    started_at      TIMESTAMP NOT NULL DEFAULT now(),
    finished_at     TIMESTAMP,
    trigger         TEXT NOT NULL DEFAULT 'cli',   -- cli | api | scheduler
    status          TEXT NOT NULL,                 -- ok | partial | error
    releases_ok     INTEGER NOT NULL DEFAULT 0,
    releases_failed INTEGER NOT NULL DEFAULT 0,
    rows_inserted   INTEGER NOT NULL DEFAULT 0,
    note            TEXT
);
CREATE INDEX IF NOT EXISTS ix_meta_econ_calendar_fetch_started
    ON meta_econ_calendar_fetch(started_at DESC);

-- =====================================================
-- ref_market_metric — metric registry for the market tape
-- Source-agnostic: each row carries an ordered source_priority JSONB array
-- ("adapter:symbol" strings) so the resolver tries each left-to-right.
-- Seeded by db/seeds_market_metric.sql (applied by db/init_db.py).
-- =====================================================
-- =====================================================
-- cache_yahoo_quote — rolling Yahoo Finance quote cache (one row per symbol)
-- =====================================================
CREATE TABLE IF NOT EXISTS cache_yahoo_quote (
    tos_symbol         TEXT NOT NULL,
    y_ticker           TEXT NOT NULL,
    open_price         NUMERIC,
    high_price         NUMERIC,
    low_price          NUMERIC,
    last_price         NUMERIC,
    prev_close         NUMERIC,
    volume             BIGINT,
    fetched_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    fetch_status       TEXT DEFAULT 'ok',
    -- detail columns populated by after-market fetch_y_detail()
    company_name       TEXT,
    short_ratio        NUMERIC,
    float_shares       BIGINT,
    shares_outstanding BIGINT,
    detail_fetched_at  TIMESTAMPTZ,
    -- ref_sector gap-filling (TASK: quad-factor data-completeness audit) —
    -- same .info payload fetch_y_detail() already makes; just reading 3 more
    -- fields off it. Suggested values only — never auto-written to ref_sector.
    quote_type         TEXT,  -- Yahoo quoteType: EQUITY/ETF/INDEX/MUTUALFUND/...
    y_sector           TEXT,  -- Yahoo's own sector taxonomy (not ref_quad_outlook's)
    y_industry         TEXT,
    PRIMARY KEY (tos_symbol)
);
-- cache_ext_quote -- pre-market / after-hours price per symbol (2026-11-10). DISPLAY ONLY: nothing in derive_all, rules or
-- the Final Call reads it. One row per symbol, overwritten by etl/yahoo_fetch.py::fetch_ext_quotes (8:00, 9:00, 17:00 ET).
CREATE TABLE IF NOT EXISTS cache_ext_quote (
    tos_symbol TEXT PRIMARY KEY,
    y_ticker   TEXT NOT NULL,
    session    TEXT NOT NULL,          -- 'PRE' or 'POST'
    ext_price  NUMERIC NOT NULL,
    ref_close  NUMERIC,                -- regular-session close the move is measured from
    ext_pct    NUMERIC,                -- (ext_price / ref_close - 1) * 100
    ext_time   TIMESTAMPTZ NOT NULL,   -- time of the extended-hours bar
    fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE cache_yahoo_quote ADD COLUMN IF NOT EXISTS company_name TEXT;
ALTER TABLE cache_yahoo_quote ADD COLUMN IF NOT EXISTS short_ratio NUMERIC;
ALTER TABLE cache_yahoo_quote ADD COLUMN IF NOT EXISTS float_shares BIGINT;
ALTER TABLE cache_yahoo_quote ADD COLUMN IF NOT EXISTS shares_outstanding BIGINT;
ALTER TABLE cache_yahoo_quote ADD COLUMN IF NOT EXISTS detail_fetched_at TIMESTAMPTZ;
ALTER TABLE cache_yahoo_quote ADD COLUMN IF NOT EXISTS quote_type TEXT;
ALTER TABLE cache_yahoo_quote ADD COLUMN IF NOT EXISTS y_sector TEXT;
ALTER TABLE cache_yahoo_quote ADD COLUMN IF NOT EXISTS y_industry TEXT;
-- 2026-12-28: date of the newest daily bar Yahoo returned (etl/not_trading.py).
ALTER TABLE cache_yahoo_quote ADD COLUMN IF NOT EXISTS last_trade_date DATE;

INSERT INTO ref_settings (setting_name, setting_value)
VALUES ('yahoo_fetch_interval_sec', '300')
ON CONFLICT (setting_name) DO NOTHING;

CREATE TABLE IF NOT EXISTS ref_market_metric (
    metric_key      TEXT PRIMARY KEY,
    label           TEXT NOT NULL,
    grp             TEXT NOT NULL,
    source_priority JSONB NOT NULL DEFAULT '[]'::JSONB,
    value_format    TEXT NOT NULL DEFAULT 'price',
    sort_order      INT  NOT NULL DEFAULT 0,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE
);

-- 2026-06-10 Task 6: hold-out validation columns on ref_trig_param_set.
-- train_edge / holdout_edge: mean fwd return on the respective split.
-- holdout_n: number of observations in the hold-out set.
-- validated: TRUE once a hold-out run has been performed.
ALTER TABLE IF EXISTS ref_trig_param_set
ADD COLUMN IF NOT EXISTS train_edge NUMERIC;

ALTER TABLE IF EXISTS ref_trig_param_set
ADD COLUMN IF NOT EXISTS holdout_edge NUMERIC;

ALTER TABLE IF EXISTS ref_trig_param_set
ADD COLUMN IF NOT EXISTS holdout_n INTEGER;

ALTER TABLE IF EXISTS ref_trig_param_set
ADD COLUMN IF NOT EXISTS validated BOOLEAN NOT NULL DEFAULT FALSE;

-- 2026-06-10 Task 8: stop_level on drv_actionable.
-- Computed from stop_mode ref_settings knob:
--   'trade_line_or_pct': MAX(a_trade_value, last_price * (1 - stop_pct))
-- Default stop_pct = 0.08 (8%). Both knobs editable via /ref screen.
ALTER TABLE IF EXISTS drv_actionable
ADD COLUMN IF NOT EXISTS stop_level NUMERIC;

INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('stop_mode', 'trade_line_or_pct',
     'Stop-loss computation mode: trade_line_or_pct = MAX(a_trade_value, price*(1-stop_pct))'),
    ('stop_pct',  '0.08',
     'Percentage below current price for the pct-floor leg of stop_level (default 8%)')
ON CONFLICT (setting_name) DO NOTHING;

-- 2026-06-10 Task 4: live pct_brr / zone / distances on drv_quote.
-- Computed from EOD a_trend_value/a_trade_value (drv_technicals) + live last_price.
-- is_intraday=TRUE when the quote is fresher than the anchor export_date.
ALTER TABLE IF EXISTS drv_quote ADD COLUMN IF NOT EXISTS pct_brr NUMERIC;
ALTER TABLE IF EXISTS drv_quote ADD COLUMN IF NOT EXISTS zone_signal TEXT;
ALTER TABLE IF EXISTS drv_quote ADD COLUMN IF NOT EXISTS dist_to_trend NUMERIC;
ALTER TABLE IF EXISTS drv_quote ADD COLUMN IF NOT EXISTS dist_to_trade NUMERIC;
ALTER TABLE IF EXISTS drv_quote ADD COLUMN IF NOT EXISTS is_intraday BOOLEAN;

-- 2026-06-10 Task 3: cascade_status on meta_derived_run.
-- Added to the existing table (no new table needed). Set only on the summary row
-- target_table='_cascade'; individual step rows leave it NULL.
-- Values: SUCCESS | PARTIAL | FAILED
ALTER TABLE IF EXISTS meta_derived_run
ADD COLUMN IF NOT EXISTS cascade_status TEXT;

-- -----------------------------------------------------
-- ref_vol_threshold — volatility regime thresholds
-- Below low  → Investable | low–high → Chop | above high → Not Investable
-- -----------------------------------------------------

CREATE TABLE IF NOT EXISTS ref_vol_threshold (
    tos_symbol  TEXT    PRIMARY KEY,
    low         NUMERIC NOT NULL,
    high        NUMERIC NOT NULL
);

-- 2026-06-17 TASK_54: canonical cash-detection function.
-- Encodes the union of F_IS_CASH + CS_IS_CASH rules in one place.
-- Used by portfolio/holdings queries to emit is_cash per row.
CREATE OR REPLACE FUNCTION is_cash(
    p_symbol       TEXT,
    p_security_type TEXT,
    p_description  TEXT
) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT (
        COALESCE(p_symbol, '') = 'SPAXX**'
        OR UPPER(COALESCE(p_symbol, '')) = 'PENDING ACTIVITY'
        OR UPPER(COALESCE(p_description, '')) LIKE '%HELD IN MONEY MARKET%'
        OR COALESCE(p_symbol, '') = 'Cash & Cash Investments'
        OR COALESCE(p_security_type, '') = 'Cash and Money Market'
    )
$$;

-- 2026-06-17 TASK_53: final_call columns on drv_actionable.
-- Persists the JS finalCall() decision tree result at derive time so the
-- browser reads pre-computed values instead of recomputing them.
-- final_action: plain-English label  (e.g. "SELL ALL", "BUY MORE")
-- final_code:   BuySell code         (e.g. "SA", "BM", "BS", "HOLD")
-- final_side:   'sell' | 'buy' | 'neutral'
-- fc_strength:  numeric strength (-3 .. +2)
-- fc_confidence:'high' | 'gate' | 'mixed' | 'none'
-- fc_feasible:  TRUE when an actionable recommendation exists
-- priority_rank: sort key (buysell seq * 1e6 + amt_dollars)
ALTER TABLE IF EXISTS drv_actionable ADD COLUMN IF NOT EXISTS final_action    TEXT;
ALTER TABLE IF EXISTS drv_actionable ADD COLUMN IF NOT EXISTS final_code      TEXT;
ALTER TABLE IF EXISTS drv_actionable ADD COLUMN IF NOT EXISTS final_side      TEXT;
ALTER TABLE IF EXISTS drv_actionable ADD COLUMN IF NOT EXISTS fc_strength     NUMERIC;
ALTER TABLE IF EXISTS drv_actionable ADD COLUMN IF NOT EXISTS fc_confidence   TEXT;
ALTER TABLE IF EXISTS drv_actionable ADD COLUMN IF NOT EXISTS fc_feasible     BOOLEAN;
ALTER TABLE IF EXISTS drv_actionable ADD COLUMN IF NOT EXISTS priority_rank   NUMERIC;

-- 2026-06-17 TASK_57: category-totals snapshot.
-- Derived once per date from drv_actionable; /api/briefing reads it directly.
CREATE TABLE IF NOT EXISTS drv_category_totals (
    as_of_date        DATE    NOT NULL,
    position_category TEXT    NOT NULL,
    total_dollar      NUMERIC,
    drift_band        TEXT,   -- 'BELOW_MIN' | 'WITHIN' | 'ABOVE_MAX'
    PRIMARY KEY (as_of_date, position_category)
);

-- TASK_55: per-symbol rule-trace snapshot written at derive time by
-- _derive_stks_impl.  API endpoints (/api/trace, /api/rule-flow) read this
-- table instead of re-running ETL evaluation logic at request time.
-- payload JSONB: { atomics, composites, rule_groups }
CREATE TABLE IF NOT EXISTS drv_trace (
    as_of_date   DATE NOT NULL,
    tos_symbol   TEXT NOT NULL,
    payload      JSONB NOT NULL DEFAULT '{}',
    derived_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (as_of_date, tos_symbol)
);

-- 2026-06-20 TASK_64: sd_median_window_days — rolling window for the true
-- percentile_cont(0.5) median of hist_tw.standard_dev used as AC denominator.
-- Both the Python engine (derive_cat_atomic_input) and the SQL twin
-- (_derive_trend_trade_rules_impl in derive.py) read this key at derive time.
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('sd_median_window_days', '30',
     'Trailing calendar-day window for computing the rolling median SD (AC denominator). '
     'Both Python and SQL twin engines use this value.')
ON CONFLICT (setting_name) DO NOTHING;

-- 2026-06-20 TASK_64 Fix 5: BB-slope thresholds and reverse-symbol RR scales.
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('bb_slope_hi',          '3',   'BBRngStrkRule high threshold (±3): top/bottom slope >= this → score ±4'),
    ('bb_slope_lo',          '2',   'BBRngStrkRule low threshold (±2): top/bottom slope >= this → score ±3'),
    ('rr_reverse_scale',     '10',  'Reverse-symbol LRR/TRR multiplier (yield×10 → TOS display units)'),
    ('rr_reverse_mid_scale', '5',   'Reverse-symbol MRR multiplier ((buy+sell)×5 = midpoint in display units)')
ON CONFLICT (setting_name) DO NOTHING;

-- 2026-06-20 TASK_64 Fix 6: new volume output columns on drv_tw.
-- vlm_3m_pct  : GB value (((volume - avg_3m)/avg_3m)*100) — was computed but discarded.
-- vlm_desc    : human-readable label for the w_vlm_rule_desc code (GF in Excel, Parm!BS/BT).
-- vlm_action  : buy/accumulate/avoid tag per the Vlm_Action lookup (GG in Excel, Parm!BS/BU).
ALTER TABLE IF EXISTS drv_tw ADD COLUMN IF NOT EXISTS vlm_3m_pct  NUMERIC;
ALTER TABLE IF EXISTS drv_tw ADD COLUMN IF NOT EXISTS vlm_desc    TEXT;
ALTER TABLE IF EXISTS drv_tw ADD COLUMN IF NOT EXISTS vlm_action  TEXT;

-- 2026-06-20 TASK_66: calibrated bull-probability model.
-- ref_bull_model stores fitted logistic-regression coefficients (one active row).
-- Each row = one training run. Only the row with is_active=TRUE is used at
-- derive time. History rows (is_active=FALSE) are retained for audit.
CREATE TABLE IF NOT EXISTS ref_bull_model (
    model_id         SERIAL PRIMARY KEY,
    trained_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    is_active        BOOLEAN     NOT NULL DEFAULT FALSE,
    feature_names    JSONB       NOT NULL DEFAULT '[]',
    coefficients     JSONB       NOT NULL DEFAULT '{}',
    intercept        NUMERIC     NOT NULL DEFAULT 0,
    train_from_date  DATE,
    train_to_date    DATE,
    holdout_from_date DATE,
    holdout_to_date  DATE,
    holdout_auc      NUMERIC,
    holdout_n        INTEGER,
    calibration_table JSONB,
    notes            TEXT
);

-- Only one active model at a time (partial unique index).
CREATE UNIQUE INDEX IF NOT EXISTS uq_ref_bull_model_active
    ON ref_bull_model (is_active)
    WHERE is_active = TRUE;

-- bull_prob / bull_agreement columns on drv_actionable (Phase C output).
-- bull_prob: 0-1 logistic probability symbol is up 20 days from now.
-- bull_agreement: fraction of contributing signals pointing the same direction.
ALTER TABLE IF EXISTS drv_actionable
    ADD COLUMN IF NOT EXISTS bull_prob       NUMERIC;
ALTER TABLE IF EXISTS drv_actionable
    ADD COLUMN IF NOT EXISTS bull_agreement  NUMERIC;

-- 2026-06-20 TASK_67: revertible bull-gate threshold config.
-- ref_threshold_override holds per-rule-key the original (Excel-relic) value,
-- the latest data-fitted value, and which one is currently active.
-- original_value is written ONCE at seed time and never overwritten (convention #1).
-- active_source: 'original' (default) | 'calculated'
-- Reverting = set active_source='original' — no recompute, no data loss.
CREATE TABLE IF NOT EXISTS ref_threshold_override (
    rule_key         TEXT    PRIMARY KEY,
    description      TEXT,
    original_value   NUMERIC NOT NULL,
    calculated_value NUMERIC,
    active_source    TEXT    NOT NULL DEFAULT 'original'
                            CHECK (active_source IN ('original','calculated')),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ref_threshold_fit_history: every fitting run appended here.
-- holdout_metric: mean fwd_20d_pct on the holdout set at the calculated threshold.
-- n: number of hold-out observations used.
CREATE TABLE IF NOT EXISTS ref_threshold_fit_history (
    id             SERIAL PRIMARY KEY,
    rule_key       TEXT    NOT NULL
                           REFERENCES ref_threshold_override(rule_key)
                           ON DELETE CASCADE,
    fitted_value   NUMERIC NOT NULL,
    fit_date       DATE    NOT NULL DEFAULT CURRENT_DATE,
    train_start    DATE,
    train_end      DATE,
    holdout_metric NUMERIC,
    n              INTEGER,
    notes          TEXT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ix_thresh_fit_hist_key
    ON ref_threshold_fit_history(rule_key, fit_date DESC);

-- Seed original bull-gate thresholds (write-once; ON CONFLICT DO NOTHING).
-- Keys match the Python code in _bull_expr / _bb_bull_rule_expr / _perforbull_expr
-- in etl/derive_cat_atomic_input.py.
-- Batch 1: _bull_expr bullish arm + bearish arm
INSERT INTO ref_threshold_override (rule_key, description, original_value) VALUES
('bull.pos_hi.JN', 'BULL top: trade_rule >= this', 3),
('bull.pos_hi.JQ', 'BULL top: trend_rule >= this', 2),
('bull.pos_hi.JV', 'BULL top: trade_trend_sd_rule >= this', 2),
('bull.pos_hi.LZ', 'BULL top: bblowdays >= this', 3),
('bull.pos_lo.JN', 'BULL mid: trade_rule >= this', 2),
('bull.pos_lo.JQ', 'BULL mid: trend_rule >= this', 2),
('bull.pos_lo.JV', 'BULL mid: trade_trend_sd_rule >= this', 2),
('bull.pos_lo.LZ', 'BULL mid: bblowdays >= this', 2),
('bull.neg_hi.JN', 'BULL bear top: trade_rule <= this', -3),
('bull.neg_hi.JQ', 'BULL bear top: trend_rule <= this', -2),
('bull.neg_hi.JV', 'BULL bear top: trade_trend_sd <= this', -2),
('bull.neg_hi.LY', 'BULL bear top: bbhighdays >= this', 3)
ON CONFLICT (rule_key) DO NOTHING;

-- Batch 2: _bull_expr bearish mid + perforbull + bb_bull
INSERT INTO ref_threshold_override (rule_key, description, original_value) VALUES
('bull.neg_lo.JN', 'BULL bear mid: trade_rule <= this', -2),
('bull.neg_lo.JQ', 'BULL bear mid: trend_rule <= this', -2),
('bull.neg_lo.JV', 'BULL bear mid: trade_trend_sd <= this', -2),
('bull.neg_lo.LY', 'BULL bear mid: bbhighdays >= this', 2),
('perforbull.hi', 'PerfOrBull: LK or MQ >= this gives 3', 3),
('perforbull.lo', 'PerfOrBull: LK or MQ <= neg-this gives -3', 3),
('bb_bull.hi.LP', 'BB Bull: bbstreak_rule >= this gives 3', 3),
('bb_bull.hi.LS', 'BB Bull: bbstreak_days_rule >= this gives 3', 3),
('bb_bull.lo.LP', 'BB Bull: bbstreak_rule <= neg-this gives -3', 3),
('bb_bull.lo.LS', 'BB Bull: bbstreak_days_rule <= neg-this gives -3', 3)
ON CONFLICT (rule_key) DO NOTHING;

-- 2026-06-20 TASK_71: drv_position_action — inferred trades from transaction history.
-- Source: hist_cst (Schwab) + hist_ft (Fidelity) — real Buy/Sell events with quantities.
-- change_type: BUY | ADD | REDUCE | SELL_ALL
-- attribution: 'rule' (matched drv_actionable recommendation) | 'discretionary'
-- attributed_rule_ids: JSONB array of matched triggered_group_ids or source_actions keys
-- source: 'cst' (Schwab) | 'ft' (Fidelity)
-- Idempotent: DELETE WHERE as_of_date=D then INSERT.
CREATE TABLE IF NOT EXISTS drv_position_action (
    as_of_date          DATE    NOT NULL,
    tos_symbol          TEXT    NOT NULL,
    trade_date          DATE    NOT NULL,
    change_type         TEXT    NOT NULL
        CHECK (change_type IN ('BUY','ADD','REDUCE','SELL_ALL')),
    shares_delta        NUMERIC NOT NULL,
    dollar_delta        NUMERIC,
    inferred_action_code TEXT,
    attributed_rule_ids JSONB,
    attribution         TEXT    NOT NULL DEFAULT 'discretionary'
        CHECK (attribution IN ('rule','discretionary')),
    source              TEXT    NOT NULL DEFAULT 'unknown',
    computed_at         TIMESTAMP NOT NULL DEFAULT now(),
    PRIMARY KEY (as_of_date, tos_symbol, trade_date, source, change_type)
);
CREATE INDEX IF NOT EXISTS ix_drv_position_action_date
    ON drv_position_action(as_of_date);
CREATE INDEX IF NOT EXISTS ix_drv_position_action_sym
    ON drv_position_action(tos_symbol, as_of_date);
CREATE INDEX IF NOT EXISTS ix_drv_position_action_attr
    ON drv_position_action(attribution, as_of_date);

-- v_unified_track_record: positions-primary; manual user_action_log overrides.
-- For each (tos_symbol, as_of_date) prefer the manual row (if user_action='DONE')
-- else use the inferred drv_position_action row.
-- source_kind: 'manual' | 'inferred'
CREATE OR REPLACE VIEW v_unified_track_record AS
WITH manual AS (
    SELECT tos_symbol, as_of_date,
           id AS manual_id,
           consolidated_action,
           user_action,
           acted_at,
           NULL::TEXT             AS change_type,
           NULL::NUMERIC          AS shares_delta,
           NULL::NUMERIC          AS dollar_delta,
           NULL::TEXT             AS inferred_action_code,
           NULL::JSONB            AS attributed_rule_ids,
           'rule'::TEXT           AS attribution,
           'manual'::TEXT         AS source_kind
    FROM user_action_log
    WHERE user_action = 'DONE'
),
inferred AS (
    SELECT tos_symbol, as_of_date,
           NULL::BIGINT           AS manual_id,
           NULL::TEXT             AS consolidated_action,
           NULL::TEXT             AS user_action,
           computed_at            AS acted_at,
           change_type,
           shares_delta,
           dollar_delta,
           inferred_action_code,
           attributed_rule_ids,
           attribution,
           'inferred'::TEXT       AS source_kind
    FROM drv_position_action
    WHERE NOT EXISTS (
        SELECT 1 FROM user_action_log u2
        WHERE u2.tos_symbol = drv_position_action.tos_symbol
          AND u2.as_of_date = drv_position_action.as_of_date
          AND u2.user_action = 'DONE'
    )
)
SELECT * FROM manual
UNION ALL
SELECT * FROM inferred;

-- 2026-06-20 TASK_71 (supersedes earlier definition): unified personal track record.
-- Includes manual DONE entries (from user_action_log) AND inferred-from-positions.
-- source_kind='manual'|'inferred'; attribution='rule'|'discretionary'.
-- MUST be defined after drv_position_action and v_unified_track_record exist.
DROP VIEW IF EXISTS v_user_action_performance CASCADE;
CREATE OR REPLACE VIEW v_user_action_performance AS
WITH px AS (
    SELECT tos_symbol, as_of_date, last_price,
           LEAD(last_price, 5)  OVER w AS p5,
           LEAD(last_price, 20) OVER w AS p20
    FROM drv_ma
    WHERE last_price IS NOT NULL
    WINDOW w AS (PARTITION BY tos_symbol ORDER BY as_of_date)
),
fwd AS (
    SELECT tos_symbol, as_of_date,
           CASE WHEN last_price > 0 AND p5  IS NOT NULL
                THEN (p5  - last_price) / last_price * 100 END AS fwd5,
           CASE WHEN last_price > 0 AND p20 IS NOT NULL
                THEN (p20 - last_price) / last_price * 100 END AS fwd20
    FROM px
)
SELECT u.manual_id        AS id,
       u.acted_at,
       u.as_of_date,
       u.tos_symbol,
       u.user_action,
       COALESCE(u.consolidated_action,
                u.inferred_action_code) AS consolidated_action,
       u.change_type,
       u.shares_delta,
       u.attribution,
       u.source_kind,
       u.attributed_rule_ids,
       ROUND(f.fwd5::numeric, 2)       AS fwd_5d_pct,
       ROUND(f.fwd20::numeric, 2)      AS fwd_20d_pct
FROM v_unified_track_record u
LEFT JOIN fwd f
       ON f.tos_symbol = u.tos_symbol
      AND f.as_of_date = u.as_of_date;

-- 2026-06-20 TASK_69: agreement_class on drv_actionable.
-- Derived from bull_prob direction vs consolidated_action direction.
-- Buckets: agree_bull / agree_bear / split_tech_bull / split_tech_bear / neutral
ALTER TABLE IF EXISTS drv_actionable
    ADD COLUMN IF NOT EXISTS agreement_class TEXT;

-- v_agreement_scorecard: forward-return efficacy per agreement_class bucket.
-- Uses drv_rule_outcome as the forward-return source (same as v_rule_scorecard).
-- Joins drv_actionable to drv_rule_outcome on (tos_symbol, as_of_date).
-- avg_fwd_5d / avg_fwd_20d: raw mean (no direction adjustment).
-- win_rate: fraction with fwd_20d_pct > 0.
-- confidence: proven n>=50 AND avg>0; promising n>=20 AND avg>0; else unproven.
DROP VIEW IF EXISTS v_agreement_scorecard;
CREATE VIEW v_agreement_scorecard AS
WITH joined AS (
    SELECT a.agreement_class,
           o.fwd_5d_pct,
           o.fwd_20d_pct,
           (o.fwd_20d_pct > 0) AS win
    FROM drv_actionable a
    JOIN drv_rule_outcome o
      ON o.tos_symbol = a.tos_symbol
     AND o.as_of_date = a.as_of_date
    WHERE a.agreement_class IS NOT NULL
      AND o.fwd_20d_pct     IS NOT NULL
),
agg AS (
    SELECT agreement_class,
           COUNT(*)             AS n,
           AVG(fwd_5d_pct)      AS e5,
           AVG(fwd_20d_pct)     AS e20,
           STDDEV_SAMP(fwd_20d_pct) AS sd20,
           AVG(win::int)        AS wr
    FROM joined GROUP BY agreement_class
)
SELECT agreement_class, n,
    ROUND(e5::numeric,  3) AS avg_fwd_5d,
    ROUND(e20::numeric, 3) AS avg_fwd_20d,
    ROUND(wr::numeric,  3) AS win_rate,
    ROUND((e20-1.96*sd20/NULLIF(SQRT(n),0))::numeric,3) AS ci_low,
    ROUND((e20+1.96*sd20/NULLIF(SQRT(n),0))::numeric,3) AS ci_high,
    CASE WHEN n>=50 AND e20>0 THEN 'proven'
         WHEN n>=20 AND e20>0 THEN 'promising'
         ELSE 'unproven' END AS confidence
FROM agg ORDER BY avg_fwd_20d DESC NULLS LAST;

-- 2026-06-20 TASK_70: calibrated Final Call columns on drv_actionable.
-- Derived from bull_prob via probability bands (parallel path, evaluation-only).
-- final_action_cal: plain-English label  (e.g. "SELL ALL", "BUY MORE")
-- final_code_cal:   BuySell code         (e.g. "SA", "BM")
-- final_side_cal:   'buy' | 'sell' | 'neutral'
-- fc_strength_cal:  numeric on same _FC_SCALE as fc_strength (-3..+2)
-- All NULL when no active bull model. Do NOT alter existing final_* columns.
ALTER TABLE IF EXISTS drv_actionable
    ADD COLUMN IF NOT EXISTS final_action_cal  TEXT;
ALTER TABLE IF EXISTS drv_actionable
    ADD COLUMN IF NOT EXISTS final_code_cal    TEXT;
ALTER TABLE IF EXISTS drv_actionable
    ADD COLUMN IF NOT EXISTS final_side_cal    TEXT;
ALTER TABLE IF EXISTS drv_actionable
    ADD COLUMN IF NOT EXISTS fc_strength_cal   NUMERIC;

-- 2026-06-21: drop unused m_outlook/m_score/q_outlook/q_score from ref_quad_outlook.
-- These columns were populated from HQuad cols 9-12 but never queried.
-- New quad-outlook logic reads quad1..4 + ref_quad_periods instead.
ALTER TABLE IF EXISTS ref_quad_outlook DROP COLUMN IF EXISTS m_outlook;
ALTER TABLE IF EXISTS ref_quad_outlook DROP COLUMN IF EXISTS m_score;
ALTER TABLE IF EXISTS ref_quad_outlook DROP COLUMN IF EXISTS q_outlook;
ALTER TABLE IF EXISTS ref_quad_outlook DROP COLUMN IF EXISTS q_score;

-- 2026-06-21: MacroNet tunable parameters in ref_settings (TASK_74).
-- N_m/N_q: proximity ramp window (days); wm_max/wq_max: max next-period weight;
-- a/b: quarter vs month blend; thr_*: MacroNet → vocabulary thresholds.
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('macro_N_m',    '5',    'MacroNet: monthly proximity ramp window (days)')
ON CONFLICT (setting_name) DO NOTHING;
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('macro_N_q',    '15',   'MacroNet: quarterly proximity ramp window (days)')
ON CONFLICT (setting_name) DO NOTHING;
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('macro_wm_max', '0.75', 'MacroNet: max weight for next-month quad near boundary')
ON CONFLICT (setting_name) DO NOTHING;
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('macro_wq_max', '0.50', 'MacroNet: max weight for next-quarter quad near boundary')
ON CONFLICT (setting_name) DO NOTHING;
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('macro_a',      '0.65', 'MacroNet: quarter blend weight (a in a*Q + b*M)')
ON CONFLICT (setting_name) DO NOTHING;
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('macro_b',      '0.35', 'MacroNet: month blend weight (b in a*Q + b*M)')
ON CONFLICT (setting_name) DO NOTHING;
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('macro_thr_bm', '1.5',  'MacroNet threshold: >= this → BM (buy more)')
ON CONFLICT (setting_name) DO NOTHING;
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('macro_thr_bs', '0.5',  'MacroNet threshold: >= this → BS (buy some)')
ON CONFLICT (setting_name) DO NOTHING;
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('macro_thr_stm','-0.5', 'MacroNet threshold: <= this → STM (trim)')
ON CONFLICT (setting_name) DO NOTHING;
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('macro_thr_sa', '-1.5', 'MacroNet threshold: <= this → SA (sell all)')
ON CONFLICT (setting_name) DO NOTHING;

-- 2026-06-21: Phase 1 schema — monthly quad distribution columns (TASK_74).
-- Monthly rows: quad1_pct..quad4_pct sum to ~100; quarterly rows keep NULL.
ALTER TABLE ref_quad_periods
  ADD COLUMN IF NOT EXISTS quad1_pct NUMERIC,
  ADD COLUMN IF NOT EXISTS quad2_pct NUMERIC,
  ADD COLUMN IF NOT EXISTS quad3_pct NUMERIC,
  ADD COLUMN IF NOT EXISTS quad4_pct NUMERIC;

-- 2026-06-21: Phase 1 tunable params — ramp/lead + horizon weights (TASK_74).
-- These replace the earlier macro_N_m/N_q/wm_max/wq_max naming.
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('quad_month_ramp_begin_days', '12',
   'MacroNet: days before month-end the next-month weight starts ramping')
ON CONFLICT (setting_name) DO NOTHING;
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('quad_month_lead_days', '5',
   'MacroNet: days before month-end next-month weight hits 100%')
ON CONFLICT (setting_name) DO NOTHING;
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('quad_horizon_weight_qtr', '0.65',
   'MacroNet: Quarter weight a in MacroNet = a*Qtr + b*M')
ON CONFLICT (setting_name) DO NOTHING;
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('quad_horizon_weight_mo', '0.35',
   'MacroNet: Month weight b in MacroNet = a*Qtr + b*M')
ON CONFLICT (setting_name) DO NOTHING;

-- 2026-06-21 TASK_78: ref_macro_area — area→member map for Macro read card.
-- area_key: stable area identifier (usd, us_equities, volatility, rates, credit,
--           commodities, crypto, global_equities)
-- member_symbol: tos_symbol of the member (matches drv_rr.tos_symbol)
-- role: 'dual'=has technicals; 'rr_only'=RR+outlook only; 'gauge'=vol zone;
--       'curve'=yield/curve — skip rr_pos (yield×10 scale mismatch)
-- PK (area_key, member_symbol)
CREATE TABLE IF NOT EXISTS ref_macro_area (
    area_key       TEXT    NOT NULL,
    label          TEXT    NOT NULL,
    member_symbol  TEXT    NOT NULL,
    role           TEXT    NOT NULL DEFAULT 'dual'
        CHECK (role IN ('dual','rr_only','gauge','curve')),
    sort_order     INT     NOT NULL DEFAULT 0,
    enabled        BOOL    NOT NULL DEFAULT TRUE,
    PRIMARY KEY (area_key, member_symbol)
);
-- 2026-10-16: pinned members stay at the top of their rail panel in the default (bullish-first) order, in sort_order.
ALTER TABLE ref_macro_area ADD COLUMN IF NOT EXISTS pinned BOOL NOT NULL DEFAULT FALSE;

-- 2026-10-16: AI Bubble Macro Rail panel -- supply-chain layers and the symbols in each (api/routers/macro_areas.py, area_key ai_bubble).
CREATE TABLE IF NOT EXISTS ref_ai_layer (
    layer_no     INT  NOT NULL,
    layer_name   TEXT NOT NULL,
    symbol       TEXT NOT NULL,   -- tos_symbol (or a plain name when we have no ticker, e.g. SK Hynix)
    display_name TEXT,            -- shown on the chip when different from the symbol (e.g. SoftBank for SFTBY)
    sort_order   INT  NOT NULL DEFAULT 0,
    enabled      BOOL NOT NULL DEFAULT TRUE,
    PRIMARY KEY (layer_no, symbol)
);

-- 2026-09-01: cross-asset rules -- multi-symbol RR-position conditions the
-- ordinary atomic-rule engine can't express (atomic rules only evaluate a
-- row's OWN fields, see docs/rules_logic.md). E.g. user rule: "Bonds and US
-- dollar at TRR and Gold is at LRR, then buy gold" -- needs 3 OTHER symbols'
-- RR reads to fire a signal on a 4th. A rule fires when EVERY one of its
-- legs passes; a leg passes when its symbol's RR position (api._helpers.
-- rr_pos(), same [0,1] formula/scale ref_macro_area's own HOT/COLD read
-- uses -- see macro_area_hot_pct/macro_area_cold_pct in ref_settings above)
-- satisfies comparison+rr_threshold_pct. Editable via /ref like any other
-- tunable ref table -- designed to hold more rules than just this one.
-- Evaluated daily by etl/derive_cross_asset_rules.py -> drv_cross_asset_
-- signal; a fired rule injects a synthetic candidate for target_symbol the
-- same way a fired rule GROUP already does (derive_actionable.py).
CREATE TABLE IF NOT EXISTS ref_cross_asset_rule (
    rule_code      TEXT    PRIMARY KEY,
    description    TEXT    NOT NULL,
    target_symbol  TEXT    NOT NULL,
    target_action  TEXT    NOT NULL DEFAULT 'ADD',
    is_active      BOOL    NOT NULL DEFAULT TRUE,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- leg_group (2026-09-01, user request -- "may be use 10y more weighted?"):
-- NULL = standalone leg, its own independent AND condition (e.g. $DXY,
-- /GC). Legs sharing the SAME (rule_code, leg_group) instead BLEND: their
-- rr_pos values combine via a `weight`-weighted average into one reading,
-- which is then compared against comparison/rr_threshold_pct -- legs in a
-- group must carry the SAME comparison/rr_threshold_pct (the group's one
-- shared condition; kept per-row for schema uniformity, not because each
-- leg has its own). Every group (blended or standalone) must pass for the
-- rule to fire -- AND across groups, weighted-average WITHIN a group.
CREATE TABLE IF NOT EXISTS ref_cross_asset_rule_leg (
    id                SERIAL  PRIMARY KEY,
    rule_code         TEXT    NOT NULL REFERENCES ref_cross_asset_rule(rule_code) ON DELETE CASCADE,
    leg_symbol        TEXT    NOT NULL,
    comparison        TEXT    NOT NULL CHECK (comparison IN ('>=','<=')),
    rr_threshold_pct  NUMERIC NOT NULL,
    weight            NUMERIC NOT NULL DEFAULT 1,
    leg_group         TEXT,
    sort_order        INT     NOT NULL DEFAULT 0,
    UNIQUE (rule_code, leg_symbol)
);
ALTER TABLE ref_cross_asset_rule_leg ADD COLUMN IF NOT EXISTS weight NUMERIC NOT NULL DEFAULT 1;
ALTER TABLE ref_cross_asset_rule_leg ADD COLUMN IF NOT EXISTS leg_group TEXT;

-- 2026-09-24, user-directed: "if both bonds and dollar is bullish, it
-- shouldn't recommend buy" -- an OUTLOOK-based veto qualifier, layered on
-- top of the existing RR-position legs above (a different dimension: the
-- app's everyday BULLISH/BEARISH/NEUTRAL outlook tag, not the LRR/TRR risk-
-- range position this table already checks). check_type='outlook' legs
-- compare drv_rr.outlook against outlook_value instead of an RR-position
-- threshold -- comparison/rr_threshold_pct are meaningless for that check
-- type, hence NOT NULL dropped on both (still required/used for the
-- original 'rr_position' check_type). is_veto=TRUE flips a check's effect:
-- instead of being required for the rule to fire, ALL of a rule's veto
-- checks passing BLOCKS it from firing even when every normal check has
-- passed (etl/derive_cross_asset_rules.py: fired = normal_checks_all_pass
-- AND NOT veto_checks_all_pass). Blended veto legs (same leg_group) use a
-- categorical AND across members (every member's outlook must match), not
-- the normal-check weighted-average blend -- a weighted average makes no
-- sense for a BULLISH/BEARISH/NEUTRAL tag.
ALTER TABLE ref_cross_asset_rule_leg ALTER COLUMN comparison DROP NOT NULL;
ALTER TABLE ref_cross_asset_rule_leg ALTER COLUMN rr_threshold_pct DROP NOT NULL;
ALTER TABLE ref_cross_asset_rule_leg ADD COLUMN IF NOT EXISTS check_type TEXT NOT NULL DEFAULT 'rr_position'
    CHECK (check_type IN ('rr_position','outlook'));
ALTER TABLE ref_cross_asset_rule_leg ADD COLUMN IF NOT EXISTS outlook_value TEXT;
ALTER TABLE ref_cross_asset_rule_leg ADD COLUMN IF NOT EXISTS is_veto BOOLEAN NOT NULL DEFAULT FALSE;
-- UNIQUE(rule_code, leg_symbol) alone can't hold two rows for the same
-- symbol (e.g. TNX:CGI's existing RR-position leg + a NEW outlook-veto leg
-- on that same symbol) -- widened to include check_type. 2026-09-24 fix:
-- the first version of this migration dropped the OLD constraint name but
-- added a DIFFERENTLY-named new one without an IF NOT EXISTS guard -- fine
-- on a fresh apply, but a second init_db run then tried to re-add the new
-- constraint (already there from the first run) and errored. Postgres has
-- no ADD CONSTRAINT IF NOT EXISTS, so both names are dropped first, every
-- run, making the whole thing idempotent regardless of which one exists.
ALTER TABLE ref_cross_asset_rule_leg DROP CONSTRAINT IF EXISTS ref_cross_asset_rule_leg_rule_code_leg_symbol_key;
ALTER TABLE ref_cross_asset_rule_leg DROP CONSTRAINT IF EXISTS ref_cross_asset_rule_leg_rule_code_leg_symbol_check_type_key;
ALTER TABLE ref_cross_asset_rule_leg ADD CONSTRAINT ref_cross_asset_rule_leg_rule_code_leg_symbol_check_type_key
    UNIQUE (rule_code, leg_symbol, check_type);

-- drv_cross_asset_signal -- derived, idempotent (DELETE WHERE as_of_date=D
-- then INSERT). One row per active rule per date. detail JSONB: per-leg
-- {symbol, comparison, threshold_pct, rr_pct, passed} for the dashboard
-- panel's tooltip / "how close" read.
CREATE TABLE IF NOT EXISTS drv_cross_asset_signal (
    as_of_date     DATE    NOT NULL,
    rule_code      TEXT    NOT NULL,
    fired          BOOL    NOT NULL,
    target_symbol  TEXT    NOT NULL,
    target_action  TEXT    NOT NULL,
    description    TEXT,
    detail         JSONB,
    PRIMARY KEY (as_of_date, rule_code)
);
-- veto_active (2026-09-24): TRUE when the rule's normal (RR-position) legs
-- all passed but an outlook-based veto check blocked it from firing --
-- lets the dashboard panel show "blocked" distinctly from a plain
-- not-yet-fired "watching" state. FALSE for a rule with no veto legs.
ALTER TABLE drv_cross_asset_signal ADD COLUMN IF NOT EXISTS veto_active BOOL NOT NULL DEFAULT FALSE;

-- Seed: the rule above. 2026-09-01 correction -- the "Bonds" leg was
-- originally TLT+IEF (bond PRICE ETFs), but the user's actual rule concept
-- (confirmed against their Hedgeye RR email -- UST30Y/UST10Y/UST2Y yield
-- levels, matching TYX:CGI/TNX:CGI/DGS2:FRED in hist_rr exactly) is
-- Treasury YIELD risk range, not bond price. "Yield at TRR" is a mean-
-- reversion setup (yields expected to roll over) -- coherent with USD at
-- TRR also rolling over and Gold at LRR bouncing, all pointing the same
-- bullish-gold direction; no comparison inversion needed, just the right
-- symbols. 10Y+30Y (TNX:CGI/TYX:CGI) used, not 2Y (DGS2:FRED) -- 2Y is
-- dominated by near-term Fed rate-path expectations, a different driver
-- than the long-duration/real-yield story that ties to Gold. Blended
-- 70/30 (10Y/30Y) per user request ("may be use 10y more weighted?") so a
-- strong 10Y can carry a slightly-lagging 30Y over the ≥85% line, instead
-- of requiring both independently -- see leg_group on the table above.
-- $DXY = the dedicated USD rr_only member; /GC = the dedicated Gold
-- rr_only member (condition leg -- cleanest single-instrument RR read);
-- GLD = the actual tradable ETF this app already treats as canonical Gold
-- elsewhere (asset-class benchmark, Quad Rotation panel) -- the buy target.
-- 2026-09-24 -- description's veto clause kept BEFORE the trailing
-- "-- buy Gold" (not appended after it): web/cross_asset_panel.js's
-- _setupTitle() strips a trailing "-- buy X" to build the card's title
-- (see that function's own comment) and only matches when it's the very
-- last thing in the string.
INSERT INTO ref_cross_asset_rule (rule_code, description, target_symbol, target_action) VALUES
    ('BONDS_USD_TRR_GOLD_LRR',
     'Bonds (10Y+30Y Treasury yield, 70/30 blend) and US Dollar ($DXY) at TRR while Gold (/GC) is at LRR '
     '(blocked if 10Y+30Y yields and $DXY are all still BULLISH-outlook) -- buy Gold',
     'GLD', 'ADD')
ON CONFLICT (rule_code) DO UPDATE SET description = EXCLUDED.description;

-- Clean up the superseded TLT/IEF legs (correctness fix, not user-tuned
-- data -- safe to force, unlike a normal ON CONFLICT DO NOTHING seed).
DELETE FROM ref_cross_asset_rule_leg
 WHERE rule_code = 'BONDS_USD_TRR_GOLD_LRR' AND leg_symbol IN ('TLT', 'IEF');

INSERT INTO ref_cross_asset_rule_leg
    (rule_code, leg_symbol, comparison, rr_threshold_pct, weight, leg_group, sort_order, check_type) VALUES
    ('BONDS_USD_TRR_GOLD_LRR', 'TNX:CGI', '>=', 85, 0.7, 'bonds_yield', 1, 'rr_position'),
    ('BONDS_USD_TRR_GOLD_LRR', 'TYX:CGI', '>=', 85, 0.3, 'bonds_yield', 2, 'rr_position'),
    ('BONDS_USD_TRR_GOLD_LRR', '$DXY',    '>=', 85, 1,   NULL,          3, 'rr_position'),
    ('BONDS_USD_TRR_GOLD_LRR', '/GC',     '<=', 15, 1,   NULL,          4, 'rr_position')
ON CONFLICT (rule_code, leg_symbol, check_type) DO UPDATE SET
    comparison = EXCLUDED.comparison, rr_threshold_pct = EXCLUDED.rr_threshold_pct,
    weight = EXCLUDED.weight, leg_group = EXCLUDED.leg_group, sort_order = EXCLUDED.sort_order;

-- 2026-09-24, user-directed: "if both bonds and dollar is bullish, it
-- shouldn't recommend buy" -- outlook veto legs on the SAME rule (see
-- check_type/outlook_value/is_veto's own comment above this table).
-- "Bonds bullish" = BOTH TNX:CGI (10Y) AND TYX:CGI (30Y) outlook=BULLISH
-- (leg_group='bonds_bullish_veto', categorical AND, not the RR legs'
-- weighted blend); "Dollar bullish" = $DXY outlook=BULLISH, standalone.
-- ALL veto checks (this group + $DXY) must pass together to block the
-- rule -- matches "both bonds AND dollar" in the user's own wording.
INSERT INTO ref_cross_asset_rule_leg
    (rule_code, leg_symbol, weight, leg_group, sort_order, check_type, outlook_value, is_veto) VALUES
    ('BONDS_USD_TRR_GOLD_LRR', 'TNX:CGI', 1, 'bonds_bullish_veto', 5, 'outlook', 'BULLISH', TRUE),
    ('BONDS_USD_TRR_GOLD_LRR', 'TYX:CGI', 1, 'bonds_bullish_veto', 6, 'outlook', 'BULLISH', TRUE),
    ('BONDS_USD_TRR_GOLD_LRR', '$DXY',    1, NULL,                 7, 'outlook', 'BULLISH', TRUE)
ON CONFLICT (rule_code, leg_symbol, check_type) DO UPDATE SET
    weight = EXCLUDED.weight, leg_group = EXCLUDED.leg_group, sort_order = EXCLUDED.sort_order,
    outlook_value = EXCLUDED.outlook_value, is_veto = EXCLUDED.is_veto;

-- 2026-06-21 TASK_78: macro-area thresholds in ref_settings.
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('macro_area_hot_pct',  '0.85',
   'Macro read: rr_pos >= this is HOT (trim signal)')
ON CONFLICT (setting_name) DO NOTHING;
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('macro_area_cold_pct', '0.15',
   'Macro read: rr_pos <= this is COLD (add signal)')
ON CONFLICT (setting_name) DO NOTHING;
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('macro_area_conv_min', '0.33',
   'Macro read: minimum conviction to show Long/Short (vs Neutral)')
ON CONFLICT (setting_name) DO NOTHING;

-- 2026-06-21 TASK_79: ref_corr_asset — USD correlation asset catalog.
-- source_spec JSONB: ordered priority list e.g. ["tos:$DXY","stooq:^dxy"]
-- is_usd_base: TRUE for the USD ($DXY) row; all others correlated against it.
CREATE TABLE IF NOT EXISTS ref_corr_asset (
    asset_key    TEXT    PRIMARY KEY,
    label        TEXT    NOT NULL,
    source_spec  JSONB   NOT NULL DEFAULT '[]',
    is_usd_base  BOOL    NOT NULL DEFAULT FALSE,
    sort_order   INT     NOT NULL DEFAULT 0,
    enabled      BOOL    NOT NULL DEFAULT TRUE
);

-- 2026-06-21 TASK_79: hist_quote_daily — Stooq keyless daily-close backfill.
-- Append-only; ON CONFLICT DO NOTHING (convention 1).
-- PK (source, symbol, obs_date): source='stooq'|'tos'; symbol is raw Stooq
-- symbol or tos_symbol as appropriate.
CREATE TABLE IF NOT EXISTS hist_quote_daily (
    source      TEXT    NOT NULL,
    symbol      TEXT    NOT NULL,
    obs_date    DATE    NOT NULL,
    close       NUMERIC,
    loaded_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (source, symbol, obs_date)
);
CREATE INDEX IF NOT EXISTS ix_hist_quote_daily_sym
    ON hist_quote_daily(symbol, obs_date);

-- 2026-06-21 TASK_79: drv_usd_correlation — rolling Pearson r (5 windows)
-- + 52-wk rolling-30D stats block. Idempotent: DELETE+INSERT on as_of_date.
-- tos_symbol: same as asset_key (or $DXY for the base). Use tos_symbol
-- convention (rule 15) — this is the symbol that appears in our TOS data.
CREATE TABLE IF NOT EXISTS drv_usd_correlation (
    as_of_date      DATE    NOT NULL,
    asset_key       TEXT    NOT NULL,
    tos_symbol      TEXT,
    w15             NUMERIC,
    w30             NUMERIC,
    w90             NUMERIC,
    w120            NUMERIC,
    w180            NUMERIC,
    n15             INT,
    n30             INT,
    n90             INT,
    n120            INT,
    n180            INT,
    roll30_high     NUMERIC,
    roll30_low      NUMERIC,
    roll30_pct_pos  NUMERIC,
    roll30_pct_neg  NUMERIC,
    derived_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (as_of_date, asset_key)
);
CREATE INDEX IF NOT EXISTS ix_drv_usd_corr_date
    ON drv_usd_correlation(as_of_date DESC);

-- 2026-06-21 TASK_79: correlation color thresholds in ref_settings.
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('corr_green_min',    '0.50',
   'USD correlation: r >= this renders green (positive corr)')
ON CONFLICT (setting_name) DO NOTHING;
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('corr_red_strong',   '-0.70',
   'USD correlation: r <= this renders strong-red (strong neg corr)')
ON CONFLICT (setting_name) DO NOTHING;
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('corr_red_mod',      '-0.50',
   'USD correlation: -0.70 < r <= this renders moderate-red')
ON CONFLICT (setting_name) DO NOTHING;

-- 2026-06-23: ref_quad_periods v2 — standard calendar PK (year, period_num).
-- For existing DBs: run db/migrate_quad_periods_v2.py to migrate and drop start/end cols.
ALTER TABLE ref_quad_periods ADD COLUMN IF NOT EXISTS year INT;
ALTER TABLE ref_quad_periods ADD COLUMN IF NOT EXISTS period_num INT;
ALTER TABLE ref_quad_periods ADD COLUMN IF NOT EXISTS quad1_pct NUMERIC;
ALTER TABLE ref_quad_periods ADD COLUMN IF NOT EXISTS quad2_pct NUMERIC;
ALTER TABLE ref_quad_periods ADD COLUMN IF NOT EXISTS quad3_pct NUMERIC;
ALTER TABLE ref_quad_periods ADD COLUMN IF NOT EXISTS quad4_pct NUMERIC;

-- 2026-06-23: per-month MacroNet scores for all available periods.
ALTER TABLE drv_macro_score ADD COLUMN IF NOT EXISTS monthly_scores_json JSONB;

-- 2026-06-23: Quarterly MacroNet ramp params (separate from monthly).
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('quad_qtr_ramp_begin_days', '20',
   'MacroNet: bdays before quarter-end next-quarter weight starts ramping')
ON CONFLICT (setting_name) DO NOTHING;
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('quad_qtr_lead_days', '10',
   'MacroNet: bdays before quarter-end next-quarter weight hits 100%')
ON CONFLICT (setting_name) DO NOTHING;

-- =====================================================
-- 2026-06-26 TASK_93: Hedgeye email pipeline
-- (folded from db/hedgeye_schema.sql)
-- Design: docs/hedgeye_feeds_design.md
-- =====================================================

-- Idempotency ledger: one row per email ever seen (keeps message_id for re-fetch)
CREATE TABLE IF NOT EXISTS meta_hedgeye_msg (
    message_id    TEXT PRIMARY KEY,
    email_type    TEXT,
    sender        TEXT,
    subject       TEXT,
    status        TEXT,
    detail        JSONB,
    processed_at  TIMESTAMPTZ DEFAULT now(),
    received_at   TIMESTAMPTZ
);

-- Real-Time Alerts (action feed). PK = message_id (one alert per email).
CREATE TABLE IF NOT EXISTS hist_rta (
    message_id     TEXT PRIMARY KEY,
    alert_ts       TIMESTAMPTZ,
    snapshot_date  DATE,
    is_correction  BOOLEAN DEFAULT FALSE,
    superseded     BOOLEAN DEFAULT FALSE,
    analyst        TEXT,
    signal_kind    TEXT,
    action         TEXT,
    side           TEXT,
    symbol         TEXT,
    tos_symbol     TEXT,
    price          NUMERIC,
    dur_trade      BOOLEAN,
    dur_trend      BOOLEAN,
    dur_tail       BOOLEAN,
    coaching_notes TEXT,
    raw_subject    TEXT
);
CREATE INDEX IF NOT EXISTS ix_hist_rta_sym ON hist_rta (tos_symbol, alert_ts DESC);

-- The Call top-5 most actionable ideas per daily email.
CREATE TABLE IF NOT EXISTS hist_call_top5 (
    snapshot_date     DATE,
    message_id        TEXT,
    rank              INT,
    symbol            TEXT,
    tos_symbol        TEXT,
    side              TEXT,
    rationale_snippet TEXT,
    PRIMARY KEY (snapshot_date, tos_symbol)
);

-- 2026-12-09: which Hedgeye analyst / sector section of The Call each stock sits under (the SECTOR SUMMARY headers
-- "Retail: Brian McGough - 00:23:09"). own_stock = the paragraph is about that stock; FALSE = only mentioned in passing.
CREATE TABLE IF NOT EXISTS hist_call_coverage (
    snapshot_date  DATE,
    message_id     TEXT,
    symbol         TEXT,
    tos_symbol     TEXT,
    hedgeye_sector TEXT,
    analyst        TEXT,
    own_stock      BOOLEAN,
    PRIMARY KEY (snapshot_date, tos_symbol)
);

-- Daily Macro Show Bullish/Bearish ticker list.
CREATE TABLE IF NOT EXISTS hist_hedgeye_stance (
    snapshot_date  DATE,
    message_id     TEXT,
    stance         TEXT,
    symbol         TEXT,
    tos_symbol     TEXT,
    label          TEXT,
    PRIMARY KEY (snapshot_date, label)
);

-- Signal Strength delta events.
CREATE TABLE IF NOT EXISTS hist_sss_change (
    snapshot_date  DATE,
    message_id     TEXT,
    action         TEXT,
    symbol         TEXT,
    tos_symbol     TEXT,
    PRIMARY KEY (snapshot_date, action, tos_symbol)
);

-- Notes repository (deterministic snippet only, not the email body).
CREATE TABLE IF NOT EXISTS note_repo (
    note_id      BIGSERIAL PRIMARY KEY,
    message_id   TEXT NOT NULL,
    note_date    DATE,
    source_type  TEXT,
    gmail_link   TEXT,
    analyst      TEXT,
    tickers      TEXT[]  DEFAULT '{}',
    theme_tags   TEXT[]  DEFAULT '{}',
    quad         INT,
    signal_kind  TEXT,
    note_text    TEXT,
    subject      TEXT,
    status       TEXT DEFAULT 'new'
);
CREATE INDEX IF NOT EXISTS ix_note_repo_tickers ON note_repo USING GIN (tickers);
CREATE INDEX IF NOT EXISTS ix_note_repo_date ON note_repo (note_date DESC);
-- note_text can run long (full commentary paragraphs); a plain btree UNIQUE on
-- (message_id, source_type, note_text) overflows Postgres's 2704-byte index row
-- cap. Dedup on an md5 hash of the text instead (fixed-width, same semantics).
ALTER TABLE note_repo DROP CONSTRAINT IF EXISTS note_repo_message_id_source_type_note_text_key;
CREATE UNIQUE INDEX IF NOT EXISTS ux_note_repo_dedup ON note_repo (message_id, source_type, md5(note_text));

-- Optional cached LLM enrichment output (display-only, non-authoritative).
CREATE TABLE IF NOT EXISTS llm_analysis (
    message_id      TEXT,
    model           TEXT,
    prompt_version  TEXT,
    schema_version  TEXT,
    json_output     JSONB,
    created_at      TIMESTAMPTZ DEFAULT now(),
    PRIMARY KEY (message_id, model, prompt_version)
);

-- Archived chart images.
CREATE TABLE IF NOT EXISTS hist_media (
    message_id   TEXT,
    seq          INT,
    local_path   TEXT,
    source_url   TEXT,
    captured_at  TIMESTAMPTZ DEFAULT now(),
    PRIMARY KEY (message_id, seq)
);

-- Interactive rule-building workspace.
CREATE TABLE IF NOT EXISTS rule_candidate (
    candidate_id      BIGSERIAL PRIMARY KEY,
    title             TEXT,
    hypothesis        TEXT,
    linked_note_ids   BIGINT[] DEFAULT '{}',
    proposed_rule_def JSONB,
    status            TEXT DEFAULT 'draft',
    promoted_rule_id  TEXT,
    created_at        TIMESTAMPTZ DEFAULT now(),
    updated_at        TIMESTAMPTZ DEFAULT now()
);

-- Classifier registry (table-driven router).
CREATE TABLE IF NOT EXISTS ref_hedgeye_email_type (
    email_type   TEXT PRIMARY KEY,
    destination  TEXT,
    cadence      TEXT,
    subject_re   TEXT,
    asset_name   TEXT,
    parser       TEXT,
    enabled      BOOLEAN DEFAULT TRUE
);

-- Derived: day-over-day Risk Range TREND flips.
CREATE OR REPLACE VIEW drv_rr_trend_change AS
SELECT snapshot_date AS as_of_date, tos_symbol,
       prev_outlook AS from_trend, outlook AS to_trend
FROM (
    SELECT snapshot_date, tos_symbol, outlook,
           LAG(outlook) OVER (PARTITION BY tos_symbol ORDER BY snapshot_date) AS prev_outlook
    FROM hist_rr
) t
WHERE prev_outlook IS NOT NULL AND prev_outlook <> outlook;

-- Column extensions on existing tables for Hedgeye email feed data:
-- hist_iichg / hist_etfchg: add action (add|remove), side (long|short), message_id
ALTER TABLE hist_iichg ADD COLUMN IF NOT EXISTS action     TEXT;
ALTER TABLE hist_iichg ADD COLUMN IF NOT EXISTS side       TEXT;
ALTER TABLE hist_iichg ADD COLUMN IF NOT EXISTS message_id TEXT;

ALTER TABLE hist_etfchg ADD COLUMN IF NOT EXISTS action     TEXT;
ALTER TABLE hist_etfchg ADD COLUMN IF NOT EXISTS side       TEXT;
ALTER TABLE hist_etfchg ADD COLUMN IF NOT EXISTS message_id TEXT;

-- hist_call / hist_ps: add message_id for source tracing
ALTER TABLE hist_call ADD COLUMN IF NOT EXISTS message_id TEXT;
ALTER TABLE hist_ps   ADD COLUMN IF NOT EXISTS message_id TEXT;

-- meta_hedgeye_msg: add received_at (email Date header, when Hedgeye sent it)
ALTER TABLE meta_hedgeye_msg ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ;

-- =====================================================
-- v_ingest_log — unified chronological ingest ledger
-- Unions meta_file_processed (file loads, incl. email-
-- rendered tab-backed feeds) with meta_hedgeye_msg
-- (every email ever processed). channel + source_kind
-- distinguish origin:
--   channel='file_load', source_kind='file'  → real file
--   channel='file_load', source_kind='email' → tab-backed email file
--   channel='email',     source_kind='email' → email receipt
-- A tab-backed feed appears TWICE (both channels) by design.
-- For "what landed in tables" filter channel='file_load'.
-- For "what emails arrived"  filter channel='email'.
-- =====================================================
CREATE OR REPLACE VIEW v_ingest_log AS
SELECT
    'file_load'                    AS channel,
    COALESCE(source_kind, 'file')  AS source_kind,
    file_path                      AS source_ref,
    file_type                      AS feed,
    target_tab,
    file_date                      AS data_date,
    'loaded'                       AS status,
    processed_at
FROM meta_file_processed
UNION ALL
SELECT
    'email'                        AS channel,
    'email'                        AS source_kind,
    message_id                     AS source_ref,
    email_type                     AS feed,
    NULL                           AS target_tab,
    NULL::date                     AS data_date,
    status,
    processed_at
FROM meta_hedgeye_msg;

-- =====================================================
-- Feed catalog (TASK_97) — one feed identity, two recognizers.
-- Additive: each feed gets a canonical feed_code on BOTH registries;
-- v_feed_catalog joins them so each logical feed shows its filename
-- recognizer (ref_load_files) AND its subject recognizer
-- (ref_hedgeye_email_type) on one row. Descriptive only — nothing in
-- the ingest hot path reads feed_code yet. Seed values:
-- db/seeds_feed_code.sql (idempotent UPDATEs).
-- =====================================================
ALTER TABLE ref_load_files         ADD COLUMN IF NOT EXISTS feed_code TEXT;
ALTER TABLE ref_hedgeye_email_type ADD COLUMN IF NOT EXISTS feed_code TEXT;

CREATE OR REPLACE VIEW v_feed_catalog AS
SELECT
    COALESCE(lf.feed_code, et.feed_code)                     AS feed_code,
    lf.file_type,
    lf.source_dir,
    lf.target_tab,
    lf.week_day,
    lf.file_time,
    et.email_type,
    et.subject_re,
    et.cadence,
    et.destination,
    et.parser,
    COALESCE(lf.enabled, TRUE) AND COALESCE(et.enabled, TRUE) AS enabled
FROM ref_load_files lf
FULL OUTER JOIN ref_hedgeye_email_type et ON lf.feed_code = et.feed_code;

-- hist_msr — Market Situation Report: intraday gamma metrics (one row per day)
CREATE TABLE IF NOT EXISTS hist_msr (
    snapshot_date   DATE         NOT NULL PRIMARY KEY,
    gamma_throttle  NUMERIC(10,4),
    rvol_10day      NUMERIC(10,4),
    message_id      TEXT
);
-- 2026-10-20: the 4 top-box lights of the MSR image (etl/hedgeye/msr_lights.py), e.g. 'Negative' / 'Bearish' / 'Long' / 'Risk On'.
ALTER TABLE IF EXISTS hist_msr ADD COLUMN IF NOT EXISTS gamma_light TEXT;
ALTER TABLE IF EXISTS hist_msr ADD COLUMN IF NOT EXISTS flow_light  TEXT;
ALTER TABLE IF EXISTS hist_msr ADD COLUMN IF NOT EXISTS pv_light    TEXT;
ALTER TABLE IF EXISTS hist_msr ADD COLUMN IF NOT EXISTS alloc_light TEXT;
-- 2026-10-21: SPX flip line (the GEX flip price), typed in by hand on the MKT SIT card -- the MSR email doesn't carry it.
ALTER TABLE IF EXISTS hist_msr ADD COLUMN IF NOT EXISTS spx_flip_line NUMERIC(10,2);

-- =====================================================
-- 2026-07-12 TASK_119: stop_breached flag on drv_actionable.
-- TRUE when a held position's latest price is below its stop_level
-- (etl/derive_actionable.py::_compute_stop). ADD/INCREASE rows with this
-- flag are downgraded to an effective HOLD (suppressed_reason =
-- 'STOP BREACHED') so the surface never recommends adding below a stop.
-- REMOVE/REDUCE/HOLD rows keep their action, just flagged.
-- =====================================================
ALTER TABLE IF EXISTS drv_actionable
    ADD COLUMN IF NOT EXISTS stop_breached BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS ix_drv_actionable_stop_breached
    ON drv_actionable(as_of_date) WHERE stop_breached IS TRUE;

-- =====================================================
-- 2026-07-12 TASK_118 Part A: SELL-side signal-quality annotation.
-- v_unproven_sell_rules self-updates from the direction-adjusted rule
-- scorecard — a SELL composite with a large sample (fires>=500) whose
-- historical edge is negative (price recovers after it fires). No
-- hardcoded rule list; BUY-side rules/thresholds are untouched.
-- low_confidence: TRUE when a symbol's only sell-side evidence comes from
-- these unproven rules (no source-driven REMOVE/REDUCE, no proven rule).
-- Annotation only — consolidated_action is never changed by this flag.
-- =====================================================
CREATE OR REPLACE VIEW v_unproven_sell_rules AS
SELECT rule_id, fires, edge_20d, win_rate, confidence
FROM v_rule_scorecard
WHERE direction = 'SELL' AND fires >= 500 AND edge_20d < 0;

ALTER TABLE IF EXISTS drv_actionable
    ADD COLUMN IF NOT EXISTS low_confidence BOOLEAN NOT NULL DEFAULT FALSE;

-- =====================================================
-- 2026-07-12 TASK_121: drv_inferred_action — trades inferred from CS/F
-- position-snapshot deltas (qty_delta), NOT manual logging. Diffed by
-- etl/derive_inferred_actions.py per consecutive (account, tos_symbol)
-- snapshot pair. stance compares the inferred direction against that
-- date's drv_actionable.consolidated_action family.
-- Idempotent per date range: DELETE WHERE as_of_date BETWEEN ... THEN INSERT.
-- =====================================================
CREATE TABLE IF NOT EXISTS drv_inferred_action (
    as_of_date      DATE    NOT NULL,
    tos_symbol      TEXT    NOT NULL,
    account         TEXT    NOT NULL,
    source_feed     TEXT    NOT NULL CHECK (source_feed IN ('CS','F')),
    qty_delta       NUMERIC NOT NULL,
    est_dollar      NUMERIC,
    inferred_action TEXT    NOT NULL CHECK (inferred_action IN ('BUY','SELL')),
    rec_action      TEXT,
    stance          TEXT    NOT NULL
        CHECK (stance IN ('FOLLOWED','CONTRADICTED','NO_SIGNAL')),
    fwd_5d_pct      NUMERIC,
    fwd_20d_pct     NUMERIC,
    computed_at     TIMESTAMP NOT NULL DEFAULT now(),
    PRIMARY KEY (as_of_date, tos_symbol, account)
);
CREATE INDEX IF NOT EXISTS ix_drv_inferred_action_date
    ON drv_inferred_action(as_of_date);
CREATE INDEX IF NOT EXISTS ix_drv_inferred_action_stance
    ON drv_inferred_action(stance);
CREATE INDEX IF NOT EXISTS ix_drv_inferred_action_sym
    ON drv_inferred_action(tos_symbol, as_of_date);

INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('inferred_action_min_dollar', '100',
     'Minimum est_dollar for a CS/F qty delta to count as an inferred trade (filters dividend-reinvest noise)')
ON CONFLICT (setting_name) DO NOTHING;

-- Read path for /api/rules/my-actions (TASK_121). Kept as a thin passthrough
-- so it can be extended without touching the base table; the older
-- v_user_action_performance (transaction-log based, TASK_71) is left intact
-- for comparison.
CREATE OR REPLACE VIEW v_inferred_action_performance AS
SELECT as_of_date, tos_symbol, account, source_feed, qty_delta, est_dollar,
       inferred_action, rec_action, stance, fwd_5d_pct, fwd_20d_pct
FROM drv_inferred_action;

-- =====================================================
-- 2026-07-13 TASK_123: signal validation scorecards (read-only + additive).
-- Measures the unvalidated calibration assumptions from
-- docs/actionable_playbook.md §5 (A1 bull-gate ladder, A2/A3 Final Call
-- strength, A4 source precedence). Forward-return mechanism: LEAD(last_price,
-- 5/20) over drv_ma per tos_symbol, same row-offset convention as
-- etl/compute_firing_outcomes.py / v_user_action_performance above (NOT a
-- join to drv_rule_outcome, so every symbol/date with a bucketed value is
-- covered — not only symbols where some rule happened to fire that day).
-- Analyst views only; never joined into /api/actionable.
-- =====================================================

-- v_bull_gate_scorecard (assumption A1): two independent bucket breakdowns
-- unioned under a `dimension` discriminator — 'bull_ladder' buckets
-- drv_cat_atomic_input.bull (MQ ladder, -3..+3); 'rr_bull_bear' buckets
-- drv_tn_td_bb_rr.rr_bull_bear (QP, 'B'/'!B'). win_rate_20d = fraction with
-- fwd_20d_pct > 0 (no direction adjustment — bull is not itself a buy/sell
-- code, just a bullishness score).
DROP VIEW IF EXISTS v_bull_gate_scorecard CASCADE;
CREATE VIEW v_bull_gate_scorecard AS
WITH px AS (
    SELECT tos_symbol, as_of_date, last_price,
           LEAD(last_price, 5)  OVER w AS p5,
           LEAD(last_price, 20) OVER w AS p20
    FROM drv_ma
    WHERE last_price IS NOT NULL
    WINDOW w AS (PARTITION BY tos_symbol ORDER BY as_of_date)
),
fwd AS (
    SELECT tos_symbol, as_of_date,
           CASE WHEN last_price > 0 AND p5  IS NOT NULL
                THEN (p5  - last_price) / last_price * 100 END AS fwd5,
           CASE WHEN last_price > 0 AND p20 IS NOT NULL
                THEN (p20 - last_price) / last_price * 100 END AS fwd20
    FROM px
),
bull_b AS (
    SELECT 'bull_ladder'::text AS dimension, ci.bull::text AS bucket_value,
           f.fwd5, f.fwd20
    FROM drv_cat_atomic_input ci
    JOIN fwd f ON f.tos_symbol = ci.tos_symbol AND f.as_of_date = ci.as_of_date
    WHERE ci.bull IS NOT NULL AND f.fwd20 IS NOT NULL
),
rr_b AS (
    SELECT 'rr_bull_bear'::text AS dimension, r.rr_bull_bear AS bucket_value,
           f.fwd5, f.fwd20
    FROM drv_tn_td_bb_rr r
    JOIN fwd f ON f.tos_symbol = r.tos_symbol AND f.as_of_date = r.as_of_date
    WHERE r.rr_bull_bear IS NOT NULL AND f.fwd20 IS NOT NULL
),
u AS (SELECT * FROM bull_b UNION ALL SELECT * FROM rr_b)
SELECT dimension,
       bucket_value AS bull_bucket,
       COUNT(*)                                            AS n,
       ROUND(AVG(fwd5)::numeric, 3)                        AS avg_fwd_5d,
       ROUND(AVG(fwd20)::numeric, 3)                       AS avg_fwd_20d,
       ROUND((PERCENTILE_CONT(0.5)
              WITHIN GROUP (ORDER BY fwd20))::numeric, 3)  AS median_fwd_20d,
       ROUND(AVG((fwd20 > 0)::int)::numeric, 3)            AS win_rate_20d
FROM u
GROUP BY dimension, bucket_value;

-- v_final_call_scorecard (assumptions A2/A3): buckets drv_actionable's
-- final_code x fc_confidence. Direction-adjust via final_side (already
-- classified server-side by _compute_final_call — no regex needed): a sell
-- final call wants a negative fwd_20d, so edge_20d flips the sign; neutral
-- (HOLD/gate) rows are left unadjusted. raw_avg_fwd_20d is the un-flipped
-- mean for comparison, mirroring v_rule_scorecard's raw_avg_fwd20/edge_20d pair.
DROP VIEW IF EXISTS v_final_call_scorecard CASCADE;
CREATE VIEW v_final_call_scorecard AS
WITH px AS (
    SELECT tos_symbol, as_of_date, last_price,
           LEAD(last_price, 5)  OVER w AS p5,
           LEAD(last_price, 20) OVER w AS p20
    FROM drv_ma
    WHERE last_price IS NOT NULL
    WINDOW w AS (PARTITION BY tos_symbol ORDER BY as_of_date)
),
fwd AS (
    SELECT tos_symbol, as_of_date,
           CASE WHEN last_price > 0 AND p5  IS NOT NULL
                THEN (p5  - last_price) / last_price * 100 END AS fwd5,
           CASE WHEN last_price > 0 AND p20 IS NOT NULL
                THEN (p20 - last_price) / last_price * 100 END AS fwd20
    FROM px
),
b AS (
    SELECT a.final_code, a.fc_confidence, a.final_side, f.fwd5, f.fwd20,
           CASE WHEN a.final_side = 'sell' THEN -f.fwd20 ELSE f.fwd20 END AS da,
           CASE WHEN a.final_side = 'sell' THEN (f.fwd20 < 0)
                WHEN a.final_side = 'buy'  THEN (f.fwd20 > 0)
                ELSE (f.fwd20 > 0) END AS hit
    FROM drv_actionable a
    JOIN fwd f ON f.tos_symbol = a.tos_symbol AND f.as_of_date = a.as_of_date
    WHERE a.final_code IS NOT NULL AND f.fwd20 IS NOT NULL
)
SELECT final_code, fc_confidence,
       COUNT(*)                                     AS n,
       ROUND(AVG(fwd5)::numeric, 3)                 AS avg_fwd_5d,
       ROUND(AVG(fwd20)::numeric, 3)                AS raw_avg_fwd_20d,
       ROUND(AVG(da)::numeric, 3)                   AS edge_20d,
       ROUND((PERCENTILE_CONT(0.5)
              WITHIN GROUP (ORDER BY fwd20))::numeric, 3) AS median_fwd_20d,
       ROUND(AVG(hit::int)::numeric, 3)              AS win_rate_20d
FROM b
GROUP BY final_code, fc_confidence;

-- v_source_edge_scorecard (assumption A4): per-source-per-action forward
-- edge from drv_outlook_action. Buy-family (ADD/INCREASE) wants fwd up;
-- sell-family (REDUCE/REMOVE) wants fwd down; HOLD is left unadjusted.
-- Used to check the empirical ordering against the fixed SOURCE_ORDER
-- (PS=1, ETF=2, RR=3, SSS=4, II=5, CALL=6).
DROP VIEW IF EXISTS v_source_edge_scorecard CASCADE;
CREATE VIEW v_source_edge_scorecard AS
WITH px AS (
    SELECT tos_symbol, as_of_date, last_price,
           LEAD(last_price, 5)  OVER w AS p5,
           LEAD(last_price, 20) OVER w AS p20
    FROM drv_ma
    WHERE last_price IS NOT NULL
    WINDOW w AS (PARTITION BY tos_symbol ORDER BY as_of_date)
),
fwd AS (
    SELECT tos_symbol, as_of_date,
           CASE WHEN last_price > 0 AND p5  IS NOT NULL
                THEN (p5  - last_price) / last_price * 100 END AS fwd5,
           CASE WHEN last_price > 0 AND p20 IS NOT NULL
                THEN (p20 - last_price) / last_price * 100 END AS fwd20
    FROM px
),
b AS (
    SELECT oa.source_code, oa.action,
           CASE WHEN oa.action IN ('ADD','INCREASE') THEN f.fwd5
                WHEN oa.action IN ('REDUCE','REMOVE') THEN -f.fwd5
                ELSE f.fwd5 END AS da5,
           CASE WHEN oa.action IN ('ADD','INCREASE') THEN f.fwd20
                WHEN oa.action IN ('REDUCE','REMOVE') THEN -f.fwd20
                ELSE f.fwd20 END AS da20,
           CASE WHEN oa.action IN ('ADD','INCREASE') THEN (f.fwd20 > 0)
                WHEN oa.action IN ('REDUCE','REMOVE') THEN (f.fwd20 < 0)
                ELSE (f.fwd20 > 0) END AS hit
    FROM drv_outlook_action oa
    JOIN fwd f ON f.tos_symbol = oa.tos_symbol AND f.as_of_date = oa.as_of_date
    WHERE oa.action IS NOT NULL AND f.fwd20 IS NOT NULL
)
SELECT source_code, action,
       COUNT(*)                          AS n,
       ROUND(AVG(da5)::numeric, 3)       AS edge_5d,
       ROUND(AVG(da20)::numeric, 3)      AS edge_20d,
       ROUND(AVG(hit::int)::numeric, 3)  AS win_rate_20d
FROM b
GROUP BY source_code, action;

-- =====================================================
-- 2026-07-13 TASK_124: Trade Mode weak-source list (tunable, not hardcoded).
-- Sources that measured negative buy-edge in the TASK_123 signal validation
-- (docs/audit/signal_validation_2026-07.md) — a qualifying buy backed only by
-- one of these gets a "WEAK SRC" pill on the Actionable Trade Mode view
-- instead of being hidden. Comma-separated source_code list.
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('trade_mode_weak_buy_sources', 'PS,ETF,II',
     'Trade Mode: comma-separated source_code list that measured negative buy-edge — tagged WEAK SRC instead of hidden')
ON CONFLICT (setting_name) DO NOTHING;

-- =====================================================
-- 2026-07-15 TASK_125: drv_pvv — Price/Volume/Volatility (Hedgeye-style ROC)
-- signal computed in 4 time buckets (today/5d/3w/3m), consolidated into one
-- decision (BUY/BUY_DIP/REDUCE/AVOID/SELL/TRIM/WATCH). Informational v1 —
-- NOT wired into drv_actionable/consolidated_action. See docs/pvv_logic.md.
-- Idempotent: DELETE WHERE as_of_date=D then INSERT (etl/derive_pvv.py).
-- =====================================================
CREATE TABLE IF NOT EXISTS drv_pvv (
    as_of_date  DATE NOT NULL,
    tos_symbol  TEXT NOT NULL,
    sig_today   TEXT,        -- signal code per bucket (see docs/pvv_logic.md §3)
    sig_5d      TEXT,
    sig_3w      TEXT,
    sig_3m      TEXT,
    decision    TEXT,        -- consolidated decision (see docs/pvv_logic.md §4)
    detail      JSONB,       -- per-bucket inputs for the UI tooltip (§5)
    derived_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (as_of_date, tos_symbol)
);
CREATE INDEX IF NOT EXISTS ix_drv_pvv_tos_symbol
    ON drv_pvv(tos_symbol, as_of_date);
CREATE INDEX IF NOT EXISTS ix_drv_pvv_decision
    ON drv_pvv(as_of_date, decision);

-- 2026-10-29: drv_vol_spike -- where each symbol's IV / HV stands in the user's TOS spike studies (A_IV_Spikes(63,1.15,1,4,5),
-- A_HV_Spike(63,1.15,0.95,3,5)); etl/vol_spike.py. Informational: a chip on the Actionable IV cell + a factor-scorecard test;
-- never changes consolidated_action. iv_spiked/hv_spiked = the study's wasSpiked state that day; *_event = the arrow printed
-- that day ('up' spike / 'down' normalized); *_days_ago = trading days since the last spike / normalized arrow. stress = IV
-- spiked (or a fresh spike arrow) while the price fell >= 3% over 5 days. Idempotent: DELETE WHERE as_of_date -> INSERT.
CREATE TABLE IF NOT EXISTS drv_vol_spike (
    as_of_date         DATE NOT NULL,
    tos_symbol         TEXT NOT NULL,
    iv                 NUMERIC,
    iv_ratio           NUMERIC,
    iv_spiked          BOOLEAN,
    iv_event           TEXT,
    iv_spike_days_ago  INTEGER,
    iv_norm_days_ago   INTEGER,
    hv                 NUMERIC,
    hv_ratio           NUMERIC,
    hv_spiked          BOOLEAN,
    hv_event           TEXT,
    hv_spike_days_ago  INTEGER,
    px_chg_5d          NUMERIC,
    stress             BOOLEAN,
    derived_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (as_of_date, tos_symbol)
);
CREATE INDEX IF NOT EXISTS ix_drv_vol_spike_tos_symbol ON drv_vol_spike(tos_symbol, as_of_date);

-- =====================================================
-- 2026-07-15 TASK_126: sliding look-ahead window over the monthly quad
-- calendar, replacing the month now/next ramp + quarterly one-hot blend in
-- etl/derive_macro.py. See docs/quad_design.md (Stage 3) +
-- agent-tasks/TASK_126_quad_lookahead_window.md.
-- =====================================================

-- `detail` JSONB: {h, coverage_pct, fallback, months:[{m,quad,w,stance}],
-- eff:{q1..q4}, near_vs_far:{near,far,override}, tracking}. Replaces the
-- month/quarter ramp breakdown previously recomputed live in dash.py.
ALTER TABLE drv_macro_score ADD COLUMN IF NOT EXISTS detail JSONB;

-- Deprecated (TASK_126): the ramp/lead blend these columns described is
-- retired — etl/derive_macro.py no longer populates them (INSERTs NULL).
-- Columns kept for backward compat (old rows, any external readers).
-- month_now_net / month_next_net / month_weight / qtr_next_net / qtr_weight
-- monthly_score now stores M_window; qtr_now_net == quarterly_score
-- (quarterly leg is a plain current-quarter one-hot, no next-quarter blend).
COMMENT ON COLUMN drv_macro_score.month_now_net IS
    'Deprecated (TASK_126) — ramp blend retired; NULL going forward.';
COMMENT ON COLUMN drv_macro_score.month_next_net IS
    'Deprecated (TASK_126) — ramp blend retired; NULL going forward.';
COMMENT ON COLUMN drv_macro_score.month_weight IS
    'Deprecated (TASK_126) — ramp blend retired; NULL going forward.';
COMMENT ON COLUMN drv_macro_score.qtr_next_net IS
    'Deprecated (TASK_126) — quarterly ramp blend retired; NULL going forward.';
COMMENT ON COLUMN drv_macro_score.qtr_weight IS
    'Deprecated (TASK_126) — quarterly ramp blend retired; NULL going forward.';
COMMENT ON COLUMN drv_macro_score.monthly_score IS
    'M_window (TASK_126) — sliding look-ahead window blend, was month now/next ramp.';

-- New tunables: look-ahead window length + optional decay half-life.
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('quad_lookahead_days', '60',
   'MacroNet: sliding look-ahead window length H in calendar days from anchor D')
ON CONFLICT (setting_name) DO NOTHING;
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('quad_lookahead_decay_hl', '0',
   'MacroNet: within-window day-weight decay half-life in days; 0 = flat/off')
ON CONFLICT (setting_name) DO NOTHING;

-- Quarterly weight minimized (was 0.20 pre-TASK_126, 0.35/0.65 before that);
-- monthly weight is now implicitly (1 - quad_horizon_weight_qtr) inside
-- etl/derive_macro.py — quad_horizon_weight_mo is no longer read there.
UPDATE ref_settings SET setting_value = '0.05'
    WHERE setting_name = 'quad_horizon_weight_qtr';

-- Threshold recalibration (TASK_126) — the window blend shifts the MacroNet
-- distribution vs the old ramp; re-percentiled against the live
-- drv_macro_score output the same way as the 2026-07-06 pass (target ~3%
-- BM, ~12% BS, ~70% HOLD, ~12% STM, ~3% SA). The near/far sign-agreement
-- override puts a structural floor under SA (~6.9% live — any month whose
-- nearest + weighted-rest both go negative forces SA regardless of the raw
-- score, same asymmetric-by-design rule as 2026-07-06); achieved live split
-- at these values: BM 2.4% / BS 17.3% / HOLD 65.0% / STM 8.3% / SA 6.9%
-- (see DEV_HANDOFF for the calibration run). Values below also correct
-- baseline.sql drift vs the live DB (the 2026-07-06 recalibration had only
-- ever been applied by hand, never migrated here — this UPDATE folds both
-- fixes into one idempotent step). See docs/quad_design.md.
UPDATE ref_settings SET setting_value = '1.25'  WHERE setting_name = 'macro_thr_bm';
UPDATE ref_settings SET setting_value = '1.05'  WHERE setting_name = 'macro_thr_bs';
-- 2026-10-18: Sell cut-offs tightened (STM -0.15 -> -0.6, SA -0.6 -> -1.0)
-- after the near/far override was removed; 49-day replay showed only scores
-- below about -1.0 lagged the market. See docs/quad_design.md Stage 4.
UPDATE ref_settings SET setting_value = '-0.6'  WHERE setting_name = 'macro_thr_stm';
UPDATE ref_settings SET setting_value = '-1.0'  WHERE setting_name = 'macro_thr_sa';

-- Retired (TASK_126): quad_month_ramp_begin_days / quad_month_lead_days /
-- quad_qtr_ramp_begin_days / quad_qtr_lead_days are no longer read by
-- etl/derive_macro.py (the sliding window supersedes the ramp/lead model).
-- Rows left in ref_settings — harmless, kept for audit/rollback reference.

-- =====================================================
-- 2026-07-20 TASK_132: daily TOS-band (BBTop/BBBottom) vs Hedgeye hist_rr
-- variance tracking + drift alert. See docs/tos_rr_calibration.md
-- "Ongoing monitoring" section and agent-tasks/TASK_132_bb_rr_variance_
-- tracking.md. Stored table (not a view) — the daily WARN/ALERT flag
-- evaluation and rolling medians have to run somewhere anyway; matches the
-- existing drv_rr pattern of duplicating hist_rr/hist_td for downstream use.
-- =====================================================
CREATE TABLE IF NOT EXISTS drv_bb_rr_gap (
    as_of_date       DATE NOT NULL,
    tos_symbol       TEXT NOT NULL,
    bb_top           NUMERIC,   -- hist_td.a_bb_top (latest snapshot < D, EOD seq)
    bb_bottom        NUMERIC,
    rr_sell          NUMERIC,   -- hist_rr.sell_trade for D (reverse-scaled)
    rr_buy           NUMERIC,   -- hist_rr.buy_trade  for D (reverse-scaled)
    ape_top          NUMERIC,   -- |bb_top - rr_sell| / rr_sell * 100 (NULL if either side missing)
    ape_bottom       NUMERIC,
    ape_top_med20    NUMERIC,   -- rolling <=20-trading-day median of ape_top (per symbol, min 5 obs)
    ape_bottom_med20 NUMERIC,
    drift_flag       TEXT,      -- NULL | 'WARN' | 'ALERT'
    source_run_id    BIGINT,
    derived_at       TIMESTAMP NOT NULL DEFAULT now(),
    PRIMARY KEY (as_of_date, tos_symbol)
);
CREATE INDEX IF NOT EXISTS ix_drv_bb_rr_gap_sym ON drv_bb_rr_gap(tos_symbol, as_of_date);
CREATE INDEX IF NOT EXISTS ix_drv_bb_rr_gap_flag ON drv_bb_rr_gap(as_of_date, drift_flag)
    WHERE drift_flag IS NOT NULL;

-- ref_rrt.tos_ticker is not unique -- some TOS tickers have multiple RRT
-- rows (e.g. $DXY: 'USD'/'NYICDX', /BTC: 'BITCOIN'/'BTCUSD'/'BTC'). The
-- actionable Symbol column joins on tos_ticker to show rr_name in place of
-- tos_symbol; without a tiebreaker that join fans out into duplicate grid
-- rows. `preferred_display` marks which row wins when a tos_ticker has more
-- than one. Editable via the generic /ref UI (single-col PK, no code change
-- needed there).
ALTER TABLE ref_rrt ADD COLUMN IF NOT EXISTS preferred_display BOOLEAN NOT NULL DEFAULT FALSE;

INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
  ('rsi_overbought', '70', 'Actionable don''t-buy warning: RSI >= this is overbought'),
  ('rsi_oversold',   '30', 'Actionable don''t-buy warning: RSI <= this is oversold'),
  ('vlm_rvol_avoid_threshold', '1.5',
   'Actionable don''t-buy warning: VLM flags a caution when rvol (current/10d-avg volume) '
   '>= this AND price is UP for the day (a "buying climax" — heavy volume on a pop). '
   'Direction flipped from the original down-day hypothesis 2026-08-01 after a factor '
   'backtest (v_factor_scorecard) showed high-RVOL-down-day beat baseline at every '
   'horizon, opposite of the original assumption.')
ON CONFLICT (setting_name) DO NOTHING;

-- -----------------------------------------------------
-- drv_factor_snapshot / v_factor_scorecard (2026-08-01) — per-symbol-day
-- factor bucket + forward return, so "does this factor actually predict the
-- stock's move" can be checked continuously instead of via one-off queries.
-- Populated by etl/compute_factor_outcomes.py (mirrors compute_firing_outcomes.py's
-- LEAD-over-drv_ma.last_price forward-return convention). Idempotent upsert,
-- one row per (as_of_date, tos_symbol); each factor's bucket column is NULL
-- when that factor's inputs aren't available for that symbol/day.
-- -----------------------------------------------------
CREATE TABLE IF NOT EXISTS drv_factor_snapshot (
    as_of_date      DATE NOT NULL,
    tos_symbol      TEXT NOT NULL,
    rsi_bucket      TEXT,
    macdh_bucket    TEXT,
    rvol_bucket     TEXT,
    iv_bucket       TEXT,
    macro_action    TEXT,
    winning_source  TEXT,
    sector          TEXT,
    growth_style    TEXT,
    valuation_style TEXT,
    momentum_style  TEXT,
    fwd_5d_pct      NUMERIC,
    fwd_20d_pct     NUMERIC,
    source_run_id   BIGINT,
    derived_at      TIMESTAMP NOT NULL DEFAULT now(),
    PRIMARY KEY (as_of_date, tos_symbol)
);
CREATE INDEX IF NOT EXISTS ix_drv_factor_snapshot_date ON drv_factor_snapshot(as_of_date);
-- 2026-08-20: PVV backtest (user: "backtest PVV first" before trusting it
-- in any score/agreement badge -- it was never run through this framework,
-- see docs/pvv_logic.md / etl/derive_pvv.py, decision drv_pvv.decision).
-- Same raw (non-direction-adjusted) win-rate convention as every other
-- factor here (fwd_20d_pct > 0), NOT swapped for PVV's sell-side buckets --
-- deliberately, so "does a SELL/AVOID/TRIM decision actually precede a
-- price DROP" is checked honestly instead of baked into a "win" definition
-- that assumes the decision is always right.
ALTER TABLE drv_factor_snapshot ADD COLUMN IF NOT EXISTS pvv_decision TEXT;
-- 2026-10-29: IV / HV spike state from drv_vol_spike (etl/vol_spike.py), tested here before it is allowed to drive anything.
ALTER TABLE drv_factor_snapshot ADD COLUMN IF NOT EXISTS iv_spike_state TEXT;
ALTER TABLE drv_factor_snapshot ADD COLUMN IF NOT EXISTS hv_spike_state TEXT;

-- v_factor_scorecard - unpivots drv_factor_snapshot's per-factor bucket columns
-- into one (factor, bucket) row per group, with the same raw (non-direction-
-- adjusted) forward-return efficacy stats as v_atomic_rule_scorecard: avg
-- fwd 5d/20d, win rate, 95% CI, confidence tier. A synthetic 'Baseline'
-- factor/'All stocks' bucket (one row per symbol-day, not one per factor) is
-- included so the UI can show each bucket's delta against it.
-- MACRO column sector/asset-class/style dots (2026-08-01) — per-membership
-- bullish(+1)/bearish(-1)/neutral(0) window-weighted stance, computed
-- alongside (and with the same weighting as) the combined macronet score in
-- etl/derive_macro.py, so these always agree with the tooltip's numbers.
-- style_stances is an array since a symbol can carry several independent
-- style tags (High/Low Beta, Cyclical/Defensive, Value/Secular, Dividend,
-- Momentum, Small/Mid Caps) that can disagree with each other — averaging
-- them into one number would hide a real split, so each is kept separate:
-- [{"label": "Momentum", "stance": 1.0}, {"label": "Cyclical", "stance": -1.0}, ...]
ALTER TABLE drv_macro_score ADD COLUMN IF NOT EXISTS sector_stance NUMERIC;
ALTER TABLE drv_macro_score ADD COLUMN IF NOT EXISTS asset_class_stance NUMERIC;
ALTER TABLE drv_macro_score ADD COLUMN IF NOT EXISTS style_stances JSONB;

DROP VIEW IF EXISTS v_factor_scorecard CASCADE;
CREATE VIEW v_factor_scorecard AS
WITH unpivoted AS (
    SELECT as_of_date, tos_symbol, 'RSI' AS factor, rsi_bucket AS bucket,
           fwd_5d_pct, fwd_20d_pct
    FROM drv_factor_snapshot WHERE rsi_bucket IS NOT NULL
    UNION ALL
    SELECT as_of_date, tos_symbol, 'MACDH momentum', macdh_bucket,
           fwd_5d_pct, fwd_20d_pct
    FROM drv_factor_snapshot WHERE macdh_bucket IS NOT NULL
    UNION ALL
    SELECT as_of_date, tos_symbol, 'RVOL + direction', rvol_bucket,
           fwd_5d_pct, fwd_20d_pct
    FROM drv_factor_snapshot WHERE rvol_bucket IS NOT NULL
    UNION ALL
    SELECT as_of_date, tos_symbol, 'IV percentile', iv_bucket,
           fwd_5d_pct, fwd_20d_pct
    FROM drv_factor_snapshot WHERE iv_bucket IS NOT NULL
    UNION ALL
    SELECT as_of_date, tos_symbol, 'Macro quad action', macro_action,
           fwd_5d_pct, fwd_20d_pct
    FROM drv_factor_snapshot WHERE macro_action IS NOT NULL
    UNION ALL
    SELECT as_of_date, tos_symbol, 'Winning source', winning_source,
           fwd_5d_pct, fwd_20d_pct
    FROM drv_factor_snapshot WHERE winning_source IS NOT NULL
    UNION ALL
    SELECT as_of_date, tos_symbol, 'Sector', sector,
           fwd_5d_pct, fwd_20d_pct
    FROM drv_factor_snapshot WHERE sector IS NOT NULL
    UNION ALL
    SELECT as_of_date, tos_symbol, 'Style: growth/cyclical', growth_style,
           fwd_5d_pct, fwd_20d_pct
    FROM drv_factor_snapshot WHERE growth_style IS NOT NULL
    UNION ALL
    SELECT as_of_date, tos_symbol, 'Style: valuation', valuation_style,
           fwd_5d_pct, fwd_20d_pct
    FROM drv_factor_snapshot WHERE valuation_style IS NOT NULL
    UNION ALL
    SELECT as_of_date, tos_symbol, 'Style: momentum', momentum_style,
           fwd_5d_pct, fwd_20d_pct
    FROM drv_factor_snapshot WHERE momentum_style IS NOT NULL
    UNION ALL
    SELECT as_of_date, tos_symbol, 'PVV decision', pvv_decision,
           fwd_5d_pct, fwd_20d_pct
    FROM drv_factor_snapshot WHERE pvv_decision IS NOT NULL
    UNION ALL
    SELECT as_of_date, tos_symbol, 'IV spike state', iv_spike_state,
           fwd_5d_pct, fwd_20d_pct
    FROM drv_factor_snapshot WHERE iv_spike_state IS NOT NULL
    UNION ALL
    SELECT as_of_date, tos_symbol, 'HV spike state', hv_spike_state,
           fwd_5d_pct, fwd_20d_pct
    FROM drv_factor_snapshot WHERE hv_spike_state IS NOT NULL
    UNION ALL
    SELECT as_of_date, tos_symbol, 'Baseline', 'All stocks',
           fwd_5d_pct, fwd_20d_pct
    FROM drv_factor_snapshot
),
agg AS (
    SELECT factor, bucket,
           COUNT(*) FILTER (WHERE fwd_20d_pct IS NOT NULL) AS n,
           COUNT(DISTINCT tos_symbol)                      AS n_symbols,
           AVG(fwd_5d_pct)                                 AS avg5,
           AVG(fwd_20d_pct)                                AS avg20,
           STDDEV_SAMP(fwd_20d_pct)                         AS sd20,
           AVG((fwd_20d_pct > 0)::int)                     AS win_rate,
           MIN(as_of_date)                                 AS fs,
           MAX(as_of_date)                                 AS ls
    FROM unpivoted
    WHERE fwd_20d_pct IS NOT NULL
    GROUP BY factor, bucket
)
SELECT
    factor, bucket, n, n_symbols,
    ROUND(avg5::numeric, 3)  AS avg_fwd_5d,
    ROUND(avg20::numeric, 3) AS avg_fwd_20d,
    ROUND(win_rate::numeric, 3) AS win_rate,
    ROUND((avg20 - 1.96*sd20/NULLIF(SQRT(n),0))::numeric, 3) AS ci_low,
    ROUND((avg20 + 1.96*sd20/NULLIF(SQRT(n),0))::numeric, 3) AS ci_high,
    CASE
        WHEN n >= 100 AND (avg20 - 1.96*sd20/NULLIF(SQRT(n),0)) > 0 THEN 'proven'
        WHEN n >= 30 AND avg20 > 0 THEN 'promising'
        ELSE 'unproven'
    END AS confidence,
    fs AS first_seen, ls AS last_seen
FROM agg;


-- =====================================================
-- 2026-08-01 TASK_133: Dashboard Cockpit — reference tables (Phase 2),
-- self-computed market stats + Risk Dial (Phase 3), factor scorecard
-- (Phase 5), and cockpit API support tables (Phase 6). See
-- docs/dashboard_cockpit_design.md + agent-tasks/TASK_133_dashboard_cockpit.md.
-- =====================================================

-- Risk-dial gauge registry. Predicate logic is in etl/derive_risk_dial.py::GAUGES;
-- this table controls weight and on/off only.
CREATE TABLE IF NOT EXISTS ref_risk_gauge (
    gauge_key   text PRIMARY KEY,
    label       text    NOT NULL,
    weight      numeric NOT NULL DEFAULT 1,
    is_active   boolean NOT NULL DEFAULT TRUE,
    category    text,                 -- equity | vol | credit | rates | fx | commodity | breadth | positioning | macro
    notes       text
);
-- 2026-10-20: plain-English hover help (bulleted text) per gauge; filled by db/seeds_risk_gauge_help.sql.
ALTER TABLE IF EXISTS ref_risk_gauge ADD COLUMN IF NOT EXISTS help text;

-- Round-number price/yield levels the user considers meaningful.
CREATE TABLE IF NOT EXISTS ref_level_watch (
    id          serial PRIMARY KEY,
    tos_symbol  text    NOT NULL,
    level_value numeric NOT NULL,
    tolerance   numeric NOT NULL,     -- same units as level_value
    label       text,
    is_active   boolean NOT NULL DEFAULT TRUE,
    UNIQUE (tos_symbol, level_value)
);

-- Which parts of the book each fired gauge / pattern hits.
CREATE TABLE IF NOT EXISTS ref_gauge_transmission (
    id          serial PRIMARY KEY,
    gauge_key   text NOT NULL,        -- ref_risk_gauge.gauge_key OR ref_market_pattern.pattern_key
    axis        text NOT NULL,        -- 'sector' | 'asset_class' | 'style'
    category    text NOT NULL,
    UNIQUE (gauge_key, axis, category)
);

-- 2026-11-09: all-time record levels (daily closes) per market, for "at a
-- record" warnings. Filled by scripts/load_record_levels.py. history_start =
-- first date of the history used (a record low is only "since then").
CREATE TABLE IF NOT EXISTS ref_record_level (
    market_key    text PRIMARY KEY,
    label         text    NOT NULL,
    unit          text,
    high_value    numeric,
    high_date     date,
    low_value     numeric,
    low_date      date,
    history_start date,
    history_end   date,
    source        text,
    updated_at    timestamp NOT NULL DEFAULT now()
);

-- near_pct: how close (percent of the record) a price must be to warn; use_low: the record LOW also counts.
ALTER TABLE ref_record_level ADD COLUMN IF NOT EXISTS near_pct numeric NOT NULL DEFAULT 2;
ALTER TABLE ref_record_level ADD COLUMN IF NOT EXISTS use_low boolean NOT NULL DEFAULT FALSE;

-- 2026-11-09: one plain-English "how it helps you" line per Risk Dial gauge (db/seeds_risk_gauge_how.sql).
ALTER TABLE ref_risk_gauge ADD COLUMN IF NOT EXISTS how_helps text;

-- 2026-11-09, user-directed: one combined gauge for all-time-record proximity (ref_record_level).
INSERT INTO ref_risk_gauge (gauge_key, label, weight, is_active, category, notes) VALUES
    ('markets_at_records', 'Markets at records', 2, TRUE, 'equity',
     'Fires when any market in ref_record_level is within its near_pct of a record high (or, if use_low, a record low).')
ON CONFLICT (gauge_key) DO NOTHING;

-- Named cross-asset co-movement patterns.
CREATE TABLE IF NOT EXISTS ref_market_pattern (
    pattern_key text PRIMARY KEY,
    label       text    NOT NULL,
    read_text   text    NOT NULL,     -- shown verbatim in the UI
    severity    text    NOT NULL DEFAULT 'warn',   -- 'severe' | 'warn' | 'info'
    is_active   boolean NOT NULL DEFAULT TRUE
);

-- Phase 3: self-computed market stats + Risk Dial. One row per as_of_date.
CREATE TABLE IF NOT EXISTS drv_market_stat (
    as_of_date              date PRIMARY KEY,
    -- realized vol + variance risk premium (SPX)
    rv10                    numeric,
    rv21                    numeric,
    rv63                    numeric,
    vix                     numeric,
    vrp                     numeric,
    vrp_z                   numeric,
    -- breadth, computed on this system's own universe
    pct_above_sma50         numeric,
    pct_above_sma200        numeric,
    pct_above_sma50_5d_chg  numeric,
    universe_n              integer,
    -- participation
    spy_rvol                numeric,
    -- market internals (Phase 4; NULL until the INT feed lands)
    adv_issues              numeric,
    dec_issues              numeric,
    up_volume               numeric,
    down_volume             numeric,
    trin                    numeric,
    vol_breadth             numeric,
    -- risk dial
    risk_budget             integer,
    risk_label              text,
    gauges_fired            jsonb,
    detail                  jsonb,
    derived_at              timestamp NOT NULL DEFAULT now()
);

-- Phase 6: market events (range breaks, trend flips, z-scores, patterns,
-- calendar/surprise). One row per event, event_seq assigned per as_of_date.
CREATE TABLE IF NOT EXISTS drv_market_event (
    as_of_date  date    NOT NULL,
    event_seq   integer NOT NULL,
    event_type  text    NOT NULL,   -- range_break | trend_flip | zscore | pattern | calendar | surprise
    severity    text    NOT NULL,   -- severe | warn | info
    tos_symbol  text,
    pattern_key text,
    title       text    NOT NULL,
    legs        jsonb,
    read_text   text,
    exposure    jsonb,
    PRIMARY KEY (as_of_date, event_seq)
);

-- Phase 5: factor scorecard — time-weighted returns by sector / asset class /
-- style, vs. proxy benchmark, vs. quad stance. One row per (date, axis, category).
CREATE TABLE IF NOT EXISTS drv_category_perf (
    as_of_date       date NOT NULL,
    axis             text NOT NULL,     -- 'sector' | 'asset_class' | 'style'
    category         text NOT NULL,
    market_value     numeric,
    weight_pct       numeric,
    -- 2026-08-08: sector/style are equity-only axes (see _categories_for's
    -- non-equity exclusion) but weight_pct's denominator stays total
    -- portfolio value (cash/bonds/etc included) for cross-axis consistency.
    -- weight_pct_equities re-bases the same market_value against total
    -- EQUITY value only (Asset Class's own "Equities" bucket) so sector/
    -- style weights read as a share of the equity sleeve, matching how
    -- sector allocation is normally quoted. NULL for axis='asset_class'
    -- (that axis IS the total-portfolio view by design).
    weight_pct_equities numeric,
    target_min       numeric,
    target_max       numeric,
    twr_1w  numeric, twr_3w  numeric, twr_1m  numeric, twr_2m  numeric, twr_3m numeric,
    bench_1w numeric, bench_3w numeric, bench_1m numeric, bench_2m numeric, bench_3m numeric,
    -- TASK_140: single-day columns. twr/bench_today = 1-day return ending D;
    -- twr/bench_yesterday = the ISOLATED 1-day return ending D-1 (not a
    -- 2-day cumulative window) -- see etl/derive_category_perf.py::_twr_window.
    twr_today numeric, twr_yesterday numeric,
    bench_today numeric, bench_yesterday numeric,
    -- 2026-08-08: calendar-boundary windows (first trading day of month/
    -- quarter/year through D), NOT a fixed trading-day count like twr_1m/etc
    -- above -- see etl/derive_category_perf.py::_window_days_since.
    twr_mtd numeric, twr_qtd numeric, twr_ytd numeric,
    bench_mtd numeric, bench_qtd numeric, bench_ytd numeric,
    bench_symbol     text,
    flows_confidence text,              -- 'green' | 'amber' | 'suspect'
    quad_stance      text,              -- BULLISH | NEUTRAL | BEARISH
    verdict          text,
    -- 2026-08-31: independent quad-driven signal, decoupled from `verdict`.
    -- `verdict` requires a resolvable target/band (ref_asset_allocation) and
    -- returns NULL without one -- quad_opportunity fires on quad_stance
    -- alone (TRUE when BULLISH and verdict isn't already ADD/ROTATE/PRESS),
    -- so a favorable regime still surfaces even when the account-scope
    -- target math is stale/unresolved for a category. See
    -- etl/derive_category_perf.py::_verdict / _compute_category_rows.
    quad_opportunity boolean,
    detail           jsonb,
    derived_at       timestamp NOT NULL DEFAULT now(),
    PRIMARY KEY (as_of_date, axis, category)
);
ALTER TABLE IF EXISTS drv_category_perf ADD COLUMN IF NOT EXISTS twr_today numeric;
ALTER TABLE IF EXISTS drv_category_perf ADD COLUMN IF NOT EXISTS twr_yesterday numeric;
ALTER TABLE IF EXISTS drv_category_perf ADD COLUMN IF NOT EXISTS bench_today numeric;
ALTER TABLE IF EXISTS drv_category_perf ADD COLUMN IF NOT EXISTS bench_yesterday numeric;
ALTER TABLE IF EXISTS drv_category_perf ADD COLUMN IF NOT EXISTS weight_pct_equities numeric;
ALTER TABLE IF EXISTS drv_category_perf ADD COLUMN IF NOT EXISTS twr_mtd numeric;
ALTER TABLE IF EXISTS drv_category_perf ADD COLUMN IF NOT EXISTS twr_qtd numeric;
ALTER TABLE IF EXISTS drv_category_perf ADD COLUMN IF NOT EXISTS twr_ytd numeric;
ALTER TABLE IF EXISTS drv_category_perf ADD COLUMN IF NOT EXISTS bench_mtd numeric;
ALTER TABLE IF EXISTS drv_category_perf ADD COLUMN IF NOT EXISTS bench_qtd numeric;
ALTER TABLE IF EXISTS drv_category_perf ADD COLUMN IF NOT EXISTS bench_ytd numeric;
ALTER TABLE IF EXISTS drv_category_perf ADD COLUMN IF NOT EXISTS quad_opportunity boolean;

-- Phase 4.1: ToS market internals (INT tab) — $ADVN/$DECN/$UVOL/$DVOL/$TRIN.
-- Deliberately NOT part of drv_symbols/hist_td universe (see CLAUDE.md
-- "Adding a new source-file type" + TASK_133 Phase 4.1) -- these are
-- market-wide breadth scalars, not tradeable symbols.
CREATE TABLE IF NOT EXISTS hist_internals (
    snapshot_date date    NOT NULL,
    symbol        text    NOT NULL,
    sequence      integer NOT NULL,
    export_date   date,
    export_time   text,
    last_value    numeric,
    PRIMARY KEY (snapshot_date, symbol, sequence)
);

CREATE INDEX IF NOT EXISTS ix_drv_market_event_sym ON drv_market_event(tos_symbol, as_of_date);
CREATE INDEX IF NOT EXISTS ix_drv_category_perf_axis ON drv_category_perf(axis, as_of_date);

-- 2026-08-10 -- Dashboard Notes panel: free-text sticky notes with an
-- optional effective/expiration date window, rendered below the Mkt
-- Situation panel. effective_date NULL = shown immediately; expiration_date
-- NULL = never auto-expires (stays until manually deleted). A note is
-- "active" (shown by default) when today falls in
-- [effective_date, expiration_date] with either bound open-ended --
-- see api/routers/dash.py's dashboard-notes endpoints. Rows past their
-- expiration_date are NOT deleted, just filtered out of the default view,
-- so the history isn't lost (same DELETE-avoidance spirit as hist_*,
-- CLAUDE.md convention #1, even though this isn't a hist_ table).
-- User's worked example: "from date -> none (effective right away), to
-- date -> 8/13, note -> watch for CPI...".
CREATE TABLE IF NOT EXISTS user_dashboard_note (
    id              SERIAL PRIMARY KEY,
    note_text       TEXT NOT NULL,
    effective_date  DATE,
    expiration_date DATE,
    -- 2026-08-10 follow-up -- importance drives the panel's color-coded
    -- left-border stripe (high=red/medium=amber/low=gray, see
    -- web/dashboard_notes.js). sort_order is a float, not an integer, so
    -- drag-and-drop reordering only ever has to update the ONE moved row
    -- (new value = midpoint of its new neighbors' sort_order) instead of
    -- renumbering the whole list. User: "a way to move up or down by
    -- dragging the notes. and color it by importance (high, medium, low)."
    importance      TEXT NOT NULL DEFAULT 'medium'
                    CHECK (importance IN ('high', 'medium', 'low')),
    sort_order      DOUBLE PRECISION NOT NULL DEFAULT 0,
    created_at      TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
    updated_at      TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);
ALTER TABLE IF EXISTS user_dashboard_note ADD COLUMN IF NOT EXISTS importance TEXT NOT NULL DEFAULT 'medium';
ALTER TABLE IF EXISTS user_dashboard_note DROP CONSTRAINT IF EXISTS user_dashboard_note_importance_check;
ALTER TABLE IF EXISTS user_dashboard_note ADD CONSTRAINT user_dashboard_note_importance_check
    CHECK (importance IN ('high', 'medium', 'low'));
ALTER TABLE IF EXISTS user_dashboard_note ADD COLUMN IF NOT EXISTS sort_order DOUBLE PRECISION NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS ix_user_dashboard_note_dates ON user_dashboard_note(effective_date, expiration_date);
CREATE INDEX IF NOT EXISTS ix_user_dashboard_note_sort ON user_dashboard_note(sort_order);

-- =====================================================
-- 2026-08-10 -- Buy-signal advisory warnings (NOT a change to
-- consolidated_action/final_code -- annotation only, same spirit as
-- low_confidence above). etl/derive_actionable.py populates both.
-- warn_not_at_lrr: TRUE when a buy-tier row's low_lrr (ref_trig_atomic_rule
-- id=30, drv_cat_atomic_input.low_lrr, already-configured/tunable) != 3
-- (3 = at/below LRR; 1/2 = progressively clear of it). User: "I should only
-- buy a stock if above trade/trend and at LRR" -> "can we have them as
-- warnings in case of buys instead of adding a concrete rule?"
-- warn_added_this_leg: TRUE when a real Buy transaction (hist_cst.action=
-- 'Buy' / hist_ft.action_kind='BUY') already happened for this symbol
-- since the most recent date its price closed at/above TRR ("this leg").
-- Uses actual transaction imports, not app-logged actions, per user: "use
-- my actual buy imports (i am not using logged actions)".
-- =====================================================
ALTER TABLE IF EXISTS drv_actionable
    ADD COLUMN IF NOT EXISTS warn_not_at_lrr BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE IF EXISTS drv_actionable
    ADD COLUMN IF NOT EXISTS warn_added_this_leg BOOLEAN NOT NULL DEFAULT FALSE;

-- =====================================================
-- 2026-08-12 -- Stop-level logic replaced with Trade/Trend persistence
-- signal (etl/derive_actionable.py::_compute_stop_signal, was
-- _compute_stop). Old formula was a single blended $ price
-- (MAX(trade_line, price*(1-stop_pct))); replaced because a same-day dip
-- below the line was too easy to whipsaw. New logic requires the condition
-- to hold on each of the last 3 as_of_dates (drv_technicals history) before
-- firing, and reports which line broke instead of a price:
--   price below Trade line 3 days running   -> 'TD STM' (Sell To Min)
--   price below Trend line 3 days running   -> 'TN SA'  (Sell All, wins
--                                               over TD STM if both true --
--                                               Trend break is the more
--                                               severe condition)
--   price above Trade line 3 days running   -> 'TD BMN' (Buy Min)
--   otherwise / not enough history          -> NULL
-- stop_level (the old $ price) is retired -- always NULL going forward, left
-- in place for any historical rows/exports that still reference it.
-- stop_breached keeps its existing meaning (held row, ADD/INCREASE
-- downgrade+suppress) but is now driven by stop_signal IN ('TD STM','TN SA')
-- instead of last_price < stop_level.
-- =====================================================
ALTER TABLE IF EXISTS drv_actionable
    ADD COLUMN IF NOT EXISTS stop_signal TEXT;

-- =====================================================
-- 2026-08-14 -- Long-term conviction hold (analyst call notes, e.g. Hedgeye
-- "the Call"). User: "I have stocks I should accumulate for the long term
-- based on analyst notes (ex: TXG, BJRI) — I shouldn't be selling based on
-- short-term fluctuations." Manual entry only (no note_repo auto-suggest
-- yet). One row per thesis; a partial unique index caps a symbol at one
-- ACTIVE hold at a time so the derive-time join below is unambiguous.
-- Annotation only, same spirit as low_confidence above — conviction_hold /
-- conviction_note never change consolidated_action/trig_action/final_code.
-- etl/derive_actionable.py populates both columns from the ACTIVE row (if
-- any) per symbol. UI: web/actionable.js renders a "LT" badge + the
-- add/close form lives in the drilldown modal (web/actionable.html).
-- =====================================================
CREATE TABLE IF NOT EXISTS ref_conviction_hold (
    id            BIGSERIAL PRIMARY KEY,
    tos_symbol    TEXT NOT NULL,
    thesis_note   TEXT NOT NULL,
    target_date   DATE,
    added_at      TIMESTAMP NOT NULL DEFAULT now(),
    status        TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'CLOSED_WIN', 'CLOSED_LOSS', 'EXPIRED')),
    closed_at     TIMESTAMP,
    closed_note   TEXT
);
CREATE INDEX IF NOT EXISTS ix_ref_conviction_hold_symbol ON ref_conviction_hold(tos_symbol);
CREATE UNIQUE INDEX IF NOT EXISTS ux_ref_conviction_hold_one_active
    ON ref_conviction_hold(tos_symbol) WHERE status = 'ACTIVE';

ALTER TABLE IF EXISTS drv_actionable
    ADD COLUMN IF NOT EXISTS conviction_hold BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE IF EXISTS drv_actionable
    ADD COLUMN IF NOT EXISTS conviction_note TEXT;

-- =====================================================
-- 2026-08-15 -- ref_vlm_intraday_curve: empirical intraday volume-completion
-- curve, replacing the flat linear assumption in drv_technicals.vlm_projected
-- (etl/derive.py::_derive_technicals_impl). User: "if the volume is doubled
-- in a few minutes then intraday calc will not be correct... I need proper
-- values otherwise no point in using it."
--
-- Old formula: volume_so_far * 390 / minutes_elapsed_since_open (assumes a
-- flat, constant trading pace all day). Measured against this system's own
-- history (55,487 symbol-days across 52 distinct days, docs/pvv_logic.md):
-- only ~67% of a day's total volume has typically happened with 30 minutes
-- left in the session -- the closing auction alone is roughly a third of a
-- typical day's volume. The flat assumption chronically UNDER-projects the
-- full-day total at every point in the day, not just near the close.
--
-- One row per 30-minute bucket (minutes since 9:30 open); median_fraction =
-- typical share of the day's eventual total volume reached by then, from
-- hist_tl history. Computed/refreshed by etl/derive_vlm_intraday_curve.py
-- -- a periodic tunable-table refresh (grows more reliable as more trading
-- days accumulate), not part of the daily derive_all() cascade. Runs
-- automatically once a day via etl/scheduler.py's nightly job
-- (run_nightly_outcomes) whenever the scheduler is running; can also be run
-- by hand (python -m etl.derive_vlm_intraday_curve). Full TRUNCATE+rebuild
-- each run, no history kept (same spirit as etl/refresh_ref.py).
-- =====================================================
CREATE TABLE IF NOT EXISTS ref_vlm_intraday_curve (
    bucket_start_min INTEGER PRIMARY KEY,
    bucket_end_min   INTEGER NOT NULL,
    median_fraction  NUMERIC NOT NULL CHECK (median_fraction > 0 AND median_fraction <= 1),
    n_obs            INTEGER NOT NULL,
    updated_at       TIMESTAMP NOT NULL DEFAULT now()
);

-- =====================================================
-- 2026-08-15 -- Conviction-note direction (HOLD vs AVOID). User: "if I have
-- a note saying don't buy, it should do the same for Buy actions" — mirrors
-- the 2026-08-14 long-term hold ('HOLD': don't sell on short-term noise)
-- with the opposite stance ('AVOID': don't chase a BUY signal on this
-- symbol). Same table, same one-ACTIVE-note-per-symbol constraint, same
-- annotation-only contract — direction never changes consolidated_action/
-- trig_action/final_code, it only changes which side (buy vs sell) the UI
-- badges as a conflict. etl/derive_actionable.py carries the direction
-- through to drv_actionable.conviction_direction; web/actionable.js renders
-- the AVOID conflict badge on BUY/ADD/INCREASE rows the same way the HOLD
-- conflict badge renders on SELL/REDUCE rows.
-- =====================================================
ALTER TABLE IF EXISTS ref_conviction_hold
    ADD COLUMN IF NOT EXISTS direction TEXT NOT NULL DEFAULT 'HOLD'
        CHECK (direction IN ('HOLD', 'AVOID'));

ALTER TABLE IF EXISTS drv_actionable
    ADD COLUMN IF NOT EXISTS conviction_direction TEXT;

-- 2026-12-09 -- third direction 'PIPELINE' (stocks you plan to buy later, e.g. 2027). Informational:
-- no conflict warning either way; a Buy-side Final Call on it is marked "planned buy".
ALTER TABLE ref_conviction_hold DROP CONSTRAINT IF EXISTS ref_conviction_hold_direction_check;
ALTER TABLE ref_conviction_hold ADD CONSTRAINT ref_conviction_hold_direction_check
    CHECK (direction IN ('HOLD', 'AVOID', 'PIPELINE'));

-- =====================================================
-- 2026-08-15 -- IV Ratio (A_IVRatio), user's own ThinkOrSwim IV-spike/
-- normalize study exported as a TOSD custom column (last column,
-- header "A_IVRatio"), replacing the cross-sectional IV-percentile term in
-- the Actionable buy-tradability score. User: "IV can be high while price
-- is going up or it can cause stock to go down" — a cross-sectional
-- percentile ("this stock's IV ranks in the 90th pctile among all stocks")
-- lumps together structurally-high-IV names (nothing unusual happening)
-- with names that just had a genuine event-driven spike, which is why the
-- percentile-bucket approach showed a fat downside tail despite a good
-- mean (see docs/pvv_logic.md-style investigation in the 2026-08-15 memory
-- notes). IV Ratio is self-relative instead: current 4-day-smoothed IV vs
-- a dynamic 63-day trailing average of the SAME symbol's own IV (excludes
-- the 5 days right before a detected spike so the baseline doesn't get
-- contaminated by the spike itself; switches to the full 63-day average
-- once "spiked" so the ratio decays back toward 1 as the spike fades).
-- ratio < 1 = below its own normal range; 1-1.15 = normal; > 1.15 = spiked
-- ("the red line"), per the user's own script. Raw value only — no
-- normalization/derivation on our side, ToS computes it with its own full
-- chart history so it's already meaningful the day it starts exporting
-- (unlike our hist_td, which only has ~124 days for most symbols).
-- etl/mappings.py::HIST_MAPS['TD'] column "A_IVRatio" -> hist_td.iv_ratio;
-- threaded through etl/derive.py::_derive_technicals_impl same path as
-- iv_percentile -> drv_technicals.iv_ratio -> api/routers/dash.py's
-- actionable query -> web/actionable.js::_buyTradabilityScore's IV term.
-- =====================================================
ALTER TABLE IF EXISTS hist_td
    ADD COLUMN IF NOT EXISTS iv_ratio NUMERIC;
ALTER TABLE IF EXISTS drv_technicals
    ADD COLUMN IF NOT EXISTS iv_ratio NUMERIC;

-- =====================================================
-- 2026-08-18: drv_symbol_tier — daily export-frequency tier per symbol
-- (user-directed design, TOS-export right-sizing analysis, no task number).
-- tier=1 (export/refresh daily) if held OR active_90d (drv_actionable fired
-- a real consolidated_action in the trailing 90 days) OR
-- hedgeye_directional_90d (a directional -- not NEUTRAL -- Hedgeye
-- call/stance/side/outlook across hist_call/hist_hedgeye_stance/
-- hist_call_top5/hist_rta/hist_etfchg/hist_rr in the trailing 90 days).
-- Else tier=2 (weekly). `reason` records whichever rule fired, in that
-- priority order, or 'dormant'. Idempotent: DELETE WHERE as_of_date=D then
-- INSERT (etl/derive_symbol_tier.py). Purely descriptive today -- does not
-- yet drive any actual TOS watchlist sync.
-- =====================================================
CREATE TABLE IF NOT EXISTS drv_symbol_tier (
    as_of_date  DATE     NOT NULL,
    tos_symbol  TEXT     NOT NULL,
    tier        SMALLINT NOT NULL,
    reason      TEXT     NOT NULL,
    derived_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (as_of_date, tos_symbol)
);
CREATE INDEX IF NOT EXISTS ix_drv_symbol_tier_symbol
    ON drv_symbol_tier(tos_symbol, as_of_date);
CREATE INDEX IF NOT EXISTS ix_drv_symbol_tier_tier
    ON drv_symbol_tier(as_of_date, tier);

-- =====================================================
-- 2026-08-18: ref_watchlist_assignment — persisted, STABLE symbol -> WL
-- number mapping for etl/generate_watchlist_files.py. Not date-keyed (ref_*,
-- not drv_*) -- a symbol keeps its assigned wl_number across runs as long as
-- it stays in scope, so day-to-day regeneration doesn't reshuffle everyone's
-- number just because one new symbol got inserted alphabetically ahead of
-- them. A symbol falling out of scope (demoted tier) frees its slot for
-- later reassignment. See generate_watchlist_files.py's own docstring for
-- the full reconciliation algorithm.
-- =====================================================
CREATE TABLE IF NOT EXISTS ref_watchlist_assignment (
    tos_symbol   TEXT PRIMARY KEY,
    wl_number    INTEGER  NOT NULL,
    tier         SMALLINT NOT NULL,
    assigned_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ix_ref_watchlist_assignment_wl
    ON ref_watchlist_assignment(wl_number);

-- 2026-08-18: ref_pending_tos_removal -- symbols _reconcile_assignment()
-- dropped from ref_watchlist_assignment (fell out of tier scope), that
-- the user still needs to manually remove from the real TOS watchlist
-- (LoadWatchlists.py/ImportAdditions.py only ever ADD, never remove).
-- Acts as the "sticky" half of the tiering design: the symbol keeps
-- exporting daily in TOS until the user actually removes it there, not
-- the moment our own tier reassessment drops it. Populated by
-- etl/generate_watchlist_files.py; consumed by removals.csv + the
-- monthly housekeeping reminder (see meta_warning). Auto-clears both
-- when the symbol drops out of hist_td (removed in TOS, confirmed) and
-- when it re-qualifies for tier 1 before removal (cancelled) -- see
-- generate_watchlist_files.py for both checks, no manual /ref cleanup.
CREATE TABLE IF NOT EXISTS ref_pending_tos_removal (
    tos_symbol   TEXT PRIMARY KEY,
    wl_number    INTEGER  NOT NULL,
    tier         SMALLINT NOT NULL,
    removed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('tos_removal_list_enabled', 'true',
     'When true, generate_watchlist_files.py writes removals.csv from '
     'ref_pending_tos_removal and the monthly housekeeping reminder fires. '
     'When false, pending removals still get tracked, just not surfaced.')
ON CONFLICT (setting_name) DO NOTHING;

-- =====================================================
-- 2026-08-20 -- Proximity-to-stop, in standard deviations (Action popup
-- audit item #8). stop_signal/stop_breached (2026-08-12 above) only fire
-- AFTER a Trade/Trend-line crossover already happened -- reactive, no
-- early warning while a held position is still drifting toward its line.
-- Raw % distance to the line was rejected: a stock's normal day-to-day
-- wiggle scales with its own volatility, so a 2% gap is nothing for a
-- name that routinely moves 2% intraday and a real warning for a quiet
-- one. hv (ThinkOrSwim's own HistoricalVolatility, hist_td.historical_vol
-- -- literally the annualized stddev of the stock's own daily returns) is
-- un-annualized into a daily $ move (last_price * hv / SQRT(252)) and used
-- to express the gap in units of that stock's own normal daily noise.
-- stop_proximity_sd: signed distance, in standard deviations, from
--   last_price to the NEARER of the Trade/Trend line the price is
--   currently on the safe (above) side of. NULL when not held, already
--   breached (stop_signal covers that), or hv/line data is missing.
-- stop_proximity_line: which line stop_proximity_sd is measured against
--   ('TD' or 'TN') -- the Trend line is the more severe break (see
--   _compute_stop_signal), so ties/near-ties prefer reporting 'TN'.
-- Computed in etl/derive_actionable.py alongside stop_signal.
-- =====================================================
ALTER TABLE IF EXISTS drv_actionable
    ADD COLUMN IF NOT EXISTS stop_proximity_sd NUMERIC;
ALTER TABLE IF EXISTS drv_actionable
    ADD COLUMN IF NOT EXISTS stop_proximity_line TEXT;

-- 2026-08-20: trade_line_value/trend_line_value -- today's raw Trade/Trend
-- line values (drv_technicals.a_trade_value/a_trend_value), unconditional
-- (every row, not just held/breached) so the UI can show the actual $
-- price a stop was breached at ("Stop breached -- TD STM, Trade line
-- $63.20") instead of just the crossover code with no number. Same
-- _trade_val/_trend_val lookups already loaded in
-- etl/derive_actionable.py for _compute_stop_signal, no new query.
ALTER TABLE IF EXISTS drv_actionable
    ADD COLUMN IF NOT EXISTS trade_line_value NUMERIC;
ALTER TABLE IF EXISTS drv_actionable
    ADD COLUMN IF NOT EXISTS trend_line_value NUMERIC;

-- =====================================================
-- 2026-09-02 -- ref_watch: intraday "watch this and tell me" feature,
-- separate from ref_conviction_hold (that's a standing long-term thesis;
-- this is a same-day price/level alert). User: "when i going through the
-- stocks in the morning, i want to wait until and take action on the
-- stocks before closing again there based on the price going up or down
-- or regardless." Mirrors ref_conviction_hold's shape (one row per
-- symbol, partial unique index caps one ACTIVE watch per symbol, UI badge
-- + quick-add popover) but is intentionally NOT baked into
-- drv_actionable/the derive cascade -- this is ephemeral same-day state,
-- read live via a LATERAL join in get_actionable (api/routers/dash.py),
-- not a historical annotation worth keeping in derived snapshots.
--
-- Trigger config is any combination of the 6 columns below; ALL left
-- unset means a plain "remind me regardless" (no condition -- flagged
-- triggered immediately at creation, see the POST handler). baseline_* is
-- a snapshot of price/LRR/TRR/Trade-line/Trend-line at the moment the
-- watch was created; a level trigger (LRR/TRR/trade/trend/trigger_price)
-- fires on a genuine CROSSING -- current price sits on the opposite side
-- of the current level from where baseline_price sat relative to the
-- baseline level -- not merely "already past it" (etl/derive_watch.py
-- _crossed()). trigger_pct is a plain magnitude threshold (% move from
-- baseline_price), no crossing concept needed -- but IS direction-specific
-- (trigger_pct_dir, added below 2026-09-02), unlike the level triggers.
--
-- Checked every ~minute by etl/scheduler.py's maybe_check_watches() (via
-- etl/derive_watch.py::check_watches) while a watch is ACTIVE and
-- triggered_at IS NULL; once a condition fires, triggered_at/
-- triggered_reason are stamped and it stays put (no more re-checking).
-- Once/day, near close (ref_settings.watch_digest_hour, default 15 =
-- 3pm), maybe_send_watch_digest() emails ONE combined message listing
-- every triggered-and-unreviewed watch (etl/notify.py::send_email) --
-- skipped entirely if nothing qualifies, which is also how "already
-- reviewed it in the evening" suppresses the email: marking a watch
-- reviewed via the panel (PATCH .../{id} {reviewed:true}) removes it from
-- that email's WHERE clause before the digest job ever runs.
-- =====================================================
CREATE TABLE IF NOT EXISTS ref_watch (
    id                BIGSERIAL PRIMARY KEY,
    tos_symbol        TEXT NOT NULL,
    added_at          TIMESTAMP NOT NULL DEFAULT now(),
    note              TEXT,
    baseline_price    NUMERIC,
    baseline_lrr      NUMERIC,
    baseline_trr      NUMERIC,
    baseline_trade    NUMERIC,
    baseline_trend    NUMERIC,
    trigger_pct       NUMERIC,
    trigger_lrr       BOOLEAN NOT NULL DEFAULT FALSE,
    trigger_trr       BOOLEAN NOT NULL DEFAULT FALSE,
    trigger_trade     BOOLEAN NOT NULL DEFAULT FALSE,
    trigger_trend     BOOLEAN NOT NULL DEFAULT FALSE,
    trigger_price     NUMERIC,
    status            TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'CLOSED')),
    triggered_at      TIMESTAMP,
    triggered_reason  TEXT,
    emailed_at        TIMESTAMP,
    reviewed_at       TIMESTAMP,
    closed_at         TIMESTAMP
);
CREATE INDEX IF NOT EXISTS ix_ref_watch_symbol ON ref_watch(tos_symbol);
CREATE UNIQUE INDEX IF NOT EXISTS ux_ref_watch_one_active
    ON ref_watch(tos_symbol) WHERE status = 'ACTIVE';

INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('watch_digest_hour', '15',
     'Local hour (0-23) after which the once-daily combined watch-trigger '
     'email fires, same clock the scheduler machine uses for '
     'outcomes_compute_hour. Default 15 (3pm) -- "before close".')
ON CONFLICT (setting_name) DO NOTHING;

-- 2026-11-18, user: alert when the stock's Actionable Final Call TURNS Buy or Sell (drv_actionable.final_side).
-- trigger_call = 'BUY' | 'SELL' (any buy-side / sell-side call). With other triggers set, both must hold (AND).
-- call_armed: TRUE once the call has been seen NOT on the target side since the watch was made, so a call that is
-- already Sell when you start the watch fires only after it has left Sell and come back (a genuine new turn).
ALTER TABLE ref_watch ADD COLUMN IF NOT EXISTS trigger_call TEXT;
ALTER TABLE ref_watch ADD COLUMN IF NOT EXISTS call_armed BOOLEAN NOT NULL DEFAULT FALSE;

-- 2026-12-18, user: a watch says what to DO when it fires ("buy when it drops"), chosen from a list, not typed in the note.
-- action = 'BUY' | 'SELL' (NULL = just a reminder), action_amount = optional dollars. Information only: nothing trades or books a Done.
-- A watch has no expiry: it stays ACTIVE across days until it fires and is stopped / reviewed.
ALTER TABLE ref_watch ADD COLUMN IF NOT EXISTS action TEXT CHECK (action IN ('BUY', 'SELL'));
ALTER TABLE ref_watch ADD COLUMN IF NOT EXISTS action_amount NUMERIC;

-- 2026-12-23, user: buy-back note after "Trim to 1 share": fires again on EVERY day the price is below the previous close,
-- until the stock is bought back (etl/derive_watch.py::check_down_day).
ALTER TABLE ref_watch ADD COLUMN IF NOT EXISTS down_day BOOLEAN NOT NULL DEFAULT FALSE;

-- 2026-12-23, user: a watch with no end date also stops when the stock drops off BOTH the Hedgeye lists and the My list.
-- was_listed = seen on one of them since the watch was made (a stock never listed is not closed by this rule).
ALTER TABLE ref_watch ADD COLUMN IF NOT EXISTS was_listed BOOLEAN NOT NULL DEFAULT FALSE;

-- 2026-12-18, user: (1) start_mode NOW = count from the current price (default end date: today); CLOSE = count from today's closing
-- price (default: no end date). A CLOSE watch is pending (started_at NULL) until a newer close lands past start_anchor.
-- (2) account = the account the watch is about (NULL = any); the watch closes by itself when that account buys / sells the stock
-- (baseline_qty = shares held at save time) or the stock is added to that account's planner. closed_reason says why.
-- (3) expires_on = optional last day; an unfired watch closes after it.
ALTER TABLE ref_watch ADD COLUMN IF NOT EXISTS start_mode TEXT NOT NULL DEFAULT 'NOW' CHECK (start_mode IN ('NOW', 'CLOSE'));
ALTER TABLE ref_watch ADD COLUMN IF NOT EXISTS start_anchor DATE;
ALTER TABLE ref_watch ADD COLUMN IF NOT EXISTS started_at TIMESTAMP;
ALTER TABLE ref_watch ADD COLUMN IF NOT EXISTS expires_on DATE;
ALTER TABLE ref_watch ADD COLUMN IF NOT EXISTS account TEXT;
ALTER TABLE ref_watch ADD COLUMN IF NOT EXISTS baseline_qty NUMERIC;
ALTER TABLE ref_watch ADD COLUMN IF NOT EXISTS closed_reason TEXT;
UPDATE ref_watch SET started_at = added_at WHERE started_at IS NULL AND start_mode = 'NOW';

-- 2026-09-02: trigger_pct direction. User: "% move should be specific
-- direction either up or down" -- trigger_pct was a magnitude threshold
-- (fired on a move of that size either way); now paired with an explicit
-- UP/DOWN so "notify me if it drops 4%" and "notify me if it rallies 4%"
-- are two different watches, not the same one. Required whenever
-- trigger_pct is set (etl/derive_watch.py::check_watches and the POST
-- handler both enforce this -- see api/routers/dash.py).
ALTER TABLE IF EXISTS ref_watch
    ADD COLUMN IF NOT EXISTS trigger_pct_dir TEXT
        CHECK (trigger_pct_dir IN ('UP', 'DOWN'));

-- 2026-09-08: per-quad ISOLATED stance. macronet/macro_action (above) are
-- the REAL blended near/far-window score -- how much each quad's outlook
-- currently matters, weighted by how likely/soon it is. quad{1..4}_net is
-- a different question: "if Quad N were 100% certain (ignoring the real
-- window blending entirely), what would this symbol's sector/asset-class/
-- style membership net out to?" -- computed the same way (etl/
-- derive_macro.py::_membership_net) but against a one-hot quad_pcts
-- instead of the real monthly/quarterly probability mix. Feeds the
-- Universe screen's Q1-Q4 "favorable" filter (net > 0 = bullish for that
-- quad) -- see web/universe.js's own quadN_net comment. User: "add
-- Q1|Q2|Q3|Q4 filter -> show the stocks or factors based on quad
-- favorable".
ALTER TABLE IF EXISTS drv_macro_score ADD COLUMN IF NOT EXISTS quad1_net NUMERIC;
ALTER TABLE IF EXISTS drv_macro_score ADD COLUMN IF NOT EXISTS quad2_net NUMERIC;
ALTER TABLE IF EXISTS drv_macro_score ADD COLUMN IF NOT EXISTS quad3_net NUMERIC;
ALTER TABLE IF EXISTS drv_macro_score ADD COLUMN IF NOT EXISTS quad4_net NUMERIC;

-- =====================================================
-- 2026-09-21 -- TASK_142: freshness contracts for computed analytics.
-- `drv_rule_outcome` sat un-refreshed for over two months (TASK_138) while
-- every screen fed by it rendered as if current -- a stale computed number
-- renders identically to a fresh one, and nothing watched for it. This is
-- the third such incident (ref_vlm_intraday_curve 2026-08-15,
-- drv_inferred_action 2026-09-13). `daily_health_check.py`'s six checks all
-- watch INPUTS (did the files arrive, are there gaps); this table lets a
-- computed OUTPUT declare its own contract so a seventh check
-- (_check_stale_analytics) can watch it too.
--
-- `maturity_lag_days` is the *expected* structural lag before a table can
-- possibly be current (e.g. drv_rule_outcome can never be closer than ~20
-- trading days to the anchor -- a 20d forward return needs 20 future days
-- of price). Breach condition (computed in etl/analytics_freshness.py):
--   (anchor_date - MAX(date_column)) > (maturity_lag_days + max_lag_days)
-- A table with zero rows is always a breach (the cold-start case this
-- whole task exists to catch).
-- =====================================================
CREATE TABLE IF NOT EXISTS ref_freshness_contract (
    table_name          TEXT PRIMARY KEY,
    date_column         TEXT NOT NULL,
    max_lag_days        INT NOT NULL,
    maturity_lag_days   INT NOT NULL DEFAULT 0,
    refreshed_by        TEXT NOT NULL,
    screen              TEXT,
    severity            TEXT NOT NULL DEFAULT 'warning'
        CHECK (severity IN ('warning', 'critical')),
    is_active           BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at          TIMESTAMP NOT NULL DEFAULT now()
);

-- =====================================================
-- 2026-09-21 -- TASK_140: rank the six outlook sources (RR/SSS/CALL/II/PS/
-- ETF) by measured buy-family edge instead of a hand-typed SOURCE_ORDER
-- dict. Released by TASK_139's revalidation (A4 HELD across two windows --
-- docs/audit/signal_validation_2026-09.md). `static_rank` is seeded with
-- today's etl/derive_actionable.py::SOURCE_ORDER values exactly -- this row
-- set IS the rollback anchor for 'static' mode.
--
-- ref_settings.source_order_mode ('static' default / 'measured') is the
-- only switch. 'static' = today's behaviour, byte for byte -- see
-- etl/derive_actionable.py::_order(). RTA/TOP5/SSSCHG/RTAINFO/MACROSHOW are
-- NOT in this table -- their ranks encode "same-day trigger beats a
-- standing weekly list" (a timing rule), not an edge claim, and are
-- unaffected by either mode.
-- =====================================================
CREATE TABLE IF NOT EXISTS ref_source_precedence (
    source_code     TEXT PRIMARY KEY,
    static_rank     INT NOT NULL,
    measured_rank   INT,
    buy_edge_20d    NUMERIC,
    n               INT,
    updated_at      TIMESTAMP NOT NULL DEFAULT now()
);

INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('source_order_mode', 'static',
     'TASK_140: winner-contest source ranking. static = hand-typed '
     'SOURCE_ORDER (today''s behaviour, unchanged). measured = rank the six '
     'outlook sources (RR/SSS/CALL/II/PS/ETF) by their own measured '
     'buy-family edge_20d (ref_source_precedence.measured_rank), falling '
     'back to static_rank when n<30. Defaults OFF -- flipping it is a '
     'user decision, not automatic.')
ON CONFLICT (setting_name) DO NOTHING;

-- winning_source_rank = the rank value actually used to pick the winner
-- (static_rank under 'static' mode, COALESCE(measured_rank,static_rank)
-- under 'measured'). winning_source_edge = the winning source's measured
-- buy_edge_20d (informational -- populated whenever ref_source_precedence
-- has one, regardless of mode) so a 'static'-mode history can still be
-- scored afterwards against what 'measured' mode would have used.
ALTER TABLE IF EXISTS drv_actionable ADD COLUMN IF NOT EXISTS winning_source_rank INT;
ALTER TABLE IF EXISTS drv_actionable ADD COLUMN IF NOT EXISTS winning_source_edge NUMERIC;

-- =====================================================
-- 2026-09-21 -- TASK_141: stop unproven SELL rules winning the row (enforce,
-- don't just annotate). `docs/audit/loss_diagnosis_2026-07.md` §B: every
-- SELL-direction composite rule with fires>=20 has negative direction-
-- adjusted edge (v_unproven_sell_rules, 30/30 as of July, still ~76-78% of
-- rules with enough new-half fires as of the 2026-09 revalidation --
-- docs/audit/signal_validation_2026-09.md §E). TASK_118 Part A responded
-- with drv_actionable.low_confidence -- annotation only, consolidated_action
-- never changed. Released by TASK_139 (SELL-side HELD across two windows).
--
-- ref_settings.unproven_sell_mode ('annotate' default / 'suppress') is the
-- only switch. 'annotate' = today's behaviour, byte for byte -- see
-- etl/derive_actionable.py (the group_candidates filter right before the
-- winner sort, and _compute_final_call's sell-confidence downgrade).
-- 'suppress': a row whose ONLY sell-side evidence is an unproven rule
-- (the existing low_confidence condition, reused -- not re-classified)
-- has those candidates excluded from the winner contest; the original
-- action + rule ids stay visible in source_actions/triggered_group_ids.
-- =====================================================
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('unproven_sell_mode', 'annotate',
     'TASK_141: enforcement of unproven SELL rules. annotate = today''s '
     'behaviour (low_confidence flag only, consolidated_action never '
     'changed). suppress = a row whose only sell-side evidence is an '
     'unproven rule (v_unproven_sell_rules) is excluded from the winner '
     'contest -- resolves to the next candidate or HOLD, never a '
     'synthesized action. Defaults OFF -- flipping it is a user decision.')
ON CONFLICT (setting_name) DO NOTHING;

-- Set TRUE when 'suppress' mode actually removed a candidate for this row
-- (i.e. low_confidence was true AND at least one REMOVE/REDUCE candidate
-- was excluded) -- lets the effect be scored afterwards, the same reason
-- winning_source_rank/edge exist above.
ALTER TABLE IF EXISTS drv_actionable
    ADD COLUMN IF NOT EXISTS unproven_sell_suppressed BOOLEAN NOT NULL DEFAULT FALSE;

-- =====================================================
-- 2026-09-21 -- TASK_143/144/146/147: "Market Read" -- theme map, source
-- breadth, theme stance, SSS sector breadth (rows AND analyst books). See
-- docs/market_state_factor_sss_design.md (Addendum A-H). Display +
-- measurement only -- nothing here feeds derive_actionable.py/ref_trig_*.
-- =====================================================

-- TASK_143 -- hand-curated symbol -> theme map, ~90 rows. source_code
-- because the same idea has a different symbol per feed (RR 'USD' vs ETF
-- 'DBMF'). inverted: TRUE for a source symbol whose own outlook is the
-- OPPOSITE polarity of the theme (RR FX crosses quoted vs USD -- EUR/USD
-- BEARISH means USD bullish). quad_category/quad_sub_category is the
-- ref_quad_outlook(category, sub_category) key this member's theme maps to
-- for the Quad column (api/_helpers.py::compute_quad_monthly_stance) -- a
-- join, never a second hand-typed map. Stocks (SSS, CALL) are NOT seeded
-- here -- they map to themes via ref_sector at derive time.
CREATE TABLE IF NOT EXISTS ref_symbol_theme (
    symbol            TEXT NOT NULL,
    source_code       TEXT NOT NULL,   -- 'RR' | 'ETF' | 'PS'
    theme             TEXT NOT NULL,
    weight            NUMERIC NOT NULL DEFAULT 1,
    inverted          BOOLEAN NOT NULL DEFAULT FALSE,
    quad_category     TEXT,
    quad_sub_category TEXT,
    PRIMARY KEY (symbol, source_code, theme)
);

-- TASK_143 -- breadth per source per date: net bull-bear, idempotent
-- (DELETE WHERE as_of_date=D -> INSERT). as_of_date = the effective date of
-- the source's own latest snapshot (same MAX(anchor, latest source
-- snapshot) convention the Hedgeye panel already uses -- these Hedgeye
-- lists routinely lead the TOSD anchor). flips_vs_prior is RR-only (count
-- of symbols whose outlook differs from the prior RR snapshot); NULL for
-- every other source_code.
CREATE TABLE IF NOT EXISTS drv_source_breadth (
    as_of_date      date NOT NULL,
    source_code     text NOT NULL,     -- RR | ETF | PS | SSS | CALL
    snapshot_date   date,
    n_bull          integer,
    n_bear          integer,
    n_neutral       integer,
    net             integer,
    n_total         integer,
    flips_vs_prior  integer,
    derived_at      timestamp NOT NULL DEFAULT now(),
    PRIMARY KEY (as_of_date, source_code)
);

-- TASK_143 -- one row per theme per date: what each list says, the vote,
-- the live price breadth, and the Quad playbook's own stance for the same
-- category (never hard-coded -- api/_helpers.py::compute_quad_monthly_
-- stance). rr/etf/ps/sss/call in {'B','S','N','M','-'}. price_pct/n_above/
-- n_tracked reuse the exact breadth query behind GET /api/actionable/
-- quad-rotation (api/routers/dash.py::get_quad_rotation). stance = majority
-- of RR/ETF/PS/SSS (CALL never votes, Addendum D). quad_conflict = stance
-- and quad_says both non-neutral and opposite.
CREATE TABLE IF NOT EXISTS drv_theme_stance (
    as_of_date      date NOT NULL,
    theme           text NOT NULL,
    rr              text,
    etf             text,
    ps              text,
    sss             text,
    call            text,
    price_pct       numeric,
    price_n_above   integer,
    price_n_tracked integer,
    stance          text,             -- 'B' | 'S' | 'N' | 'M'
    agree_n         integer,
    trend_1w        text,             -- 'up' | 'down' | 'flat'
    trend_4w        text,
    quad_says       text,             -- BULLISH | BEARISH | NEUTRAL | NULL (n/a)
    quad_conflict   boolean,
    members         jsonb,
    derived_at      timestamp NOT NULL DEFAULT now(),
    PRIMARY KEY (as_of_date, theme)
);

-- TASK_144 -- SSS sector breadth: rows (everything on the list) AND
-- analyst books (ranked-idea denominator) side by side, one row per
-- sector per date, plus a sector='_TOTAL' row. book_size carries forward
-- (with book_size_asof stamped) when a sector has no ranked row that week.
CREATE TABLE IF NOT EXISTS drv_sss_breadth (
    as_of_date      date NOT NULL,
    snapshot_date   date,
    sector          text NOT NULL,     -- normalized sector label, or '_TOTAL'
    n_rows          integer,
    n_ranked        integer,
    n_bench         integer,
    n_km            integer,
    book_size       integer,
    book_size_asof  date,
    top3            jsonb,
    avg_strength    numeric,
    median_days_on  numeric,
    n_rows_med13    numeric,
    n_rows_med26    numeric,
    adds            integer,
    removes         integer,
    derived_at      timestamp NOT NULL DEFAULT now(),
    PRIMARY KEY (as_of_date, sector)
);

INSERT INTO ref_freshness_contract
    (table_name, date_column, max_lag_days, maturity_lag_days, refreshed_by, screen, severity)
VALUES
    ('drv_source_breadth', 'as_of_date', 1, 0, 'derive_all', 'market-read', 'warning'),
    ('drv_theme_stance',   'as_of_date', 8, 0, 'derive_all', 'market-read', 'warning'),
    ('drv_sss_breadth',    'as_of_date', 8, 0, 'derive_all', 'market-read', 'warning')
ON CONFLICT (table_name) DO NOTHING;

-- TASK_144 -- CALL long/short split (Addendum D1): July's pooled CALL
-- measurement gave +0.52% (n=7,945); its sell-family alone measured +5.26%
-- (n=82) -- pooling hid the short leg's own edge. `side` comes from each
-- source's own raw signal on that (symbol, snapshot_date), not from the
-- resulting recommended action -- RR/ETF from their own outlook column,
-- CALL from outlook_modifier (its outlook field itself carries the same
-- OCR-style noise TASK_144 found in hist_sss -- 'BEARISH'/'best idea long'
-- co-occur -- so the modifier's own 'long'/'short' substring is checked
-- first and wins). NULL side (PS/SSS/II, single-sided sources) groups as
-- its own row, unchanged from before this split.
DROP VIEW IF EXISTS v_source_edge_scorecard CASCADE;
CREATE VIEW v_source_edge_scorecard AS
WITH px AS (
    SELECT tos_symbol, as_of_date, last_price,
           LEAD(last_price, 5)  OVER w AS p5,
           LEAD(last_price, 20) OVER w AS p20
    FROM drv_ma
    WHERE last_price IS NOT NULL
    WINDOW w AS (PARTITION BY tos_symbol ORDER BY as_of_date)
),
fwd AS (
    SELECT tos_symbol, as_of_date,
           CASE WHEN last_price > 0 AND p5  IS NOT NULL
                THEN (p5  - last_price) / last_price * 100 END AS fwd5,
           CASE WHEN last_price > 0 AND p20 IS NOT NULL
                THEN (p20 - last_price) / last_price * 100 END AS fwd20
    FROM px
),
side AS (
    SELECT snapshot_date, tos_symbol, 'RR'::text AS source_code,
           CASE WHEN outlook = 'BULLISH' THEN 'long'
                WHEN outlook = 'BEARISH' THEN 'short' END AS side
    FROM hist_rr
    UNION ALL
    SELECT snapshot_date, tos_symbol, 'ETF',
           CASE WHEN outlook = 'BULLISH' THEN 'long'
                WHEN outlook = 'BEARISH' THEN 'short' END
    FROM hist_etf
    UNION ALL
    SELECT snapshot_date, tos_symbol, 'CALL',
           CASE WHEN outlook_modifier ILIKE '%short%' THEN 'short'
                WHEN outlook_modifier ILIKE '%long%' THEN 'long'
                WHEN outlook = 'BULLISH' THEN 'long'
                WHEN outlook = 'BEARISH' THEN 'short' END
    FROM hist_call
),
b AS (
    SELECT oa.source_code, oa.action, sd.side,
           CASE WHEN oa.action IN ('ADD','INCREASE') THEN f.fwd5
                WHEN oa.action IN ('REDUCE','REMOVE') THEN -f.fwd5
                ELSE f.fwd5 END AS da5,
           CASE WHEN oa.action IN ('ADD','INCREASE') THEN f.fwd20
                WHEN oa.action IN ('REDUCE','REMOVE') THEN -f.fwd20
                ELSE f.fwd20 END AS da20,
           CASE WHEN oa.action IN ('ADD','INCREASE') THEN (f.fwd20 > 0)
                WHEN oa.action IN ('REDUCE','REMOVE') THEN (f.fwd20 < 0)
                ELSE (f.fwd20 > 0) END AS hit
    FROM drv_outlook_action oa
    JOIN fwd f ON f.tos_symbol = oa.tos_symbol AND f.as_of_date = oa.as_of_date
    LEFT JOIN side sd ON sd.source_code = oa.source_code AND sd.tos_symbol = oa.tos_symbol
        AND sd.snapshot_date = oa.source_snapshot_date
    WHERE oa.action IS NOT NULL AND f.fwd20 IS NOT NULL
)
SELECT source_code, action, side,
       COUNT(*)                          AS n,
       ROUND(AVG(da5)::numeric, 3)       AS edge_5d,
       ROUND(AVG(da20)::numeric, 3)      AS edge_20d,
       ROUND(AVG(hit::int)::numeric, 3)  AS win_rate_20d
FROM b
GROUP BY source_code, action, side;

-- TASK_146 -- Risk Dial positioning gauges (Addendum H). Shipped INACTIVE;
-- the user activates after reviewing the 30-date before/after budget table
-- in DEV_HANDOFF.md. Predicate logic lives in etl/derive_risk_dial.py, per
-- ref_risk_gauge's own convention (weight/active here, condition there).
INSERT INTO ref_risk_gauge (gauge_key, label, weight, is_active, category, notes) VALUES
    ('lists_derisking', 'Hedgeye lists de-risking', 3, FALSE, 'positioning',
     'TASK_146: fires when >=3 of 4 lists (RR macro net, ETF net, PS count, SSS rows) are down >25% vs 4 weeks ago. Threshold ref_settings.rd_lists_derisk_pct.'),
    ('etf_net_short', 'ETF Pro net short', 2, FALSE, 'positioning',
     'TASK_146: fires when ETF Pro longs - shorts <= 0 (drv_source_breadth net).'),
    ('sss_book_collapse', 'SSS long list collapsing', 2, FALSE, 'positioning',
     'TASK_146: fires when SSS _TOTAL rows are down >=40% from their own 4-week high. Threshold ref_settings.rd_sss_collapse_pct.'),
    ('rr_flip_day', 'RR regime-shift day', 1, FALSE, 'positioning',
     'TASK_146: fires when RR flips_vs_prior >=9 within the last 3 sessions. Threshold ref_settings.rd_rr_flip_min.'),
    ('lists_quad_conflict', 'Lists disagree with Quad playbook', 2, FALSE, 'positioning',
     'TASK_146: fires when >=4 themes have quad_conflict=true on the date. Threshold ref_settings.rd_conflict_min.'),
    ('exposed_bear_themes', 'Positioned against the lists', 1, FALSE, 'self',
     'TASK_146: fires when risk $ held in bear-stance themes exceeds 15% of total risk $ (drv_category_perf via ref_symbol_theme). Threshold ref_settings.rd_exposed_pct.')
ON CONFLICT (gauge_key) DO NOTHING;

INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('rd_lists_derisk_pct', '25', 'TASK_146 lists_derisking gauge: %% drop vs 4wk ago that counts as de-risking.'),
    ('rd_sss_collapse_pct', '40', 'TASK_146 sss_book_collapse gauge: %% drop from 4wk high that counts as collapse.'),
    ('rd_rr_flip_min', '9', 'TASK_146 rr_flip_day gauge: min RR outlook flips in one session to count as a regime-shift day.'),
    ('rd_conflict_min', '4', 'TASK_146 lists_quad_conflict gauge: min themes with quad_conflict=true to fire.'),
    ('rd_exposed_pct', '15', 'TASK_146 exposed_bear_themes gauge: %% of risk $ in bear-stance themes that counts as exposed.'),
    ('rd_vix_jump_1d_pct', '9', 'vix_jump gauge: VIX one-day rise (%%) that fires it.'),
    ('rd_vix_jump_3d_pct', '20', 'vix_jump gauge: VIX rise over 3 sessions (%%) that fires it.')
ON CONFLICT (setting_name) DO NOTHING;

-- TASK_146 -- gauge scorecard (report-only): did each gauge fire in the 20
-- sessions before an SPX 20d drawdown >= 5% (hit) vs elsewhere (false
-- alarm). Reuses drv_market_stat.gauges_fired (jsonb array logged by every
-- derive_all run, active gauges only) joined against drv_quote's own SPX
-- forward-20d drawdown.
DROP VIEW IF EXISTS v_risk_gauge_scorecard CASCADE;
CREATE VIEW v_risk_gauge_scorecard AS
WITH spx AS (
    SELECT as_of_date, last_price,
           MIN(last_price) OVER (ORDER BY as_of_date
               ROWS BETWEEN 1 FOLLOWING AND 20 FOLLOWING) AS fwd20_low
    FROM drv_quote WHERE tos_symbol = 'SPX'
),
dd AS (
    SELECT as_of_date,
           (fwd20_low - last_price) / NULLIF(last_price, 0) * 100 AS fwd20_dd
    FROM spx
),
fired AS (
    SELECT m.as_of_date, g->>'key' AS gauge_key, (g->>'fired')::boolean AS fired
    FROM drv_market_stat m, jsonb_array_elements(COALESCE(m.gauges_fired, '[]'::jsonb)) g
)
SELECT f.gauge_key,
       COUNT(*) FILTER (WHERE f.fired AND dd.fwd20_dd <= -5)  AS hits,
       COUNT(*) FILTER (WHERE f.fired AND dd.fwd20_dd > -5)   AS false_alarms,
       COUNT(*) FILTER (WHERE f.fired IS NOT NULL)            AS n_evaluated
FROM fired f
JOIN dd ON dd.as_of_date = f.as_of_date
GROUP BY f.gauge_key;

-- TASK_147 -- validation: does a theme/sector/source-breadth signal predict
-- anything, before Market Read may ever influence an action (Addendum E3).
-- Same direction-adjusted forward-return convention as v_source_edge_
-- scorecard: theme B wants the proxy ETF up, theme S wants it down.
DROP VIEW IF EXISTS v_theme_stance_scorecard CASCADE;
CREATE VIEW v_theme_stance_scorecard AS
WITH proxy AS (
    -- one representative proxy tos_symbol per theme: the ETF-side member
    -- with the highest weight in ref_symbol_theme (falls back to any member).
    SELECT DISTINCT ON (theme) theme, symbol AS proxy_symbol
    FROM ref_symbol_theme
    WHERE source_code = 'ETF'
    ORDER BY theme, weight DESC, symbol
),
px AS (
    SELECT tos_symbol, as_of_date, last_price,
           LEAD(last_price, 5)  OVER w AS p5,
           LEAD(last_price, 20) OVER w AS p20
    FROM drv_ma
    WHERE last_price IS NOT NULL
    WINDOW w AS (PARTITION BY tos_symbol ORDER BY as_of_date)
),
fwd AS (
    SELECT tos_symbol, as_of_date,
           CASE WHEN last_price > 0 AND p5  IS NOT NULL THEN (p5  - last_price) / last_price * 100 END AS fwd5,
           CASE WHEN last_price > 0 AND p20 IS NOT NULL THEN (p20 - last_price) / last_price * 100 END AS fwd20
    FROM px
),
cells AS (
    SELECT ts.as_of_date, ts.theme, 'stance'::text AS cell, ts.stance AS val, ts.agree_n, ts.quad_conflict
    FROM drv_theme_stance ts
    UNION ALL SELECT as_of_date, theme, 'rr',    rr,    agree_n, quad_conflict FROM drv_theme_stance
    UNION ALL SELECT as_of_date, theme, 'etf',   etf,   agree_n, quad_conflict FROM drv_theme_stance
    UNION ALL SELECT as_of_date, theme, 'ps',    ps,    agree_n, quad_conflict FROM drv_theme_stance
    UNION ALL SELECT as_of_date, theme, 'sss',   sss,   agree_n, quad_conflict FROM drv_theme_stance
    UNION ALL SELECT as_of_date, theme, 'call',  call,  agree_n, quad_conflict FROM drv_theme_stance
),
b AS (
    SELECT c.theme, c.cell, c.val,
           CASE WHEN c.agree_n >= 3 THEN '3-4' WHEN c.agree_n = 2 THEN '2' WHEN c.agree_n <= 1 THEN '1' END AS agree_bucket,
           c.quad_conflict,
           CASE WHEN c.val = 'B' THEN f.fwd5  WHEN c.val = 'S' THEN -f.fwd5  END AS da5,
           CASE WHEN c.val = 'B' THEN f.fwd20 WHEN c.val = 'S' THEN -f.fwd20 END AS da20,
           CASE WHEN c.val = 'B' THEN (f.fwd20 > 0) WHEN c.val = 'S' THEN (f.fwd20 < 0) END AS hit
    FROM cells c
    JOIN proxy p ON p.theme = c.theme
    JOIN fwd f ON f.tos_symbol = p.proxy_symbol AND f.as_of_date = c.as_of_date
    WHERE c.val IN ('B','S')
)
SELECT theme, cell, val AS stance, agree_bucket, quad_conflict,
       COUNT(*)                         AS n,
       ROUND(AVG(da5)::numeric, 3)      AS edge_5d,
       ROUND(AVG(da20)::numeric, 3)     AS edge_20d,
       ROUND(AVG(hit::int)::numeric, 3) AS win_rate_20d
FROM b
WHERE da20 IS NOT NULL
GROUP BY GROUPING SETS ((theme, cell, val), (theme, cell, val, agree_bucket), (theme, cell, val, quad_conflict));

-- TASK_147 -- per-sector: does a 4wk change in SSS n_rows / book_size (or
-- their divergence) predict the sector's own proxy ETF forward 20d return.
-- proxy_symbol resolved the same way as v_theme_stance_scorecard, keyed off
-- ref_symbol_theme's Tech/software|Healthcare|... theme members joined via
-- a small sector->theme label match (best-effort; sectors with no clean
-- theme match are simply absent, not silently wrong).
DROP VIEW IF EXISTS v_sss_sector_scorecard CASCADE;
CREATE VIEW v_sss_sector_scorecard AS
WITH sec_proxy AS (
    SELECT DISTINCT ON (sb.sector) sb.sector, rst.symbol AS proxy_symbol
    FROM drv_sss_breadth sb
    JOIN ref_symbol_theme rst ON rst.source_code = 'ETF'
        AND rst.theme = CASE sb.sector
            WHEN 'Software' THEN 'Tech/software'
            WHEN 'Global Tech' THEN 'Semis'
            WHEN 'Healthcare' THEN 'Healthcare'
            WHEN 'Financials' THEN 'Cyclicals'
            WHEN 'Retail' THEN 'Cyclicals'
            WHEN 'Industrials' THEN 'Cyclicals'
            WHEN 'Consumer Staples' THEN 'Defensives'
            WHEN 'Energy' THEN 'Energy'
            ELSE NULL END
    ORDER BY sb.sector, rst.weight DESC
),
hist AS (
    SELECT sector, as_of_date, n_rows, book_size,
           LAG(n_rows, 4)     OVER (PARTITION BY sector ORDER BY as_of_date) AS n_rows_4wk_ago,
           LAG(book_size, 4)  OVER (PARTITION BY sector ORDER BY as_of_date) AS book_4wk_ago
    FROM drv_sss_breadth WHERE sector <> '_TOTAL'
),
px AS (
    SELECT tos_symbol, as_of_date, last_price,
           LEAD(last_price, 20) OVER (PARTITION BY tos_symbol ORDER BY as_of_date) AS p20
    FROM drv_ma WHERE last_price IS NOT NULL
),
b AS (
    SELECT h.sector,
           (h.n_rows - h.n_rows_4wk_ago)::numeric / NULLIF(h.n_rows_4wk_ago, 0) * 100 AS rows_chg_pct,
           (h.book_size - h.book_4wk_ago)::numeric / NULLIF(h.book_4wk_ago, 0) * 100 AS book_chg_pct,
           (h.n_rows < h.n_rows_4wk_ago AND h.book_size >= h.book_4wk_ago) AS divergence,
           (px.p20 - px.last_price) / NULLIF(px.last_price, 0) * 100 AS fwd20
    FROM hist h
    JOIN sec_proxy sp ON sp.sector = h.sector
    JOIN px ON px.tos_symbol = sp.proxy_symbol AND px.as_of_date = h.as_of_date
    WHERE h.n_rows_4wk_ago IS NOT NULL AND h.book_4wk_ago IS NOT NULL
)
SELECT sector,
       COUNT(*) AS n,
       ROUND(CORR(rows_chg_pct, fwd20)::numeric, 3) AS corr_rows_chg_fwd20,
       ROUND(CORR(book_chg_pct, fwd20)::numeric, 3) AS corr_book_chg_fwd20,
       COUNT(*) FILTER (WHERE divergence)           AS n_divergence,
       ROUND(AVG(fwd20) FILTER (WHERE divergence)::numeric, 3) AS avg_fwd20_on_divergence
FROM b
GROUP BY sector;

-- TASK_147 -- does each list's breadth turning (net crossing 0, rows -25%
-- in 4wk, an RR flip-day) precede an SPX 20d drawdown >= 5%.
DROP VIEW IF EXISTS v_source_breadth_scorecard CASCADE;
CREATE VIEW v_source_breadth_scorecard AS
WITH spx AS (
    SELECT as_of_date, last_price,
           MIN(last_price) OVER (ORDER BY as_of_date
               ROWS BETWEEN 1 FOLLOWING AND 20 FOLLOWING) AS fwd20_low
    FROM drv_quote WHERE tos_symbol = 'SPX'
),
dd AS (
    SELECT as_of_date, (fwd20_low - last_price) / NULLIF(last_price, 0) * 100 AS fwd20_dd
    FROM spx
),
sig0 AS (
    SELECT source_code, as_of_date, net, n_total, flips_vs_prior,
           LAG(net) OVER w AS prior_net,
           LAG(n_total, 4) OVER w AS n_total_4wk_ago,
           (COALESCE(flips_vs_prior, 0) >= 9) AS flip_day
    FROM drv_source_breadth
    WINDOW w AS (PARTITION BY source_code ORDER BY as_of_date)
),
sig AS (
    SELECT *, (prior_net IS NOT NULL AND SIGN(net) <> SIGN(prior_net)) AS net_crossed_zero
    FROM sig0
)
SELECT sig.source_code,
       'net_crossed_zero'::text AS turn_type,
       COUNT(*) FILTER (WHERE sig.net_crossed_zero AND dd.fwd20_dd <= -5) AS hits,
       COUNT(*) FILTER (WHERE sig.net_crossed_zero AND dd.fwd20_dd > -5)  AS false_alarms
FROM sig JOIN dd ON dd.as_of_date = sig.as_of_date
GROUP BY sig.source_code
UNION ALL
SELECT sig.source_code, 'rows_down_25pct_4wk',
       COUNT(*) FILTER (WHERE sig.n_total_4wk_ago > 0
           AND (sig.n_total - sig.n_total_4wk_ago)::numeric / sig.n_total_4wk_ago <= -0.25
           AND dd.fwd20_dd <= -5),
       COUNT(*) FILTER (WHERE sig.n_total_4wk_ago > 0
           AND (sig.n_total - sig.n_total_4wk_ago)::numeric / sig.n_total_4wk_ago <= -0.25
           AND dd.fwd20_dd > -5)
FROM sig JOIN dd ON dd.as_of_date = sig.as_of_date
GROUP BY sig.source_code
UNION ALL
SELECT sig.source_code, 'flip_day',
       COUNT(*) FILTER (WHERE sig.flip_day AND dd.fwd20_dd <= -5),
       COUNT(*) FILTER (WHERE sig.flip_day AND dd.fwd20_dd > -5)
FROM sig JOIN dd ON dd.as_of_date = sig.as_of_date
GROUP BY sig.source_code;

-- 2026-09-24 -- Risk Dial gauge: "Quad 2 Overheat" caveat. User: "Generally
-- Quad 2 is good for risk assets but there is a caveat. if inflation/
-- energy/rates all going up too much too fast, it is not good for risk
-- assets." Fires only when the dashboard's own dominant-quad read is Quad 2
-- AND rates + energy + inflation are all trending hot together. Predicate
-- logic: etl/derive_risk_dial.py::_g_quad2_overheat. Shipped ACTIVE (unlike
-- TASK_146's gauges) -- this is a stated market caveat the user already
-- holds as a rule of thumb, not an unvalidated data-mined pattern needing a
-- backtest review first.
--
-- 2026-09-24 follow-up -- first cut used a 10-trading-day %-change
-- threshold per leg (ref_settings rd_quad2_t10yie_bp/rd_quad2_wti_pct/
-- rd_quad2_dgs10_bp); user: "you are only checking today's values. instead
-- can we [use] the tags BULLISH?" -- redesigned to each source's own
-- categorical trend tag instead (10Y+30Y Treasury yield outlook, WTI
-- outlook, Hedgeye Monthly Inflation Nowcast latest-vs-prior), no
-- thresholds left to tune -- the 3 rd_quad2_* settings below are dead,
-- removed.
INSERT INTO ref_risk_gauge (gauge_key, label, weight, is_active, category, notes) VALUES
    ('quad2_overheat', 'Quad 2 overheating (inflation/energy/rates)', 2, TRUE, 'macro',
     'Fires when dominant quad = 2 AND 10Y+30Y Treasury yield outlook = BULLISH AND WTI outlook = '
     'BULLISH AND the Hedgeye Monthly Inflation Nowcast (HE_CPI_NOWCAST) is higher than its prior '
     'reading.')
ON CONFLICT (gauge_key) DO UPDATE SET notes = EXCLUDED.notes;

-- 2026-10-19, user-directed: vol-control/CTA/risk-parity funds sell when SPX 1M realized vol is above 3M AND 1M is rising.
INSERT INTO ref_risk_gauge (gauge_key, label, weight, is_active, category, notes) VALUES
    ('vol_funds_selling', 'Vol funds selling (1M above 3M and rising)', 2, TRUE, 'vol',
     'Fires when SPX 1M realized vol (drv_market_stat.rv21) is above 3M (rv63) AND 1M is higher than 5 sessions ago.')
ON CONFLICT (gauge_key) DO UPDATE SET notes = EXCLUDED.notes;

DELETE FROM ref_settings WHERE setting_name IN
    ('rd_quad2_t10yie_bp', 'rd_quad2_wti_pct', 'rd_quad2_dgs10_bp');

-- 2026-10-09, user-directed: PS-drop rule thresholds (percent).
-- ps_drop_sell_pct: a held symbol dropped from PS is SELL ALL only if price is
-- this far below its close on the PS snapshot date (or RR not Bullish, or
-- price below Trade line); otherwise PS stays silent (HOLD). Backtest: 4 best.
-- premature_drop_up_pct: green "premature drop" pill when price is this far UP
-- since a source dropped the symbol (was hard-coded 5).
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('ps_drop_sell_pct',     '3', 'PS drop: SELL ALL if price is this % below its close on the PS snapshot date'),
    ('premature_drop_up_pct', '3', 'Premature-drop pill when price is up more than this % since the source dropped the symbol')
ON CONFLICT (setting_name) DO NOTHING;

-- 2026-11-30: information-only note after a real-time Sell stops counting (held stocks).
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('rta_sell_note_days', '0', 'Trading days a held stock keeps its real-time Sell note; 0 = no limit')
ON CONFLICT (setting_name) DO NOTHING;

-- =====================================================
-- 2026-10-11 TASK_149 -- Area Driver Rules (docs/area_driver_rules_logic.md).
-- Generalises the cross-asset engine: a rule may now be an ADVISORY area-
-- verdict rule (mode='advisory', verdict set, no target_symbol) that never
-- reaches consolidated_action/trig_action. The one pre-existing rule
-- (BONDS_USD_TRR_GOLD_LRR) stays mode='actionable' exactly as before.
-- =====================================================
ALTER TABLE ref_cross_asset_rule ADD COLUMN IF NOT EXISTS area_key  TEXT;
ALTER TABLE ref_cross_asset_rule ADD COLUMN IF NOT EXISTS verdict   TEXT;
ALTER TABLE ref_cross_asset_rule ADD COLUMN IF NOT EXISTS read_text TEXT;
ALTER TABLE ref_cross_asset_rule ADD COLUMN IF NOT EXISTS severity  TEXT NOT NULL DEFAULT 'warn';
ALTER TABLE ref_cross_asset_rule ADD COLUMN IF NOT EXISTS mode      TEXT NOT NULL DEFAULT 'actionable';
ALTER TABLE ref_cross_asset_rule ALTER COLUMN target_symbol DROP NOT NULL;
ALTER TABLE ref_cross_asset_rule ALTER COLUMN target_action DROP NOT NULL;
ALTER TABLE ref_cross_asset_rule DROP CONSTRAINT IF EXISTS ref_cross_asset_rule_mode_check;
ALTER TABLE ref_cross_asset_rule ADD CONSTRAINT ref_cross_asset_rule_mode_check
    CHECK (mode IN ('advisory','actionable'));
ALTER TABLE ref_cross_asset_rule DROP CONSTRAINT IF EXISTS ref_cross_asset_rule_verdict_check;
ALTER TABLE ref_cross_asset_rule ADD CONSTRAINT ref_cross_asset_rule_verdict_check
    CHECK (verdict IS NULL OR verdict IN ('headwind','tailwind','turning','stretched'));

-- New leg check types (etl/derive_cross_asset_rules.py): outlook_dir (up/down
-- bucket, case-insensitive), outlook_flip (within lookback_days), delta
-- (series change over lookback_days vs threshold_value), zone (vol zone),
-- gauge (Risk Dial gauge fired), level (vs ref_level_watch), rule_fired.
-- group_op='or' makes a leg_group pass when ANY member passes (new types only).
ALTER TABLE ref_cross_asset_rule_leg ADD COLUMN IF NOT EXISTS lookback_days   INT;
ALTER TABLE ref_cross_asset_rule_leg ADD COLUMN IF NOT EXISTS threshold_value NUMERIC;
ALTER TABLE ref_cross_asset_rule_leg ADD COLUMN IF NOT EXISTS leg_label       TEXT;
ALTER TABLE ref_cross_asset_rule_leg ADD COLUMN IF NOT EXISTS group_op        TEXT;
ALTER TABLE ref_cross_asset_rule_leg DROP CONSTRAINT IF EXISTS ref_cross_asset_rule_leg_check_type_check;
ALTER TABLE ref_cross_asset_rule_leg ADD CONSTRAINT ref_cross_asset_rule_leg_check_type_check
    CHECK (check_type IN ('rr_position','outlook','outlook_dir','outlook_flip','delta',
                          'zone','gauge','level','rule_fired'));

ALTER TABLE drv_cross_asset_signal ALTER COLUMN target_symbol DROP NOT NULL;
ALTER TABLE drv_cross_asset_signal ALTER COLUMN target_action DROP NOT NULL;
ALTER TABLE drv_cross_asset_signal ADD COLUMN IF NOT EXISTS mode         TEXT NOT NULL DEFAULT 'actionable';
ALTER TABLE drv_cross_asset_signal ADD COLUMN IF NOT EXISTS area_key     TEXT;
ALTER TABLE drv_cross_asset_signal ADD COLUMN IF NOT EXISTS verdict      TEXT;
ALTER TABLE drv_cross_asset_signal ADD COLUMN IF NOT EXISTS severity     TEXT;
ALTER TABLE drv_cross_asset_signal ADD COLUMN IF NOT EXISTS read_text    TEXT;
ALTER TABLE drv_cross_asset_signal ADD COLUMN IF NOT EXISTS data_missing BOOL NOT NULL DEFAULT FALSE;

-- Derived series for delta legs (expr = "A", "A - B" or "A + B" over hist_macro series ids).
CREATE TABLE IF NOT EXISTS ref_driver_series (
    series_key  TEXT PRIMARY KEY,
    label       TEXT NOT NULL,
    expr        TEXT NOT NULL,
    source      TEXT NOT NULL DEFAULT 'hist_macro'
);

-- The areas. parent_key = roll-up parent (is_leaf=FALSE rows have no rules).
-- gate_*: dollar-link gate on drv_usd_correlation.w30 (gate_cmp 'le' = w30 <=
-- gate_threshold; 'abs_ge' = |w30| >= gate_threshold); gate_fallback_asset is
-- borrowed while gate_asset has no data. rail_area_key/rail_symbol = where the
-- pill goes on the existing /api/macro-areas rails (symbol NULL = rail header).
CREATE TABLE IF NOT EXISTS ref_driver_area (
    area_key            TEXT PRIMARY KEY,
    label               TEXT NOT NULL,
    short_label         TEXT NOT NULL,
    signal_symbol       TEXT,
    parent_key          TEXT,
    group_key           TEXT,
    sort_order          INT  NOT NULL DEFAULT 0,
    is_leaf             BOOL NOT NULL DEFAULT TRUE,
    enabled             BOOL NOT NULL DEFAULT TRUE,
    gate_asset          TEXT,
    gate_fallback_asset TEXT,
    gate_cmp            TEXT CHECK (gate_cmp IS NULL OR gate_cmp IN ('le','abs_ge')),
    gate_threshold      NUMERIC,
    macro_area_key      TEXT,
    rail_area_key       TEXT,
    rail_symbol         TEXT
);

-- Exposure map for areas reuses ref_gauge_transmission (gauge_key = area_key).
-- axis adds 'sub_asset_class' | 'theme' | 'symbol'; inverted flips the verdict
-- (PFIX etc.); exclude removes a symbol that a broader axis would pull in.
ALTER TABLE ref_gauge_transmission ADD COLUMN IF NOT EXISTS inverted BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE ref_gauge_transmission ADD COLUMN IF NOT EXISTS exclude  BOOLEAN NOT NULL DEFAULT FALSE;

-- Area verdict per date. verdict: headwind|tailwind|turning|stretched|unclear|quiet.
-- raw_verdict = today's rules before the optional 2-day confirmation.
CREATE TABLE IF NOT EXISTS drv_area_verdict (
    as_of_date    DATE NOT NULL,
    area_key      TEXT NOT NULL,
    verdict       TEXT NOT NULL,
    raw_verdict   TEXT NOT NULL,
    prev_verdict  TEXT,
    since_date    DATE NOT NULL,
    gate_ok       BOOL,
    gate_detail   JSONB,
    fired_rules   JSONB,
    read_text     TEXT,
    data_missing  BOOL NOT NULL DEFAULT FALSE,
    derived_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (as_of_date, area_key)
);

-- Linked stocks per area per date (tos_symbol per convention 15).
-- area_verdict = the area's verdict; verdict = effective for this stock
-- (headwind<->tailwind swapped when inverted).
CREATE TABLE IF NOT EXISTS drv_driver_exposure (
    as_of_date     DATE NOT NULL,
    tos_symbol     TEXT NOT NULL,
    area_key       TEXT NOT NULL,
    area_verdict   TEXT NOT NULL,
    verdict        TEXT NOT NULL,
    tier           TEXT NOT NULL,
    inverted       BOOL NOT NULL DEFAULT FALSE,
    held           BOOL NOT NULL DEFAULT FALSE,
    position_dollar NUMERIC,
    message        TEXT,
    derived_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (as_of_date, tos_symbol, area_key)
);
CREATE INDEX IF NOT EXISTS ix_drv_driver_exposure_area
    ON drv_driver_exposure(as_of_date, area_key);

INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('area_verdict_confirm_days', '0', 'Area verdicts: 2 = a changed verdict must hold two derive dates before it flips; 0 = off'),
    ('area_verdict_new_days',     '3', 'Area verdicts: show a "new" dot for this many days after a verdict changes')
ON CONFLICT (setting_name) DO NOTHING;

UPDATE ref_cross_asset_rule SET area_key = 'gold', mode = 'actionable'
 WHERE rule_code = 'BONDS_USD_TRR_GOLD_LRR' AND area_key IS NULL;

-- 2026-10-11: area driver rules -- a child area can borrow its parent's rules
-- (rules_from) and be cancelled to Quiet when Hedgeye is bullish on its members.
ALTER TABLE ref_driver_area ADD COLUMN IF NOT EXISTS rules_from TEXT;
ALTER TABLE ref_driver_area ADD COLUMN IF NOT EXISTS hedgeye_cancels BOOLEAN NOT NULL DEFAULT FALSE;

-- =====================================================
-- 2026-10-11 TASK_151: per-account min/max/unit sizes.
-- account size = category pct x account value x ref_accounts.size_mult,
-- rounded to the nearest $1,000 (etl/derive_account_size.py). ADDITIVE:
-- the household Final Call sizing (ref_asset_allocation dollars) is unchanged.
-- size_mult 0 = not a trading account (no rows). Range 0-5, edit on /ref.
-- =====================================================
ALTER TABLE IF EXISTS ref_accounts
    ADD COLUMN IF NOT EXISTS size_mult NUMERIC NOT NULL DEFAULT 0
    CHECK (size_mult >= 0 AND size_mult <= 5);

-- units / the old fixed $400,000 household base (derive falls back to this
-- when NULL, since refresh_ref rebuilds the table from the workbook).
ALTER TABLE IF EXISTS ref_asset_allocation ADD COLUMN IF NOT EXISTS units_pct NUMERIC;

CREATE TABLE IF NOT EXISTS drv_account_size (
    as_of_date     DATE NOT NULL,
    tos_symbol     TEXT NOT NULL,
    account_short  TEXT NOT NULL,
    category       TEXT,
    account_value  NUMERIC,
    size_mult      NUMERIC,
    value_date     DATE,          -- position-file date the value came from
    min_raw        NUMERIC,
    max_raw        NUMERIC,
    unit_raw       NUMERIC,
    min_dollar     NUMERIC,       -- rounded to nearest $1,000
    max_dollar     NUMERIC,
    unit_dollar    NUMERIC,
    held_dollar    NUMERIC,
    over_max       BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (as_of_date, tos_symbol, account_short)
);
CREATE INDEX IF NOT EXISTS ix_drv_account_size_sym
    ON drv_account_size(as_of_date, tos_symbol);
-- 2026-11-25, user: suggested amounts are per account (etl/account_sizing.py), never added across accounts.
ALTER TABLE drv_account_size ADD COLUMN IF NOT EXISTS buy_dollar  NUMERIC;
ALTER TABLE drv_account_size ADD COLUMN IF NOT EXISTS sell_dollar NUMERIC;
ALTER TABLE drv_account_size ADD COLUMN IF NOT EXISTS size_note   TEXT;

-- =====================================================
-- 2026-10-12 TASK_152: frozen night plan + saved live checks
-- (etl/derive_live_advice.py; docs/live_advice_logic.md).
-- hist_advice_plan: one row per stock per trading account for the NEXT
-- trading day, written after the end-of-day derive (derive_all step). It may
-- be rewritten (DELETE+INSERT of that plan_date; own table, not raw feed
-- data) until 9:30 ET on plan_date, then it is frozen.
-- hist_advice_live: one row per stock/account per price pull (non-NONE
-- signals every check; NONE only the first time a key appears that day).
-- Kept forever: it is the scoring record for the later Daily review.
-- =====================================================
CREATE TABLE IF NOT EXISTS hist_advice_plan (
    plan_date        DATE NOT NULL,
    tos_symbol       TEXT NOT NULL,
    account_short    TEXT NOT NULL,
    made_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    anchor_date      DATE,
    final_action     TEXT,
    final_code       TEXT,
    final_side       TEXT,
    winning_source   TEXT,
    winning_action   TEXT,
    kept_sellall     BOOLEAN NOT NULL DEFAULT FALSE,
    kept_sellsome    BOOLEAN NOT NULL DEFAULT FALSE,
    kept_remove      BOOLEAN NOT NULL DEFAULT FALSE,
    low_confidence   BOOLEAN NOT NULL DEFAULT FALSE,
    outlook          TEXT,
    outlook_turned   BOOLEAN NOT NULL DEFAULT FALSE,
    stop_breached    BOOLEAN NOT NULL DEFAULT FALSE,
    is_cash          BOOLEAN NOT NULL DEFAULT FALSE,
    is_macro         BOOLEAN NOT NULL DEFAULT FALSE,
    sector           TEXT,
    trend_line       NUMERIC,
    earnings_gap     BOOLEAN NOT NULL DEFAULT FALSE,
    account_value    NUMERIC,
    value_date       DATE,
    size_mult        NUMERIC,
    account_cash     NUMERIC,
    category         TEXT,
    min_raw          NUMERIC,
    max_raw          NUMERIC,
    unit_raw         NUMERIC,
    min_dollar       NUMERIC,
    max_dollar       NUMERIC,
    unit_dollar      NUMERIC,
    held_dollar      NUMERIC,
    held_shares      NUMERIC,
    gain_pct         NUMERIC,
    sector_share_pct NUMERIC,
    over_ratio       NUMERIC,
    prior_close      NUMERIC,
    prior_close_date DATE,
    sd20             NUMERIC,
    sd_note          TEXT,
    lrr              NUMERIC,
    trr              NUMERIC,
    trim_line        NUMERIC,
    overmax_trim_line NUMERIC,
    trim_size        NUMERIC,
    dip_eligible     BOOLEAN NOT NULL DEFAULT FALSE,
    dip_tier         TEXT,
    dip_line         NUMERIC,
    dip_size         NUMERIC,
    starter_account  TEXT,
    starter_order    INT,
    last_sell_price  NUMERIC,
    last_sell_date   DATE,
    buyback_line     NUMERIC,
    buyback_size     NUMERIC,
    rule_version     TEXT,
    PRIMARY KEY (plan_date, tos_symbol, account_short)
);

CREATE TABLE IF NOT EXISTS hist_advice_live (
    checked_at       TIMESTAMPTZ NOT NULL,
    plan_date        DATE NOT NULL,
    tos_symbol       TEXT NOT NULL,
    account_short    TEXT NOT NULL,
    price            NUMERIC,
    price_time       TIMESTAMPTZ,
    day_high         NUMERIC,
    day_low          NUMERIC,
    signal           TEXT NOT NULL,
    live_rank        INT,
    reason           TEXT,
    side             TEXT,
    size_dollar      NUMERIC,
    shares           NUMERIC,
    limit_price      NUMERIC,
    price_kind       TEXT,
    evidence         TEXT,
    caution          TEXT,
    bounce_price     NUMERIC,
    chase            BOOLEAN NOT NULL DEFAULT FALSE,
    pvv_line         TEXT,
    tier             TEXT,
    list_rank        INT,
    in_list          BOOLEAN NOT NULL DEFAULT FALSE,
    optional_line    BOOLEAN NOT NULL DEFAULT FALSE,
    small_line       BOOLEAN NOT NULL DEFAULT FALSE,
    est_value        NUMERIC,
    carried_days     INT,
    stale            BOOLEAN NOT NULL DEFAULT FALSE,
    gain_pct         NUMERIC,
    outlook_turned   BOOLEAN NOT NULL DEFAULT FALSE,
    sector_name      TEXT,
    sector_share_pct NUMERIC,
    notes            JSONB,
    PRIMARY KEY (checked_at, tos_symbol, account_short)
);
CREATE INDEX IF NOT EXISTS ix_hist_advice_live_day
    ON hist_advice_live(plan_date, checked_at);
CREATE INDEX IF NOT EXISTS ix_hist_advice_live_sym
    ON hist_advice_live(tos_symbol, plan_date);

-- 2026-10-15: period-start closes (last close before the 1st of the month / quarter / year) for the
-- Macro Rail MTD% / QTD% / YTD% columns (Major Markets + Sectors). Refreshed monthly from Yahoo by
-- etl/fetch_perf_base.py (scheduler: maybe_run_perf_base_fetch). API computes (last/base - 1) * 100.
CREATE TABLE IF NOT EXISTS ref_perf_base (
    tos_symbol         TEXT PRIMARY KEY,
    y_ticker           TEXT,
    month_base_date    DATE, month_base_close    NUMERIC,
    quarter_base_date  DATE, quarter_base_close  NUMERIC,
    year_base_date     DATE, year_base_close     NUMERIC,
    fetched_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);


-- =====================================================
-- 2026-10-19 -- Quad market check (design: docs/quad_design.md "Market check").
-- Two meters (growth, inflation) built from market factors say which Quad the DATA points to, independent of Hedgeye's
-- declared Quad. ref_quad_factor = the factor list (all thresholds / weights tunable); drv_quad_factor = one row per factor per
-- date; drv_quad_check = one row per date (meters, reads, 4-Quad fit, label). Idempotent: DELETE WHERE as_of_date = D, INSERT.
-- =====================================================
CREATE TABLE IF NOT EXISTS ref_quad_factor (
    factor_key       TEXT PRIMARY KEY,
    label            TEXT NOT NULL,
    family           INT  NOT NULL,            -- 1 risk & liquidity | 2 inflation & commodities | 3 growth, credit & cyclicals
    meter            TEXT NOT NULL,            -- growth | inflation
    direction        INT  NOT NULL DEFAULT 1,  -- sign applied to the 3W / 3M move checks (-1 = upside down)
    trend_direction  INT  NOT NULL DEFAULT 1,  -- sign applied to the trend check
    kind             TEXT NOT NULL,            -- price | relative | basket | fred_change | claims
    symbols          TEXT,                     -- comma list (tos_symbol or FRED series id)
    minus_symbols    TEXT,                     -- relative: the symbols subtracted
    band_3w          NUMERIC,                  -- flat band for the 3-week move (% / pts / bp)
    band_3m          NUMERIC,                  -- flat band for the 3-month move
    trend_source     TEXT NOT NULL DEFAULT 'none',   -- technicals | rr_outlook | none
    trend_symbol     TEXT,
    weight           NUMERIC NOT NULL DEFAULT 1,     -- 0 = shown, does not vote
    min_checks       INT NOT NULL DEFAULT 2,
    enabled          BOOL NOT NULL DEFAULT TRUE,
    sort_order       INT NOT NULL DEFAULT 0,
    notes            TEXT
);

CREATE TABLE IF NOT EXISTS drv_quad_factor (
    as_of_date   DATE NOT NULL,
    factor_key   TEXT NOT NULL,
    family       INT,
    meter        TEXT,
    state        INT,            -- +1 / 0 / -1 effect on its meter; NULL = missing or stale
    ret_3w       NUMERIC,
    ret_3m       NUMERIC,
    trend_state  INT,
    breakdown    BOOL NOT NULL DEFAULT FALSE,
    stale_since  DATE,
    weight       NUMERIC,
    note         TEXT,
    derived_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (as_of_date, factor_key)
);

CREATE TABLE IF NOT EXISTS drv_quad_check (
    as_of_date      DATE PRIMARY KEY,
    ref_quad        INT,
    growth_score    NUMERIC,
    inflation_score NUMERIC,
    growth_cov      NUMERIC,
    inflation_cov   NUMERIC,
    growth_read     TEXT,           -- with | unclear | against (vs the reference Quad) | NULL
    inflation_read  TEXT,
    risk            NUMERIC,        -- 0-100 transition risk
    label_raw       TEXT,           -- HOLDING | WATCH | TRANSITION | NO_DATA | NO_REF
    label_shown     TEXT,           -- after the confirm days
    target_quad     INT,
    market_quads    INT[],
    quad_fit        JSONB,          -- {"1": pct, "2": pct, "3": pct, "4": pct}, indicative
    watch_days      INT,            -- consecutive derive dates with risk >= 40, today included
    detail          JSONB,
    derived_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('quad_check_unclear_band',  '20', 'Quad market check: a meter within +/- this is "unclear"'),
    ('quad_check_min_coverage',  '0.6', 'Quad market check: share of a meter''s weight that must have data, else "not enough data"'),
    ('quad_check_confirm_days',  '2', 'Quad market check: a changed label must hold this many derive dates before it shows; 0 = off'),
    ('quad_check_fit_scale',     '40', 'Quad market check: meter points at which a Quad-fit leg reaches about 73% (indicative bars)')
ON CONFLICT (setting_name) DO NOTHING;

-- 2026-10-20: plain-English "Why this action" card (etl/why_card.py) + the Technical stage trail it reads (etl/technical_why.py::technical_trail).
ALTER TABLE IF EXISTS drv_tn_td_bb_rr ADD COLUMN IF NOT EXISTS tech_trail JSONB;
ALTER TABLE IF EXISTS drv_actionable ADD COLUMN IF NOT EXISTS why_card JSONB;

-- 2026-10-21: bounce exception to the "below Trade" sell (etl/derive.py Pass 1b). TRUE only when
-- the stock is above Trend, has 2 up closes in a row, trades above yesterday's high and has not broken LRR.
ALTER TABLE IF EXISTS drv_tn_td_bb_rr ADD COLUMN IF NOT EXISTS bounce_exempt BOOLEAN NOT NULL DEFAULT FALSE;

-- 2026-10-21: "reclaim" buy (etl/derive.py Pass 2b). trade_trend_sd = (Trade - Trend) / SD; reclaim_buy = Technical BUY SOME given because price moved
-- back above one of the last 3 Trade lines (low confidence, fill-only); reclaim_line = the line it crossed. drv_actionable.reclaim_buy carries it to the grid.
ALTER TABLE IF EXISTS drv_tn_td_bb_rr ADD COLUMN IF NOT EXISTS trade_trend_sd NUMERIC;
ALTER TABLE IF EXISTS drv_tn_td_bb_rr ADD COLUMN IF NOT EXISTS reclaim_buy BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE IF EXISTS drv_tn_td_bb_rr ADD COLUMN IF NOT EXISTS reclaim_line NUMERIC;
-- 2026-10-23, user: RR Zone setup score for every stock (display only, shown in the Action popup's Technical chain even when Trend/Trade ended the chain).
ALTER TABLE IF EXISTS drv_tn_td_bb_rr ADD COLUMN IF NOT EXISTS rr_zone_score NUMERIC;
ALTER TABLE IF EXISTS drv_actionable ADD COLUMN IF NOT EXISTS reclaim_buy BOOLEAN NOT NULL DEFAULT FALSE;
-- 2026-12-15: a new add (not held anywhere) starts at Buy to Min; fc_signal_code is the stronger call (BM/BS) it would be if held. Display + ordering only.
ALTER TABLE IF EXISTS drv_actionable ADD COLUMN IF NOT EXISTS fc_signal_code TEXT;

-- 2026-10-22: short display names (3 chars where possible) for index / future / FX symbols, read by the market bar,
-- RR strip and dashboard pills (api/_symbol_names.py). Separate from ref_rrt (not unique per tos_ticker, and refreshed
-- from the workbook). Seed is insert-only so edits made in the /ref UI stay.
CREATE TABLE IF NOT EXISTS ref_symbol_short_name (
    tos_symbol  TEXT PRIMARY KEY,
    short_name  TEXT NOT NULL
);
INSERT INTO ref_symbol_short_name (tos_symbol, short_name) VALUES
    ('$COMP','NDQ'), ('RUT','RUS'), ('$SSEC','SHA'), ('GDAXI:DE','DAX'), ('N225:JP','NKY'),
    ('/HG','CPR'), ('/GC','GLD'), ('/SI','SLV'), ('/CL','OIL'), ('/BZ','BRT'), ('/NG','GAS'),
    ('/BTC','BTC'), ('/6E','EUR'), ('/6J','JPY'), ('/6B','GBP'), ('/6C','CAD'),
    ('$DXY','DXY'), ('TNX:CGI','10Y')
ON CONFLICT (tos_symbol) DO NOTHING;

-- 2026-10-22: more short names (ags, softs, metals, foreign/vol indexes, yields). Month contracts like /CL[H26] reuse the
-- base symbol's name in api/_symbol_names.py, so they need no rows.
INSERT INTO ref_symbol_short_name (tos_symbol, short_name) VALUES
    ('/ZC','CRN'), ('/ZS','SOY'), ('/ZW','WHT'), ('/KC','COF'), ('/SB','SUG'), ('/LE','CTL'),
    ('/PL','PLT'), ('/PA','PAL'), ('/NKD','NKY'), ('$DJI','DJI'), ('HSI:HK','HSI'),
    ('DGS2:FRED','2Y'), ('TYX:CGI','30Y'), ('MOVE:GIF','MOV'),
    ('GVZ:CGI','GVZ'), ('OVX:CGI','OVX'), ('VXN:CGI','VXN')
ON CONFLICT (tos_symbol) DO NOTHING;

-- 2026-10-25 TASK_154: drv_signal_winrate -- track record of each Technical step (1a..3s): how often the stock was
-- UP / DOWN 1,2,3,4 (main) and 10,15 (reference) trading days after the step fired. Display only (Action popup).
-- It is a HISTORY statistic, not per as_of_date, so unlike other drv_* tables it is replaced WHOLESALE each night by
-- etl/derive_signal_winrate.py (DELETE all -> INSERT) instead of "DELETE WHERE as_of_date=D". Percentages count signals.
-- split_key: all | out:bull | out:bear | out:neu | pos:both | pos:trend_only | pos:trade_only (splits at 3 days only).
CREATE TABLE IF NOT EXISTS drv_signal_winrate (
    step_id       TEXT        NOT NULL,
    horizon_days  INT         NOT NULL,
    split_key     TEXT        NOT NULL DEFAULT 'all',
    n_signals     INT         NOT NULL,
    n_stocks      INT         NOT NULL,
    n_followup    INT         NOT NULL,
    pct_up        NUMERIC(6,2),
    pct_down      NUMERIC(6,2),
    computed_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    history_from  DATE,
    history_to    DATE,
    PRIMARY KEY (step_id, horizon_days, split_key)
);

-- 2026-10-25 TASK_155: Technical rules redesign (etl/technical_rules.py). Rule ids per stock (step1_id S1-a/S1-b/S1-c/S1-d/1a/1b/1d/1e,
-- step3_id 3a/3x/3f/3h/3k/3p/tr), the Above/Below flag ('above' = above Trade AND Trend) and the facts the rules read, kept for the Action popup.
-- split_key of drv_signal_winrate also takes: flag:above | flag:below | band:rise | band:flat | band:fall (3 days only).
ALTER TABLE IF EXISTS drv_tn_td_bb_rr ADD COLUMN IF NOT EXISTS step1_id TEXT;
ALTER TABLE IF EXISTS drv_tn_td_bb_rr ADD COLUMN IF NOT EXISTS step3_id TEXT;
ALTER TABLE IF EXISTS drv_tn_td_bb_rr ADD COLUMN IF NOT EXISTS tech_flag TEXT;
ALTER TABLE IF EXISTS drv_tn_td_bb_rr ADD COLUMN IF NOT EXISTS min_trade5_prev NUMERIC;
ALTER TABLE IF EXISTS drv_tn_td_bb_rr ADD COLUMN IF NOT EXISTS fell_below_trade BOOLEAN;
ALTER TABLE IF EXISTS drv_tn_td_bb_rr ADD COLUMN IF NOT EXISTS zone_recent BOOLEAN;
ALTER TABLE IF EXISTS drv_tn_td_bb_rr ADD COLUMN IF NOT EXISTS trr_5d_ago NUMERIC;

-- 2026-10-26 Portfolio Builder task 1: fund list, mix presets, account type. Seeds: db/seeds_portfolio_builder.sql.
-- bucket = asset-class bucket (matches the Portfolio pie); area = the split inside a bucket; outlook_* = the ref_quad_outlook row giving the area its Quad stance.
-- active=false = not buyable yet (not in the daily TOS export, or too little history).
CREATE TABLE IF NOT EXISTS ref_pb_universe (
    tos_symbol        TEXT PRIMARY KEY,
    bucket            TEXT NOT NULL,
    area              TEXT NOT NULL,
    outlook_category  TEXT,
    outlook_sub       TEXT,
    active            BOOLEAN NOT NULL DEFAULT TRUE,
    note              TEXT
);
CREATE TABLE IF NOT EXISTS ref_pb_mix_preset (
    preset_key  TEXT PRIMARY KEY,
    label       TEXT NOT NULL,
    sort_order  INT  NOT NULL DEFAULT 0,
    mix         JSONB NOT NULL,
    quad_tilt   NUMERIC,
    note        TEXT,
    active      BOOLEAN NOT NULL DEFAULT TRUE
);
-- Account type (Taxable / IRA / Roth / HSA / 401k): set by the user on Ref Data; used only for the taxable-gain line and 401k paper-only mode.
ALTER TABLE IF EXISTS ref_accounts ADD COLUMN IF NOT EXISTS account_type TEXT;

-- 2026-10-26 Portfolio Builder: keep-as-is list (read by the preview; the screen to edit it was removed).
CREATE TABLE IF NOT EXISTS ref_account_keep (
    account_short TEXT NOT NULL,
    tos_symbol    TEXT NOT NULL,
    note          TEXT,
    added_at      TIMESTAMP NOT NULL DEFAULT now(),
    PRIMARY KEY (account_short, tos_symbol)
);
-- 2026-11-15: the paper model portfolios (freeze, daily marks, nightly fund scores) were removed from the Builder.
DROP TABLE IF EXISTS drv_model_position_mark;
DROP TABLE IF EXISTS drv_model_mark;
DROP TABLE IF EXISTS user_model_position;
DROP TABLE IF EXISTS user_model_portfolio;
DROP TABLE IF EXISTS drv_pb_score;

-- 2026-10-27: ATR14 used by the Step 1 'less than 1 ATR above Trade' test, shown in the Action popup.
ALTER TABLE IF EXISTS drv_tn_td_bb_rr ADD COLUMN IF NOT EXISTS atr14 NUMERIC;

-- 2026-11-15: named sets of picks + targets were replaced by the saved plans (user_plan_version).
DROP TABLE IF EXISTS user_builder_set;

-- 2026-11-14 (per-account plans). One row per account: a draft plan and the ACTIVE copy taken at Activate.
CREATE TABLE IF NOT EXISTS user_plan (
    account_short TEXT PRIMARY KEY,
    draft         JSONB NOT NULL DEFAULT '{}'::jsonb,
    active        JSONB,
    active_at     TIMESTAMPTZ,
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- 2026-11-14: named plan versions per account (e.g. "Main", "Defensive"); user_plan.active is the ONE that is checked,
-- user_plan.active_name says which version that is.
ALTER TABLE user_plan ADD COLUMN IF NOT EXISTS active_name TEXT;
CREATE TABLE IF NOT EXISTS user_plan_version (
    account_short TEXT NOT NULL,
    name          TEXT NOT NULL,
    plan          JSONB NOT NULL,
    saved_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (account_short, name)
);

-- Stocks the user chose for an account: one name = a single stock, several names = "buy any one of these".
-- side BUY = a pick (amount in dollars); side SELL = a ticked sell of a holding. ticked = counted in the To do tally.
CREATE TABLE IF NOT EXISTS user_plan_pick (
    pick_id       SERIAL PRIMARY KEY,
    account_short TEXT NOT NULL,
    side          TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
    members       JSONB NOT NULL,
    amount_usd    NUMERIC NOT NULL DEFAULT 0,
    ticked        BOOLEAN NOT NULL DEFAULT FALSE,
    made_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_user_plan_pick_acct ON user_plan_pick (account_short, side);

-- 2026-11-20: "Done" on the Actionable screen with an amount: a buy or sell the user made today that the positions file (loaded after hours) does not show yet.
-- qty_at_done = shares held when it was marked, so the file's later change can be told apart from it. Counts only on its own day.
CREATE TABLE IF NOT EXISTS user_plan_done (
    id            BIGSERIAL PRIMARY KEY,
    account_short TEXT NOT NULL,
    tos_symbol    TEXT NOT NULL,
    as_of_date    DATE NOT NULL,
    side          TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
    amount_usd    NUMERIC NOT NULL,
    qty_at_done   NUMERIC,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE user_plan_done ADD COLUMN IF NOT EXISTS suggested_usd NUMERIC;   -- 2026-11-20: the Actionable suggested trade at the time (NULL = none), to see how often it is followed
ALTER TABLE user_plan_done ADD COLUMN IF NOT EXISTS price  NUMERIC;   -- 2026-12-15: the fill price typed in the Done form (NULL = not given)
ALTER TABLE user_plan_done ADD COLUMN IF NOT EXISTS shares NUMERIC;   -- 2026-12-15: shares bought / sold (NULL = not given; estimated from amount / price)
CREATE INDEX IF NOT EXISTS ix_user_plan_done_acct ON user_plan_done (account_short, as_of_date);

-- The user's own stocks. moved_on = the day Hedgeye listed it (then it counts as a Hedgeye name, not here).
CREATE TABLE IF NOT EXISTS user_my_stock (
    tos_symbol TEXT PRIMARY KEY,
    note       TEXT,
    added_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    moved_on   DATE
);

-- 2026-12-02: the user's own notes / events on the Dashboard Calendar (one row per note per day).
CREATE TABLE IF NOT EXISTS user_calendar_note (
    id         BIGSERIAL PRIMARY KEY,
    note_date  DATE NOT NULL,
    note       TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_user_calendar_note_date ON user_calendar_note(note_date);

-- 2026-12-06: Builder waiting-list order per account (drag and drop; rank 1 = first in line when a sector has no room for everyone).
CREATE TABLE IF NOT EXISTS user_wait_rank (
    account_short TEXT NOT NULL,
    tos_symbol    TEXT NOT NULL,
    rank          INTEGER NOT NULL,
    PRIMARY KEY (account_short, tos_symbol)
);

-- 2026-12-02: Builder preferred buys (starred names inside the Hedgeye bullish universe). Deleted when no Hedgeye list is bullish on them.
CREATE TABLE IF NOT EXISTS user_pref_buy (
    account_short TEXT NOT NULL DEFAULT '',
    tos_symbol    TEXT NOT NULL,
    note          TEXT,
    added_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    auto          BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (account_short, tos_symbol)
);
-- 2026-12-22: stars are per account. auto = starred by a buy marked Done or a holding (kept after a sale until the user removes it).
-- user_pref_seen = holdings already seen per account, so a star the user removed stays removed. An old DB keeps the old shape until
-- python -m scripts.migrate_pref_by_account is run once (a DO block would be swallowed by init_db).
ALTER TABLE user_pref_buy ADD COLUMN IF NOT EXISTS auto BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS user_pref_seen (
    account_short TEXT NOT NULL DEFAULT '',
    tos_symbol    TEXT NOT NULL,
    seen_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (account_short, tos_symbol)
);

-- 2026-11-14: history of pasted monthly-quad imports (ref_quad_periods) so each can be reviewed/undone.
-- changes = JSON list of {year, num, status, old, new}; only new/changed months are stored.
CREATE TABLE IF NOT EXISTS meta_quad_import_log (
    id          SERIAL PRIMARY KEY,
    imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    pasted_text TEXT,
    n_new       INT NOT NULL DEFAULT 0,
    n_changed   INT NOT NULL DEFAULT 0,
    changes     JSONB NOT NULL,
    undone_at   TIMESTAMPTZ
);

-- 2026-12-04, user: S&P below its 20-day average holds the Risk Dial at Caution or lower (weight 0: takes no points).
INSERT INTO ref_risk_gauge (gauge_key, label, weight, is_active, category, notes) VALUES
('spx_below_20d', 'S&P below 20-day average', 0, TRUE, 'trend', 'holds the dial at Caution or lower; takes no points')
ON CONFLICT (gauge_key) DO NOTHING;
UPDATE ref_risk_gauge SET help = E'The S&P is trading below its average of the last 20 days.\n- Fires when: the latest S&P price is under that average.\n- Why it matters: over about 10 years, daily swings were about twice as big while it was on.\n- It often turns out to be a false alarm.',
  how_helps = 'Keeps today''s trades smaller while the market is weak: the dial reads no better than Caution.'
WHERE gauge_key = 'spx_below_20d' AND help IS NULL;

-- 2026-12-04, user: ETF Pro net short and the Signal Strength list gauges switched on (once; a later switch-off by hand stays).
UPDATE ref_risk_gauge SET is_active = TRUE, help = E'Hedgeye''s ETF Pro list has no more longs than shorts.
- Fires when: ETF Pro longs minus shorts is zero or less.
- Why it matters: the list is no longer leaning bullish.',
  how_helps = 'A caution sign for new buys: Hedgeye''s ETF list has stopped leaning bullish.'
WHERE gauge_key = 'etf_net_short' AND (help IS NULL OR help LIKE '%(Inactive.)%');
UPDATE ref_risk_gauge SET is_active = TRUE, help = E'Hedgeye''s Signal Strength long list is shrinking fast.
- Fires when: it is 40% or more below its high of the last 4 weeks.
- Why it matters: fewer strong stocks means weaker market support.',
  how_helps = 'A caution sign for new stock buys: far fewer stocks are on the strong list.'
WHERE gauge_key = 'sss_book_collapse' AND (help IS NULL OR help LIKE '%(Inactive.)%');

-- 2026-12-04, user: stock index futures (S&P, Nasdaq, Russell 2000) as they trade now, for the Risk Dial. Not part of drv_quote.
CREATE TABLE IF NOT EXISTS cache_futures_quote (
    tos_symbol TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    last_price NUMERIC NOT NULL,
    prev_close NUMERIC NOT NULL,
    pct_change NUMERIC NOT NULL,       -- (last_price / prev_close - 1) * 100
    quote_time TIMESTAMPTZ NOT NULL,   -- time of the newest 5-minute bar
    fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('rd_futures_down_pct', '1.0', 'Risk Dial futures_down: any index future down this %% or more holds the dial at Caution.')
ON CONFLICT (setting_name) DO NOTHING;
INSERT INTO ref_risk_gauge (gauge_key, label, weight, is_active, category, notes) VALUES
('futures_down', 'Futures or market down', 0, TRUE, 'trend', 'holds the dial at Caution or lower; takes no points')
ON CONFLICT (gauge_key) DO NOTHING;
UPDATE ref_risk_gauge SET help = E'S&P, Nasdaq or Russell 2000 are well below their previous close right now (the market chips; before 9:30 their futures).\n- Fires when: any of the three is down 1% or more (price no older than 6 hours).\n- Why it matters: it describes the market as it is now; it does not predict the day.',
  how_helps = 'Keeps new trades smaller while the market is sharply lower.'
WHERE gauge_key = 'futures_down' AND help IS NULL;

-- 2026-12-05: market windows (etl/market_window.py, docs/market_window_logic.md).
CREATE TABLE IF NOT EXISTS ref_window_playbook (
    tag           TEXT PRIMARY KEY,
    title         TEXT NOT NULL,
    usual_lean    TEXT,
    note          TEXT NOT NULL,
    neg_gamma_note TEXT,
    calm_note     TEXT,
    flow_note     TEXT,
    reliability   TEXT
);
CREATE TABLE IF NOT EXISTS drv_market_window (
    as_of_date     DATE PRIMARY KEY,
    tags           JSONB NOT NULL,
    gamma          TEXT,
    gamma_throttle NUMERIC,
    flip_line      NUMERIC,
    flow           TEXT,
    jumpy          BOOLEAN,
    score          INTEGER,
    level          TEXT,
    lean           TEXT,
    flags          JSONB,
    spx_chg_pct    NUMERIC,
    spx_range_pct  NUMERIC
);

-- 2026-12-05: locked morning record of the "How careful" box and Risk Dial (etl/window_morning.py). Written once per
-- trading day, never replaced; the results columns are filled after the close.
CREATE TABLE IF NOT EXISTS hist_window_morning (
    snapshot_date DATE PRIMARY KEY, captured_at TIMESTAMP NOT NULL, data_date DATE NOT NULL,
    score INTEGER, level TEXT, gamma TEXT, gamma_throttle NUMERIC, flow TEXT, reading TEXT, jumpy BOOLEAN,
    vix NUMERIC, vix_zone TEXT, vol_funds TEXT, risk_budget INTEGER, risk_label TEXT,
    box JSONB NOT NULL, gauges JSONB NOT NULL,
    spx_chg_pct NUMERIC, spx_range_pct NUMERIC, vix_close NUMERIC, vix_chg_pct NUMERIC, results_at TIMESTAMP
);

-- 2026-12-23: NYSE / Nasdaq share volume from Yahoo for the Today panel (etl/market_volume.py). A cache: overwritten on refetch.
CREATE TABLE IF NOT EXISTS cache_market_volume (
    trade_date DATE NOT NULL,
    exchange   TEXT NOT NULL,
    volume     BIGINT NOT NULL,
    fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (trade_date, exchange)
);

-- 2026-12-24: Risk Dial review with the user (docs/risk_dial_logic.md). Each line changes a row only from its old points.
UPDATE ref_risk_gauge SET weight = 1 WHERE gauge_key = 'spx_top_range' AND weight = 3;
UPDATE ref_risk_gauge SET weight = 0 WHERE gauge_key = 'short_vol_disc' AND weight = 1;
UPDATE ref_risk_gauge SET weight = 0 WHERE gauge_key = 'etf_net_short' AND weight = 2;
UPDATE ref_risk_gauge SET weight = 0 WHERE gauge_key = 'quad_growth_break' AND weight = 2;
UPDATE ref_risk_gauge SET weight = 0 WHERE gauge_key = 'quad_transition' AND weight = 1;
UPDATE ref_risk_gauge SET weight = 0 WHERE gauge_key = 'lists_quad_conflict' AND weight = 1;
UPDATE ref_risk_gauge SET weight = 1 WHERE gauge_key = 'oil_shock' AND weight = 2;
UPDATE ref_risk_gauge SET weight = 0 WHERE gauge_key = 'breadth_deteriorating' AND weight = 2;
UPDATE ref_risk_gauge SET weight = 0 WHERE gauge_key = 'quad2_overheat' AND weight = 2;
UPDATE ref_risk_gauge SET weight = 0 WHERE gauge_key = 'sss_book_collapse' AND weight = 2;
UPDATE ref_risk_gauge SET weight = 1 WHERE gauge_key = 'event_hedging' AND weight = 2;
UPDATE ref_risk_gauge SET weight = 0 WHERE gauge_key = 'short_vol_low' AND weight = 1;
UPDATE ref_risk_gauge SET weight = 0 WHERE gauge_key = 'gamma_neutral' AND weight = 1;
UPDATE ref_risk_gauge SET weight = 0 WHERE gauge_key = 'gold_vol_elevated' AND weight = 1;
UPDATE ref_risk_gauge SET weight = 0 WHERE gauge_key = 'usd_gold_decorrelation' AND weight = 1;
UPDATE ref_risk_gauge SET help = E'Oil prices are swinging hard.\n- Fires when: the oil volatility index (OVX) is above 50.\n- Why it matters: Big oil swings hit inflation and growth, and often come with market stress.' WHERE gauge_key = 'oil_shock';
UPDATE ref_risk_gauge SET help = E'The cost of borrowing for risky companies is rising.\n- Fires when: the high-yield spread widened 25 bp or more in 10 days, or 40 bp or more in 20 days.\n- Why it matters: Credit often weakens before stocks do.' WHERE gauge_key = 'credit_stress';
UPDATE ref_risk_gauge SET help = E'Options are no longer pricier than the market''s real moves.\n- Fires when: the VIX minus 1-month realized volatility is zero or less, and the VIX is 19 or higher.\n- Why it matters: When realized swings catch up to what options charge, the calm is fading.' WHERE gauge_key = 'vrp_gone';
UPDATE ref_risk_gauge SET help = E'Options dealers are making market moves bigger.\n- Fires when: Dealer Gamma Throttle is below 0, or SPX is below the GEX flip line.\n- Points: full below -15, half from -15 to -5 or below the flip line, none from -5 to 0 (warning only). With Bearish fund flows: 3 below -15, 2 from -15 to -5 or below the flip line.\n- Why it matters: Dealers buy rallies and sell drops, so swings are larger.' WHERE gauge_key = 'gamma_negative';
UPDATE ref_risk_gauge SET help = E'Dealers are clearly in negative gamma and the market report rates fund flows Bearish.\n- Fires when: the gamma throttle is below -5 and flows are Bearish on the latest report.\n- Why it matters: Dealer hedging makes moves bigger while funds are selling, so falls can be fast.' WHERE gauge_key = 'gamma_flow_danger';
UPDATE ref_risk_gauge SET help = E'Today is a "Be very careful" day.\n- Fires when: a major event day, a weak week with the gamma throttle below -5, or the day''s points reach 61.\n- Why it matters: Prices can move much more than usual.' WHERE gauge_key = 'very_careful_day';
-- 2026-12-24: yield gauge fires at the top of its range only.
UPDATE ref_risk_gauge SET label = 'Yields near top of range', help = E'Interest rates are pushing to the top of their expected range.\n- Fires when: the 2, 10 or 30-year yield is at 85% of its risk range or higher.\n- Why it matters: Fast-rising rates weigh on stocks.' WHERE gauge_key = 'yield_level_watch';
-- 2026-12-24: NYSE calendar through 2029 (release of 2026-12-22). Later years: etl/fetch_market_calendar.py.
INSERT INTO ref_holiday (holiday_date, description) VALUES
    ('2029-01-01','New Year''s Day'), ('2029-01-15','Martin Luther King, Jr. Day'), ('2029-02-19','Washington''s Birthday'),
    ('2029-03-30','Good Friday'), ('2029-05-28','Memorial Day'), ('2029-06-19','Juneteenth National Independence Day'),
    ('2029-07-04','Independence Day'), ('2029-09-03','Labor Day'), ('2029-11-22','Thanksgiving Day'),
    ('2029-12-25','Christmas Day') ON CONFLICT (holiday_date) DO NOTHING;
INSERT INTO ref_early_close (close_date, description) VALUES
    ('2029-07-03','Day before Independence Day'), ('2029-11-23','Day after Thanksgiving'), ('2029-12-24','Christmas Eve')
ON CONFLICT (close_date) DO NOTHING;
-- 2026-12-24: background job run records (Jobs screen, etl/job_log.py, docs/jobs_logic.md).
CREATE TABLE IF NOT EXISTS meta_job_run (
    run_id      BIGSERIAL PRIMARY KEY,
    job_key     TEXT NOT NULL,
    started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ,
    status      TEXT NOT NULL,
    detail      TEXT
);
CREATE INDEX IF NOT EXISTS ix_meta_job_run_key ON meta_job_run (job_key, started_at DESC);
CREATE TABLE IF NOT EXISTS meta_job_state (
    job_key          TEXT PRIMARY KEY,
    last_started_at  TIMESTAMPTZ,
    last_finished_at TIMESTAMPTZ,
    last_status      TEXT,
    last_detail      TEXT,
    last_ok_at       TIMESTAMPTZ,
    fail_streak      INTEGER NOT NULL DEFAULT 0
);
INSERT INTO meta_cleanup_policy (table_name, date_column, retention_days, enabled, notes) VALUES
    ('meta_job_run', 'started_at', 90, TRUE, 'Background job history') ON CONFLICT (table_name) DO NOTHING;

-- 2026-12-24, user: yields gauge counts only at a 6-month high
UPDATE ref_risk_gauge SET label = 'Yields at a 6-month high', help = E'Interest rates are at their highest in 6 months.\n- Fires when: the 2, 10 or 30-year yield is at its 6-month high, or within 0.05 points of it.\n- Why it matters: Rising rates weigh on stocks.' WHERE gauge_key = 'yield_level_watch';

-- 2026-12-24, user: dollar / S&P link gauge counts only on a clear break
UPDATE ref_risk_gauge SET help = replace(help, 'correlation is above -0.3.', 'correlation is above -0.1.') WHERE gauge_key = 'usd_spx_decorrelation';
-- 2026-12-24, user: warning only
UPDATE ref_risk_gauge SET weight = 0 WHERE gauge_key = 'usd_spx_decorrelation';
-- 2026-12-24, user: yen gauge 3 points to 1
UPDATE ref_risk_gauge SET weight = 1 WHERE gauge_key = 'jpy_carry_unwind';
-- 2026-12-24, user: S&P at bottom of range moved to the good-signs box
UPDATE ref_risk_gauge SET is_active = FALSE, notes = 'Moved to the good-signs box (2026-12-24)' WHERE gauge_key = 'spx_bottom_range';
UPDATE ref_risk_gauge SET how_helps = 'The market may be changing. Recheck your plan. It is a warning only and takes no points.' WHERE gauge_key = 'usd_spx_decorrelation';

-- 2026-12-26, user: on-screen reminders (docs/reminders_logic.md)
CREATE TABLE IF NOT EXISTS ref_reminder (
    id SERIAL PRIMARY KEY, code TEXT UNIQUE, message TEXT NOT NULL, period TEXT NOT NULL,
    every INT NOT NULL DEFAULT 1, weekdays TEXT, month_day INT, nth INT,
    start_date DATE NOT NULL DEFAULT CURRENT_DATE, shift TEXT NOT NULL DEFAULT 'same',
    link_page TEXT, check_table TEXT, active BOOLEAN NOT NULL DEFAULT TRUE,
    deleted BOOLEAN NOT NULL DEFAULT FALSE, last_done DATE, snooze_until DATE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now());
INSERT INTO ref_reminder (code, message, period, every, link_page, check_table)
VALUES ('quad_values', 'Update quad values', 'after_done', 7, '/ref', 'ref_quad_periods')
ON CONFLICT (code) DO NOTHING;

-- 2026-12-26: ex-dividend dates from Yahoo for held / watched symbols (etl/ex_dividend.py). Display-only warning.
-- amount is NULL for an announced date whose amount Yahoo has not published yet.
CREATE TABLE IF NOT EXISTS hist_ex_dividend (
    tos_symbol TEXT NOT NULL,
    ex_date    DATE NOT NULL,
    amount     NUMERIC,
    loaded_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tos_symbol, ex_date)
);

-- 2026-12-28, user: the morning's futures low holds the dial all day; a missing morning reading is shown, not passed.
ALTER TABLE cache_futures_quote ADD COLUMN IF NOT EXISTS am_date DATE;
ALTER TABLE cache_futures_quote ADD COLUMN IF NOT EXISTS am_low_pct NUMERIC;
INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('rd_futures_am_down_pct', '0.5', 'Risk Dial futures_down: any index future this far down before the open holds the dial at Caution all day.')
ON CONFLICT (setting_name) DO NOTHING;
INSERT INTO ref_risk_gauge (gauge_key, label, weight, is_active, category, notes) VALUES
    ('futures_missing', 'No morning futures reading', 0, TRUE, 'trend', 'holds the dial at Caution; takes no points')
ON CONFLICT (gauge_key) DO NOTHING;
UPDATE ref_risk_gauge SET help = E'The market fell before the open, or is well down now.\n- Fires when: any index future was down 0.5 percent or more before the open (stays on all day), or any of the three is down 1 percent or more right now.\n- Why it matters: it describes the day so far; it does not predict the rest of it.',
  how_helps = 'Keeps new trades smaller for the day.' WHERE gauge_key = 'futures_down';
UPDATE ref_risk_gauge SET help = E'The morning futures were not read today.\n- Fires when: it is a trading day, 8 AM or later, and no pre-open futures price was saved.\n- Why it matters: a weak morning could be missed, so the dial does not say Clear.',
  how_helps = 'Check the futures yourself before buying.' WHERE gauge_key = 'futures_missing';

-- 2026-12-29: whole Hedgeye email text (the symbol page shows all text for a stock). Filled by etl/hedgeye_fetch.py
-- for new mail and by `python -m etl.hedgeye.backfill_bodies` for older mail. Kept forever (no cleanup policy).
CREATE TABLE IF NOT EXISTS hist_email_body (
    message_id  TEXT PRIMARY KEY,
    email_type  TEXT,
    subject     TEXT,
    received_at TIMESTAMPTZ,
    body_text   TEXT NOT NULL,
    saved_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
