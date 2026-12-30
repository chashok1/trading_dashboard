// Reasons for / against the Final Call -- ONE list for the Actionable grid's icons (web/row_icons.js) and the Watch box in
// the Done popup / Focus card (2026-12-28, user, approved item by item: docs/actionable_logic.md). Display only.
//   reasonItems(row, side) -> [{ id: icon, good: supports the call, chips: [short text], lines: [hover text] }]
//                             side = the Final Call's 'buy' | 'sell' | anything else (HOLD / no call: read as for / against buying)
//   doneGlanceHtml(row, side) -> the Watch box
// 2026-12-24, user: the short source codes, as the Action popup shows them (MACROSHOW is MS there)
const _GL_SRC = { MACROSHOW: 'MS' };
const _glName = s => _GL_SRC[s.source] || s.source || '?';
const _glNum = v => (v == null || v === '' ? null : Number(v));
// a tunable from ref_settings, as the page loaded it (`state` belongs to actionable.js)
const _glSetting = (key, dflt) => (typeof state !== 'undefined' && state[key] != null ? state[key] : dflt);
const _glMd = d => { const p = String(d || '').slice(0, 10).split('-'); return p.length === 3 ? Number(p[1]) + '/' + Number(p[2]) : ''; };
const _glJson = v => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch (_) { return null; } };

// drawn, not typed: symbol characters sat unevenly in their circles (2026-12-24, user). 12x12, centred on 6,6.
const _GL_ICON = {
  wave: 'M1.5 7c1.5-3.5 3-3.5 4.5-1s3 2.5 4.5-1',
  down: 'M6 2.5v7M3 6.5l3 3 3-3',
  up: 'M6 9.5v-7M3 5.5l3-3 3 3',
  bars: 'M3 9.5v-3M6 9.5v-7M9 9.5v-5',
  swing: 'M2 4.25c1.3-1.5 2.7-1.5 4 0s2.7 1.5 4 0M2 7.75c1.3-1.5 2.7-1.5 4 0s2.7 1.5 4 0',
  diamond: 'M6 2l4 4-4 4-4-4z',
  cross: 'M3.5 3.5l5 5M8.5 3.5l-5 5',
};
const _GL_SHAPE = { overbought: 'wave', oversold: 'wave', top: 'up', bottom: 'down', run: 'down', runup: 'up', strong: 'up', weak: 'down',
                    trend_up: 'up', trend_down: 'down', avg_up: 'up', avg_down: 'down', wind_up: 'up', wind_down: 'down',
                    heavy_up: 'bars', heavy_down: 'bars', spike: 'swing', ivlow: 'swing', band: 'wave', earn: 'diamond' };

// "ETF Pro dropped it (12/18)"
function _glCut(s) {
  const act = String(s.action).toUpperCase();
  const what = act === 'REMOVE' ? ' dropped it' : ' cut it';
  const when = _glMd(s.snapshot_date);
  return _glName(s) + what + (when ? ' (' + when + ')' : '');
}

// The mirror of _strongStillUp (actionable_pops.js): below both lines, under 40% of the range, bands going down, down on the day,
// not oversold, no Technical signal and not a buy call.
function _weakStillDown(row) {
  const n = v => (v == null || v === '' ? NaN : Number(v));
  const px = n(row.last_price), lrr = n(row.lrr), trr = n(row.trr), rsi = n(row.rsi);
  return row.tech_score == null && !['BM', 'BS', 'BMN'].includes(String(row.final_code || '').toUpperCase())
    && px < n(row.a_trade_value) && px < n(row.a_trend_value)
    && trr > lrr && (px - lrr) / (trr - lrr) < 0.4
    && n(row.bb_rng_strk_rule) < 0 && n(row.pct_change) < 0 && rsi > _glSetting('rsiOversold', 30);
}

