-- 2026-11-30: Risk Dial short-dated volatility spike. Fires only on the first 9-day VIX reading above the level; VIX the day before
-- decides the message (investable = buy, otherwise don't buy). Informational only: weight 0.
INSERT INTO ref_risk_gauge (gauge_key, label, weight, is_active, category, notes) VALUES
    ('short_vol_spike', 'Short-dated volatility spike', 0, TRUE, 'vol', 'Buy / do not buy message, informational only (weight 0).')
ON CONFLICT (gauge_key) DO NOTHING;

INSERT INTO ref_settings (setting_name, setting_value, description) VALUES
    ('rd_spike_9d_level', '20', 'short_vol_spike gauge: fires on the first day the 9-day VIX closes above this level.')
ON CONFLICT (setting_name) DO NOTHING;

UPDATE ref_risk_gauge SET
    help = E'Short-term fear has just jumped.\n- Fires when: the 9-day VIX closes above 20 for the first day (setting rd_spike_9d_level). VIX the day before decides the message: below its investable line means buy, otherwise do not buy.\n- Why it matters: A spike out of a calm market has tended to fade, while a spike in a choppy market has not.'
WHERE gauge_key = 'short_vol_spike';
