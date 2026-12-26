// Done popup / Focus card: under the call, a box of what argues against it (2026-12-24, user: "i need to see at glance what is
// important"; the line of lists that agree was removed the same day). Display only: the call and its amount are not changed.
//   doneGlance(row, side)      -> { watch: [text], notes: [grey text] }     side = the Final Call's 'buy' | 'sell' | anything else
//   doneGlanceHtml(row, side)  -> the Watch box
// 2026-12-24, user: the short source codes, as the Action popup shows them (MACROSHOW is MS there)
const _GL_SRC = { MACROSHOW: 'MS' };
const _glName = s => _GL_SRC[s.source] || s.source || '?';
const _glNum = v => (v == null || v === '' ? null : Number(v));
// a tunable from ref_settings, as the page loaded it (`state` belongs to actionable.js)
const _glSetting = (key, dflt) => (typeof state !== 'undefined' && state[key] != null ? state[key] : dflt);
const _glMd = d => { const p = String(d || '').slice(0, 10).split('-'); return p.length === 3 ? Number(p[1]) + '/' + Number(p[2]) : ''; };

// 2026-12-24, user: "make those watches nice" -- each kind has its own icon and colour. The colour says what it is about,
// not how serious it is. Anything not matched is a list's drop / cut or Technical's Sell Some.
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
const _GL_KINDS = [                               // [what the text starts or ends with, icon, colour]
  [/^(RSI|MACD)/, 'wave', 'mom'],                 // momentum
  [/^(Below|Lower high)|3-month low$/, 'down', 'price'],
  [/^(Higher low|Crossed above|Strong|Dip)|3-month high$/, 'up', 'price'],
  [/volume$|^Heavy-selling/, 'bars', 'vol'],
  [/^(IV|HV)/, 'swing', 'swing'],                 // how much it swings
  [/^Earnings/, 'diamond', 'earn'],
  [/./, 'cross', 'list'],
];

// "ETF Pro dropped it (12/18)"
function _glCut(s) {
  const what = String(s.action).toUpperCase() === 'REMOVE' ? ' dropped it' : ' cut it';
  const when = _glMd(s.snapshot_date);
  return _glName(s) + what + (when ? ' (' + when + ')' : '');
}

function doneGlance(row, side) {
  const trading = side === 'buy' || side === 'sell';
  const all = row.source_actions || [];
  const tech = ((row.why_card && row.why_card.steps) || []).find(s => s.key === 'technical') || null;
  const watch = [], notes = [];

  // Watch: what argues against the call (2026-12-24, user: agreed item by item). Thresholds are the Action popup's own.
  const buying = side === 'buy', selling = side === 'sell';
  const rsi = _glNum(row.rsi), iv = _glNum(row.iv_percentile), px = _glNum(row.last_price);
  if (rsi != null) {
    const read = rsi >= _glSetting('rsiOverbought', 70) ? 'overbought' : rsi <= _glSetting('rsiOversold', 30) ? 'oversold' : '';
    const text = 'RSI ' + Math.round(rsi) + ' ' + read;
    if (read && !trading) notes.push(text);       // no call to argue with: said in grey
    else if ((buying && read === 'overbought') || (selling && read === 'oversold')) watch.push(text);
  }
  // both of the user's MACD figures; their sign is rising / falling since the day before
  const m = _glNum(row.a_macd_brr), h = _glNum(row.a_macdh_d_brr);
  if (buying && m < 0 && h < 0) watch.push('MACD falling');
  if (selling && m > 0 && h > 0) watch.push('MACD rising');
  if (buying && iv != null && iv >= 70) watch.push('IV high (' + Math.round(iv) + ' of 100)');
  if (selling && iv != null && iv <= 30) watch.push('IV low (' + Math.round(iv) + ' of 100)');
  if (buying) {
    const below = [[20, row.avg_20], [50, row.avg_50], [200, row.avg_200]]
      .filter(([, avg]) => px != null && _glNum(avg) != null && px < _glNum(avg)).map(([days]) => days);
    if (below.length) watch.push('Below ' + below.join(' / ') + '-day');
    const rvol = _glNum(row.rvol);
    if (rvol != null && rvol >= _glSetting('vlmRvolAvoidThreshold', 1.5) && Number(row.pct_change) > 0) watch.push('Up on very heavy volume');
    // 2026-12-25, user: IV spike (left out after a sharp price drop, vs_stress: those tended to bounce) and IV discount
    // (IV 10% or more under HV = little protection, Hedgeye's reading; an HV of 10% or less is rounding noise)
    if (row.vs_iv_spiked && !row.vs_stress) watch.push('IV spike' + (row.vs_iv_spike_ago != null ? ' ' + row.vs_iv_spike_ago + 'd' : ''));
    const prem = typeof _ivPremium === 'function' ? _ivPremium(row) : null;
    if (prem != null && prem <= -10 && !(row.hv != null && Number(row.hv) * 100 <= 10)) watch.push('IV discount ' + Math.round(-prem) + '%');
    if (row.vs_hv_spiked) watch.push('HV spike' + (row.vs_hv_spike_ago != null ? ' ' + row.vs_hv_spike_ago + 'd' : ''));
  }
  if (!selling) {
    // the PVV panel's Week line: price up while the week's volume is 10% or more under the 20 days before
    const wk = (row.pvv_detail || {}).d5 || {};
    if (wk.p_roc != null && wk.v_avg_roc != null && wk.p_roc >= 0.005 && wk.v_avg_roc <= -0.10) watch.push('Up on fading volume');
    // 2026-12-25, user: the opposite of 'Up on very heavy volume', on buys and holds
    const vol = _glNum(row.rvol);
    if (vol != null && vol >= _glSetting('vlmRvolAvoidThreshold', 1.5) && Number(row.pct_change) < 0) watch.push('Down on very heavy volume');
    if (typeof _heavySelling === 'function' && _heavySelling(row)) watch.push(_HEAVY_SELL_TEXT);
    all.filter(s => ['REMOVE', 'REDUCE'].includes(String(s.action).toUpperCase())).forEach(s => watch.push(_glCut(s)));
    if (tech && tech.text === 'SELL SOME') watch.push('Technical says Sell Some');
  }
  // the risk range against the call, as the popup's Signs line counts it: 5 days or more (2026-12-24, user)
  const run = row.signs && (buying ? row.signs.high : selling ? row.signs.low : null);
  if (run && run.days >= 5) watch.push((buying ? 'Lower high ' : 'Higher low ') + run.days + (run.capped ? '+' : '') + ' days');
  const t = row.signs && row.signs.trend;
  if (selling && t && t.cross === 'up' && t.ago === 0) watch.push('Crossed above Trend today');
  const ed = row.earnings_days == null ? null : Math.round(Number(row.earnings_days));
  if (ed != null && ed >= 0 && ed <= 7) watch.push(ed === 0 ? 'Earnings today' : 'Earnings in ' + ed + (ed === 1 ? ' day' : ' days'));

  // 2026-12-25, user: the one line that is good news, so it is not counted in `watch` (actionable_pops.js decides when)
  const good = !selling && typeof _strongStillUp === 'function' && _strongStillUp(row) ? [_STRONG_UP_TEXT] : [];
  // 2026-12-25, user: the PVV column's BUY_DIP (bullish outlook, price down on lower volume), so the two always agree
  if (!selling && row.pvv_decision === 'BUY_DIP') good.push('Dip on light volume');

  const at3m = typeof _threeMonthNote === 'function' ? _threeMonthNote(row) : '';
  if (at3m) notes.push(at3m);      // grey: a fact, not an argument against the call

  return { watch, notes, good };
}