// "Removed from Signal Strength 09/24 (91 days ago), price +31.6% since." -> "SSS drop 9/24, +31.6%" (etl/sell_hold.py
// writes the sentences). A sentence in another shape is left as it is.
function _glNote(full) {
  const m = full.match(/^(.*?) (\d\d)\/(\d\d)\b/);
  if (!m) return full;
  const name = m[1].replace(/^Removed from Signal Strength$/, 'SSS drop').replace(/^Real-time SELL ALL alert on$/i, 'RT sell').replace(/ sell all$/, ' sell');
  const move = full.match(/price ([+-][\d.]+%)/);
  return name + ' ' + Number(m[2]) + '/' + Number(m[3]) + (move ? ', ' + move[1] : '');
}

// 2026-12-28, user: most serious first, on the grid and in the box (a judgment, not a measured score). 'earn' is the box's
// Earnings chip; the grid has its own icon for it.
const _GL_ORDER = ['sellsome', 'trend_down', 'trend_up', 'weight', 'earn', 'provenbad', 'proven', 'heavy_down', 'heavy_up', 'spike', 'run', 'runup',
                   'weak', 'strong', 'avg_down', 'avg_up', 'band', 'top', 'bottom', 'overbought', 'oversold', 'ivlow', 'again', 'wind_down', 'wind_up', 'note'];
const _glRank = id => { const i = _GL_ORDER.indexOf(id); return i < 0 ? _GL_ORDER.length : i; };

