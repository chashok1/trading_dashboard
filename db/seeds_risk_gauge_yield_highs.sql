-- 2026-11-13, user: "Yields at a watched level" covers the 10Y, 2Y and 30Y. Idempotent; run AFTER seeds_risk_gauge_help.sql / _how.sql.
-- 30Y watch levels (x10 scale like TNX:CGI: 50 = 5.0%). The 2Y 4.5% / 5.0% levels are in etl/derive_risk_dial.py (_YIELD_EXTRA_LEVELS).
INSERT INTO ref_level_watch (tos_symbol, level_value, tolerance, label, is_active) VALUES
    ('TYX:CGI', 50.00, 1.00, '30Y at 5% (x10-scaled)',   TRUE),
    ('TYX:CGI', 55.00, 1.00, '30Y at 5.5% (x10-scaled)', TRUE),
    ('TYX:CGI', 60.00, 1.00, '30Y at 6% (x10-scaled)',   TRUE)
ON CONFLICT (tos_symbol, level_value) DO NOTHING;

-- Popup text. Reference highs: daily closes (ref_record_level / FRED), checked 2026-11-13; the 10Y list also has recent cycle highs.
UPDATE ref_risk_gauge SET help = E'Interest rates are at their highest in 6 months.\n- Fires when: the 2, 10 or 30-year yield is at its 6-month high, or within 0.05 points of it.\n- Why it matters: Rising rates weigh on stocks.'
WHERE gauge_key = 'yield_level_watch';
