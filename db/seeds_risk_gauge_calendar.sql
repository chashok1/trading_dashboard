-- 2026-11-21: Risk Dial calendar gauges -- options expiration (monthly / quarterly) and the user's chosen economic events.
-- They replace the OPEX/events panel that used to sit on the dashboard's right side. Informational only: weight 0, so they
-- never change the risk budget. Dates come from ref_calendar_event; windows are tunable in ref_settings.
INSERT INTO ref_risk_gauge (gauge_key, label, weight, is_active, category, notes) VALUES
    ('opex_monthly',   'Monthly options expiration',   0, TRUE, 'macro', 'Calendar warning, informational only (weight 0).'),
    ('opex_quarterly', 'Quarterly options expiration', 0, TRUE, 'macro', 'Calendar warning (triple witching), informational only (weight 0).'),
    ('econ_events',    'Economic events ahead',        0, TRUE, 'macro', 'Calendar warning for the event types chosen in the E.IND picker, informational only (weight 0).')
ON CONFLICT (gauge_key) DO NOTHING;

INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('rd_opex_monthly_days', '3', 'opex_monthly gauge: warn this many calendar days before a monthly options expiration (3rd Friday, Thursday if a holiday).'),
    ('rd_opex_qtly_days',    '5', 'opex_quarterly gauge: warn this many calendar days before a quarterly (Mar/Jun/Sep/Dec) options expiration.'),
    ('rd_events_days',       '5', 'econ_events gauge: warn this many calendar days before any event type chosen in the E.IND picker (dashboard_calendar_types).')
ON CONFLICT (setting_name) DO NOTHING;

UPDATE ref_risk_gauge SET
    help = E'A monthly options expiration is coming up.\n- Fires when: the 3rd Friday of a non-quarter month (Thursday if Friday is a holiday) is within 3 days (setting rd_opex_monthly_days).\n- Why it matters: Dealer hedging around big option strikes can pin prices before expiration and release them after, so moves can look odd.',
    how_helps = 'Heads-up only. It does not change the risk score or any recommendation.'
WHERE gauge_key = 'opex_monthly';

UPDATE ref_risk_gauge SET
    help = E'A quarterly (triple witching) options expiration is coming up.\n- Fires when: the March, June, September or December options expiration is within 5 days (setting rd_opex_qtly_days).\n- Why it matters: Stock options, index options and futures all expire together, so volume is heavy and prices can swing around the expiry.',
    how_helps = 'Heads-up only. It does not change the risk score or any recommendation.'
WHERE gauge_key = 'opex_quarterly';

UPDATE ref_risk_gauge SET
    help = E'One of the economic events you chose to watch is coming up.\n- Fires when: an event type picked in the E.IND gear (Fed meeting, CPI, jobs, ...) falls within 5 days (setting rd_events_days).\n- Why it matters: Scheduled releases can move the whole market on the day, and prices often wait for them.',
    how_helps = 'Heads-up only. It does not change the risk score or any recommendation.'
WHERE gauge_key = 'econ_events';

-- 2026-12-01: month-end window reminder (last 4 trading days of a month). Informational only (weight 0).
INSERT INTO ref_risk_gauge (gauge_key, label, weight, is_active, category, notes) VALUES
    ('month_end_window', 'Month-end window', 0, TRUE, 'macro', 'Calendar warning (month-end flows), informational only (weight 0).')
ON CONFLICT (gauge_key) DO NOTHING;

INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('rd_month_end_days', '4', 'month_end_window gauge: warn during this many last trading days of each month.')
ON CONFLICT (setting_name) DO NOTHING;

UPDATE ref_risk_gauge SET
    help = E'The month is ending, when fund flows can move prices.\n- Fires when: today is one of the last 4 trading days of the month (setting rd_month_end_days).\n- Why it matters: Pension rebalancing and funds dressing up their month-end figures can push prices for reasons unrelated to the outlook. On the last day of a quarter, stocks heavily held by hedge funds have tended to rise late and fall back the next morning.\n- Evidence: Your saved S&P 500 history shows no reliable market-wide edge since 2021.',
    how_helps = 'Do not chase a late rise. It does not change the risk score or any recommendation.'