function reasonItems(row, side) {
  const buying = side === 'buy', selling = side === 'sell';
  const items = [];
  // one item per icon and side; `good` = supports the call
  const add = (id, good, chip, line) => {
    let it = items.find(x => x.id === id && x.good === good);
    if (!it) items.push(it = { id, good, chips: [], lines: [] });
    if (!it.chips.includes(chip)) it.chips.push(chip);
    it.lines.push(line || chip);
  };
  // a fact that is good or bad for BUYING: a sell reads it the other way round
  const mkt = (id, bull, chip, line) => add(id, selling ? !bull : bull, chip, line);

  const rsi = _glNum(row.rsi), px = _glNum(row.last_price), iv = _glNum(row.iv_percentile), rvol = _glNum(row.rvol);
  const chg = Number(row.pct_change), ma200 = _glNum(row.avg_200);

  const pos = typeof _rawRrPos === 'function' ? _rawRrPos(row) : null, zone = 100 * _glSetting('rangeTrrZone', 0.20);
  if (pos != null && pos >= 100 - zone) mkt('top', false, 'Near top of range', 'Price is near the top of its range');
  if (pos != null && pos <= zone) mkt('bottom', true, 'Near bottom of range', 'Price is near the bottom of its range');
  if (rsi != null) {
    const lo = _glSetting('rsiOversold', 30);
    if (rsi >= _glSetting('rsiOverbought', 70)) mkt('overbought', false, 'RSI ' + Math.round(rsi) + ' overbought');
    else if (rsi <= lo) {
      const deep = px != null && ma200 > 0 && px / ma200 - 1 <= -0.05 && iv != null && iv >= 70;
      mkt('oversold', true, 'RSI ' + Math.round(rsi) + ' oversold', 'RSI ' + Math.round(rsi) + ' oversold' + (deep ? ', also well under the 200-day average with big swings' : ''));
    }
  }
  const avgs = [[20, row.avg_20], [50, row.avg_50], [200, row.avg_200]].map(([d, v]) => [d, _glNum(v)]);
  const below = avgs.filter(([, v]) => px != null && v != null && px < v).map(([d]) => d);
  if (below.length) mkt('avg', false, 'Below ' + (below.length > 1 ? below.slice(0, -1).join(', ') + ' and ' : '') + below[below.length - 1] + '-day');
  else if (px != null && avgs.every(([, v]) => v != null && px >= v)) mkt('avg', true, 'Above 20, 50 and 200-day');

  if (!selling) {
    if (row.vs_iv_spiked && !row.vs_stress) mkt('spike', false, 'IV spike' + (row.vs_iv_spike_ago != null ? ' ' + row.vs_iv_spike_ago + 'd' : ''));
    if (row.vs_hv_spiked) mkt('spike', false, 'HV spike' + (row.vs_hv_spike_ago != null ? ' ' + row.vs_hv_spike_ago + 'd' : ''));
    // IV 10% or more under HV = little protection (Hedgeye's reading; an HV of 10% or less is rounding noise)
    const prem = typeof _ivPremium === 'function' ? _ivPremium(row) : null;
    if (prem != null && prem <= -10 && !(row.hv != null && Number(row.hv) * 100 <= 10)) mkt('ivlow', false, 'IV ' + (prem <= -30 ? 'very cheap ' : 'cheap ') + Math.round(-prem) + '%', 'IV ' + Math.round(-prem) + '% below HV: little protection');
  }

  // volume: one item for, one against
  const heavy = rvol != null && rvol >= _glSetting('vlmRvolAvoidThreshold', 1.5);
  if (heavy && chg > 0) mkt('heavy', false, 'Up on very heavy volume', 'Up on very heavy volume (' + rvol.toFixed(1) + 'x), possible buying climax');
  const wk = (row.pvv_detail || {}).d5 || {};
  if (wk.p_roc != null && wk.v_avg_roc != null && wk.p_roc >= 0.005 && wk.v_avg_roc <= -0.10) mkt('heavy', false, 'Up on fading volume');
  if (heavy && chg < 0) mkt('heavy', false, 'Down on very heavy volume');
  // _heavySelling() leaves sells out; here it supports them
  if (row.vs_spike_outlook != null && Number(row.vs_spike_outlook) <= -3) mkt('heavy', false, _HEAVY_SELL_TEXT);
  const pvv = typeof _pvvReason === 'function' ? _pvvReason(row, side) : null;     // already relative to the call
  if (pvv) {
    const d = row.pvv_decision;
    add('heavy', pvv.good, d === 'BUY_DIP' ? 'Dip on light volume' : 'PVV ' + (_PVV_LABEL[d] || d), pvv.text.replace(/^Price and volume:/, 'PVV:'));
  }

  const wc = _glJson(row.why_card) || {};
  const tech = (wc.steps || []).find(s => s.key === 'technical') || null;
  if (!selling) {
    ((tech && tech.lines) || []).filter(l => l.warn && !/not used:/.test(l.text))
      .forEach(l => mkt('band', false, /band/i.test(l.text) ? 'Falling Bollinger band' : l.text, l.text));
    if (tech && tech.text === 'SELL SOME') mkt('sellsome', false, 'Technical says Sell Some');
  }
  for (const s of (typeof _sourcesOf === 'function' ? _sourcesOf(row) : row.source_actions || [])) {
    if (s.warning_only) mkt('weight', false, 'SSS weight fell', 'SSS weight fell' + (s.snapshot_date ? ' on ' + _glMd(s.snapshot_date) : '') + (s.reason ? ' (' + s.reason + ')' : ''));
    else if (['REMOVE', 'REDUCE'].includes(String(s.action).toUpperCase())) mkt('weight', false, _glCut(s));
  }
  // 2026-12-28, user: short in the box ("ETF drop 12/10, -3.2%"), the full sentence on hover, never "Information only"
  (wc.notes || []).forEach(n => {
    const full = String(n).replace(/\s*Information only\.?\s*$/i, '');
    mkt('note', false, _glNote(full), full);
  });

  // the Trade and Trend lines: below either = bad for buying, above both = good; a cross today says so (2026-12-28, user)
  const lines = [['Trend', 'trend', _glNum(row.a_trend_value)], ['Trade', 'trade', _glNum(row.a_trade_value)]].filter(l => px != null && l[2] > 0);
  const crossed = (key, way) => { const s = row.signs && row.signs[key]; return !!s && s.ago === 0 && s.cross === way; };
  for (const [name, key, v] of lines) {
    if (px < v) mkt('trend', false, crossed(key, 'down') ? 'Crossed below ' + name + ' today' : 'Below ' + name + ' line');
    else if (crossed(key, 'up')) mkt('trend', true, 'Crossed above ' + name + ' today');
  }
  if (lines.length === 2 && lines.every(l => px > l[2])) mkt('trend', true, 'Above Trade and Trend');
  // the risk range stepping one way for 5 days or more, as the popup's Signs line counts it (2026-12-24 / 28, user)
  for (const [key, good, name, id] of [['high', false, 'Lower high ', 'run'], ['low', true, 'Higher low ', 'runup']]) {
    const run = row.signs && row.signs[key];
    if (run && run.days >= 5) mkt(id, good, name + run.days + (run.capped ? '+' : '') + ' days');
  }
  if (!selling && row.warn_added_this_leg) mkt('again', false, 'Already bought this pullback', 'Already bought since price last closed at or above the top of its range');
  if (!selling && typeof _strongStillUp === 'function' && _strongStillUp(row)) mkt('strong', true, _STRONG_UP_TEXT);
  if (!buying && _weakStillDown(row)) mkt('weak', false, 'Weak and still falling', 'Weak and still falling: below both lines, lower part of the range, bands going down, down today');

  // market-wide: area, sector, market volatility, yield curve -- one item
  for (const f of (typeof _areaFlagsFor === 'function' ? _areaFlagsFor(row, side) : [])) {
    if (!['headwind', 'stretched', 'tailwind'].includes(f.verdict)) continue;
    const bull = f.verdict === 'tailwind';
    mkt('wind', bull, f.label + ' ' + f.verdict, f.label + ' area ' + f.verdict + (f.inverted ? ' [inverse position]' : '') + (f.message ? ', ' + f.message : ''));
  }
  if (!selling) {
    if (_glSetting('curveInvertedWarn', false) && row.sector === 'Financials') mkt('wind', false, 'Yield curve flat', 'Yield curve flat or inverted: bad for banks');
    if (row.sector_stance != null && Number(row.sector_stance) < 0 && row.sector && row.sector !== 'N/A') mkt('wind', false, 'Sector ' + row.sector + ' is Bear');
    const flag = v => String(v || '').trim().toUpperCase() === 'Y';
    const ac = String(row.real_asset_class || '').toLowerCase(), sec = String(row.sector || '').toLowerCase();
    const gauges = [['S&P Vol', flag(row.idx_sp500)], ['Nasdaq Vol', flag(row.idx_nasdaq)], ['Dow Vol', flag(row.idx_dow)],
      ['Russell Vol', flag(row.idx_russell)], ['Gold Vol', /gold|silver|precious/.test(ac + ' ' + sec)], ['Oil Vol', sec === 'energy'],
      ['Bond Vol', /fixed income|bond/.test(ac) || sec === 'financials']].filter(g => g[1]).map(g => g[0]);
    const zones = _glSetting('volZones', {});
    for (const g of gauges) {
      const z = zones[g];
      if (z && (z.zone === 'chop' || z.zone === 'elevated')) mkt('wind', false, g + ' not investable', g + ' not investable (' + z.zone + (z.last != null ? ', ' + Number(z.last).toFixed(1) : '') + ')');
    }
  }

  // rules: proven results only
  const fires = _glJson(row.rules_engine_fires);
  for (const f of (Array.isArray(fires) ? fires : [])) {
    const id = String(f.rule_id || f.id || f), s = _glSetting('scorecard', {})[id];
    if (!s || s.edge_20d == null || s.confidence !== 'proven') continue;
    const e = Number(s.edge_20d), rs = _ruleSide(id);
    if (rs === 'buy') mkt(e > 0 ? 'proven' : 'provenbad', e > 0, 'Rule ' + id + (e > 0 ? ' proven' : ' proven wrong'), 'Rule ' + id + ' fired buy, record ' + (e > 0 ? '+' : '') + e.toFixed(1) + '%');
    else if (rs === 'sell' && e > 0) mkt('provenbad', false, 'Sell rule ' + id + ' proven', 'Sell rule ' + id + ' has been right (+' + e.toFixed(1) + '%)');
  }
  // 2026-12-28, user: one picture never means two opposite things -- the picture shows the fact (up / down), the colour for / against
  for (const it of items) if (['trend', 'avg', 'heavy', 'wind'].includes(it.id)) it.id += (selling ? !it.good : it.good) ? '_up' : '_down';
  return items.sort((a, b) => _glRank(a.id) - _glRank(b.id));
}

