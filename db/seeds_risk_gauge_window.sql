-- 2026-12-05: market windows ("how careful to be" box). Notes are editable on /ref (ref_window_playbook); a re-run never
-- overwrites your wording. Logic: docs/market_window_logic.md.
INSERT INTO ref_window_playbook (tag, title, usual_lean, note, neg_gamma_note, calm_note, flow_note, reliability) VALUES
('EVENT_RISK','Major event','Either way, large','Big move possible either way. The surprise against the forecast matters, not the result alone.','Negative gamma makes the reaction larger.',NULL,'A big move can start fund buying or selling that lasts days.','Move is likely large; direction unknown')
ON CONFLICT (tag) DO NOTHING;
INSERT INTO ref_window_playbook (tag, title, usual_lean, note, neg_gamma_note, calm_note, flow_note, reliability) VALUES
('EVENT_EVE','Day before a major event','Quiet','Markets often wait. Do not read much into today''s direction.',NULL,NULL,NULL,'Medium')
ON CONFLICT (tag) DO NOTHING;
INSERT INTO ref_window_playbook (tag, title, usual_lean, note, neg_gamma_note, calm_note, flow_note, reliability) VALUES
('TRIPLE_WITCHING','Triple witching','Mixed, huge volume','Very heavy trading at the open and close. Today''s direction is mostly noise.','Much of the hedging expires today: check the gamma reading again on Monday.','Much of the hedging expires today: the calm may fade next week.','Little effect on the day.','High on volume; none on direction')
ON CONFLICT (tag) DO NOTHING;
INSERT INTO ref_window_playbook (tag, title, usual_lean, note, neg_gamma_note, calm_note, flow_note, reliability) VALUES
('MONTHLY_EXPIRY','Monthly expiry','Mixed','Monthly options expire. Prices often stick near large round levels.','The gamma reading can change after today.',NULL,NULL,'Low')
ON CONFLICT (tag) DO NOTHING;
INSERT INTO ref_window_playbook (tag, title, usual_lean, note, neg_gamma_note, calm_note, flow_note, reliability) VALUES
('VIX_EXPIRY','VIX expiry','Mixed','Volatility contracts expire this morning. Expect a choppy open.',NULL,NULL,'Little effect.','Low')
ON CONFLICT (tag) DO NOTHING;
INSERT INTO ref_window_playbook (tag, title, usual_lean, note, neg_gamma_note, calm_note, flow_note, reliability) VALUES
('QUARTER_END_EXPIRY','Quarter-end expiry','Mixed','Quarter-end options expire. Expect a noisy close.','Prices can stick near large levels, then move after.',NULL,'Little effect on the day.','Low')
ON CONFLICT (tag) DO NOTHING;
INSERT INTO ref_window_playbook (tag, title, usual_lean, note, neg_gamma_note, calm_note, flow_note, reliability) VALUES
('PRE_EXPIRY_SUPPORT','Expiry-week support','Slightly up, calm','Hedges are unwinding, which usually supports prices.','Unreliable while gamma is negative.','Calm, sticky trading is likely.','A steady rise can pull lightly invested funds in as buyers.','Medium in positive gamma; low in negative gamma')
ON CONFLICT (tag) DO NOTHING;
INSERT INTO ref_window_playbook (tag, title, usual_lean, note, neg_gamma_note, calm_note, flow_note, reliability) VALUES
('WINDOW_OF_WEAKNESS','Weak week','Vulnerable','Hedges have expired and support is low. Bad news hits harder. This is not a predicted drop.','The riskiest mix: little support and bigger swings.',NULL,'Fund selling has no cushion and can snowball.','Thin: mild since 1990, mostly gone since 2010')
ON CONFLICT (tag) DO NOTHING;
INSERT INTO ref_window_playbook (tag, title, usual_lean, note, neg_gamma_note, calm_note, flow_note, reliability) VALUES
('SANTA_RALLY','Santa rally','Slightly up','Thin holiday trading with a mild upward lean. Fails in some years.','Thin trading makes negative-gamma swings larger.',NULL,'Thin trading magnifies fund buying or selling.','Medium')
ON CONFLICT (tag) DO NOTHING;
INSERT INTO ref_window_playbook (tag, title, usual_lean, note, neg_gamma_note, calm_note, flow_note, reliability) VALUES
('NEW_YEAR_MONEY','New-year money','Slightly up','New-year contributions get invested. Stronger after an up year.',NULL,NULL,NULL,'Low to medium')
ON CONFLICT (tag) DO NOTHING;
INSERT INTO ref_window_playbook (tag, title, usual_lean, note, neg_gamma_note, calm_note, flow_note, reliability) VALUES
('NEG_GAMMA_DAY','No special date','None','Nothing is scheduled, but gamma is negative: ordinary buying or selling can turn into a bigger move.',NULL,NULL,NULL,'Swings about twice as large, June to Dec 2026')
ON CONFLICT (tag) DO NOTHING;

INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('mw_jumpy_pct', '70', 'Market window box: "jumpy lately" when 10-day S&P movement or VIX ranks at or above this percent of the past year.')
ON CONFLICT (setting_name) DO NOTHING;

-- Weight 0: takes no points. While on, the dial reads no better than Caution (etl/derive_risk_dial.py CAUTION_CAP_GAUGES).
INSERT INTO ref_risk_gauge (gauge_key, label, weight, is_active, category, notes) VALUES
    ('very_careful_day', 'Be very careful day', 0, TRUE, 'macro', 'Market window box says Be very careful: the dial is held at Caution.')
ON CONFLICT (gauge_key) DO NOTHING;

UPDATE ref_risk_gauge SET
    help = E'Today is a "Be very careful" day in the box under the dial.\n- Fires when: a major event day, a weak week in negative gamma, or the day''s points reach 61.\n- Why it matters: Prices can move much more than usual.',
    how_helps = 'While on, the dial reads no better than Caution. It takes no points.'
WHERE gauge_key = 'very_careful_day';