WHERE gauge_key = 'month_end_window';

-- 2026-12-01: "Vol funds buying" -- 1M realized vol has just fallen below 3M. Informational only (weight 0).
INSERT INTO ref_risk_gauge (gauge_key, label, weight, is_active, category, notes) VALUES
    ('vol_funds_buying', 'Vol funds buying (1M just fell below 3M)', 0, TRUE, 'vol', 'Good-news notice, informational only (weight 0).')
ON CONFLICT (gauge_key) DO NOTHING;

UPDATE ref_risk_gauge SET
    label = 'Vol funds buying (the volatility they size on is falling)',
    help = E'Volatility-control funds are adding stocks.\n- Fires when: the higher of S&P 1-month and 3-month realized volatility fell 0.5 points or more over 5 sessions.\n- Why it matters: These funds size their stock holdings on the higher figure, so as it falls they buy.',
    how_helps = 'Good news only. It does not change the risk score or any recommendation.'
WHERE gauge_key = 'vol_funds_buying';

-- 2026-12-05: negative gamma + Bearish fund flows holds the dial at Caution; "VIX falling fast" is a good-news notice.
INSERT INTO ref_risk_gauge (gauge_key, label, weight, is_active, category, notes) VALUES
    ('gamma_flow_danger', 'Negative gamma + Bearish fund flows', 0, TRUE, 'vol', 'Weight 0; holds the dial at Defensive while on.'),
    ('vix_falling_fast',  'VIX falling fast today (good news)',  0, TRUE, 'vol', 'Good-news notice, informational only (weight 0).')
ON CONFLICT (gauge_key) DO NOTHING;

INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('mw_vix_fast_fall_pct', '7', 'How careful box / vix_falling_fast gauge: VIX down this % or more from the prior close counts as falling fast.')
ON CONFLICT (setting_name) DO NOTHING;

UPDATE ref_risk_gauge SET
    help = E'Dealers are in negative gamma and the market report rates fund flows Bearish.\n- Fires when: both are true on the latest report.\n- Why it matters: Dealer hedging makes moves bigger while funds are selling, so falls can be fast.',
    how_helps = 'Holds the dial at Defensive or lower. It takes no points.'
WHERE gauge_key = 'gamma_flow_danger';

-- 2026-12-11: all 11 sectors down today, defensives included (live, market hours only). Weight 0, holds the dial at Caution.
INSERT INTO ref_risk_gauge (gauge_key, label, weight, is_active, category, notes) VALUES
    ('nowhere_to_hide', 'All sectors down, defensives too', 0, TRUE, 'vol', 'Weight 0; holds the dial at Caution while on. Live, market hours only.')
ON CONFLICT (gauge_key) DO NOTHING;

UPDATE ref_risk_gauge SET
    help = E'Every sector is falling today, even the safe ones.\n- Fires when: all 11 sector ETFs are down on the day, including Utilities, Staples and Health care. Only during market hours, from prices loaded after the open.\n- Why it matters: When the defensive sectors fall too, money is leaving everything and there is nowhere to hide.',
    how_helps = 'Wait and watch. Do not buy. Holds the dial at Caution or lower; it takes no points.'
WHERE gauge_key = 'nowhere_to_hide';

UPDATE ref_risk_gauge SET
    help = E'VIX is dropping hard during the day.\n- Fires when: VIX is down 7% or more from the prior close (setting mw_vix_fast_fall_pct), or has dropped below 30 today.\n- Why it matters: Funds that size stock holdings on volatility can start buying.\n- Evidence: Since 1991 most of the S&P gain came the same day. Dropping out of the F bucket also did better than normal over 1-2 weeks.',
    how_helps = 'Good news only. It does not change the risk score or any recommendation.'
WHERE gauge_key = 'vix_falling_fast';