function doneGlanceHtml(row, side) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const trading = side === 'buy' || side === 'sell';
  const g = doneGlance(row, side);
  const tip = lines => ' title="' + esc(lines.map(t => '• ' + t).join('\n')) + '"';
  const watchTip = tip(['What argues against the call',
    'Buys and holds, good news: strong and still moving up = above both lines, upper part of the range, bands going up, up today, not overbought, no Technical signal',
    'Buys and holds, good news: dip on light volume = the PVV column says BUY_DIP',
    'Buys: RSI overbought, MACD falling, IV high, below the 20 / 50 / 200-day average, up on very heavy volume, HV spike, lower high 5 days or more, IV spike (not after a sharp price drop), IV 10% or more below HV (little protection)',
    'Buys and holds: up on fading volume, down today on very heavy volume',
    'Buys and holds: heavy-selling day = the last unusually heavy volume day was a sharp price drop',
    'All, grey note: at the 3-month high or low (within 2%, or beyond)',
    'Sells: RSI oversold, MACD rising, IV low, higher low 5 days or more, crossed above Trend today',
    'Buys and holds: a list dropped or cut it, Technical says Sell Some',
    'Holds: RSI overbought or oversold', 'All: earnings within 7 days', 'Information only: the call does not change']);
  // 2026-12-24, user: the box keeps three lines, filled or not
  const chip = (text, grey) => {
    const [, icon, kind] = _GL_KINDS.find(k => k[0].test(text));
    return '<em class="rap-w ' + (grey ? 'grey' : kind) + '"><i><svg viewBox="0 0 12 12" aria-hidden="true"><path d="' + _GL_ICON[icon] + '"/></svg></i>'
      + esc(text) + '</em>';
  };
  const items = g.good.concat(g.watch).map(w => chip(w)).concat(g.notes.map(n => chip(n, true))).join('');
  // 2026-12-24, user: no heading or count -- the tags speak for themselves; the explanation is on hovering the box
  const box = '<div class="rap-watch' + (g.watch.length ? ' on' : '') + '"' + watchTip + '><div class="rap-watch-b">'
    + (items || '<span class="rap-gl-none">\u2713 nothing to watch</span>') + '</div></div>';
  return '<div class="rap-glance">' + box + '</div>';
}
if (typeof module !== 'undefined') module.exports = { doneGlance, doneGlanceHtml };