function doneGlanceHtml(row, side) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const called = (side === 'buy' || side === 'sell') && typeof finalCall === 'function';
  const forColour = called ? _actColor(finalCall(row).code) : '#15803d';
  const againstColour = called ? _againstColour(side) : '#dc2626';
  const chip = (text, shape, colour, lines, key) => '<em class="rap-w' + (colour ? '' : ' grey') + '"' + (key ? ' data-ri="' + key + '"' : '')
    + (colour ? ' style="color:' + colour + ';background:' + colour + '1f;"' : '')
    + (lines ? ' title="' + esc(lines.map(t => '• ' + t).join('\n')) + '"' : '')
    + '><i><svg viewBox="0 0 12 12" aria-hidden="true"><path d="' + _GL_ICON[shape] + '"/></svg></i>' + esc(text) + '</em>';
  const all = reasonItems(row, side);
  const chipsOf = (x, colour) => x.chips.map(c => chip(c, _GL_SHAPE[x.id] || 'cross', colour, x.lines, x.id));
  const chips = good => all.filter(x => x.good === good).flatMap(x => chipsOf(x, good ? forColour : againstColour));
  const bad = all.filter(x => !x.good);
  const against = bad.filter(x => _glRank(x.id) < _glRank('earn')).flatMap(x => chipsOf(x, againstColour));
  // 2026-12-30, user: the grid's ✋ (unheld, did not qualify as a new buy) leads the box, with the same reason
  const handed = typeof state !== 'undefined' && (state.lastSections || []).some(sec => sec.groups.some(g => g.items.some(i => i.other && i.row.tos_symbol === row.tos_symbol)));
  if (handed) {
    const why = (typeof _notNewBuyReason === 'function' && _notNewBuyReason(row)) || 'it did not pass the New add tests';
    against.unshift(chip('Not a new buy: ' + why, 'cross', againstColour, ['Not a new buy', 'Reason: ' + why, 'Nobody holds it'], 'notnew'));
  }
  const ed = row.earnings_days == null ? null : Math.round(Number(row.earnings_days));
  if (ed != null && ed >= 0 && ed <= 7) against.push(chip(ed === 0 ? 'Earnings today' : 'Earnings in ' + ed + (ed === 1 ? ' day' : ' days'), 'diamond', againstColour, null, 'earn'));
  against.push(...bad.filter(x => _glRank(x.id) > _glRank('earn')).flatMap(x => chipsOf(x, againstColour)));
  // 2026-12-30, user: stop hit, a clash with your long-term note and a held-back call lead the box (card only, not the grid icons)
  const first = [];
  if (row.stop_breached) first.push(chip('STOP hit', 'cross', '#dc2626',
    ['Just crossed below its ' + (row.stop_signal === 'TN SA' ? 'Trend' : 'Trade') + ' line', 'A warning only'], 'stop'));
  const lt = row.conviction_direction;
  if (row.conviction_hold && lt !== 'PIPELINE' && side === (lt === 'AVOID' ? 'buy' : 'sell')) {
    const name = lt === 'AVOID' ? 'Avoid' : 'Hold';
    first.push(chip('Against your ' + name + ' note', 'cross', againstColour,
      ['This call goes against your long-term ' + name + ' note'].concat(row.conviction_note ? [row.conviction_note] : []), 'ltclash'));
  }
  const held = String(row.suppressed_reason || '');
  if (held && !/^NOT HELD/.test(held)) first.push(chip('Held back: ' + held.split(/[:(\u2014]/)[0].trim().toLowerCase(), 'diamond', '#b45309',
    ['The call was held back', held], 'heldback'));
  against.unshift(...first);
  const at3m = typeof _threeMonthNote === 'function' ? _threeMonthNote(row) : '';       // grey: a fact, not for or against
  // 2026-12-28, user: against first, then for
  const out = against.concat(chips(true), at3m ? [chip(at3m, /high/.test(at3m) ? 'up' : 'down', '')] : []).join('');
  // 2026-12-24, user: no heading or count -- the tags speak for themselves; the box keeps three lines, filled or not
  const box = '<div class="rap-watch' + (against.length ? ' on' : '') + '"><div class="rap-watch-b">'
    + (out || '<span class="rap-gl-none">\u2713 nothing to watch</span>') + '</div></div>';
  return '<div class="rap-glance">' + box + '</div>';
}
if (typeof module !== 'undefined') module.exports = { reasonItems, doneGlanceHtml };
