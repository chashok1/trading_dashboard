/* Actionable popup builders (action popup, notes/symbol popup and their helpers).
 * Moved verbatim out of web/actionable.js (2026-10-17) so the popups can be reused; behaviour unchanged.
 * Classic script: loaded BEFORE actionable.js, shares its global scope. Reads the grid `state` at call time only. */
const $ = (id) => document.getElementById(id);

// 2026-10-28, user: clicking a source name in the Action popup opens that source's Hedgeye page.
// URLs come from ext_links (GET /api/ext-links, keyed by panel_key); loaded once, so a popup opened
// before it lands just shows the plain name.
const _SRC_LINK_KEY = { CALL: 'call', TOP5: 'top5', ETF: 'etf_pro', ETFCHG: 'etf_pro', SSS: 'sss', SSSCHG: 'sss',
  MACROSHOW: 'macro_show', RR: 'trend_change', RTA: 'alerts', II: 'investing_ideas', IICHG: 'investing_ideas', PS: 'portfolio' };
let _extLinks = {};
fetch('/api/ext-links').then(r => r.ok ? r.json() : {}).then(l => { _extLinks = l || {}; }).catch(() => {});
function _srcNameHtml(label) {
  const shown = label === 'MACROSHOW' ? 'MS' : label;
  const l = _extLinks[_SRC_LINK_KEY[String(label || '').toUpperCase()]];
  if (!l || !l.url) return `<span class="dv-name">${escapeHtml(shown)}</span>`;
  return `<a class="dv-name dv-name-link" href="${escapeHtml(l.url)}" target="_blank" rel="noopener" title="Open ${escapeHtml(l.label || shown)} on Hedgeye">${escapeHtml(shown)}</a>`;
}

// Sign always goes before the $ ("-$188", never "$-188") -- same fix as
// universe.js's fmtUsd (2026-09-05); both branches here kept whatever sign
// Math.round(n)/n.toFixed(0) produced glued onto "$" instead of moving it
// in front.
function fmtUsd(v) {
  if (v === null || v === undefined || v === '') return '';
  const n = Number(v);
  if (!isFinite(n)) return '';
  const abs = Math.abs(n);
  const s = abs >= 1000 ? Math.round(abs).toLocaleString() : abs.toFixed(0);
  return (n < 0 ? '-$' : '$') + s;
}

// Solid %CHG chip (2026-09-01, user: "use boxes like you are using in
// dashboard panels" -- matches macro_areas.js's _chgChipHtml/the tape's
// %chg convention) — replaces the old plain colored text (.pct-positive/
// .pct-negative). Reuses the shared .msr-chg class (styles.css) for the
// pill shape/font, overriding its fixed flex-basis (tuned for that panel's
// 1-decimal values) to auto since this column keeps its existing 2-decimal
// precision, which can run a character wider.
function _pctChgChipHtml(pct) {
  if (pct === null || pct === undefined) return '';
  const n = Number(pct);
  const flat = Math.abs(n) < 0.001;
  const bg = flat ? '#888' : (n > 0 ? '#1d9e75' : '#e5484d');
  const txt = (n > 0 ? '+' : '') + n.toFixed(2) + '%';
  return `<span class="msr-chg" style="background:${bg};flex:0 0 auto;">${escapeHtml(txt)}</span>`;
}

// Tiny % readout flanking the %CHG candle bar (2026-09-02, user request):
// day High's % distance from the current price above the bar, Low's %
// distance below it -- just the number, e.g. "4%" / "-2%" -- so you can
// see how far price has pulled back from today's range without a
// separate hover. No "+" prefix on a positive move (user: "you don't
// need signs") -- negative still reads as negative via its own minus.
// Returns {hi, lo} (each a small <div>, or '' if that side has no data)
// so the caller can place them above/below the candle.
// 2026-09-02, user: "make font crisper? don't increase the font size" --
// at 7px, default-weight light grey (#94a3b8) text anti-aliases into a
// soft blur. First try was font-weight 600 + AA hinting; user's follow-up
// ("may be thin but more black?") swapped that for a darker color
// instead of a heavier weight -- stays thin (weight back to normal),
// #334155 (dark slate, near-black) instead of #94a3b8 for more contrast
// against the anti-aliasing. -webkit-font-smoothing:antialiased (+ the
// -moz equivalent) still applies -- the browser's thinner, sharper AA
// hinting instead of the default subpixel/heavier one. Same font-size
// throughout both call sites (hi/lo % above/below the candle bar, and the
// $ high-low range) -- bumped 7px->8px 2026-09-02 per user request; the
// rendering-quality smoothing below is otherwise unchanged.
const _CHG_TINY_STYLE = 'font-size:8px;color:#334155;line-height:1.2;white-space:nowrap;'

function _hiLoParts(high, low, last) {
  if (last == null || !last) return { hi: '', lo: '' };
  const line = val => {
    if (val == null) return '';
    const pct = Math.round((val - last) / last * 100);
    return `<div style="${_CHG_TINY_STYLE}">${pct}%</div>`;
  };
  return { hi: line(high), lo: line(low) };
}

// The actual $ High-Low range, "$180 - $183" (2026-09-02, user: "move the
// range to below the current price") -- shown once, under the price line
// in the %CHG cell's price/chip column, rather than repeated on both
// sides of the candle (that's now just the bare % distances, see
// _hiLoParts above).
function _hiLoRangeHtml(high, low) {
  if (high == null || low == null) return '';
  // margin-top re-tuned 2026-09-02 to the Symbol column's tradability
  // badge (user: "price range center with tradability number text
  // center"), then again for the _CHG_TINY_STYLE font-size bump 7px->8px
  // -- see the call site's own comment for the full history.
  return `<div style="${_CHG_TINY_STYLE}margin-top:4.01px;">${fmtUsd(low)} - ${fmtUsd(high)}</div>`;
}

// Full %CHG widget (candle + hi/lo% + chip + price + range), exactly as
// rendered in the grid's %CHG column -- factored out 2026-09-02 (user:
// "take exactly controls like that from %CHG column and display it in
// ...popover") so the Action popup can reuse the identical markup instead
// of a re-derived copy. The per-line margin-top values baked into
// _hiLoRangeHtml/the price div were calibrated against the grid's
// SYMBOL-column badges (chip~name, price~hit-rate, range~tradability) --
// there's no such neighbor in the popover, so here the whole block just
// centers as one self-contained unit; the internal sub-pixel calibration
// is harmless (still <1px) even though its original target doesn't apply.
// `gap` (candle column <-> price/chip column): both call sites now pass
// it explicitly rather than relying on the default (kept at the original
// 9px as a fallback) -- parameterized 2026-09-02 so each context can be
// tuned independently. Grid: 9 -> 4.5 -> 3 -> 0.125 -> 0. Popover: 9 ->
// 4.5 -> 2.25 -> 1.125 -> 0. Both landed at 0 together (user: "make it
// to 0px here and also in the popover window").
function _chgCandleControlsHtml(row, gap, showPrice) {
  const pctChipHtml = _pctChgChipHtml(row.pct_change);
  const priceStr = (showPrice !== false && row.last_price != null) ? _fmtUsd2(row.last_price) : '';   // popover passes false: its header already shows the big price;   // 2026-10-03: two decimals (also the grid %CHG cell)
  const hiLo = _hiLoParts(row.high_price, row.low_price, row.last_price);
  const candleHtml = window.mtTip?.candleSvg(row.open_price, row.high_price, row.low_price, row.last_price, 28) || '';
  return `<div class="chg-candle-row" style="display:flex;align-items:center;justify-content:center;gap:${gap != null ? gap : 9}px;">
    <div style="display:flex;flex-direction:column;align-items:center;gap:1px;width:22px;flex:0 0 auto;">
      ${hiLo.hi}
      ${candleHtml}
      ${hiLo.lo}
    </div>
    <div style="display:flex;flex-direction:column;align-items:center;width:60px;flex:0 0 auto;margin-top:0.68px;">
      ${pctChipHtml}
      ${priceStr ? `<div style="font-size:10px;color:#94a3b8;margin-top:2.29px;">${priceStr}</div>` : ''}
      ${_hiLoRangeHtml(row.high_price, row.low_price)}
    </div>
  </div>`;
}

// Tracking-vs-score conflict mark (2026-08-12): r.macro_conflict is true
// when the FINAL blended macronet sign disagrees with the symbol's
// technical direction (price vs 50 DMA — etl/derive_macro.py's
// tracking_conflict, promoted onto the grid row in api/routers/dash.py).
// Distinct glyph/color from _macroGapMark's data-completeness "!" so the two
// unrelated warnings never look like the same thing at a glance.
// Shared bolt-shaped conflict icon (magenta #ec4899, 11x15 stretched, no
// stroke) -- established 2026-08-20 for the MACRO column's tracking-vs-
// score conflict (below). Reused for any other "disagrees with reality"
// signal (e.g. _srcReasonsHtml's premature-drop conflict) so "conflict"
// reads as one consistent visual language across the screen instead of a
// new glyph per feature. Plain SVG fill (not the ⚡ CHARACTER) because that
// glyph is a COLOR emoji on Windows/Mac -- its fill is baked into the font's
// own COLR/CBDT color table and ignores CSS `color` entirely.
function _conflictBoltHtml(title) {
  return `<span style="display:inline-block;vertical-align:middle;margin-left:2px;color:#ec4899;" `
    + `title="${escapeHtml(title)}">`
    + `<svg width="11" height="15" viewBox="0 0 24 24" preserveAspectRatio="none" style="display:inline-block;vertical-align:middle;">`
    + `<path fill="currentColor" d="M13 2 3 14h7v8l10-12h-7z"/></svg></span>`;
}

// Premature-drop pill (2026-08-20): always shown for a REMOVE ("dropped
// from list") source_actions entry, next to the drop message, in the same
// pill style as every other percentage in the app (.hit-rate-pill) instead
// of plain colored text. Color now follows sign (2026-09-01, user: "use
// light colors instead of grey so i can see +ve or -ve") -- light green
// (hit-rate-pill-high) if price is up since the drop, light red
// (hit-rate-pill-neg) if it's down, no more grey either way. The magenta
// conflict bolt is layered on top when drop_conflict is true -- a single
// flag computed etl-side as EITHER the cumulative move clearing ref_settings premature_drop_up_pct OR a
// fresh 3-day up-streak (up_streak_3d, same 4-date window
// _compute_stop_signal already uses) -- either one alone is reason to flag.
// Shared by _srcReasonsHtml (grid Sources column) and _actpopDriverBullets
// (Action popup driver bullets) -- also read by _actpopTugHtml to surface a
// flagged drop as an Opposing signal on a sell-side row.
function _dropPctPillHtml(s) {
  if (s.action !== 'REMOVE' || s.pct_since_drop == null) return '';
  const pct = Number(s.pct_since_drop);
  const sign = pct >= 0 ? '+' : '';
  const flagged = s.drop_conflict === true;
  const cls = pct >= 0 ? 'hit-rate-pill-high' : 'hit-rate-pill-neg';
  const upPct = state.prematureDropUpPct != null ? state.prematureDropUpPct : 4;
  const title = `${sign}${pct.toFixed(1)}% since dropped` + (flagged ? (s.up_streak_3d ? ' — up 3 days running' : ` — up more than ${upPct}% since`) : '');
  const bolt = flagged
    ? _conflictBoltHtml(`Dropped but up ${sign}${pct.toFixed(1)}% since — may have been premature`)
    : '';
  return ` <span class="hit-rate-pill ${cls}" title="${escapeHtml(title)}">${sign}${pct.toFixed(1)}%</span>${bolt}`;
}

// Symbol-name color (grid Symbol column + Action popover): green / red / grey from rr_outlook.
function _symOutlookColor(row) {
  // 2026-10-03 (user): three colors only, from the outlook (never the day's %change):
  // any bullish shade = green, any bearish shade = red, neutral / no outlook = grey.
  // Green and red are the same two the symbol column already used (BM / SA palette).
  const o = ((row && row.rr_outlook) || '').toString().toLowerCase();
  if (o.indexOf('bull') !== -1) return '#1d9e75';
  if (o.indexOf('bear') !== -1) return '#e5484d';
  return '#9ca3af';
}

// _econActualCellHtml/_wireEconActualEdit/loadSideEcon/loadSideSymbolEarnings/
// loadSidePanels (Actionable's own Econ Indicators/Earnings side-panel copies)
// REMOVED (2026-09-01, user request: "remove the side panel from actionable
// screen altogether") -- see the Portfolio Mix removal comment below for the
// full list of what moved/already existed on Dashboard. Dashboard's own
// Econ Indicators (#econBody, web/app.js) and Symbol/Earnings
// (#nearEarningsBody, separate independent implementation) panels are
// unaffected -- always two independent per-page implementations, not a
// shared module, per this block's own prior comment.
// Short MM/DD date for snapshot columns (no year). '' for empty.
function fmtMD(d) {
  if (!d) return '';
  const m = String(d).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? (m[2] + '/' + m[3]) : String(d);
}


// 2026-08-20: like _factorWinRateDelta, but also gates on n_symbols (DISTINCT
// tickers, not row-days) -- found live: v_factor_scorecard's 'Sector'
// bucket had Gold at n=234 row-days but n_symbols=2, Fixed Income/
// Commodities/'Health Care' (capital C, a casing dupe of the real 68-ticker
// 'Health care') each n_symbols=1 -- single tickers' repeated daily history
// masquerading as a broad sector effect. min_symbols defaults to 5.
// Returns {delta, n, nSymbols} or null if missing/gated out.
function _factorWinRateDeltaGated(factor, bucket, minSymbols) {
  if (!bucket) return null;
  const r = (state.factorScorecard || {})[factor + '|' + bucket];
  const base = (state.factorScorecard || {})['Baseline|All stocks'];
  if (!r || r.win_rate == null || !base || base.win_rate == null) return null;
  const nSymbols = r.n_symbols != null ? Number(r.n_symbols) : 0;
  if (nSymbols < (minSymbols != null ? minSymbols : 5)) return null;
  return { delta: (Number(r.win_rate) - Number(base.win_rate)) * 100, n: r.n, nSymbols };
}

// RSI/IV bucket helpers — mirror etl/compute_factor_outcomes.py's SQL exactly
// so the grid tag looks up the same bucket the scorecard was computed on.
function _rsiBucket(rsi) {
  if (rsi == null) return null;
  const rv = Number(rsi);
  const hi = state.rsiOverbought != null ? state.rsiOverbought : 70;
  const lo = state.rsiOversold   != null ? state.rsiOversold   : 30;
  if (rv <= lo) return 'Oversold (<=' + lo + ')';
  if (rv >= hi) return 'Overbought (>=' + hi + ')';
  return 'Neutral';
}

function _ivBucket(ivPct) {
  if (ivPct == null) return null;
  const v = Number(ivPct);
  if (v >= 90) return 'Extreme (>=90)';
  if (v >= 70) return 'Elevated (70-90)';
  if (v <= 30) return 'Low (<=30)';
  return 'Mid (30-70)';
}


// Resolve the buy/sell side for a fired rule ID via actions.js (single source
// of truth). Uses the scorecard's direction field ('BUY'/'SELL') and maps it
// through actionDisplay() to get the canonical side string ('buy'/'sell'/'neutral').
function _ruleSide(id) {
  const sc = (state.scorecard || {})[id];
  if (!sc || !sc.direction) return 'neutral';
  // Map scorecard direction → representative BuySell code → actionDisplay side.
  const code = sc.direction === 'BUY' ? 'BM' : sc.direction === 'SELL' ? 'SA' : '';
  return actionDisplay(code).side; // 'buy' | 'sell' | 'neutral'
}

let _srcPopEl = null;

// Action severity rank — REMOVE strongest. Mirrors the consolidation sort.
const ACTION_RANK = { REMOVE: 4, REDUCE: 3, INCREASE: 2, ADD: 1, HOLD: 0 };

// actionDisplay() is provided by actions.js (loaded before this script).
// actionLabel: plain-English label for a row's consolidated_action.
function actionLabel(row) {
  const a = ((row && row.consolidated_action) || 'NONE').toUpperCase();
  return actionText(actionDisplay(a));
}

// True when the row's held position exceeds the category Max. 2026-09-03:
// no longer overrides the ACTION badge/AMT$/chip bucket (user: "Sell
// Overage ... should not drive the main action" — it's now a purely
// informational OVER MAX pill, see _finalCallHtml). REMOVE rows are
// excluded — sell-all already covers the position, over-max is moot.
// TASK_151: compact $ for per-account sizes ($17k, $30.9k).
// 2026-11-25, user: thousands as "7.2K", hundreds as "720"; suggested amounts are labelled "Act $".
function _amtK(v) {
  const n = Number(v) || 0, abs = Math.abs(n), sign = n < 0 ? '-' : '';
  if (Math.round(abs) >= 1000) return sign + (Math.round(abs / 100) / 10) + 'K';
  return sign + Math.round(abs);
}
function _fmtK(v) { return _amtK(v); }
// "Act $..." takes the Action button's colour (2026-11-25, user): same values as the badge on the grid.
var _ACT_COLORS = { SA: '#e5484d', SS: '#e07c1a', STM: '#e07c1a', BM: '#2f9e2f', BS: '#1d9e75', BMN: '#1f7af2', HOLD: '#888' };
function _actColor(code) { return _ACT_COLORS[String(code || '').toUpperCase()] || _ACT_COLORS.HOLD; }
function _rowActColor(row) { return _actColor(finalCall(row).code); }
// 2026-12-28, user: an action WORD in the Action popup takes the standard action colour (SELL SOME orange, not sell red).
// '' for any other text, which keeps its own style. `tint` adds the pale background and border of a pill.
const _ACT_WORDS = { 'SELL ALL': 'SA', REMOVE: 'SA', 'SELL SOME': 'SS', REDUCE: 'SS', 'SELL TO MIN': 'STM', 'BUY MORE': 'BM', 'BUY SOME': 'BS', 'BUY TO MIN': 'BMN' };
function _actWordCss(word, tint) {
  const code = _ACT_WORDS[String(word || '').trim().toUpperCase()];
  return code ? 'color:' + _actColor(code) + ';' + (tint ? 'background:' + _actColor(code) + '1f;border-color:' + _actColor(code) + ';' : '') : '';
}
// 2026-12-29, user: the call is drawn as the grid's own button everywhere (grid, Action popup, Focus card, Done popup).
function _actBtnHtml(row, extraCls, attrs, style) {
  const fc = finalCall(row);
  const low = (!!row.low_confidence && fc.side === 'sell') || (!!row.reclaim_buy && fc.side === 'buy');
  const disp = actionDisplay(fc.code || (fc.side === 'sell' ? 'SA' : fc.side === 'buy' ? 'BS' : 'HOLD'));
  let css = low ? 'opacity:0.8;' : ({ SA: 'background:#e5484d;', BM: 'background:#2f9e2f;', BS: 'background:#1d9e75;' })[disp.code] || '';
  const avoid = row.conviction_direction === 'AVOID';
  if (row.conviction_hold && row.conviction_direction !== 'PIPELINE' && fc.side === (avoid ? 'buy' : 'sell'))
    css += 'box-shadow:0 0 0 3px ' + (avoid ? '#b45309' : '#7c3aed') + ';';     // goes against your long-term note
  return '<span class="act-badge act-badge-sm ' + (disp.colorCls || 'act-neutral') + (low ? '-tint' : '-fill') + (extraCls ? ' ' + extraCls : '')
    + '" style="' + css + (style || '') + '"' + (attrs || '') + '>' + escapeHtml(fc.label || actionText(fc) || '\u2014') + '</span>';
}
function _actSpan(html, color) { return `<span style="color:${color};font-weight:700;">${html}</span>`; }
// 2026-12-31, user: how far a hidden small buy / sell is from its level ('' when this side hid nothing).
function _smallShort(a, side) {
  if (!a || a.note !== 'small amount' || a.small_side !== side || !(a.small > 0)) return '';
  const target = Number(a.held) + (side === 'buy' ? 1 : -1) * Number(a.small), mn = Number(a.min), mx = Number(a.max);
  if (side === 'sell') return 'Only $' + _amtK(a.small) + ' above the $' + _amtK(target) + ' this sell would leave';
  const near = v => v > 0 && Math.abs(target - v) < 1;
  const level = near(mn) ? 'Buy Min level ' : near(mx) ? 'Buy More level ' : mx > mn && near(mn + (mx - mn) / 2) ? 'Buy Some level ' : 'target of ';
  return 'Only $' + _amtK(a.small) + ' short of ' + level + '$' + _amtK(target);
}
// Why one account's suggested amount is 0 (a = its row.account_sizes entry, or null).
function _zeroWhy(a, side) {
  if (side !== 'buy' && side !== 'sell') return 'the call is Hold';
  if (!a) return 'this account has no limits set';
  if (a.computed === false) return 'amounts are not calculated for this date yet';
  // 2026-12-28, user: say what it means for the Final Call, without the lists ("At minimum" read wrong well above it)
  // 2026-12-30, user: say no action is needed; "at the minimum" unless the holding is at the middle level or higher
  const mid = Number(a.max) > Number(a.min) ? Number(a.min) + (Number(a.max) - Number(a.min)) / 2 : Infinity;
  const enough = (Number(a.held) < mid ? 'Already at the minimum' : 'You already hold enough') + ' (' + _amtK(a.held) + '), no action needed';
  if (a.note === 'at or below minimum') return Number(a.held) < Number(a.min) ? 'Nothing to sell: you hold less than the minimum (' + _amtK(a.min) + ')' : 'Nothing to sell: you hold only the minimum (' + _amtK(a.min) + ')';
  if (a.note === 'small amount') {
    // 2026-12-31, user: only the "short of the level" line; the 5% rule is said only when there is no such line
    const short = _smallShort(a, side);
    if (short) return short;
    const limit = Number(a.max) > 0 ? '$' + _amtK(0.05 * a.max) : '$500';
    const basis = Number(a.max) > 0 ? ' (' + limit + ' is 5% of the $' + _amtK(a.max) + ' max for this stock in ' + a.name + ')' : '';
    return (side === 'sell' ? 'Sells' : 'Buys') + ' of ' + limit + ' or less are not suggested' + basis;
  }
  if (a.note === 'done today') return 'you already marked this ' + (side === 'buy' ? 'buy' : 'sale') + ' Done today';
  if (a.note === 'at maximum') return 'Nothing to buy: you already hold the maximum (' + _amtK(a.max) + ')';
  if (a.note === 'already at minimum or more') return enough;
  if (a.note === 'not held') return 'this account does not hold it';
  if (a.note === 'no unit size') return 'no unit size is set';
  if (side === 'buy' && a.note === 'no amount' && Number(a.min) > 0 && Number(a.held) >= Number(a.min)) return enough;
  return side === 'buy' ? 'no buy amount for this account' : 'no suggested trade';
}
function _planLine(sym, side, acctShort) {
  const picked = (typeof _pickedAccountShort === 'function') ? _pickedAccountShort() : '';
  if (side !== 'buy' || !sym || !picked || picked !== acctShort || typeof _planLimitText !== 'function') return '';
  return _planLimitText(sym);
}
// "$0: " in front of a reason, except one that already says "Nothing to ...".
function _zeroLead(why, lead) { return /^Nothing to |^Only |no action needed/.test(why) ? why : lead + why; }
function _zeroTip(a, side, sym) {
  const unknown = a && a.computed === false;
  const lines = ['• ' + (unknown ? _zeroWhy(a, side) : _zeroLead(_zeroWhy(a, side), '$0: '))];
  const plan = a ? _planLine(sym, side, a.name) : '';
  if (plan) lines.push('• ' + plan);
  if (a) lines.push(`• ${a.name} holds ${_amtK(a.held)}, minimum ${_amtK(a.min)}, maximum ${_amtK(a.max)}`);
  return lines.join('\n');
}

// Accounts whose held $ is above their own rounded max.
function _acctOver(row) {
  return ((row && row.account_sizes) || []).filter(a => a.over);
}

// Pill label: "IRA over max ($30.9k / $17k)"; several accounts -> names only.
function _acctOverMaxText(row) {
  const o = _acctOver(row);
  if (!o.length) return null;
  if (o.length === 1) return `${o[0].name} over max (${_fmtK(o[0].over_held ?? o[0].held)} / ${_fmtK(o[0].max)})`;
  return o.map(a => a.name).join(', ') + ' over max';
}

function _overMaxLabel(row) {
  return _acctOverMaxText(row) || 'OVER MAX';
}

function _isOverMaxOverlay(row) {
  if (!row) return false;
  if ((row.consolidated_action || '').toUpperCase() === 'REMOVE') return false;
  return _acctOver(row).length > 0;     // per account only (drv_account_size)
}

// `>=` sibling of _isOverMaxOverlay (which stays strict `>`, "over" meaning
// past the ceiling, not merely at it). 2026-09-12: no longer a gate (the
// at/over-Max -> HOLD cap was removed) — used only to suppress the
// ESTABLISHED/NEAR MAX pill in favor of OVER MAX once a position reaches
// its ceiling (_sizingStagePill below), matching sizing's own AT CEILING
// suppression threshold.
function _pickedSize(row) {
  const sn = (typeof _pickedAccountShort === 'function') ? _pickedAccountShort() : '';
  return sn ? (row.account_sizes || []).find(a => a.name === sn) || null : null;
}
// The picked account is at / over its max; with no account picked, every account is.
function _isAtOrOverMax(row) {
  if (!row) return false;
  if ((row.consolidated_action || '').toUpperCase() === 'REMOVE') return false;
  const one = _pickedSize(row);
  const L = one ? [one] : (row.account_sizes || []);
  return L.length > 0 && L.every(a => a.max > 0 && a.held >= a.max);
}

// 2026-09-12: "sizing stage" pill — same precedent as OVER MAX (2026-09-03,
// user: "should not drive the main action ... should be one of the input[s]
// like Sources, Technicals, Macro"). Two SOFT signals, informational only,
// never touching the badge/AMT$/confidence:
//   (ESTABLISHED / "Minimum met" was removed 2026-12-30: the call and amount say it.)
//   NEAR MAX    — held is most of the way from Min to Max (>= 75%); still
//     room to buy, so still a real BM/BS, just flagged as "not much room
//     left" context.
// 2026-09-12: gate 4 (at/over Max -> HOLD) was removed — position size is
// now pill-only everywhere, no exceptions (user: "why can't we just have
// the pill ... amount is going to tell me anyway I shouldn't buy"). At/over
// Max still doesn't get ESTABLISHED/NEAR MAX though — the more specific
// OVER MAX pill (_isOverMaxOverlay, _finalCallHtml) takes over instead.
const _NEAR_MAX_PCT = 0.75;

function _sizingStageInfo(row) {
  if (!row) return null;
  const ca = (row.consolidated_action || '').toUpperCase();
  if (ca !== 'ADD' && ca !== 'INCREASE') return null;
  if (!row.held_today) return null;
  if (_isAtOrOverMax(row)) return null;  // OVER MAX pill covers this instead
  const a = _pickedSize(row);            // a stage belongs to one account; none picked = no pill
  if (!a) return null;
  const pos = Number(a.held), min = Number(a.min), max = Number(a.max);
  if (max > min) {
    const pct = (pos - min) / (max - min);
    if (pct >= _NEAR_MAX_PCT) {
      return { label: 'NEAR MAX', detail: a.name + ': ' + fmtUsd(pos) + ' of ' + fmtUsd(max) + ' Max (' + Math.round(pct * 100) + '% of the way there)' };
    }
  }
  return null;
}

// Parsed source_actions array for a row (winning + every "other" source).
function _sourcesOf(row) {
  let sa = row && row.source_actions;
  if (typeof sa === 'string') { try { sa = JSON.parse(sa); } catch (_) { sa = []; } }
  return Array.isArray(sa) ? sa : [];
}

// ── Source sub-line (Action cell second line) ──────────────────────────────
// Returns compact HTML like: RR·<colored>BS</colored>  II·<colored>BM</colored>
// Winning source first, then others sorted by severity.  Empty → ''.
// Per-source reason lines for the Sources column: "SRC <icon> reason".
// True when the stop-breach gate (not a source) turned a buy into HOLD.
function _stopGated(r) {
  return !!(r && r.stop_breached && /STOP/i.test(r.suppressed_reason || ''));
}

// One-line plain-English text for the popup's Stop driver line: the signal,
// the actual line price, and what it did to the action.
function _stopDriverNote(r) {
  const lineVal = r.stop_signal === 'TN SA' ? r.trend_line_value : r.trade_line_value;
  const lineLabel = r.stop_signal === 'TN SA' ? 'Trend' : 'Trade';
  const px = lineVal != null ? ', ' + lineLabel + ' line ' + fmtUsd(Number(lineVal)) : '';
  return 'Price broke its stop (' + (r.stop_signal || 'stop') + px + ') — buy blocked, HOLD';
}

// Conviction badge HTML for grid cell.
// ── Final Call — reconcile three action lenses into one decision ────────────
//
// Scale: sell-all=-3, sell-some=-2, sell-overage=-1, hold=0,
//        buy-some/min/more=+2
// (OVER_MAX synthetic uses -1 so it sorts below genuine sells.)
var _FC_SCALE = {
  SA: -3, REMOVE: -3,
  SS: -2, STM: -2, REDUCE: -2,
  OVER_MAX: -1,
  HOLD: 0, NONE: 0,
  BS: 2, INCREASE: 2, BMN: 2, ADD: 2, BM: 2,
};

// Best-matching action display for a numeric strength (pick the canonical code
// that sits nearest to the target strength, honouring sign).
/**
 * finalCall(row) -> {label, code, side, strength, confidence, feasible}
 *
 * D6: server (derive_actionable.py::_compute_final_call) is the single source
 * of truth. This function reads final_code/final_side/fc_* when present.
 * The client-side computation below is a fallback ONLY for:
 *   (a) historical dates pre-TASK_53 migration (no final_code column yet), or
 *   (b) rows returned by a non-derived path (e.g. direct DB query without derive).
 * Do NOT add decision logic here — keep it in _compute_final_call on the server.
 *
 * Two-driver hierarchical decision (mirrored server-side):
 *   Sources (consolidated_action) = strategic: gates ownership (own it or exit).
 *   Technical (rr_action)         = tactical: trim/add while owning.
 *   Rules/edge are NOT consulted here — kept in the Rules column for manual
 *   cross-reference only.
 */
// Deterministic-gate reason classifier (2026-08-12) — walks the SAME branch
// order as etl/derive_actionable.py::_compute_final_call() purely to name
// WHY a 'gate' confidence tier fired, for the Gate badge tooltip. The
// server doesn't persist that reason text (no gate_reason column on
// drv_actionable) so this re-derives it client-side from the same fields
// already on the row (consolidated_action, rr_action, held_today,
// stop_breached, the Max-overlay). Returns null if the row doesn't land in
// a gate branch (caller should fall back to the generic tooltip text).
function _gateReasonFor(row) {
  var ca  = (row.consolidated_action || '').toUpperCase();
  var rra = (row.rr_action           || '').toUpperCase();
  if (!ca || ca === 'NONE') return null;

  var isHeld      = !!row.held_today;
  var srcIsExit   = (ca === 'REMOVE' || ca === 'SA');
  var srcIsReduce = (ca === 'REDUCE' || ca === 'SS' || ca === 'STM');
  var srcIsBuy    = (ca === 'INCREASE' || ca === 'BS' || ca === 'BM' || ca === 'ADD' || ca === 'BMN');
  var srcIsAdd    = (ca === 'ADD' || ca === 'BMN');
  var techIsSell    = (rra === 'SS' || rra === 'STM' || rra === 'SO' || rra === 'REDUCE' || rra === 'SA' || rra === 'REMOVE');
  var techIsBuy     = (rra === 'BS' || rra === 'BM' || rra === 'INCREASE');
  var techIsBuyMin  = (rra === 'BMN' || rra === 'ADD');
  var techIsNeutral = (!techIsSell && !techIsBuy && !techIsBuyMin);

  // 1. Stop breach downgrade (TASK_119) — highest priority, checked first
  //    server-side too (etl/derive_actionable.py, stop_breached block).
  if (row.stop_breached && (ca === 'ADD' || ca === 'INCREASE')) {
    return 'Held position crossed its stop (' + (row.stop_signal || 'stop') + ') — ADD/INCREASE downgraded to HOLD';
  }
  // 2. Strategic exit gate: exit signal. (2026-09-03: over-max no longer
  //    gates here — it's informational only, see the OVER MAX pill.)
  if (srcIsExit) {
    if (!isHeld) return 'Exit signal but not held — no action feasible';
    return 'Sources: exit signal — Technical not evaluated';
  }
  // 3. Don't-initiate guard: not held, Sources doesn't endorse buying.
  if (!isHeld && !srcIsBuy) {
    return 'Not held + Sources don’t endorse buying — hold';
  }
  // (former step 4: at/over-Max cap, removed 2026-09-12 — see finalCall()'s
  // own comment on the same removal for the reasoning.)
  // 5/6. Technical neutral. 2026-09-12, user: an unheld ADD with no
  // Technical support isn't grounds to open a position either — no more
  // standalone "establishing position" case, falls through to the plain
  // no-active-signal reason.
  if (techIsNeutral) {
    if (!isHeld && srcIsAdd) return 'Sources says ADD but Technical hasn’t confirmed — not enough to open a position';
    if (!srcIsReduce) return 'No active signal — Sources and Technical both neutral';
  }
  return null;
}

function finalCall(row) {
  // D6: prefer server-computed final call (derived at ETL time via _compute_final_call).
  // Client-side code below is a thin read-only fallback for pre-migration rows.
  if (row.final_code !== undefined && row.final_code !== null) {
    var _feasible = (row.fc_feasible === true || row.fc_feasible === 'true');
    var _strength = Number(row.fc_strength) || 0;
    var _confidence = row.fc_confidence || 'none';
    var _code = row.final_code || '';
    var _label = row.final_action || '';
    var _side = row.final_side || 'neutral';
    return {
      label: _label, code: _code, side: _side,
      strength: _strength, confidence: _confidence, feasible: _feasible,
      gateReason: _confidence === 'gate' ? _gateReasonFor(row) : null,
    };
  }

  var ca  = (row.consolidated_action || '').toUpperCase();
  var rra = (row.rr_action           || '').toUpperCase();

  // ── 0. No recommendation at all ──────────────────────────────────────────
  if (!ca || ca === 'NONE') {
    var dispNone = actionDisplay('HOLD');
    return {
      label: dispNone.label, code: dispNone.code,
      side: 'neutral', strength: 0,
      confidence: 'none', feasible: false,
    };
  }

  // ── Helper classifiers ────────────────────────────────────────────────────
  // 2026-09-03: over-max no longer gates the Final Call (mirrors server-side
  // etl/derive_actionable.py::_compute_final_call) — informational only, see
  // the OVER MAX pill in _finalCallHtml. 2026-09-12: the former step-4 cap
  // (at/over Max -> HOLD) was removed too, same reasoning — see
  // etl/derive_actionable.py's comment on the same removal.
  var isHeld     = !!row.held_today;

  // Sources side categorisation
  var srcIsExit    = (ca === 'REMOVE' || ca === 'SA');
  var srcIsReduce  = (ca === 'REDUCE' || ca === 'SS' || ca === 'STM');
  var srcIsBuy     = (ca === 'INCREASE' || ca === 'BS' || ca === 'BM' || ca === 'ADD' || ca === 'BMN');
  var srcIsAdd     = (ca === 'ADD' || ca === 'BMN');  // specifically "ADD to position / BUY TO MIN"
  var srcIsHold    = (!srcIsExit && !srcIsReduce && !srcIsBuy);  // HOLD or neutral

  // Technical side categorisation
  var techIsSell   = (rra === 'SS' || rra === 'STM' || rra === 'SO' ||
                      rra === 'REDUCE' || rra === 'SA' || rra === 'REMOVE');
  var techIsBuy    = (rra === 'BS' || rra === 'BM' ||
                      rra === 'INCREASE');
  var techIsBuyMin = (rra === 'BMN' || rra === 'ADD');
  var techIsNeutral = (!techIsSell && !techIsBuy && !techIsBuyMin);

  // ── 1. Feasibility (pre-check): never sell unheld ─────────────────────────
  // Selling an unheld position is infeasible; we'll guard this below per-path.
  // Buying past Max is a policy choice, not infeasible — over-max rows are
  // flagged via the OVER MAX pill (_finalCallHtml) instead, unchanged badge.

  // ── 2. Strategic gate: SELL ALL / REMOVE → exit regardless of Technical ──
  if (srcIsExit) {
    var exitDisp = actionDisplay('SA');
    if (!isHeld) {
      var holdDisp = actionDisplay('HOLD');
      return {
        label: holdDisp.label, code: holdDisp.code,
        side: 'neutral', strength: 0,
        confidence: 'gate',
        gateReason: 'Exit signal but not held — no action feasible',
        feasible: false,
      };
    }
    return {
      label:      exitDisp.label,
      code:       exitDisp.code,
      side:       exitDisp.side,
      cls:        exitDisp.cls,
      strength:   _FC_SCALE['SA'],
      confidence: 'gate',
      gateReason: 'Sources: exit signal — Technical not evaluated',
      feasible:   true,
    };
  }

  // ── 3. Sources endorses owning → Technical drives tactical action ─────────
  // At this point ca is REDUCE, HOLD, INCREASE, ADD, or equivalent.

  // Don't-initiate guard: NOT held AND Sources doesn't endorse buying → HOLD
  if (!isHeld && !srcIsBuy) {
    var holdD = actionDisplay('HOLD');
    return {
      label: holdD.label, code: holdD.code,
      side: 'neutral', strength: 0,
      confidence: 'gate',
      gateReason: 'Not held + Sources don’t endorse buying — hold',
      feasible: true,
    };
  }

  var fcDisp, fcStrength, confidence, gateReason;

  if (techIsSell) {
    // Technical says trim — but only if held (can't sell what you don't have).
    if (!isHeld) {
      // Technical wants to sell, but not held → HOLD (infeasible sell).
      // At this point srcIsBuy must be true (the !isHeld && !srcIsBuy guard above
      // already returned). So Sources says buy but Technical says sell — genuine
      // conflict, even though the sell is infeasible.  Use 'mixed', not 'high'.
      fcDisp     = actionDisplay('HOLD');
      fcStrength = 0;
      confidence = 'mixed';
    } else if (srcIsReduce) {
      // Sources AND Technical both say sell → High confidence SELL SOME
      fcDisp     = actionDisplay('SS');
      fcStrength = _FC_SCALE['SS'];
      // TASK_141 Part B: don't assert confidence the evidence hasn't
      // earned — mirrors etl/derive_actionable.py::_compute_final_call.
      // Buy-side confidence is untouched. No-op under default 'annotate'.
      confidence = (row.low_confidence && state.unprovenSellMode === 'suppress')
        ? 'mixed' : 'high';
    } else {
      // Sources owns/buys, Technical says sell → Mixed (conflict)
      fcDisp     = actionDisplay('SS');
      fcStrength = _FC_SCALE['SS'];
      confidence = 'mixed';
    }
  } else if (techIsBuy || techIsBuyMin) {
    // Technical says add.
    // Note: at this point srcIsBuy is true OR isHeld is true (the don't-initiate
    // guard above already filtered out !isHeld && !srcIsBuy).
    if (srcIsReduce) {
      // Sources is souring (REDUCE), Technical says buy — conflict: downgrade to HOLD
      fcDisp     = actionDisplay('HOLD');
      fcStrength = 0;
      confidence = 'mixed';
    } else if (!isHeld) {
      // Not held → BUY TO MIN (establish), 2026-12-13
      fcDisp     = actionDisplay('BMN');
      fcStrength = _FC_SCALE['BMN'];
      confidence = 'high';
    } else {
      // Sources owns/buys (or held), Technical says buy — add.
      // Prefer BM (buy-more) if either lens calls for it strongly.
      var buyCode = !srcIsBuy ? (rra === 'BM' ? 'BM' : 'BS')
        : ((rra === 'BMN' || rra === 'ADD') ? 'BMN' : (rra === 'BS' ? 'BS' : 'BM'));
      fcDisp     = actionDisplay(buyCode);
      fcStrength = _FC_SCALE[buyCode] || _FC_SCALE['BS'];
      confidence = (srcIsBuy) ? 'high' : 'mixed';
    }
  } else {
    // Technical is neutral/BMN/HOLD. 2026-09-12, user: an unheld ADD with no
    // Technical support isn't even a weak entry — Technical must actively
    // confirm before a new position opens, so this now falls through to the
    // generic HOLD/gate case below instead of a standalone BMN.
    if (srcIsReduce) {
      // Sources souring, Technical neutral → HOLD (no action but watch)
      fcDisp     = actionDisplay('HOLD');
      fcStrength = 0;
      // Mild conflict: Sources wants down, Technical neutral
      confidence = 'mixed';
    } else if (!isHeld && srcIsAdd) {
      // Not held, Sources says ADD, Technical neutral — no confirmation to
      // open a new position on
      fcDisp     = actionDisplay('HOLD');
      fcStrength = 0;
      confidence = 'gate';
      gateReason = 'Sources says ADD but Technical hasn’t confirmed — not enough to open a position';
    } else {
      // Sources neutral/hold, Technical neutral — no active signal from either lens
      fcDisp     = actionDisplay('HOLD');
      fcStrength = 0;
      confidence = 'gate';
      gateReason = 'No active signal — Sources and Technical both neutral';
    }
  }

  return {
    label:      fcDisp.label,
    code:       fcDisp.code,
    side:       fcDisp.side,
    cls:        fcDisp.cls,
    strength:   fcStrength,
    confidence: confidence,
    gateReason: gateReason || null,
    feasible:   true,
  };
}

// TASK_149 (area driver rules): advisory per-area flags from the server
// (row.driver_flags <- drv_driver_exposure). Only holdings and buy candidates
// get a line; everything else stays silent. Never changes the Final Call.
const _AREA_VERDICT_GLYPH = { headwind: '▼ Headwind', tailwind: '▲ Tailwind',
                              stretched: '⚠ Stretched', turning: '◆ Turning' };

function _areaFlagsFor(row, side) {
  const fl = row.driver_flags;
  if (!fl || !fl.length) return [];
  return (row.held_today || side === 'buy') ? fl : [];
}

function _signalReasons(row, side) {
  const isSell = side === 'sell';
  const warn = [];
  const buy = [];

  // TASK_149: one generic line per flagged area. Buy-oriented framing like
  // everything below (Headwind/Stretched = caution, Tailwind = confirm);
  // the return at the bottom swaps the lists on sell rows.
  for (const f of _areaFlagsFor(row, side)) {
    const g = _AREA_VERDICT_GLYPH[f.verdict];
    if (!g) continue;
    const line = f.label + ' area ' + g + (f.is_new ? ' (new)' : '') +
      (f.inverted ? ' [inverse position]' : '') + (f.message ? ' — ' + f.message : '');
    if (f.verdict === 'headwind' || f.verdict === 'stretched') warn.push(line);
    else if (f.verdict === 'tailwind') buy.push(line);
  }

  // 2026-08-10 -- advisory-only buy warnings (never touch consolidated_
  // action/final_code server-side -- see etl/derive_actionable.py's own
  // comment on these two columns). User: "I should only buy a stock if
  // above trade/trend and at LRR ... can we have them as warnings in case
  // of buys instead of adding a concrete rule?"
  // Meaningless once the row's own Final Call is a sell (nothing to swap
  // them into that makes sense), so skip entirely on sell-side rows.
  // 2026-08-20: was row.warn_not_at_lrr (server-side low_lrr atomic rule !=
  // 3, i.e. "not exactly at the LRR tier") relabeled to "price at TRR"
  // without actually checking TRR -- wired up a real calculation instead,
  // mirroring _tradabilityBreakdown's own "near LRR" convention (rawPos <=
  // 15) symmetrically at the other end of the range (rawPos >= 85).
  const _rrPosForWarn = !isSell ? _rawRrPos(row) : null;
  // 2026-10-20, user: one "at TRR" width -- ref_settings range_trr_zone_pct (the same setting Technical uses), no hard-coded 85.
  const _trrZone = state.rangeTrrZone != null ? state.rangeTrrZone : 0.20;
  if (_rrPosForWarn != null && _rrPosForWarn >= 100 * (1 - _trrZone)) {
    warn.push('Caution: price at TRR');
  }
  if (!isSell && row.warn_added_this_leg) {
    warn.push('Already bought this symbol since price last closed at/above TRR — repeat buy signal this leg');
  }

  // Earnings proximity has its own dedicated icon (_earningsWarning below) —
  // split out 2026-08-01 so an earnings-date caution isn't lumped in with
  // technical/rules signals that mean something different and can be acted
  // on differently (earnings risk isn't resolved by waiting for a better
  // RSI/MACD read the way the other warn reasons are).

  // VLM: high relative volume (rvol = current/10d-avg volume) on an UP day —
  // a "buying climax" pattern (a sharp, heavy-volume pop that's often already
  // extended and prone to cool off). 2026-08-01 factor backtest (231
  // factor/bucket/horizon combos, 1wk/3wk/3mo forward returns) found this
  // beats baseline at every horizon; the opposite pairing (high RVOL + DOWN
  // day, the original hypothesis) also beat baseline at every horizon —
  // backwards from the original "distribution" assumption, so the direction
  // was flipped here rather than removed.
  if (row.rvol != null && row.pct_change != null) {
    const rvolHi = state.vlmRvolAvoidThreshold != null ? state.vlmRvolAvoidThreshold : 1.5;
    if (Number(row.rvol) >= rvolHi && Number(row.pct_change) > 0) {
      warn.push('VLM: high RVOL (' + Number(row.rvol).toFixed(1) + 'x) on an up day — possible buying climax');
    }
  }

  // IV/vol caution (mt.d_vlt_caution) intentionally NOT checked as a warning.
  // The 2026-08-01 factor backtest found extreme/elevated IV beat baseline at
  // every horizon (1wk/3wk/3mo) — opposite of the original "elevated IV =
  // caution" assumption. Not flipped to a buy signal either: plausibly a
  // confound with this period's growth-stock rally rather than a standalone
  // edge, so it's dropped from the icon pending a longer, less regime-specific
  // check.

  // 2026-09-22: Risk Dial curve_inverting/3m10y_inverted gauges -- a
  // flattening/inverted yield curve squeezes bank net interest margin
  // (long-end lending rate minus short-end deposit/borrowing rate)
  // directly, on top of its usual role as a recession leading indicator --
  // Financials-only, mirrors ref_gauge_transmission's own curve->Financials
  // linkage (db/seeds_cockpit.sql). state.curveInvertedWarn fetched once in
  // loadSources(). User: "I think financials are most affected."
  if (!isSell && state.curveInvertedWarn && row.sector === 'Financials') {
    warn.push('Yield curve inverting/flattening — bank margins under pressure (Risk Dial)');
  }

  // 2026-10-01: Bear sector + non-investable volatility warnings (buy-side
  // only; swapped to the confirm list on sell rows by the return below).
  // User: "if the corresponding sector is Bear, warn me" and "if Nasdaq
  // volatility is not investable, warn me" -> extended to all vol gauges,
  // Chop or Elevated (option B). Index gauges use ref_sector's sp500/
  // nasdaq/dow/russell flags; Gold/Oil/Bond have no flag, so mapped by
  // asset class / sector.
  if (!isSell) {
    if (row.sector_stance != null && Number(row.sector_stance) < 0 && row.sector && row.sector !== 'N/A') {
      warn.push('Sector ' + row.sector + ' is Bear (stance ' + Number(row.sector_stance).toFixed(2) + ')');
    }
    const vz = state.volZones || {};
    const isFlag = v => String(v || '').trim().toUpperCase() === 'Y';
    const ac = String(row.real_asset_class || '').toLowerCase();
    const sec = String(row.sector || '').toLowerCase();
    const gauges = [];
    if (isFlag(row.idx_sp500))   gauges.push('S&P Vol');
    if (isFlag(row.idx_nasdaq))  gauges.push('Nasdaq Vol');
    if (isFlag(row.idx_dow))     gauges.push('Dow Vol');
    if (isFlag(row.idx_russell)) gauges.push('Russell Vol');
    if (/gold|silver|precious/.test(ac) || /gold|silver|precious/.test(sec)) gauges.push('Gold Vol');
    if (sec === 'energy') gauges.push('Oil Vol');
    if (/fixed income|bond/.test(ac) || sec === 'financials') gauges.push('Bond Vol');
    for (const g of gauges) {
      const z = vz[g];
      if (z && (z.zone === 'chop' || z.zone === 'elevated')) {
        warn.push(g + ' not investable (' + z.zone + (z.last != null ? ', ' + Number(z.last).toFixed(1) : '') + ')');
      }
    }
  }

  // MACD/MACDH momentum (2026-08-20): used to push a 'MACD momentum
  // strengthening/weakening' warn/buy signal here (MACDH sign IS the trend
  // direction — positive = MACD rising above its own signal line, <=0 =
  // falling below it). Moved out of the Action popup's caution/confirm
  // signals to a caret directly on the MACD/MACDH grid columns instead
  // (_macdCaret) — always visible there without opening the popup, so no
  // need to duplicate it in this list too.

  // RSI: two-sided, tunable via ref_settings (rsi_overbought/rsi_oversold).
  // Overbought = caution (topping risk); oversold = buy-supportive (dip/bounce).
  if (row.rsi != null) {
    const rv = Number(row.rsi);
    const hi = state.rsiOverbought != null ? state.rsiOverbought : 70;
    const lo = state.rsiOversold   != null ? state.rsiOversold   : 30;
    if (rv >= hi) warn.push('RSI overbought (' + rv + ')');
    else if (rv <= lo) buy.push('RSI oversold (' + rv + ')');
  }
  // 2026-11-24, user: stock-level mirror of the market "oversold" row -- all three together: RSI at/under the oversold line, price
  // 5%+ under its own 200-day average, and IV percentile elevated (70+). Kept IN ADDITION to the RSI-only line above. On a sell row the
  // lists swap, so this shows under the warning triangle ("against selling"). Display only; never changes the Final Call.
  if (row.rsi != null && row.last_price != null && row.avg_200 != null && row.iv_percentile != null) {
    const _lo3 = state.rsiOversold != null ? state.rsiOversold : 30;
    const _px3 = Number(row.last_price), _ma3 = Number(row.avg_200);
    if (Number(row.rsi) <= _lo3 && _ma3 > 0 && _px3 / _ma3 - 1 <= -0.05 && Number(row.iv_percentile) >= 70) {
      buy.push('Oversold (RSI, 200-day average and volatility all stretched)');
    }
  }
  // 2026-10-21, user: IV vs this stock's own 63-day average (the Tradability box's IV item, now removed) -- a spike over the 1.15x red line is a caution.
  if (row.iv_ratio != null && Number(row.iv_ratio) > 1.15) {
    warn.push('IV spiked (' + Number(row.iv_ratio).toFixed(2) + 'x its own 63-day average)');
  }

  // Winning Source / Sector track record (2026-08-20, revised same day
  // after review): reuses v_factor_scorecard, the same backtest data the
  // Tradability box's Source item and the grid's RSI/IV edge tags already
  // draw from. -3pp threshold (meaningfully negative, not just noise)
  // mirrors _tradabilityDeltaColor's own -1.5 cutoff for "this clearly
  // hurts." Buy-oriented framing (swapped below for sell-side rows) like
  // every other check here — win_rate is "forward 20d was positive," a bad
  // number is bad news for a BUY specifically.
  // Gated on n_symbols>=5 via _factorWinRateDeltaGated (not just row-count
  // n) -- found live: 'Sector' had single-ticker buckets (Gold n_symbols=2,
  // Fixed Income/Commodities/'Health Care' n_symbols=1 each) whose large
  // row-count came from one ticker's daily history repeating for months,
  // not a real sector-wide sample. Also dropped "proven" from the wording
  // -- v_factor_scorecard's own confidence column is one-sided (only ever
  // certifies a *positive* edge "proven"; PS/Gold/etc all show 'unproven'
  // even with a real, gated sample), so claiming "proven negative" was
  // never accurate regardless of n_symbols.
  if (row.winning_source) {
    const srcCode = row.winning_source.toString().toUpperCase();
    const g = _factorWinRateDeltaGated('Winning source', srcCode);
    if (g && g.delta < -3) {
      warn.push('Winning source ' + srcCode + ' historically underperforms (' + g.delta.toFixed(1) + 'pp vs baseline, ' + g.nSymbols + ' symbols)');
    }
  }
  // 'N/A' is a real v_factor_scorecard bucket (no sector classification),
  // not an actual sector -- excluded regardless of n_symbols.
  if (row.sector && row.sector !== 'N/A') {
    const g = _factorWinRateDeltaGated('Sector', row.sector);
    if (g && g.delta < -3) {
      warn.push('Sector ' + row.sector + ' historically underperforms (' + g.delta.toFixed(1) + 'pp vs baseline, ' + g.nSymbols + ' symbols)');
    }
  }

  // Rules (edge), buy-oriented framing (swapped below for sell-side rows):
  // a fired buy-side rule with non-positive or unproven edge, or a fired
  // sell-side rule with a proven-positive (historically correct) edge,
  // argues against buying. Mirror case: a fired buy-side rule with a
  // *proven* positive edge is buy-supportive.
  let fires = row.rules_engine_fires;
  if (typeof fires === 'string') { try { fires = JSON.parse(fires); } catch (_) { fires = []; } }
  if (Array.isArray(fires)) {
    const sc = state.scorecard || {};
    for (const f of fires) {
      const id = String(f.rule_id || f.id || f);
      const s = sc[id];
      if (!s || s.edge_20d == null) continue;
      const e = Number(s.edge_20d);
      const conf = s.confidence || 'unproven';
      const ruleSide = _ruleSide(id);
      if (ruleSide === 'buy') {
        if (e <= 0 || conf === 'unproven') {
          warn.push('Rule ' + id + ' fired buy with ' + (conf === 'unproven' ? 'unproven' : 'negative') + ' edge');
        } else if (conf === 'proven') {
          buy.push('Rule ' + id + ' fired buy with proven positive edge (+' + e.toFixed(1) + '%)');
        }
      } else if (ruleSide === 'sell' && e > 0) {
        warn.push('Sell rule ' + id + ' historically correct (+' + e.toFixed(1) + '%)');
      }
    }
  }

  // 2026-08-12 -- everything above is framed as buy caution vs buy support
  // (that's how this function originated -- see the LRR comment above).
  // For a row whose own Final Call is a SELL, that framing is inverted: e.g.
  // weakening MACD momentum isn't a caution against selling, it *confirms*
  // the sell. Swap the two lists so the icon color always reflects agreement
  // with the row's own action rather than a hardcoded buy assumption.
  const out = isSell ? { warn: buy, buy: warn } : { warn, buy };
  // 2026-10-20, user: an SSS "weight fell" REDUCE no longer drives the call -- it is shown, never counted in the call.
  // It is a sell-side hint, so it opposes a buy / HOLD row but SUPPORTS a sell row (the user flagged it under Opposing there).
  for (const e of _sourcesOf(row)) {
    if (e.warning_only) (isSell ? out.buy : out.warn).unshift('SSS weight fell' + (e.snapshot_date ? ' on ' + fmtMD(e.snapshot_date) : '') + (e.reason ? ' (' + e.reason + ')' : '') + ' - warning only');
  }
  // 2026-10-20, user: a falling Bollinger band is a warning only (the Why card's Technical line is flagged warn).
  let _wc = row && row.why_card;
  if (typeof _wc === 'string') { try { _wc = JSON.parse(_wc); } catch (_) { _wc = null; } }
  const _tech = _wc && Array.isArray(_wc.steps) ? _wc.steps.find(x => x.key === 'technical') : null;
  // 2026-12-25, user: not on a sell (a falling band does not argue against it), and not a line the call did not use
  if (!isSell) for (const l of ((_tech && _tech.lines) || [])) if (l.warn && !/not used:/.test(l.text)) out.warn.unshift(l.text);
  // 2026-11-30, user: information-only sell notes (why_card.notes); same side rule as "SSS weight fell". Never scored.
  for (const n of ((_wc && _wc.notes) || [])) (isSell ? out.buy : out.warn).unshift('Note: ' + n);
  return out;
}

// 2026-08-16: PVV icon folded into the Final Call confidence slot (same
// mechanism as the conviction-hold 🔭/🚫 icon below). Revised three times:
// v1 was shape-only agree/caution/conflict (✅/✋/❌), user found that
// "confusing"; v2 switched to colored ▲/▼ triangles; v3 went back to the
// original colored-circle icons (🟢/🟡/🔴) instead of triangles, with a
// text-decoration strikethrough for conflicts; user then asked for a
// proper "no entry" stop-sign glyph for the conflict case instead of a
// strikethrough -- "circle like around and a line from 1.5 hour in clock
// to 7.5" -- so conflicts now render as a small inline SVG (colored ring +
// diagonal, NE-to-SW at exactly the 1:30/7:30 clock positions) via
// _pvvStopIconSvg() rather than CSS text-decoration. 🟢 = PVV buy-tilted
// (BUY_LRR/BUY_DIP), 🔴 = PVV sell-tilted (SELL/REDUCE/TRIM/AVOID), 🟡 = a
// caution tier (BUY_WATCH/SELL_WATCH) -- same color used for both the
// plain dot (no conflict) and the stop-sign ring (conflict). Shows ANY
// time PVV has an actionable decision, regardless of what (or whether)
// ACTION itself has to say (user: "I need to see some kind of icon always
// ... regardless of the action column values") -- including the plain "—"
// no-recommendation case below, and rows where fc.side is 'neutral'
// (HOLD); those never conflict (nothing to conflict with), so always get
// the plain dot. Nothing shown when PVV has no row or is NO_ACTION/WATCH
// (no confirmed setup either way).
const _PVV_BUY_SIDE = ['BUY_LRR', 'BUY_DIP', 'BUY_WATCH'];

const _PVV_SELL_SIDE = ['SELL', 'SELL_WATCH', 'REDUCE', 'TRIM', 'AVOID'];

const _PVV_CAUTION = ['BUY_WATCH', 'SELL_WATCH'];

// ── Pass 2: Priority score (TASK_120 — dollar-weighted-edge default sort;
// TASK_122 — credible-sells-first / agreement-ranked-buys tier restructure) ──
// New tiers, top to bottom (DESCENDING — state.sort = {_priority, -1}):
//
//   Tier 1     — credible SELLs on HELD positions     → $ at stake desc
//                (fc.side === 'sell' AND held_today;
//                 low_confidence rows are never "credible" — they were
//                 already routed to Bottom above this check)
//   Tier 2     — BUYs that passed the technical gate  → one flat ranking by
//                (fc.side === 'buy', not watchlisted)   _buyTradabilityScore
//                                                        (2026-08-15 — LRR
//                                                        proximity/RSI/IV/
//                                                        RVOL edges, agreement
//                                                        folded in as a small
//                                                        bonus, not the outer
//                                                        tier it used to be —
//                                                        v_agreement_scorecard
//                                                        has zero rows, so
//                                                        "agreement beats
//                                                        entry quality" was
//                                                        never validated),
//                                                        dollar desc tiebreak
//   Tier 3     — HOLD / mixed / no-action              → dollar-weighted edge desc
//   Watchlist  — gated unheld ADD/BMN rows, Technical  → collapsed band, dollar-weighted
//                not entry-ripe (see _buyNoiseGated)     edge desc inside; below Tier 3,
//                                                         above Bottom
//   Bottom     — low_confidence-only sells (TASK_118),
//                infeasible, or suppressed rows        → always last
//
// Dollar-weighted edge: netEdge = sum of edge_20d (state.scorecard, already
// direction-adjusted per rule — a SELL rule's edge_20d is negative when the
// rule fires and price then recovers) across the row's fired composites, so
// a SELL row's negative-edge rules subtract net confidence with no extra
// sign flip needed. score = netEdge * log10(1 + dollarsAtStake), where
// dollarsAtStake is |_amt| for an actionable (non-HOLD/NONE) row or the
// current position $ for a HOLD row. Rows with no fired/scored composites
// use _fallbackEdge() — the old buysell-SEQ ordering squashed into
// [-0.5, +0.5] — so "no evidence" lands inside the scored cluster near 0
// instead of dominating either extreme.
const _MACRO_BUY = new Set(['BM', 'BS']), _MACRO_SELL = new Set(['STM', 'SA']);

const _SRC_BUY   = new Set(['ADD', 'INCREASE']), _SRC_SELL = new Set(['REDUCE', 'REMOVE']);



// Raw (unclamped) LRR-relative position in % — negative below LRR, >100
// above TRR. Distinct from row._rrPos (clamped to [0,100] for the RR bar's
// fixed-width display/sort) — the score needs the unclamped value so
// "below LRR" isn't silently indistinguishable from "right at LRR" the
// way the clamped display value makes it look.
function _rawRrPos(row) {
  if (row.lrr == null || row.trr == null || row.last_price == null) return null;
  const lrr = Number(row.lrr), trr = Number(row.trr), last = Number(row.last_price);
  if (trr === lrr) return null;
  return (last - lrr) / (trr - lrr) * 100;
}



// 2026-10-28, user: PVV decision as a +-3 term (see _PVV_DECISION_INFO for the meanings).
const _PVV_PTS = { BUY_LRR: 3, BUY_DIP: 3, BUY_WATCH: 1.5, TRIM: -1.5,
  REDUCE: -3, SELL: -3, SELL_WATCH: -3, AVOID: -3 };
function _pvvPts(row) {
  return _PVV_PTS[(row.pvv_decision || '').toUpperCase()] || 0;
}


   // a -3..+3 term onto 0..3
   // the same, as text for the popup


// 2026-10-28, user: score the sources that support vs oppose the buy -- every source that says buy
// +1, every source that says sell -1 (warning-only sources like "SSS weight fell" are not counted),
// net capped at +-3. Same buy/sell reading as the Sources column (actionDisplay side).
function _sourcesLists(row) {
  const out = { buy: [], sell: [] };
  for (const e of _sourcesOf(row)) {
    if (e.warning_only) continue;
    const sd = actionDisplay((e.action || '').toUpperCase()).side;
    if (sd === 'buy' || sd === 'sell') out[sd].push((e.source || e.source_code || '?') + ' ' + (e.action || ''));
  }
  return out;
}
function _sourcesPts(row) {
  const l = _sourcesLists(row);
  return Math.max(-3, Math.min(3, l.buy.length - l.sell.length));
}

// 2026-10-28, user: the "Supporting this BUY" / "Against buying" lists on the Action cell (_signalReasons)
// as a score term: each line +1 / -1, net capped at +-3. Lines already scored elsewhere (RSI, IV spike, high
// volume on an up day, price at TRR) and the Rules (edge) lines (not decided yet) are left out so nothing
// counts twice.
const _SUPPORT_SCORED_ELSEWHERE = [/^Note: /, /^RSI /, /^IV spiked/, /^VLM:/, /^Caution: price at TRR/, /^Rule /, /^Sell rule /];
function _supportOpposeLines(row) {
  const sig = _signalReasons(row, 'buy');
  const keep = s => !_SUPPORT_SCORED_ELSEWHERE.some(re => re.test(s));
  return { support: sig.buy.filter(keep), oppose: sig.warn.filter(keep) };
}
function _supportOpposePts(row) {
  const l = _supportOpposeLines(row);
  return Math.max(-3, Math.min(3, l.support.length - l.oppose.length));
}

// 2026-10-28, user: the Final Call's buy code as a score term -- Buy More +3, Buy Some +1.5,
// Buy To Min 0. Read-only: it never changes the Final Call itself.
function _fcCodePts(row) {
  const c = (row.final_code || '').toUpperCase();
  return c === 'BM' ? 3 : c === 'BS' ? 1.5 : 0;
}

// 2026-10-28, user: IV scored from the grid's own rich / cheap labels, a different number per label.
// Premium = IV / HV - 1 in % (the IV column's iv_to_hv_discount flipped; falls back to d_iv_to_hv).
// very cheap (<= -30%) +3, cheap (<= -10%) +1.5, fair 0, rich (>= 10%) -1.5, very rich (>= 30%) -3.
// A historical vol of 10% or less is rounding noise (the grid marks it *), so it scores 0.
function _ivPremium(row) {
  if (row.iv_to_hv_discount != null) return -Number(row.iv_to_hv_discount);
  const ratio = row.d_iv_to_hv != null ? Number(row.d_iv_to_hv) : null;
  return ratio != null && isFinite(ratio) && ratio > 0 ? (ratio - 1) * 100 : null;
}
function _ivPremiumPts(row) {
  const pr = _ivPremium(row);
  if (pr == null || (row.hv != null && Number(row.hv) * 100 <= 10)) return 0;
  return pr >= 30 ? -3 : pr >= 10 ? -1.5 : pr <= -30 ? 3 : pr <= -10 ? 1.5 : 0;
}

// 2026-10-28, user: RSI and Volume score by where the value sits, not by bucket win rate
// (the "Neutral" / "Normal" buckets beat the all-stock baseline, so nearly every stock got the
// full +3 and the terms decided nothing). RSI: breakpoints from the rules engine's rsi_rule
// (ref_trig_atomic_rule id 45: weight 3 below 45, 2 between 45 and 70, 1 above 70) -- +3 at
// or below 45, -3 at or above 70, straight line between. Volume: RVOL 0.5 = +3 (quiet
// pullback), 1.0 = 0, the avoid threshold (default 1.5) = -3 (heavy volume, either
// direction, is a caution on a buy -- PVV's BUY_DIP vs SELL_WATCH reading).
// 2026-10-28, user: Volume now scores the Vlm column's own label (vlm_action, from the 10 volume rules in
// etl/derive_v2.py) instead of the RVOL ramp above: Accumulate +3, Watch 0, Avoid -3, no label 0.
function _volPts(row) {
  const a = String(row.vlm_action || '').toUpperCase();
  return a === 'ACCUMULATE' ? 3 : a === 'AVOID' ? -3 : 0;
}



// Minimum score to show the badge. Rescaled a third time 2026-08-15 when
// agreement got its own dedicated weight (see _buyTradabilityScore's
// agreementPts comment) — max grew back up (was ~14, now ~20). Re-checked
// against the same live data (2026-08-14 anchor, low_confidence-excluded
// buy-side rows): new distribution is max 19.90, mean 7.57, median 8.00,
// top-10% >= 14.00. Set to 12 (~top 15-20%, a bit more permissive than a
// strict top-10% cutoff so it's not ONLY the near-LRR-plus-agreement rows
// showing it). Revisit again after a few more weeks of live data.
// 2026-10-28: re-cut for the new +-3 scale (max 33, 0 = neutral): 8 gives the badge to about half of the
// day's candidate buys (the old 12 did 54%); green at 12 keeps the old 4-point gap. It no longer gates Trade.

// ── Buy-noise gate (TASK_120 "Buy-noise gate" section) ──────────────────────
// Diagnosis E.3: ~4,635 ADD recs over 40 anchors (~116/day), 93% unheld —
// standing-list sources re-emit ADD daily and BMN is the default bull
// outcome, burying the few rows that matter. Gate: an UNHELD row whose
// effective (reconciled) action is ADD — which covers both a raw source ADD
// and a Final Call code of BMN, since _chipAction() already maps BMN → ADD —
// ranks in Tier 1 only when its Technical value (rr_action, the QS code from
// drv_cat_atomic_input.td_tn_bb_action_desc) is one of the strong-buy codes
// Tables 2–3 emit only near LRR with momentum/pullback confirmation
// (mirrors the proven 52-BS-BRR entry). BMN, N, watch codes, sell codes, or
// missing Technical are "not ripe" and park in the Watchlist band instead.
// Deliberately does NOT use raw LRR proximity — QS already encodes it plus
// Trend/Trade, BB-streak and MACDH context (a falling knife near LRR shows
// SA/STM and stays gated).
const _ENTRY_RIPE_TECH = ['BS', 'BM', 'BMN'];

// Symbol-column notes popover — all note_repo comments tagged with this
// ticker (Hedgeye Call/Position Monitor/RTA/etc.), lazy-fetched + cached per
// symbol (same pattern as showMacroPop above).
const _notesCache = new Map();   // symbol -> notes array

function _buildNotesPopHtml(sym, notes, desc) {
  let h = `<div class="sp-title">${escapeHtml(sym)} &mdash; ${escapeHtml(desc || 'Comments')}</div>`;
  if (!notes || !notes.length)
    return h + '<div style="color:#94a3b8;font-size:10px;">No comments found.</div>';

  const _srcColor = t => {
    const u = (t || '').toLowerCase();
    if (u.includes('call'))            return '#7c3aed';
    if (u.includes('position'))        return '#2563eb';
    if (u.includes('rta') || u.includes('alert')) return '#dc2626';
    if (u.includes('sss') || u.includes('stance')) return '#0891b2';
    return '#64748b';
  };
  const _sideColor = sk => {
    const u = (sk || '').toLowerCase();
    if (u === 'long' || u === 'bullish')  return '#16a34a';
    if (u === 'short' || u === 'bearish') return '#dc2626';
    return '#94a3b8';
  };

  h += '<div class="notes-pop-wide">';
  for (const n of notes.slice(0, 10)) {
    const dt  = fmtMD(n.note_date) || '';
    const src = (n.source_type || '').replace(/_/g, ' ');
    const sk  = n.signal_kind
      ? `<span style="color:${_sideColor(n.signal_kind)};font-weight:600;text-transform:uppercase;font-size:9px;"> ${escapeHtml(n.signal_kind)}</span>`
      : '';
    let txt = (n.note_text || '').trim();
    // 2026-11-12, user: show the whole note, no cut-off -- except Macro Show notes, which are confined to two lines.
    const clamp = (n.source_type || '') === 'macro_show'
      ? 'display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;' : '';
    h += `<div style="margin-bottom:7px;padding-bottom:7px;border-bottom:1px solid #f1f5f9;">`
       + `<div style="font-size:9px;color:${_srcColor(src)};font-weight:700;text-transform:uppercase;letter-spacing:0.3px;">`
       + `${escapeHtml(src)}${sk} <span style="color:#94a3b8;font-weight:400;text-transform:none;">${dt}</span></div>`
       + `<div style="font-size:10.5px;color:#334155;margin-top:2px;${clamp}">${escapeHtml(txt)}</div>`
       + `</div>`;
  }
  h += '</div>';
  return h;
}

async function showNotesPop(el, sym, desc) {
  if (window.symNotesPopOn && !window.symNotesPopOn()) return;   // 2026-11-13: symbol-hover notes only when the toggle is on
  if (_notesCache.has(sym)) {
    _showDataPop(el, _buildNotesPopHtml(sym, _notesCache.get(sym), desc));
    return;
  }
  _showDataPop(el, `<div class="sp-title">${escapeHtml(sym)} &mdash; ${escapeHtml(desc || 'Comments')}</div><div style="color:#94a3b8;font-size:10px;">Loading&hellip;</div>`);
  let notes;
  try {
    notes = await fetchJson('/api/notes?ticker=' + encodeURIComponent(sym) + '&limit=15');
  } catch (_) {
    notes = [];
  }
  _notesCache.set(sym, notes);
  _showDataPop(el, _buildNotesPopHtml(sym, notes, desc));
}

// Action popover "Notes" block: the same /api/notes feed the SYMBOL-cell hover shows,
// top 3 inline. Filled after the popover is shown (async) and only if it is still open.
function _actpopNotesHtml(notes) {
  if (!notes || !notes.length) return '';
  // 2026-10-29, user: full notes in a scrollable panel (was top 3, cut at 160 chars).
  let h = '<div class="actpop-notes-scroll">';   // 2026-10-29, user: no "Notes" header row
  for (const n of notes) {
    const dt = fmtMD(n.note_date) || '';
    const src = (n.source_type || '').replace(/_/g, ' ');
    const sk = n.signal_kind ? ' ' + String(n.signal_kind).toUpperCase() : '';
    let txt = (n.note_text || '').trim();
    h += `<div class="actpop-note"><b>${escapeHtml(dt)}</b> ${escapeHtml(src)}${escapeHtml(sk)} &mdash; ${escapeHtml(txt)}</div>`;
  }
  return h + '</div>';
}

async function _actpopLoadNotes(sym) {
  // Also mounts the popup's candle chart (this is the one post-render hook the grid and the dashboard both already call).
  _actpopFillMoney().catch(e => console.warn('popup money table:', e));
  const _gc = document.querySelector('#sourcePop .actpop-gchart');
  if (_gc && window.mountRrChart) window.mountRrChart(_gc, _gc.dataset.sym);
  const _st = document.querySelector('#sourcePop .actpop-studies');
  if (_st && window.mountActpopStudies) window.mountActpopStudies(_st, _st.dataset.sym);
  const _tv = document.querySelector('#sourcePop .actpop-tv');
  if (_tv && window.mountTvIntraday) window.mountTvIntraday(_tv, _tv.dataset.sym);
  if (window.fitActpopNotes) window.fitActpopNotes();
}

function _popInteractive() { const p = $('sourcePop'); return !!p && p.style.display !== 'none' && p.style.pointerEvents === 'auto'; }

function hideSourcePop() {
  _srcPopEl = null;
  const pop = $('sourcePop');
  if (pop && pop.classList.contains('focus-side')) return;   // Focus mode's right panel stays until Focus closes
  if (pop) pop.style.display = 'none';
  _popWatchStop();
}

// 2026-10-23, user: "when I move out of the popup, it needs to be closed". The Action popup stays open while the mouse is on it
// (or on the symbol that opened it, or crossing the small gap between them); this position check closes it ~200ms after the
// pointer is anywhere else, whatever the mouseout / mouseleave events did. Fires 'actpop:closed' so the Dashboard's hover state resets.
let _popWatch = null;
function _popWatchStop() {
  if (!_popWatch) return;
  document.removeEventListener('mousemove', _popWatch.onMove, true);
  clearTimeout(_popWatch.timer);
  _popWatch = null;
}
function _popWatchStart(anchor, pop) {
  _popWatchStop();
  const w = _popWatch = { x: -1, y: -1, timer: null };
  const inR = (r, x, y, m) => x >= r.left - m && x <= r.right + m && y >= r.top - m && y <= r.bottom + m;
  const inside = () => {
    const pr = pop.getBoundingClientRect();
    if (inR(pr, w.x, w.y, 2)) return true;
    if (anchor && anchor.isConnected) {
      const ar = anchor.getBoundingClientRect();
      if (inR(ar, w.x, w.y, 0)) return true;
      // the gap between the symbol and the popup, over the symbol's own width
      const top = Math.min(ar.bottom, pr.bottom), bot = Math.max(ar.top, pr.top);
      if (w.x >= ar.left && w.x <= ar.right && w.y >= Math.min(top, bot) && w.y <= Math.max(top, bot)) return true;
    }
    return false;
  };
  w.onMove = (e) => {
    w.x = e.clientX; w.y = e.clientY;
    if (inside()) { clearTimeout(w.timer); w.timer = null; return; }
    if (w.timer) return;
    w.timer = setTimeout(() => {
      w.timer = null;
      if (_popWatch !== w || inside()) return;
      hideSourcePop();
      window.dispatchEvent(new CustomEvent('actpop:closed'));
    }, 200);
  };
  document.addEventListener('mousemove', w.onMove, true);
}

// 2026-12-14, user: hover on Held/Act$ shows what every call would buy or sell for this stock in this account, from nothing held
// to Max. Mirrors etl/account_sizing.py (the amounts on screen still come from there) -- keep the two in step.
// What each call would trade in one account: {BMN, BS, BM (buy $), SS, STM, SA (sell $)} for a holding of h.
function _callAmounts(a, consolidated, h) {
  const mn = Number(a.min) || 0, mx = Number(a.max) || 0, unit = Number(a.unit) || 0;
  const mid = mx > mn ? mn + (mx - mn) / 2 : mn + unit;
  const addOnly = String(consolidated || '').toUpperCase() === 'ADD';
  const buyTo = (level, bm) => Math.max(0, ((addOnly && !bm) || h <= 0 ? mn : level) - h);   // 2026-12-15: Buy More uses its own level for an ADD too (held accounts)
  return { BMN: buyTo(mn), BS: buyTo(mid), BM: buyTo(mx, true), SS: Math.min(unit, Math.max(0, h - mn)), STM: Math.max(0, h - mn), SA: h };
}
function _buildSizePopHtml(row, acct, note) {
  const a = (row.account_sizes || []).find(x => x.name === acct);
  if (!a || !(a.max > 0)) return '';
  const mn = Number(a.min) || 0, mx = Number(a.max) || 0, unit = Number(a.unit) || 0, held = Number(a.held) || 0;
  const mid = mx > mn ? mn + (mx - mn) / 2 : mn + unit;
  const addOnly = String(row.consolidated_action || '').toUpperCase() === 'ADD';
  const cols = [['BMN', 'Buy<br>to Min'], ['BS', 'Buy<br>Some'], ['BM', 'Buy<br>More'], ['SS', 'Sell<br>Some'], ['STM', 'Sell to<br>Min'], ['SA', 'Sell<br>All']];
  const levels = [[0, 'Nothing'], [mn, 'Min'], [mid, 'Middle'], [mx, 'Max']].filter(l => Math.abs(l[0] - held) >= 50);
  levels.push([held, held > 0 ? 'You: ' + _amtK(held) : 'You: none']);
  levels.sort((p, q) => p[0] - q[0]);
  const now = String(finalCall(row).code || '').toUpperCase();
  const td = (html, style) => `<td style="padding:1px 6px;text-align:right;white-space:nowrap;${style}">${html}</td>`;
  const head = `<tr>${td('You hold', 'color:#94a3b8;text-align:left;')}${cols.map(c => td(c[1], 'font-size:10px;vertical-align:bottom;' + (c[0] === now ? 'background:#dbeafe;font-weight:700;' : 'color:#64748b;'))).join('')}</tr>`;
  const body = levels.map(([h, label]) => {
    const mine = h === held;
    const name = mine || !h ? label : label + ' ' + _amtK(h);
    return `<tr style="${mine ? 'background:#fef9c3;font-weight:700;' : ''}">${td(escapeHtml(name), 'text-align:left;')}${cols.map((c, i) => {
      const v = _callAmounts(a, row.consolidated_action, h)[c[0]];
      return td(v > 0 ? _amtK(v) : '&ndash;', (v > 0 ? 'color:' + (i < 3 ? '#15803d;' : '#b91c1c;') : 'color:#cbd5e1;') + (c[0] === now ? 'background:' + (mine ? '#bfdbfe;' : '#dbeafe;') : ''));
    }).join('')}</tr>`;
  }).join('');
  const ca = String(row.consolidated_action || '').toUpperCase();
  const lines = [
    note,
    addOnly ? 'Your sources say Add: Buy to Min and Buy Some fill to Min; Buy More goes to Max' : (ca === 'INCREASE' ? '' : 'Buy amounts apply only when your sources say Add or Increase'),
    'A stock you do not hold is only bought to Min',
  ].filter(Boolean);
  return `<div class="sp-title">${escapeHtml(row.tos_symbol || '')} &middot; ${escapeHtml(acct)} &middot; ${escapeHtml(row.position_category || '')}<div style="font-weight:400;color:#64748b;">Min ${_amtK(mn)} &middot; Max ${_amtK(mx)} &middot; Unit ${_amtK(unit)}</div></div>`
    + `<table>${head}${body}</table>`
    + `<ul style="margin:6px 0 0;padding-left:16px;color:#64748b;">${lines.map(t => '<li>' + escapeHtml(t) + '</li>').join('')}</ul>`;
}

function _showDataPop(el, html) {
  const pop = $('sourcePop');
  if (!pop) return;
  pop.innerHTML = html;
  pop.style.display = 'block';
  // 2026-10-22, user: the Action popup stays open while the mouse is on it (other popups stay click-through, as before).
  if (!pop._closeWired) {   // X button in the Action popup header
    pop._closeWired = true;
    pop.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('[data-actpop-close]')) hideSourcePop(); });
  }
  pop.style.pointerEvents = String(html).indexOf('class="actpop"') !== -1 ? 'auto' : '';
  if (pop.style.pointerEvents === 'auto') _popWatchStart(el, pop); else _popWatchStop();
  const rect = el.getBoundingClientRect();
  const isAct = String(html).indexOf('class="actpop"') !== -1;
  pop.style.maxHeight = isAct ? (window.innerHeight - 16) + 'px' : '';   // never taller than the window; scrolls inside if it must
  pop.style.overflowY = isAct ? 'auto' : '';
  let top = rect.bottom + 4;
  if (isAct) {
    // 2026-11-13, user: the Action popup starts at the TOP of the window so the whole content is visible (it used to open at the row and
    // run off the bottom). It sits beside the row's button (right of it, else left of it) so the button stays visible and clickable.
    top = 8;
    let l = rect.right + 8;
    if (l + pop.offsetWidth > window.innerWidth - 8) l = rect.left - pop.offsetWidth - 8;
    if (l < 8) l = Math.max(8, window.innerWidth - pop.offsetWidth - 8);
    pop.style.top = top + 'px';
    pop.style.left = l + 'px';
    return;
  }
  if (top + pop.offsetHeight > window.innerHeight - 8)
    top = Math.max(8, rect.top - pop.offsetHeight - 4);
  let left = rect.left;
  if (left + pop.offsetWidth > window.innerWidth - 8)
    left = Math.max(8, window.innerWidth - pop.offsetWidth - 8);
  pop.style.top  = top  + 'px';
  pop.style.left = left + 'px';
}

// Display label shown on the badge -- differs from the DB decision code for
// the "@ LRR" / "WATCH-suffix" tiers per user's requested wording.
const _PVV_LABEL = {
  BUY_LRR: 'BUY@LRR', BUY_WATCH: 'BUYWATCH', SELL_WATCH: 'SELLWATCH',
};

// Decision matrix reference (docs/pvv_logic.md §4, 2026-08-16 revision) --
// condition + meaning shown in the hover tooltip header so the badge is
// self-explanatory. decide_pvv(sig_today, outlook, at_lrr): RR outlook
// decides WHAT, sig_today decides WHEN, at_lrr gates the two price-up rows
// (dip-buyer philosophy -- a same-day price-up reading alone is no longer
// a buy trigger). TRIM/WATCH/NO_ACTION each cover more than one matrix cell
// (see condition text); BUY_LRR/BUY_DIP/BUY_WATCH are Bullish-outlook-only,
// SELL/SELL_WATCH/REDUCE/AVOID are Bearish-outlook-only except SELL_WATCH
// which is the Bullish-side STRONG_BEAR cell.
const _PVV_DECISION_INFO = {
  BUY_LRR:    { condition: 'outlook=Bullish, today=STRONG_BULL/WEAK_BULL, price at LRR',
                meaning: 'Price up today, confirmed by volume/volatility, and sitting right at the LRR support line — a genuine buy setup.' },
  BUY_DIP:    { condition: 'outlook=Bullish, today=DRIFT/BEAR_LEAN',
                meaning: "Bullish outlook intact; today's soft pullback is a dip to buy, not a reversal. Your most reliable signal." },
  BUY_WATCH:  { condition: 'outlook=Bullish, today=MILD_BEAR',
                meaning: "Bullish outlook, but today's down move came with rising volume — a softer, less-confirmed dip. Worth watching for an entry, not a confirmed buy yet." },
  TRIM:       { condition: 'outlook=Bullish & today=OVEREXT_BULL, or outlook=Bearish & today=STRONG_BULL/WEAK_BULL/OVEREXT_BULL/BEAR_DIV',
                meaning: 'Either an overbought pop in a bullish name, or a rip in a bearish one ("sell the rip") — take some off either way.' },
  REDUCE:     { condition: 'outlook=Bearish, today=MILD_BEAR/BEAR_LEAN',
                meaning: 'Bearish outlook with the tape confirming the down move — lighten up.' },
  SELL:       { condition: 'outlook=Bearish, today=STRONG_BEAR',
                meaning: "Bearish outlook and today's heavy-volume selloff both confirm — exit." },
  SELL_WATCH: { condition: 'outlook=Bullish, today=STRONG_BEAR',
                meaning: "Bullish outlook, but today is a heavy-volume selloff — a serious warning sign. Watch closely; you may need to get rid of the stock despite the bullish thesis." },
  AVOID:      { condition: 'outlook=Bearish, today=NEUTRAL/NA/DRIFT',
                meaning: "Bearish outlook, no confirming setup yet — don't initiate." },
  NO_ACTION:  { condition: 'outlook=Bullish & today=BEAR_DIV/NEUTRAL/NA, or today=STRONG_BULL/WEAK_BULL but not at LRR',
                meaning: 'No confirmed setup today — sit tight.' },
  WATCH:      { condition: 'outlook=Neutral/none (any today)',
                meaning: 'No outlook conviction either way — nothing to act on.' },
};

// "$7,356" -> "$7k" (>=1000, rounded to nearest thousand); untouched below 1000.
function _actpopFmtAmt(v) {
  const n = Number(v);
  if (!isFinite(n)) return '';
  const abs = Math.abs(n);
  if (abs >= 1000) return (n < 0 ? '-' : '') + '$' + Math.round(abs / 1000) + 'k';
  return fmtUsd(n);
}

// Same monthly_scores_json parse+slice (from current month onward) as
// macroCellHtml's inline sparkline — factored out so the popup can build its
// own bar row from the identical data without duplicating the JSON handling.
function _monthlyScoresVisible(r) {
  const raw = r.monthly_scores_json;
  const arr = Array.isArray(raw) ? raw
    : (typeof raw === 'string' ? (() => { try { return JSON.parse(raw); } catch (_e) { return null; } })() : null);
  if (!arr) return null;
  const curIdx = arr.findIndex(s => s.is_current);
  return curIdx >= 0 ? arr.slice(curIdx) : arr;
}

// Two bar rows side by side: forward monthly quad-regime sparkline, and the
// Sector/Asset class/Style stance bars (same data _macroMemberBarsHtml uses,
// rebuilt here with .actpop-mbar classes to match the popup's own palette).
function _actpopMacroBarsHtml(r) {
  const sparks = _monthlyScoresVisible(r);
  let sparkRow = '';
  if (sparks && sparks.length >= 2) {
    const maxAbs = Math.max(...sparks.map(s => Math.abs(s.score || 0)), 0.001);
    const bars = sparks.map(s => {
      const sc = s.score || 0;
      const bh = Math.max(3, Math.round(Math.abs(sc) / maxAbs * 16));
      const cls = sc > 0 ? 'buy' : sc < 0 ? 'sell' : 'neutral';
      const ti = `${s.label || ''} (${s.quad || ''}) ${sc >= 0 ? '+' : ''}${sc.toFixed(2)}${s.is_current ? ' — current month' : ''}`;
      return `<span class="actpop-mbar ${cls}" style="height:${bh}px;" title="${escapeHtml(ti)}"></span>`;
    }).join('');
    sparkRow = `<div class="actpop-mrow spark" title="Forward monthly quad-regime score (live sparkline)">${bars}</div>`;
  }
  const memberItems = [];
  if (r.sector_stance != null) memberItems.push({ label: `Sector: ${r.sector || '?'}`, v: Number(r.sector_stance) });
  if (r.asset_class_stance != null) memberItems.push({ label: `Asset class: ${r.real_asset_class || '?'}`, v: Number(r.asset_class_stance) });
  let styles = r.style_stances;
  if (typeof styles === 'string') { try { styles = JSON.parse(styles); } catch (_) { styles = []; } }
  if (Array.isArray(styles)) {
    for (const s of styles) if (s && s.stance != null) memberItems.push({ label: `Style: ${s.label}`, v: Number(s.stance) });
  }
  let memberRow = '';
  if (memberItems.length) {
    const maxAbs = Math.max(...memberItems.map(b => Math.abs(b.v)), 0.001);
    const bars = memberItems.map(b => {
      const bh = Math.max(3, Math.round(Math.abs(b.v) / maxAbs * 14));
      const cls = b.v > 0 ? 'buy' : b.v < 0 ? 'sell' : 'neutral';
      const ti = `${b.label}: ${b.v >= 0 ? '+' : ''}${b.v.toFixed(2)} (live quad regime)`;
      return `<span class="actpop-mbar ${cls}" style="height:${bh}px;" title="${escapeHtml(ti)}"></span>`;
    }).join('');
    memberRow = `<div class="actpop-mrow member" title="Sector / Asset class / Style — live quad-regime stance">${bars}</div>`;
  }
  if (!sparkRow && !memberRow) return '';
  return `<div class="actpop-mgroup-wrap"><div class="actpop-mgroup">${sparkRow}${memberRow}</div></div>`;
}

// Display-label override for vlm_action (2026-09-02, user: "relabel the
// tags to be less misleading"). "Accumulate"/"Avoid" read as directional
// buy/sell calls, but the rule table behind them is mostly volume-magnitude
// -only with no price-direction check (5 of 10 rule codes test volume shape
// alone, yet 3 of them still carried a directional label -- known
// internal-consistency issue, previously audited and parked per project
// memory as its own, separate fix: RE-CLASSIFYING which rules map to which
// tier). This is a narrower, display-only change on top of that: same
// rule→tier mapping as today, just wording that can't be misread as a
// trade direction. row.vlm_action itself is untouched (still 'Accumulate'/
// 'Watch'/'Avoid' in the DB/API), so every color/class branch that compares
// against those literal values keeps working unchanged -- only the text
// shown to the user goes through this map.
const _VLM_ACTION_LABEL = { Accumulate: 'Heavy', Watch: 'Mixed', Avoid: 'Thin' };

function _vlmActionLabel(va) {
  return _VLM_ACTION_LABEL[va] || va;
}

// CALC model (2026-08-20) -- P(up 20d) probability, same 3-tier color the
// grid's own bull_prob cell uses (>=65% green, >=50% amber, else red), not
// the buy/sell/disabled convention (a probability isn't a side). NOTE:
// ref_bull_model currently has no active row (parked 2026-08-16, see
// project memory) so this will show "—" for every row until reactivated --
// the slot is wired and ready, not a broken display.
function _actpopCalcPillHtml(row) {
  const p = row.bull_prob;
  const has = p != null;
  const pct = has ? Math.round(Number(p) * 100) : null;
  const color = !has ? '' : pct >= 65 ? 'var(--act-buy-strong)' : pct >= 50 ? '#d97706' : 'var(--act-sell-strong)';
  const txt = has ? pct + '%' : '—';
  return `<span class="actpop-lv"><span class="actpop-lbl">P(&uarr;20d)</span><span class="actpop-val${has ? '' : ' disabled'}"${has ? ` style="color:${color};"` : ''}>${escapeHtml(txt)}</span></span>`;
}

// 2026-10-21, user: Bull / Not Bull under CAL. Bull = Bollinger band streak rule >= 2 (decides which
// range-position path Technical reads: bull_rr_action vs not_bull_rr_action -- see etl/technical_why.py).
function _actpopBullPillHtml(row) {
  const q = row.bb_rng_strk_rule;
  const has = q != null;
  const bull = has && Number(q) >= 2;
  // direction of the bands: 3/4 rising, -3/-4 falling, 1/2 leaning up, -1/-2 leaning down, 0 sideways
  const n = has ? Number(q) : 0;
  const dir = n >= 3 ? 'rising' : n <= -3 ? 'falling' : n > 0 ? 'leaning up' : n < 0 ? 'leaning down' : 'sideways';
  const txt = !has ? '—' : (bull ? 'Bull' : 'Not Bull') + ' · ' + dir;
  const color = !has ? '#cbd5e1' : bull ? 'var(--act-buy-strong)' : '#64748b';
  return `<span class="actpop-lv"><span style="font-size:10px;white-space:nowrap;color:${color};">${escapeHtml(txt)}</span></span>`;
}

function _sectorEtfFor(row) {
  const raw = (row.sector || '').trim().toLowerCase();
  if (!raw) return null;
  const key = raw === 'healthcare' ? 'health care' : raw;
  return (state.sectorEtfMap || {})[key] || null;
}

// Sector ETF proxy row (2026-08-20) -- "JPM -> Financials -> how's XLF doing":
// the Sector pill above is a historical win-rate stat (does this GICS sector's
// past BUY calls beat baseline), not a live read. This is the live one --
// the sector's own SPDR ETF's current outlook (drv_rr.outlook), %chg
// (drv_quote), and risk-range position (drv_rr lrr/trr), same fields/formula
// /api/macro-areas already computes for the side-rail Sectors card
// (macro_areas.py::_sector_etf_proxy). rr_pos there is a [0,1] fraction, not
// raw lrr/trr, so this bar has no LRR/TRR $ labels like the stock's own RR
// bar (_actpopRrBarHtml) -- position only.
// 2026-08-20: now rendered INSIDE .actpop-rr-info (a vertical stack sharing
// the RR row with .actpop-rr-icons -- Tradability/CALC/PVV/Macro), not as
// its own full-width row below it -- so no outer margin of its own anymore;
// .actpop-rr-info's own `gap` handles spacing between its lines, and an
// empty '' return here just means one fewer line in that stack instead of
// needing a spacer placeholder.
function _actpopSectorEtfHtml(row) {
  const etf = _sectorEtfFor(row);
  // 2026-12-25, user: the bars stay put from one stock to the next -- fixed widths, and an empty space when there is no ETF
  if (!etf) return '<div class="actpop-sector-etf" style="width:101px;"></div>';
  const pos = etf.rr_pos != null ? Math.max(0, Math.min(100, Number(etf.rr_pos) * 100)) : null;
  const pct = etf.pct_change != null ? Number(etf.pct_change) : null;
  const pctTxt = pct != null ? `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%` : '&mdash;';
  const pctColor = pct == null ? '#94a3b8' : pct >= 0 ? 'var(--act-buy-strong)' : 'var(--act-sell-strong)';
  const outlookTxt = etf.outlook || '&mdash;';
  const outlookCss = etf.outlook && window.outlookColor ? window.outlookColor(etf.outlook) : '#94a3b8';
  // 2026-12-24, user: vertical, like the stock's risk range bar above it (words on the left, bar on the right).
  const bar = pos != null
    ? `<div class="actpop-rrv" style="height:104px;margin:0 28px 0 0;"><div class="actpop-rr-track actpop-rrv-track">`
      + `<div class="actpop-rr-fill" style="height:${pos}%;"></div>`
      + `<div class="actpop-rr-tick" style="bottom:${pos}%;"></div>`
      + `<div class="actpop-rr-tag" style="bottom:${pos}%;background:#f1f5f9;color:#475569;">${Math.round(pos)}%</div></div></div>`
    : '';
  return `<div class="actpop-sector-etf" style="width:101px;font-size:9px;color:#64748b;display:flex;justify-content:flex-start;align-items:center;gap:6px;">`
    + `<div style="width:60px;flex:0 0 60px;display:flex;flex-direction:column;align-items:flex-end;gap:2px;white-space:nowrap;">`
    + `<span class="actpop-lbl" style="color:${_symOutlookColor({ rr_outlook: etf.outlook })};">Sector ETF</span>`
    // 2026-12-25, user: the ticker takes its outlook colour, the same three colours as the grid's Symbol column
    + `<b style="color:${_symOutlookColor({ rr_outlook: etf.outlook })};" title="Sector ETF outlook">${escapeHtml(etf.symbol || '')}</b>`
    + `<b style="color:${outlookCss};" title="Sector ETF outlook">${escapeHtml(outlookTxt)}</b>`
    + `<span style="color:${pctColor};">${pctTxt}</span>`
    + `</div>${bar}</div>`;
}

// Proximity-to-stop ("delta from trade/trend line" in HV-normalized SD --
// see db/baseline.sql's migration comment for the full rationale). Was a
// single right-aligned line in .actpop-rr-info reading the backend's one
// "closest" reading (etl/derive_actionable.py's stop_proximity_sd/_line);
// 2026-08-29: moved next to the Td/Tn boxes as its own small badge PER
// LINE, so both Trade and Trend show their own reading instead of only
// whichever was closer. Recomputed here (not a second backend field) from
// data already on the row -- same HV daily-move-normalized-distance formula
// the backend uses for its own stop_proximity_sd. 2026-08-29 follow-ups:
// (1) always shown now (was hidden past 1.5 SD), 3-tier colored instead of
// 2-tier: <0.5 SD urgent red, <1.5 SD amber (getting close), >=1.5 SD green
// (safely clear); (2) held_today/stop_breached/"price still above the
// line" gating dropped -- user wants this for every row, held or not.
// 2026-08-30: SIGNED again (was Math.abs -- unsigned "either direction"
// distance) -- user: "if price is below trade, it should show in negative
// and red color" -- below-the-line is a materially different, worse
// situation than being N SDs above it, and needs to read that way rather
// than looking identical to a healthy cushion. Only null (badge hidden)
// when the reading genuinely can't be computed -- missing price/HV/line
// data.
function _lineProximitySd(row, lineVal) {
  const px = row.last_price != null ? Number(row.last_price) : null;
  const hv = row.hv != null ? Number(row.hv) : null;
  if (px == null || hv == null || hv <= 0 || lineVal == null) return null;
  const dailyMove = px * hv / Math.sqrt(252);
  return dailyMove > 0 ? (px - lineVal) / dailyMove : null;
}

// 2026-08-30: below the line (sd < 0) is always red now, regardless of how
// far below -- distance doesn't make "below" better, unlike above the line
// where farther is safer. The 3-tier red/amber/green scale only applies
// once price is actually above the line (sd >= 0).
function _tdtnSdBadge(sd) {
  if (sd == null) return '';
  const below = sd < 0;
  const color = below ? '#b91c1c' : sd < 0.5 ? '#b91c1c' : sd < 1.5 ? '#d97706' : 'var(--act-buy-strong)';
  const note = below ? ' — below this line' : sd < 0.5 ? ' — close' : sd < 1.5 ? ' — getting close' : ' — clear';
  return `<span class="actpop-tdtn-sd" style="color:${color};border-color:${color};" `
    + `title="${sd.toFixed(1)}σ from this line${note}">${sd.toFixed(1)}&sigma;</span>`;
}

// VLM line in .actpop-rr-info (2026-08-20 -- renamed from
// _actpopHeaderPillsHtml, its old header-pills days; Src/Tech/CALC/Sector
// all moved elsewhere or were dropped over several rounds of layout
// changes the same day -- this is the one survivor, now on its own line
// between Sector ETF and the stop-proximity line).
// Macro pill + bar charts — sits on the RR bar line (_buildActionPopHtmlV2),
// not the header. Extracted from the header block so the RR bar could be
// narrowed to share its line with this.
function _actpopMacroStackHtml(row) {
  const mv = row.macro_value;
  const mcls = (mv === 'BM' || mv === 'BS') ? 'buy' : (mv === 'SA' || mv === 'STM') ? 'sell' : '';
  // 2026-08-20: was its own amber ⚠ (.mc-conflict), a different glyph/color
  // than the grid's MACRO column for the exact same macro_conflict signal.
  // Matched to the shared magenta bolt (_conflictBoltHtml) instead, same
  // one _macroConflictMark uses on the grid.
  const conflictMark = row.macro_conflict === true
    ? _conflictBoltHtml('MacroNet disagrees with technical direction (price vs 50-day average)') : '';
  return `<span class="actpop-macro-stack">
    <span class="actpop-lv"><span class="actpop-lbl">Macro</span><span class="actpop-val ${mcls}">${escapeHtml(mv || 'HOLD')}</span>${conflictMark}</span>
    ${_actpopMacroBarsHtml(row)}
  </span>`;
}

// PVV action pill — sits on the RR bar line between the Tradability icon
// and the Macro stack (2026-08-20). Same [Label] value pattern as Src/Tech
// in the header, always shown (dashed/disabled when PVV has no confirmed
// setup today, i.e. NO_ACTION/WATCH) rather than only appearing as a
// driver bullet when it has something to say.
function _actpopPvvActionHtml(row) {
  const d = row.pvv_decision;
  const hasReal = !!d && d !== 'NO_ACTION' && d !== 'WATCH';
  const pvvSide = hasReal ? (_PVV_BUY_SIDE.includes(d) ? 'buy' : _PVV_SELL_SIDE.includes(d) ? 'sell' : null) : null;
  const caution = hasReal && _PVV_CAUTION.includes(d);
  const cls = !hasReal ? 'disabled' : caution ? '' : (pvvSide === 'buy' ? 'buy' : pvvSide === 'sell' ? 'sell' : '');
  const txt = hasReal ? (_PVV_LABEL[d] || d) : '—';
  return `<span class="actpop-lv"><span class="actpop-lbl">PVV</span><span class="actpop-val ${cls}">${escapeHtml(txt)}</span></span>`;
}



// 2026-10-23, user: one specific label for every TRR / LRR case, shared by the Action popup bar and the grid's RR column.
//   Price OVER TRR / IN the TRR zone  | High OVER TRR / IN the TRR zone
//   Price BELOW LRR / IN the LRR zone | Low BELOW LRR / IN the LRR zone
// "IN" = inside the end zone (TRR zone = top 20% of the range, LRR zone = bottom 15% for price, 25% for the day's low), not past the line.
// Same order of checks as before; only the wording is more specific. Returns null when there is nothing to flag.
function _rrPillSpec(o) {
  const lrr = o.lrr != null ? Number(o.lrr) : null, trr = o.trr != null ? Number(o.trr) : null, px = Number(o.price);
  if (lrr == null || trr == null || !(trr > lrr) || !isFinite(px)) return null;
  const rng = trr - lrr, pos = (px - lrr) / rng * 100;
  const tz = o.trrZone != null ? o.trrZone : 0.20, lz = o.lrrZone != null ? o.lrrZone : 0.25;
  const hi = o.high != null ? Number(o.high) : null, lo = o.low != null ? Number(o.low) : null;
  const hiPos = hi != null ? (hi - lrr) / rng * 100 : null, loPos = lo != null ? (lo - lrr) / rng * 100 : null;
  const u = _fmtUsd2, d = v => u(Math.abs(v));
  const nl = (t, lines) => [t].concat(lines.map(l => '• ' + l)).join('\n');
  if (pos > 100) {
    return { side: 'trr', cls: 'rr-at-above', top: 'PRICE OVER', bottom: 'TRR',
      title: nl('Price over TRR', [`Price ${u(px)} is ${d(px - trr)} above TRR ${u(trr)}`, 'It broke out above the top of its risk range']) };
  }
  if (pos >= 100 * (1 - tz)) {
    return { side: 'trr', cls: 'rr-at-trr', top: 'PRICE IN', bottom: 'TRR',
      title: nl('Price in the TRR zone', [`Price ${u(px)} is ${Math.round(pos)}% of the way up its range`, `TRR ${u(trr)} is ${d(trr - px)} away`, `Top zone starts at ${Math.round(100 * (1 - tz))}% of the range`]) };
  }
  if (hiPos != null && hiPos >= 100 * (1 - tz) && pos > 50) {
    const over = hi > trr;
    return { side: 'trr', cls: 'rr-at-trr-high', top: over ? 'HIGH OVER' : 'HIGH IN', bottom: 'TRR', sub: 'high', subVal: hi,
      title: nl(over ? 'High over TRR' : 'High in the TRR zone',
        [`Today's high ${u(hi)} is ${d(hi - trr)} ${over ? 'above' : 'below'} TRR ${u(trr)}${over ? '' : ' (inside the top zone, it did not reach the line)'}`, `Price ${u(px)} is now below it`]) };
  }
  if (pos < 0) {
    const up = !!o.turnUp;
    return { side: 'lrr', cls: up ? 'rr-at-below-up' : 'rr-at-below-dn', top: 'PRICE BELOW', bottom: 'LRR',
      title: nl('Price below LRR', [`Price ${u(px)} is ${d(px - lrr)} below LRR ${u(lrr)}`, up ? 'Turning up, but still under the line' : 'Still falling']) };
  }
  if (pos <= 15) {
    return { side: 'lrr', cls: 'rr-at-lrr', top: 'PRICE IN', bottom: 'LRR',
      title: nl('Price in the LRR zone', [`Price ${u(px)} is ${Math.round(pos)}% of the way up its range`, `LRR ${u(lrr)} is ${d(px - lrr)} below`, 'Bottom zone is the lowest 15% of the range']) };
  }
  if (loPos != null && loPos <= 100 * lz && pos >= 0 && pos <= 50) {
    const below = lo < lrr;
    return { side: 'lrr', cls: 'rr-at-lrr-low', top: below ? 'LOW BELOW' : 'LOW IN', bottom: 'LRR', sub: 'low', subVal: lo,
      title: nl(below ? 'Low below LRR' : 'Low in the LRR zone',
        [`Today's low ${u(lo)} is ${d(lo - lrr)} ${below ? 'below' : 'above'} LRR ${u(lrr)}${below ? '' : ' (inside the bottom zone, it did not reach the line)'}`, `Price ${u(px)} is now above it`]) };
  }
  return null;
}
function _rrPillHtml(sp, topPx, botPx, oneLine) {
  // nowrap: each part stays on ONE line (the narrow grid column used to wrap "PRICE IN" onto two lines -> 3 lines in all)
  return `<span class="rr-at-pill ${sp.cls}" style="text-align:center;white-space:nowrap;${botPx ? 'font-size:' + botPx + 'px;padding:1px 5px;' : ''}" title="${escapeHtml(sp.title)}">`
    + `<span style="display:block;white-space:nowrap;font-size:${topPx}px;line-height:1.15;letter-spacing:${topPx <= 7 ? '0' : '.04em'};">${sp.top}</span>`
    + (oneLine ? '' : `<span style="display:block;line-height:1.15;">${sp.bottom}</span>`) + `</span>`;
}

// 2026-12-04, user: where the risk range comes from (drv_rr.source): RR = Hedgeye, BB = TOS Bollinger band fallback.
function _rrSrcTag(row) {
  const src = row.rr_source;
  if (src !== 'RR' && src !== 'BB') return '';
  const he = src === 'RR';
  return `<span class="rr-src" style="display:inline-block;font-size:6.5px;font-weight:600;line-height:1.2;padding:0 1px;border:1px solid #e2e8f0;border-radius:2px;color:#64748b;vertical-align:middle;" title="${he ? 'Hedgeye risk range' : 'TOS Bollinger band (no Hedgeye range for this symbol)'}">${he ? 'HE' : 'BB'}</span>`;
}

// RR position bar — same _rawRrPos formula as the grid's RR column tick
// (unclamped, so an above-TRR/below-LRR row still shows its real % — the
// grid's own .rr-rb only shows the clamped tick; this popup wants the number).
function _actpopRrBarHtml(row) {
  const rawPos = _rawRrPos(row);
  if (rawPos == null) return '';
  const lrr = row.lrr != null ? Number(row.lrr) : null;
  const trr = row.trr != null ? Number(row.trr) : null;
  const clamped = Math.max(0, Math.min(100, rawPos));
  // 2026-10-22, user: Technical's "At TRR" is high-based (high in the top zone, price above the midpoint); when only
  // the high got there, show an outlined "TRR · high" pill instead of nothing. Same test as derive_cat_atomic_input ES.
  const _trrZ = state.rangeTrrZone != null ? state.rangeTrrZone : 0.20;
  const _hiPos = (row.high_price != null && lrr != null && trr != null && trr > lrr)
    ? (Number(row.high_price) - lrr) / (trr - lrr) * 100 : null;
  const _highInTrrZone = _hiPos != null && _hiPos >= 100 * (1 - _trrZ) && rawPos > 50;
  // LRR mirror: the day's low in the bottom zone, price still at/below the midpoint.
  const _lrrZ = state.rangeLrrZone != null ? state.rangeLrrZone : 0.25;
  const _loPos = (row.low_price != null && lrr != null && trr != null && trr > lrr)
    ? (Number(row.low_price) - lrr) / (trr - lrr) * 100 : null;
  const _lowInLrrZone = _loPos != null && _loPos <= 100 * _lrrZ && rawPos >= 0 && rawPos <= 50;
  // 2026-10-21, user: below LRR is NOT green (it was) -- amber when the stock is turning up, red when it is still falling (same reading as the Tradability score).
  const _turnUp = row.pct_change != null && Number(row.pct_change) >= 0;
  const tagBg = rawPos > 100 ? 'var(--act-sell-strong-bg)' : rawPos < 0 ? (_turnUp ? '#fef3c7' : 'var(--act-sell-strong-bg)') : '#f1f5f9';
  const tagColor = rawPos > 100 ? 'var(--act-sell-strong)' : rawPos < 0 ? (_turnUp ? '#b45309' : 'var(--act-sell-strong)') : '#475569';
  // 2026-10-23, user: the stock's risk range bar is VERTICAL (TRR at the top, LRR at the bottom, fill rising from LRR).
  // Left column = TRR / LRR numbers; right of the bar = the % tag and the price at the tick. Pills stay below.
  // 2026-12-24, user: the range label follows the % tag -- TRR labels below it, LRR labels above it (see _rrPillSpec).
  const sp = _rrPillSpec({ lrr, trr, price: row.last_price, high: row.high_price, low: row.low_price,
    trrZone: state.rangeTrrZone, lrrZone: state.rangeLrrZone, turnUp: _turnUp });
  let pill = '';
  if (sp) {
    const sub = sp.sub ? `<div style="font-size:9px;font-weight:600;line-height:1.2;color:#64748b;margin-top:2px;">${sp.sub} ${_fmtUsd2(sp.subVal)}</div>` : '';
    const at = sp.side === 'trr' ? `top:calc(${100 - clamped}% + 23px)` : `bottom:calc(${clamped}% + 23px)`;
    pill = `<div style="position:absolute;left:30px;${at};white-space:nowrap;text-align:left;">${_rrPillHtml(sp, 8)}${sub}</div>`;
  }
  return `<div class="actpop-rr actpop-rr-v"><div class="actpop-rrv-row">
    <div class="actpop-rrv" style="margin-right:92px;">
      <div class="actpop-rrv-lbls" style="width:66px;"><span>TRR${trr != null ? trr.toFixed(2) : '&mdash;'}</span>${_rrSrcTag(row)}<span>LRR ${lrr != null ? lrr.toFixed(2) : '&mdash;'}</span></div>
      <div class="actpop-rr-track actpop-rrv-track">
        <div class="actpop-rr-fill" style="height:${clamped}%;"></div>
        <div class="actpop-rr-tick" style="bottom:${clamped}%;"></div>
        <div class="actpop-rr-tag" style="bottom:${clamped}%;background:${tagBg};color:${tagColor};">${Math.round(rawPos)}%<span class="actpop-rrv-px">${row.last_price != null ? '$' + Number(row.last_price).toFixed(2) : ''}</span></div>
        ${pill}
      </div>
    </div>`
    + `</div></div>`;
}

// 2026-10-01: "your cost vs the Trade line" context for the Technical
// explanation (informational only -- never changes the signal). User bought
// XLE below its Trade line and asked why Technical still says SELL TO MIN;
// the signal is a trend read, not a P&L read, so this just shows both.
// Technical "why" text carries {r}..{/} (red) / {g}..{/} (green) highlight markers
// (etl/technical_why.py). _whyHtml renders them; _whyPlain strips them for places
// that can't show markup (tooltips, plain-text fallbacks).
function _whyPlain(s) { return String(s == null ? '' : s).replace(/\{(?:r|g|\/)\}/g, ''); }

function _whyHtml(s) {
  return escapeHtml(String(s == null ? '' : s))
    .replace(/\{r\}/g, '<span style="color:#dc2626;font-weight:600;">')
    .replace(/\{g\}/g, '<span style="color:#16a34a;font-weight:600;">')
    .replace(/\{\/\}/g, '</span>');
}

function _techCostNote(row) {
  const q = Number(row.held_qty), c = Number(row.held_cost);
  if (!row.held_today || !(q > 0) || !(c > 0)) return '';
  const avg = c / q;
  const last = Number(row.last_price);
  const trade = Number(row.a_trade_value);
  let s = `You hold ${Math.round(q).toLocaleString()} sh at avg cost ${_fmtUsd2(avg)}`;
  if (last > 0) {
    const pl = (last / avg - 1) * 100;
    s += ` (${pl >= 0 ? '+' : ''}${pl.toFixed(1)}% vs last ${_fmtUsd2(last)})`;
  }
  if (trade > 0) s += `; Trade line ${_fmtUsd2(trade)} is ${trade >= avg ? 'above' : 'below'} your cost`;
  return s + '.';
}

// Tier 1 — "Driven by": one bullet per source_actions entry + Technical,
// winning source first ("drove it"), Technical tagged supports/opposes vs
// the row's own side, each with a real historical hit-rate pill from
// state.sourceScorecard (same v_source_edge_scorecard data / thresholds as
// the Trade Mode hit-rate badge — TASK_123).
// 2026-10-21, user: a tick / cross OUTSIDE the tag box (the box keeps its white text). The tick is coloured like the Final Call's side
// (buy green / sell red), the cross the other colour; "drove it" counts as a tick.
function _dvMarkHtml(tag, ref) {
  if (tag !== 'supports' && tag !== 'opposes' && tag !== 'drove it') return '';
  if (ref !== 'buy' && ref !== 'sell') ref = 'buy';
  const same = ref === 'sell' ? '#b91c1c' : '#15803d', other = ref === 'sell' ? '#15803d' : '#b91c1c';
  const ok = tag !== 'opposes';
  return `<span class="dv-mark" style="color:${ok ? same : other};font-weight:900;font-size:13px;line-height:1;flex-shrink:0;">${ok ? '✓' : '✗'}</span>`;
}

// The Technical checks the "Why this action" card built at derive time (row.why_card, technical step): one line per stage with a
// tick / cross / dash. '' when the row has no card (older rows) so the caller falls back to the one-line Why.
// 2026-10-23, user: highlight the important parts of a source's reason -- signed numbers (+ green / - red) and direction words.
function _hiNote(s) {
  const G = '#15803d', R = '#b91c1c';
  return escapeHtml(String(s == null ? '' : s))
    .replace(/(^|[\s(>])([+-]\d[\d,]*\.?\d*%?)/g, (m, a, n) => `${a}<b style="color:${n[0] === '-' ? R : G}">${n}</b>`)
    .replace(/\b(rising|new on [A-Za-z0-9]+ list|new in [A-Za-z -]+?portfolio|on list|added|raised|upgraded|bullish|long)\b/gi, m => `<b style="color:${G}">${m}</b>`)
    .replace(/\b(falling|dropped from [A-Za-z0-9 -]+? list|dropped|removed|downgraded|bearish|short)\b/gi, m => `<b style="color:${R}">${m}</b>`);
}

// 2026-10-23, user: the Technical read as a chain -- Trend/Trade 10 -> Bands rising -> RR Zone 10 -> Score 10.
// Trend/Trade and RR Zone carry their scores. The Bollinger bands are NOT scored: they only pick which list of setups RR Zone uses
// (rising bands = bull setups, flat / falling = not-bull setups) and a falling band is just a warning (etl/derive.py Pass 2), so the
// step reads "Bands rising / flat / falling". A bearish or neutral Trend/Trade ends the chain (later steps shown as a dash).
// The stage sentences (built at derive time, row.why_card) and the BB score / description are on hover. '' for rows without a card / scores.
// What a Technical score means (the same -10..+10 scale at every step: ref_param_lookup seq values).
function _scoreWord(n) {
  if (n == null || isNaN(n)) return '';
  if (n >= 10) return 'strongest buy';
  if (n === 9) return 'good buy';
  if (n === 8) return 'weaker buy';
  if (n > 0) return 'mild buy';
  if (n === 0) return 'neutral';
  if (n <= -10) return 'sell all';
  if (n === -9) return 'sell to min';
  if (n === -8) return 'sell some';
  return 'mild sell';
}

// TASK_154 / TASK_155: "3 days: 55% (n=1,265)" next to a fired Technical rule; hover = bulleted detail. Display only.
// Counts signals (a stock firing on several days counts several times). '' when no track record is loaded for the rule, or the rule
// does nothing for this stock (a "Do nothing" row shows no win %). dir: +1 buy rule (win = went UP), -1 sell rule (win = went DOWN).
// flag: 'above' | 'below' -- the headline number is the one for the stock's own Above / Below Trade-and-Trend flag when the history has it.
function _stepWinHtml(id, flag, dir) {
  const wr = state.signalWinrate, st = wr && wr.steps && id && wr.steps[id];
  if (!st || !st.all || !dir) return '';
  const lbl = dir < 0 ? 'win % (went down)' : 'win % (went up)';
  const ok = e => e && e.n_signals >= 30 && e.pct_up != null;
  const pc = e => ok(e) ? Math.round(e.pct_up) + '% up / ' + Math.round(e.pct_down) + '% down' : 'too few past signals';
  const a3 = st.all['3'];
  if (!a3) return '';
  const head = (flag && st.splits && st.splits['flag:' + flag]) || a3;
  const w = ok(head) ? Math.round(dir < 0 ? head.pct_down : head.pct_up) : null, thin = head.n_stocks < 30;
  const sp = (k, l) => st.splits && st.splits[k] ? l + ' (3 days): ' + pc(st.splits[k]) + ' (n=' + st.splits[k].n_signals.toLocaleString() + ')' : null;
  const lines = [
    '3 days, all stocks: ' + pc(a3) + ' (n=' + a3.n_signals.toLocaleString() + ')',
    '1 day: ' + pc(st.all['1']), '2 days: ' + pc(st.all['2']), '4 days: ' + pc(st.all['4']),
    '10 days (reference only): ' + pc(st.all['10']), '15 days (reference only): ' + pc(st.all['15']),
    sp('flag:above', 'Above Trade and Trend'), sp('flag:below', 'Below Trade or Trend'),
    sp('out:bull', 'Bullish outlook stocks'), sp('out:bear', 'Bearish outlook stocks'), sp('out:neu', 'Neutral outlook stocks'),
    sp('band:rise', 'Rising bands'), sp('band:flat', 'Flat bands'), sp('band:fall', 'Falling bands'),
    thin ? 'Only ' + head.n_stocks + ' different stocks: thin evidence' : head.n_stocks.toLocaleString() + ' different stocks',
    'History ' + (wr.history_from || '?') + ' to ' + (wr.history_to || '?'),
    'Counts signals, not distinct stocks: a stock that fires on several days counts several times',
  ].filter(Boolean);
  const meaning = 'Win = ' + (dir < 0 ? 'the stock went down' : 'the stock went up') + ' 3 days later, in ' + (w == null ? 'past cases of this rule' : w + '% of ' + head.n_signals.toLocaleString() + ' past cases of this rule');
  const tip = escapeHtml(['Track record of this rule', meaning].map((l, i) => i ? '• ' + l : l).concat(lines.map(l => '• ' + l)).join('\n'));
  const txt = w == null ? 'too few past signals' : 'win ' + w + '%' + (thin ? ' (thin)' : '');
  return `<span class="tw-win" title="${tip}">3 days &middot; ${escapeHtml(txt)}</span>`;
}

// TASK_155: the rule's help text (etl/technical_why.py::RULE_HELP, sent in tech_trail as line.help) as a bulleted list.
function _ruleHelpLines(h) {
  if (!h) return [];
  const out = [h.name, 'When: ' + h.when];
  if (h.above && h.above !== 'n/a') out.push('Above Trade and Trend: ' + h.above);
  if (h.below && h.below !== 'n/a') out.push('Below Trade or below Trend: ' + h.below);
  return out;
}
function _ruleHelpTip(h) {
  const l = _ruleHelpLines(h);
  return l.length ? escapeHtml(l.map((x, i) => i ? '• ' + x : x).join('\n')) : '';
}
function _ruleToggleHelp(el) {
  const box = el && el.closest('.tw-rule') && el.closest('.tw-rule').querySelector('.tw-helpbox');
  if (box) box.hidden = !box.hidden;
}

// TASK_155: one row per Technical rule that was checked (Step 1 lines, Bollinger bands, Step 3 range): small picture, rule id + action for
// the stock's Above / Below flag, the plain-English reason, ⓘ help (hover = bulleted list, click = open it), the 3-day win %.
function _techRulesHtml(row, st) {
  const lines = (st && st.lines) || [];
  const ts = row.tech_score == null ? null : Number(row.tech_score);
  const mapLink = '<a class="tw-maplink" href="/technical-rules-map" target="_blank" rel="noopener" title="Open the whole Technical rules map in a new tab">How these rules work</a>';
  const flagTxt = f => f === 'above' ? 'above Trade and Trend' : f === 'below' ? 'below Trade or Trend' : '';
  const rows = lines.map(l => {
    const t = String(l.text || ''), i = t.indexOf(': ');
    const stage = i > 0 ? t.slice(0, i) : '', body = i > 0 ? t.slice(i + 2) : t;
    const m = l.ok === true ? '<span class="wc-ok">&#10003;</span>' : l.ok === false ? '<span class="wc-no">&#10007;</span>' : '<span class="wc-dash">&ndash;</span>';
    const h = l.help;
    const tip = _ruleHelpTip(h);
    const info = tip ? `<span class="tw-info" role="button" tabindex="0" title="${tip}" onclick="_ruleToggleHelp(this)" onkeydown="if(event.key==='Enter')_ruleToggleHelp(this)">&#9432;</span>` : '';
    const side = l.dir > 0 ? 'buy' : l.dir < 0 ? 'sell' : '';
    const act = l.action ? `<span class="tw-act ${side}" style="${_actWordCss(l.action, true)}">${escapeHtml(l.action)}</span>` : '';
    const fl = l.flag ? `<span class="tw-flag">${escapeHtml(l.flag_text || flagTxt(l.flag))}</span>` : '';
    const win = _stepWinHtml(l.step, l.flag, l.dir);
    const helpBox = h ? `<div class="tw-helpbox" hidden><ul>${_ruleHelpLines(h).map(x => `<li>${escapeHtml(x)}</li>`).join('')}</ul>`
      + (/^(S1-[a-d]|1f|3[afhkptx]|tr)$/.test(l.step) ? `<a href="/technical-rules-map#${encodeURIComponent(l.step)}" target="_blank" rel="noopener">See this rule on the map</a>` : '') + '</div>' : '';
    return `<div class="actpop-tw tw-rule${l.warn ? ' wc-warnline' : ''}">`
      + `<div class="tw-rbody"><div class="tw-rhead">${m} <b>${escapeHtml(stage)}</b> ${act}${fl} ${info}</div>`
      + `<div class="tw-rtext">${_whyHtml(body)}</div>${win ? `<div class="tw-rwin">${win}</div>` : ''}${helpBox}</div></div>`;
  }).join('');
  const lbl = actionDisplay((row.rr_action || '').toUpperCase()).label || '';
  const side = actionDisplay((row.rr_action || '').toUpperCase()).side;
  // The row's own name + action cells already say "Technical / SELL SOME", so the chip is only kept for "no signal".
  const fin = ts != null
    ? ''
    : '<span class="tw-chain-chip final na" title="No Technical signal">no signal</span>';
  return `<div class="actpop-tw tw-chain">${fin}<span class="tw-chain-gap"></span>${mapLink}</div>${rows}`;
}

function _techChainHtml(row) {
  const st = ((row && row.why_card && row.why_card.steps) || []).find(s => s.key === 'technical');
  const lines = (st && st.lines) || [];
  // TASK_155: rows derived with the redesigned rules carry the rule id (line.step) -> one row per rule with picture, help and win %
  if (lines.some(l => l.step)) return _techRulesHtml(row, st);
  if (!lines.length || row.tn_td_score == null) return '';
  const num = v => (v == null || v === '') ? null : Number(v);
  const tt = num(row.tn_td_score), zone = num(row.zone_score), ts = num(row.tech_score), bbRule = num(row.bb_rng_strk_rule);
  const tip = (title, parts) => escapeHtml([title].concat(parts.filter(Boolean).map(p => '• ' + _whyPlain(p))).join('\n'));
  const body = l => String((l && l.text) || '').replace(/^[^:]*: /, '');
  const clsOf = l => l.ok === true ? 'ok' : l.ok === false ? 'no' : (l.warn ? 'warn' : 'na');
  const chip = (cls, label, title) => `<span class="tw-chain-chip ${cls}" title="${title}">${label}</span>`;
  const off = (what, why) => chip('off', '┄', tip(what, [why]));
  const arrow = '<span class="tw-arrow">→</span>';
  let h = '';
  // 1 Trend/Trade
  const l1 = lines[0];
  const ttNeutral = l1.ok === null && !l1.warn;
  h += chip(clsOf(l1), `Trend/Trade ${tt}${l1.ok === true ? ' ✓' : l1.ok === false ? ' ✗' : ttNeutral ? ' · neutral' : ' ⚠'}`,
            tip('Trend & Trade: ' + tt + ' = ' + _scoreWord(tt), [body(l1), row.tn_td_desc]));
  // 2 Bollinger bands (a gate, not a score)
  const l2 = lines[1];
  h += arrow;
  if (!l2) {
    // 2026-10-23, user: still show what the bands say (greyed, dashed) after Trend/Trade ended the chain
    const bw = bbRule == null ? '' : bbRule >= 2 ? 'Bands rising' : bbRule >= 0 ? 'Bands flat' : 'Bands falling';
    h += bw ? chip('off', bw, tip('Bollinger bands', ['Not counted: Trend/Trade ended the chain'])) : off('Bollinger bands', 'Not reached: Trend/Trade ended the chain');
  } else {
    const bbWord = bbRule == null ? 'Bands' : bbRule >= 2 ? 'Bands rising ✓' : bbRule >= 0 ? 'Bands flat · not counted' : 'Bands falling ⚠ warning only';
    const bbCls = bbRule != null && bbRule >= 2 ? 'ok' : bbRule != null && bbRule < 0 ? 'warn' : 'na';
    h += chip(bbCls, bbWord, tip('Bollinger bands', [body(l2), row.bb_desc && 'BB Range Streak ' + (row.bb_score != null ? num(row.bb_score) + ': ' : '') + row.bb_desc,
              'Not added to the score: rising bands use the bull setups, flat or falling bands the not-bull setups']));
  }
  // 3 RR Zone
  const l3 = lines[2];
  h += arrow;
  if (!l3) {
    // 2026-10-23, user: the RR Zone setup is worked out for every stock; after an earlier step ended the chain it is shown greyed, not counted
    h += chip('off', `RR Zone ${zone != null ? zone : '—'}`,
              tip('RR Zone (where price sits in its risk range)' + (zone != null ? ': ' + zone + ' = ' + _scoreWord(zone) : ''),
                  [row.rr_desc, zone == null ? 'No setup in the range right now' : null, 'Not counted: an earlier step ended the chain, so Technical does not use it']));
  } else {
    h += chip(clsOf(l3), `RR Zone ${zone != null ? zone : '—'}`,
              tip('RR Zone (where price sits in its risk range)' + (zone != null ? ': ' + zone + ' = ' + _scoreWord(zone) : ''), [body(l3), row.rr_desc, zone == null && 'No setup in the range right now']));
  }
  // Score
  const side = actionDisplay((row.rr_action || '').toUpperCase()).side;
  const lbl = actionDisplay((row.rr_action || '').toUpperCase()).label || '';
  h += arrow + (ts != null
    ? `<span class="tw-chain-chip final ${side === 'buy' ? 'ok' : side === 'sell' ? 'no' : 'na'}" title="${tip('Technical score: ' + ts + ' = ' + _scoreWord(ts), [lbl && 'Technical: ' + lbl])}">Score ${ts}${side === 'sell' && lbl ? ' (' + escapeHtml(lbl) + ')' : ''}</span>`
    : '<span class="tw-chain-chip final na" title="No Technical signal">no signal</span>');
  const wins = ((st && st.lines) || []).map(l => _stepWinHtml(l.step, l.flag, l.dir)).filter(Boolean);
  return `<div class="actpop-tw tw-chain">${h}</div>` + wins.map(w => `<div class="actpop-tw tw-stage">${w}</div>`).join('');
}

function _techStageLinesHtml(row) {
  const st = ((row && row.why_card && row.why_card.steps) || []).find(s => s.key === 'technical');
  if (!st || !(st.lines || []).length) return '';
  return st.lines.map(l => {
    const m = l.ok === true ? '<span class="wc-ok">&#10003;</span>' : l.ok === false ? '<span class="wc-no">&#10007;</span>' : '<span class="wc-dash">&ndash;</span>';
    const i = String(l.text).indexOf(': ');
    const body = i > 0 ? `<b>${escapeHtml(String(l.text).slice(0, i))}</b>: ${_whyHtml(String(l.text).slice(i + 2))}` : _whyHtml(l.text);
    return `<div class="actpop-tw tw-stage${l.warn ? ' wc-warnline' : ''}">${m} ${body}</div>`;
  }).join('');
}

// 2026-10-23, user (SNOW): when the Final Call is a SELL (SELL TO MIN / SELL SOME) the action word and size come from TECHNICAL
// (etl/derive_actionable.py: STM if Technical says STM, else SS); a source REDUCE only allows the sell. So Technical drove it and the
// source (same side) supports it -- not "the source drove it". SELL ALL (code SA) and source exits stay with the source.
function _techDecidesSell(row, side, techSide) {
  const code = String(row.final_code || '').toUpperCase();
  return side === 'sell' && techSide === 'sell' && (code === 'STM' || code === 'SS');
}

function _actpopDriverBullets(row, side) {
  const sc = state.sourceScorecard || {};
  // reason/dt are escaped separately and joined with a literal HTML entity
  // AFTER escaping -- escaping the already-built "reason &middot; snapshot
  // X" string as one unit would double-escape that entity into &amp;middot;.
  const bulletFor = (label, actUpper, reason, dt, tag, pctSinceDrop, dropConflict, upStreak3d, tw) => {
    const d = actionDisplay(actUpper);
    const cls = d.side === 'buy' ? 'buy' : d.side === 'sell' ? 'sell' : '';
    // 2026-08-20: side-matched to THIS bullet's own action (was hardcoded
    // buy-family, so a sell-side source bullet showed nothing/wrong data).
    const srcSc = (sc[(label || '').toUpperCase()] || {})[d.side];
    let hit = '';
    if (srcSc && srcSc.win_rate_20d != null && srcSc.n >= 5) {
      const wr = Math.round(srcSc.win_rate_20d * 100);
      const hcls = wr < 45 ? 'hit-rate-pill-low' : wr > 55 ? 'hit-rate-pill-high' : 'hit-rate-pill-mid';
      hit = `<span class="actpop-hit hit-rate-pill ${hcls}" title="${escapeHtml(label)} hit rate: ${wr}% (n=${srcSc.n})">${wr}%</span>`;
    }
    const actionLabel = d.label || actUpper || '—'; // literal em dash, not an entity -- see note above
    let noteHtml = _hiNote(reason || '') + (dt ? ` &middot; snapshot ${escapeHtml(dt)}` : '');
    // 2026-10-02: Technical shows two label:value pieces -- Why <situation> /
    // Call <action>: <verdict> -- from rr_why's two lines (etl/technical_why.py).
    if (tw) {
      // 2026-10-23, user: the "Why this action" card's Sources / Technical sections were duplicates of this list, so the card's
      // three Technical checks (Trend & Trade, Bollinger bands, Range position) live here now, replacing the one-line "Why".
      const _stages = _techChainHtml(row) || _techStageLinesHtml(row);
      // 2026-10-29, user: result + cost line go on top (no "Result" label), checks below.
      // Then "Technical: <action>" chip + "How these rules work" link (the chain row) first, result + cost right under it, checks below.
      // Action name is already on the chip above, so drop the bold prefix and the trailing ": <Action>" the backend appends.
      const _verdict = String(tw.verdict || '').replace(/:\s*[A-Za-z ]+$/, m => m.slice(1).trim().toLowerCase() === String(actionLabel).trim().toLowerCase() ? '' : m);
      // The "How these rules work" link shares the result line (right side) instead of taking its own line.
      const _lk = (/<a class="tw-maplink".*?<\/a>/.exec(_stages || '') || [''])[0];
      const _resCost = `<div class="actpop-tw" style="display:flex;justify-content:space-between;gap:8px;"><span style="font-weight:700;">${_whyHtml(_verdict)}</span>${_lk}</div>`
        + (tw.cost ? `<div class="actpop-tw tw-cost">${escapeHtml(tw.cost)}</div>` : '');
      const _body = _stages || `<div class="actpop-tw"><span class="tw-k">Why</span>${_whyHtml(tw.why)}</div>`;
      const _hasChain = _body.startsWith('<div class="actpop-tw tw-chain">');
      const _cut = _hasChain ? _body.indexOf('</div>') + 6 : 0;
      // Chain row is dropped when it holds only the link (now on the result line); kept when it shows the "no signal" pill.
      const _keepChain = _hasChain && _body.slice(0, _cut).includes('tw-chain-chip');
      noteHtml = (_keepChain ? _body.slice(0, _cut) : '') + _resCost + _body.slice(_cut);
    }
    // Premature-drop pill (2026-08-20) -- see _dropPctPillHtml's own header
    // comment; _srcReasonsHtml's grid-column twin of this same treatment.
    noteHtml += _dropPctPillHtml({ action: actUpper, pct_since_drop: pctSinceDrop, drop_conflict: dropConflict, up_streak_3d: upStreak3d });
    return `<div class="actpop-driver ${cls} dv-${_tk(tag)}">
      ${_srcNameHtml(label)}${hit || '<span></span>'}
      <span class="dv-action ${cls}" style="${_actWordCss(actionLabel)}">${escapeHtml(actionLabel)}</span>
      <span class="dv-note">${noteHtml}${label === 'Technical' ? _bbDriftHtml(row) : ''}</span>
      ${tag ? `${_dvMarkHtml(tag, (side === 'buy' || side === 'sell') ? side : winSide)}<span class="dv-tag">${escapeHtml(tag)}</span>` : '<span></span><span></span>'}
    </div>`;
  };

  // 2026-10-23, user: order = Stop, the row that drove it, rows that support it, rows that oppose it, untagged rows, warning-only sources,
  // warning-only and PVV last (warnings at the very bottom). Newest-first (and Technical first) is kept only inside each group, because the sort is stable.
  const _rows = [];
  const _grp = tag => tag === 'drove it' ? 1 : tag === 'supports' ? 2 : tag === 'opposes' ? 3 : 4;
  const _tk = tag => tag === 'drove it' ? 'drove' : tag === 'supports' ? 'supports' : tag === 'opposes' ? 'opposes' : 'none';
  const rows = { push: (h, g) => _rows.push({ g: g == null ? 4 : g, h }) };
  const sources = _sourcesOf(row);
  const winning = (row.winning_source || '').toString();
  const winEntry = sources.find(s => (s.source || s.source_code || '') === winning);
  // 2026-10-01: when the winning source points the opposite way from the
  // Final Call and Technical is what matches it, Technical drove the
  // result -- the source conflicts. (BNO: PS BUY TO MIN, Final SELL SOME.)
  const winSide = winEntry ? actionDisplay((winEntry.action || '').toUpperCase()).side : null;
  const techSideFc = actionDisplay((row.rr_action || '').toUpperCase()).side;
  const techOverrides = !!(winEntry && side && winSide && winSide !== side && techSideFc === side);
  const techDecides = _techDecidesSell(row, side, techSideFc);
  // 2026-10-09: a breached stop turned the buy into HOLD -- the stop drove
  // the result; every source/Technical is tagged supports/opposes vs the stop; Technical is
  // judged against the stop (sell side), not against HOLD.
  const stopGate = _stopGated(row);
  if (stopGate) {
    rows.push(`<div class="actpop-driver sell dv-stop">
      <span class="dv-name">Stop</span><span></span>
      <span class="dv-action sell">Breached</span>
      <span class="dv-note">${escapeHtml(_stopDriverNote(row))}</span>
      ${_dvMarkHtml('drove it', 'sell')}<span class="dv-tag">drove it</span>
    </div>`, 0);
  }
  // 2026-10-21, user: same labels as the "Why this action" card -- drove it / supports / opposes (never "not counted", which only fits the
  // warning-only lines) -- and the data newest first (an RTA today on top). Technical reflects today, so it comes first; then the sources by date.
  const _rel = sd => (sd === 'buy' || sd === 'sell') ? ((side === 'buy' || side === 'sell') ? (sd === side ? 'supports' : 'opposes') : (winSide && sd === winSide ? 'supports' : 'opposes')) : '';
  const rraUpper = (row.rr_action || '').toUpperCase();
  if (rraUpper) {
    const techSide = actionDisplay(rraUpper).side;
    const tag = stopGate ? (techSide === 'sell' ? 'supports' : techSide === 'buy' ? 'opposes' : '')
                : (techOverrides || techDecides) ? 'drove it' : winEntry ? _rel(techSide)
                          : 'drove it'; // no source row at all -- Technical is the only driver
    const desc = _whyPlain((row.rr_why || row.rr_desc || row.tn_td_desc || row.bb_desc || '') + ' ' + _techCostNote(row)).trim();  // 2026-10-01: rr_why = plain-English reason + your-cost note
    // rr_why is "why<newline>verdict" once re-derived; older rows are one sentence.
    const _twLines = String(row.rr_why || '').split('\n');
    const tw = _twLines.length >= 2 ? { why: _twLines[0], verdict: _twLines[1], cost: _techCostNote(row) } : null;
    rows.push(bulletFor('Technical', rraUpper, desc, null, tag, undefined, undefined, undefined, tw), _grp(tag));
  } else {
    // 2026-10-23, user: the Technical row is always shown -- when there is NO signal it says so and shows the chain (which step
    // stopped it, and the greyed RR Zone), placed just after the row that drove the call.
    const _chain = _techChainHtml(row) || _techStageLinesHtml(row);
    const _why = _whyPlain(row.rr_why || row.rr_desc || '').trim();
    rows.push(`<div class="actpop-driver dv-none">
      <span class="dv-name">Technical</span><span></span>
      <span class="dv-action">No signal</span>
      <span class="dv-note">${_chain || escapeHtml(_why || 'No Technical read for this stock')}${_bbDriftHtml(row)}</span>
      <span></span><span></span>
    </div>`, 1.5);
  }
  const srcList = sources.filter(s => !s.warning_only);
  const _isWinSrc = s => (s.source || s.source_code || '') === winning;
  srcList.sort((a, b) => {
    const da = String(a.snapshot_date || '').slice(0, 10), db = String(b.snapshot_date || '').slice(0, 10);
    if (da !== db) return da < db ? 1 : -1;                       // newest first, undated last
    return (_isWinSrc(b) ? 1 : 0) - (_isWinSrc(a) ? 1 : 0);       // winner leads on the same date
  });
  for (const s of srcList) {
    const code = s.source || s.source_code || (_isWinSrc(s) ? winning : '?');
    const sSide = actionDisplay((s.action || '').toUpperCase()).side;
    const tag = _isWinSrc(s)
      ? (stopGate || techOverrides ? 'opposes' : techDecides ? 'supports' : 'drove it')
      : stopGate ? (sSide === 'buy' ? 'opposes' : sSide === 'sell' ? 'supports' : null) : _rel(sSide);
    rows.push(bulletFor(code, s.action, s.reason, fmtMD(s.snapshot_date), tag, s.pct_since_drop, s.drop_conflict, s.up_streak_3d), _grp(tag));
  }
  // 2026-10-23, user: warning-only sources (e.g. SSS weight fell) sit with the other sources instead of in the card; never counted.
  for (const w of sources.filter(s => s.warning_only)) {
    const wd = fmtMD(w.snapshot_date);
    rows.push(`<div class="actpop-driver dv-warn">
      ${_srcNameHtml(w.source || w.source_code || '?')}<span></span>
      <span class="dv-action">Warning</span>
      <span class="dv-note"><div class="actpop-tw wc-warnline">${escapeHtml(String(w.reason || 'weight fell').trim())}${wd ? ' &middot; ' + escapeHtml(wd) : ''}</div></span>
      <span></span><span class="dv-tag">warning only</span>
    </div>`, 7);
  }
  // PVV (2026-08-20, ported into V2): a real PVV decision (anything besides
  // NO_ACTION/WATCH) previously only showed up as an ABSENCE, via
  // _actpopNeutralLine's "no read" line -- not represented anywhere when it
  // actually had something to say. Same agree/conflict framing
  // _pvvAgreementIcon already uses elsewhere in the grid (buy/sell side vs.
  // the row's own side; BUY_WATCH/SELL_WATCH are caution, neither side).
  const pvvD = row.pvv_decision;
  if (pvvD && pvvD !== 'NO_ACTION' && pvvD !== 'WATCH') {
    const pvvSide = _PVV_BUY_SIDE.includes(pvvD) ? 'buy' : (_PVV_SELL_SIDE.includes(pvvD) ? 'sell' : null);
    if (pvvSide) {
      const caution = _PVV_CAUTION.includes(pvvD);
      const cls = caution ? '' : pvvSide;
      const conflicts = (side === 'buy' || side === 'sell') && pvvSide !== side;
      const tag = conflicts ? 'opposes' : (pvvSide === side ? 'supports' : '');
      const info = _PVV_DECISION_INFO[pvvD];
      rows.push(`<div class="actpop-driver ${cls} dv-${_tk(tag)}">
        <span class="dv-name">PVV</span><span></span>
        <span class="dv-action ${cls}">${escapeHtml(_PVV_LABEL[pvvD] || pvvD)}</span>
        <span class="dv-note">${escapeHtml(info ? info.meaning : '')}</span>
        ${tag ? `${_dvMarkHtml(tag, (side === 'buy' || side === 'sell') ? side : winSide)}<span class="dv-tag">${escapeHtml(tag)}</span>` : '<span></span><span></span>'}
      </div>`, 6);
    }
  }
  _rows.sort((a, b) => a.g - b.g);   // stable: keeps Technical-first / newest-first inside each group
  return _rows.length ? `<div class="actpop-drivers">${_rows.map(r => r.h).join('')}</div>` : '';
}

// Fired composite rules, partitioned by whether their proven direction
// (state.scorecard / _ruleSide) agrees with the row's own side -- reuses the
// exact same edge/confidence data and color convention as firesCellHtml's
// grid pills, just grouped into supporting vs opposing instead of one list.
function _actpopRulePillsHtml(row, side) {
  let fires = row.rules_engine_fires;
  if (typeof fires === 'string') { try { fires = JSON.parse(fires); } catch (_) { fires = []; } }
  if (!Array.isArray(fires) || !fires.length) return { support: '', oppose: '', supportCount: 0, opposeCount: 0 };
  const sc = state.scorecard || {};
  const supportPills = [], opposePills = [];
  for (const f of fires) {
    const id = String(f.rule_id || f.id || f);
    const s = sc[id];
    const ruleSide = _ruleSide(id);
    if (ruleSide !== 'buy' && ruleSide !== 'sell') continue;
    const bucket = ruleSide === side ? supportPills : opposePills;
    const cls = ruleSide === 'buy' ? 'buy' : 'sell';
    const conf = (s && s.confidence) || 'unproven';
    const e = (s && s.edge_20d != null) ? Number(s.edge_20d) : null;
    if (conf === 'unproven' || e == null) {
      const n = s && (s.n_fires != null ? s.n_fires : s.fires);
      bucket.push(`<span class="rule-edge-badge act-badge-sm rule-${cls} rule-weak" style="opacity:.55;" `
        + `title="Unproven${n != null ? ' (n=' + n + ')' : ''} — too few fires or CI straddles 0">${escapeHtml(id)}</span>`);
    } else {
      const strong = conf === 'proven' ? 'rule-strong' : 'rule-weak';
      bucket.push(`<span class="rule-edge-badge act-badge-sm rule-${cls} ${strong}" title="${conf}: 20d edge, diagnostic">`
        + `${escapeHtml(id)} ${e >= 0 ? '+' : ''}${e.toFixed(1)}%</span>`);
    }
  }
  return {
    support: supportPills.length ? `<div class="actpop-rule-pills">${supportPills.join('')}</div>` : '',
    oppose: opposePills.length ? `<div class="actpop-rule-pills">${opposePills.join('')}</div>` : '',
    supportCount: supportPills.length,
    opposeCount: opposePills.length,
  };
}

// Tier 2 — Opposing/Supporting: reuses _signalReasons(row, side) (the same
// direction-aware RSI/MACD/RVOL classification the original popup's
// "Signals" checklist row already used) for Signals, filtered to drop its
// "Rule ... fired" text entries since those get their own pills below
// instead, from _actpopRulePillsHtml.
// 2026-08-20: returns {conviction, html} instead of one HTML string --
// conviction (the net tally, no "Conviction:" label) moved up into the
// popup header next to the Final Call, so _buildActionPopHtmlV2 now calls
// this once up front and splices conviction into the header while html
// (the Opposing/Supporting columns, tally line removed) still renders at
// its original later position.
function _actpopTugHtml(row, side) {
  // 2026-10-03: HOLD / no-call rows now get the same Caution / Supporting list the grid's
  // warning pill shows (buy-style wording, rules kept as sentences) instead of nothing.
  const neutral = side !== 'buy' && side !== 'sell';
  const sig = _signalReasons(row, side);
  const isRuleText = neutral ? (() => false) : (s => /^Rule \S+ fired|^Sell rule \S+/.test(s));
  // 2026-11-30: sell notes are listed in the Why card above, so they are not repeated or tallied here.
  const skip = s => isRuleText(s) || /^Note: /.test(s);
  const supportSignals = sig.buy.filter(s => !skip(s));
  let opposeSignals = sig.warn.filter(s => !skip(s));

  // Premature-drop conflict (2026-08-20): a flagged REMOVE entry
  // (drop_conflict -- see _dropPctPillHtml) argues against a SELL call —
  // the source dropped the symbol and price has since rallied, undermining
  // the sell thesis. Sell-side only; on a buy row this wouldn't read as
  // opposition (it'd actually support the buy, out of scope here).
  if (side === 'sell') {
    const dropOpp = _sourcesOf(row)
      .filter(s => s.action === 'REMOVE' && s.drop_conflict === true)
      .map(s => {
        const src = s.source || s.source_code || '?';
        const pct = Number(s.pct_since_drop);
        const sign = pct >= 0 ? '+' : '';
        return `${src} dropped it but up ${sign}${pct.toFixed(1)}% since — may have been premature`;
      });
    opposeSignals = opposeSignals.concat(dropOpp);
  }

  const rulePills = neutral ? { support: '', oppose: '', supportCount: 0, opposeCount: 0 } : _actpopRulePillsHtml(row, side);

  const oppItems = opposeSignals.map(s => `<div class="actpop-tug-item">${escapeHtml(s)}</div>`).join('');
  // 2026-12-26: a thumbs up before each supporting line, matching the grid.
  const _supIc = neutral ? '' : '<span style="margin-right:4px;">👍</span>';
  const supItems = supportSignals.map(s => `<div class="actpop-tug-item">${_supIc}${escapeHtml(s)}</div>`).join('');
  if (!oppItems && !supItems && !rulePills.oppose && !rulePills.support) return { conviction: '', html: '' };

  const oppBody = (oppItems || rulePills.oppose)
    ? `${oppItems}${rulePills.oppose}`
    : `<div class="actpop-tug-item" style="color:#94a3b8;">none</div>`;
  const supBody = (supItems || rulePills.support)
    ? `${supItems}${rulePills.support}`
    : `<div class="actpop-tug-item" style="color:#94a3b8;">none</div>`;

  // Conviction (2026-08-20): a plain, honest tally of everything already
  // listed below -- how many things point which way -- NOT a weighted/
  // calibrated score. Deliberately not pretending to the same precision as
  // _buyTradabilityScore (whose per-factor weights are individually
  // backtested); this just counts what's already visible in Opposing/
  // Supporting so there's a single number to glance at instead of having
  // to read every line. PVV excluded on purpose -- backtested 2026-08-20
  // and found backwards on its one statistically meaningful bucket (AVOID:
  // +3.66% avg 20d forward return, proven confidence, opposite of what
  // "avoid" should mean) -- not trustworthy as a vote in anything yet.
  const supportN = supportSignals.length + rulePills.supportCount;
  const opposeN = opposeSignals.length + rulePills.opposeCount;
  const net = supportN - opposeN;
  const netColor = net > 0 ? 'var(--act-buy-strong)' : net < 0 ? 'var(--act-sell-strong)' : '#94a3b8';
  // No "Conviction:" label here (2026-08-20) -- this now sits in the header
  // next to the Final Call badge, where the label would be redundant; the
  // colored net number + support/oppose carry the meaning on their own.
  // 2026-08-20: stacked 3 lines (Supp / net / Opp) instead of one
  // "+8 (8 support, 0 oppose)" line, per user's exact layout -- easier to
  // scan at a glance than a parenthetical.
  // 2026-08-20: net number moved beside the Supp/Opp pair, not stacked
  // between them -- three items sharing one tight line-height had the
  // bigger (13px) net number clipping into its 8px neighbors. Supp/Opp are
  // their own tight little column instead so they read as one unit.
  const conviction = (supportN + opposeN) > 0
    ? `<span class="actpop-tug-conviction">`
      + `<b style="font-size:13px;color:${netColor};">${net > 0 ? '+' : ''}${net}</b>`
      + `<span class="actpop-tug-conviction-nn">`
      + `<span class="actpop-tug-conviction-n" style="color:var(--act-buy-strong);">${supportN} Supp</span>`
      + `<span class="actpop-tug-conviction-n" style="color:var(--act-sell-strong);">${opposeN} Opp</span>`
      + `</span></span>`
    : '';

  const html = `<div class="actpop-tug">
    <div class="actpop-tug-col oppose"><div class="actpop-tug-h">${neutral ? 'Caution' : 'Opposing'}</div>${oppBody}</div>
    <div class="actpop-tug-col support"><div class="actpop-tug-h">Supporting${neutral ? '' : (side === 'sell' ? ' the sell' : ' the buy')}</div>${supBody}</div>
  </div>`;
  return { conviction, html };
}

// Bottom "no read" line — factors that don't clear a real lean threshold,
// so they stay out of the Opposing/Supporting pills rather than padding them
// with noise (RSI's own overbought/oversold band, IV's Mid/Low bucket which
// the factor scorecard shows near-50/50, PVV/CALC model when unset).
function _actpopNeutralLine(row) {
  const bits = [];
  const mv = row.macro_value;
  if (!mv || mv === 'HOLD') {
    const confPct = row.macro_conf != null ? Math.round(row.macro_conf * 100) + '%' : null;
    bits.push('MACRO' + (confPct ? ` (Hold, ${confPct})` : ''));
  }
  if (row.rsi != null) {
    const rv = Number(row.rsi);
    const hi = state.rsiOverbought != null ? state.rsiOverbought : 70;
    const lo = state.rsiOversold != null ? state.rsiOversold : 30;
    if (rv > lo && rv < hi) bits.push('RSI ' + Math.round(rv));
  }
  if (row.iv_percentile != null) {
    const bucket = _ivBucket(row.iv_percentile);
    if (bucket === 'Mid (30-70)' || bucket === 'Low (<=30)') bits.push('IV ' + Math.round(row.iv_percentile) + 'pt');
  }
  // 2026-10-21: the Tradability box's IV-vs-own-average and volume reads, now shown here when they are not a caution.
  if (row.iv_ratio != null && Number(row.iv_ratio) <= 1.15) bits.push('IV ' + Number(row.iv_ratio).toFixed(2) + 'x own avg');
  if (row.rvol != null) {
    const _rv = Number(row.rvol), _hiRv = state.vlmRvolAvoidThreshold != null ? state.vlmRvolAvoidThreshold : 1.5;
    if (!(_rv >= _hiRv && Number(row.pct_change) > 0)) bits.push('Volume ' + _rv.toFixed(1) + 'x avg');
  }
  const pvvD = row.pvv_decision;
  if (!pvvD || pvvD === 'NO_ACTION' || pvvD === 'WATCH') bits.push('PVV');
  if (row.final_side_cal == null) bits.push('CALC model');
  if (!bits.length) return '';
  return `<div class="actpop-neutral">no read: ${bits.join(' &middot; ')} &mdash; none extreme enough to lean either way</div>`;
}


// Trade/Trend line boxes (2026-08-29) -- middle of .actpop-head, between
// the symbol block and the RR bar widget. Descriptive (today's Trade/Trend
// line prices, same fields the stop-breach banner reads) plus, as a
// separate small badge next to each box, that line's own stop-proximity SD
// (_lineProximitySd/_tdtnSdBadge -- shown whenever it applies, 3-tier
// colored red/amber/green). Whichever line is currently higher sits on top; order is
// decided here in JS (column order), not CSS, since it's data-dependent
// per row.
function _actpopTdTnHtml(row) {
  const td = row.trade_line_value != null ? Number(row.trade_line_value) : null;
  const tn = row.trend_line_value != null ? Number(row.trend_line_value) : null;
  if (td == null && tn == null) return '';
  // 2026-08-29: green/red per box -- last price above that line reads
  // bullish, below reads bearish (same convention as the BMN trade-line
  // check and the stop-breach banner elsewhere in this file).
  const lp = row.last_price != null ? Number(row.last_price) : null;
  const lineCls = v => (lp == null || v == null) ? '' : lp >= v ? ' buy' : ' sell';
  // 2026-10-21, user: an arrow BEFORE each box, outside it -- ↗ when price is above that line, ↘ when below (same reading as the grid's Td/Tn arrows).
  const lineArrow = v => (lp == null || v == null) ? '' : `<span class="actpop-tdtn-arrow${lp >= v ? ' buy' : ' sell'}">${lp >= v ? '↗' : '↘'}</span>`;
  const tdRow = td != null
    ? `<span class="actpop-tdtn-row">${lineArrow(td)}<span class="actpop-tdtn-box${lineCls(td)}">Td ${td.toFixed(1)}</span>`
      + `${_tdtnSdBadge(_lineProximitySd(row, td))}</span>`
    : '';
  const tnRow = tn != null
    ? `<span class="actpop-tdtn-row">${lineArrow(tn)}<span class="actpop-tdtn-box${lineCls(tn)}">Tn ${tn.toFixed(1)}</span>`
      + `${_tdtnSdBadge(_lineProximitySd(row, tn))}</span>`
    : '';
  const top = (tn != null && (td == null || tn > td)) ? tnRow : tdRow;
  const bottom = top === tdRow ? tnRow : tdRow;
  return `<div class="actpop-tdtn">${top}${bottom}</div>`;
}

// 2026-10-02: vertical Trade/Trend/price bar for the popover header. Fixed
// size; three parts (above both lines / between / below both) sized by price
// distance inside it. LRR/TRR lines are drawn only when the Technical reason
// text refers to them. Colors are literal (popover is light-only, like the
// rest of .actpop).
function _actpopLevelBarHtml(row) {
  const num = v => (v == null || v === '') ? null : Number(v);
  const price = num(row.last_price), trade = num(row.trade_line_value), trend = num(row.trend_line_value);
  if (price == null || trade == null || trend == null || !isFinite(price + trade + trend)) return '';
  const why = String(row.rr_why || '');
  const lrr = /LRR/.test(why) ? num(row.lrr) : null;
  const trr = /TRR/.test(why) ? num(row.trr) : null;
  const H = 110, PT = 24, W = 166, bx = 58, bw = 3;
  const hi = Math.max(trade, trend), lo = Math.min(trade, trend);
  const vals = [price, trade, trend].concat(lrr != null ? [lrr] : [], trr != null ? [trr] : []);
  const mn = Math.min(...vals), mx = Math.max(...vals);
  const span = (mx - mn) || 1, pad = span * 0.08;
  const top = mx + pad, bot = mn - pad;
  const y = p => PT + (top - p) / (top - bot) * H;
  const yHi = y(hi), yLo = y(lo), yP = y(price);
  const usd = v => '$' + v.toFixed(2);
  const lines = [
    { n: 'Td', p: trade, c: '#1d6fd6', own: 1 }, { n: 'Tn', p: trend, c: '#b4640a', own: 1 },
    ...(trr != null ? [{ n: 'TRR', p: trr, c: '#7a4fc2', dash: 1 }] : []),
    ...(lrr != null ? [{ n: 'LRR', p: lrr, c: '#7a4fc2', dash: 1 }] : []),
  ].map(l => ({ ...l, y: y(l.p) })).sort((a, b) => a.y - b.y);
  lines.forEach((l, i) => { l.ty = i ? Math.max(l.y, lines[i - 1].ty + (l.own ? 34 : 16)) : l.y; });
  let g = `<svg viewBox="0 0 ${W} ${H + PT + 12}" width="${W}" height="${H + PT + 12}" role="img" aria-label="Price vs Trade and Trend lines">`;
  g += `<rect x="${bx}" y="${PT}" width="${bw}" height="${yHi - PT}" fill="#dff1e4"/>`;
  g += `<rect x="${bx}" y="${yHi}" width="${bw}" height="${Math.max(yLo - yHi, 0)}" fill="#eceef2"/>`;
  g += `<rect x="${bx}" y="${yLo}" width="${bw}" height="${PT + H - yLo}" fill="#f8e0e0"/>`;
  g += `<rect x="${bx}" y="${PT}" width="${bw}" height="${H}" fill="none" stroke="#cbd5e1"/>`;
  for (const l of lines) {
    g += `<line x1="${bx - 3}" x2="${bx + bw + 3}" y1="${l.y}" y2="${l.y}" stroke="${l.c}" stroke-width="${l.dash ? 1.3 : 2.2}"${l.dash ? ' stroke-dasharray="4 3"' : ''}/>`;
    g += `<line x1="${bx + bw + 3}" x2="${bx + bw + 8}" y1="${l.y}" y2="${l.ty}" stroke="${l.c}" stroke-width="1"/>`;
    // 2026-12-24, user: Trade / Trend read "$444.91 2.7σ ↗ Td" with the colours of the Td / Tn boxes this replaced:
    // green above the line, red below; boxes around the distance and around Td / Tn.
    const x = bx + bw + 10, ty = l.ty + 3.5;
    if (!l.own) {
      g += `<text x="${x}" y="${ty}" font-size="9.5" font-weight="700" fill="${l.c}">${l.n} ${usd(l.p)}</text>`;
      continue;
    }
    const above = price >= l.p, sd = _lineProximitySd(row, l.p);
    const ink = above ? 'var(--act-buy-strong)' : 'var(--act-sell-strong)';
    const fill = above ? 'var(--act-buy-bg)' : 'var(--act-sell-strong-bg)';
    const pw = usd(l.p).length * 5.6;
    g += `<text x="${x}" y="${ty}" textLength="${pw}" font-size="9.5" font-weight="700" style="fill:${ink};">${usd(l.p)}</text>`;
    if (sd != null) {                                   // distance box sits on top of the price (2026-12-24, user)
      const sdCol = sd < 0.5 ? '#b91c1c' : sd < 1.5 ? '#d97706' : 'var(--act-buy-strong)';
      const sx = x + pw / 2 - 14;
      g += `<rect x="${sx}" y="${l.ty - 24}" width="28" height="13" rx="3" style="fill:none;stroke:${sdCol};"/>`
        + `<text x="${sx + 14}" y="${l.ty - 14.5}" text-anchor="middle" font-size="8" font-weight="700" style="fill:${sdCol};">${sd.toFixed(1)}&sigma;</text>`;
    }
    const nx = x + pw + 3;
    g += `<text x="${nx}" y="${ty + 1}" font-size="13" font-weight="900" style="fill:${above ? '#15803d' : '#b91c1c'};">${above ? '↗' : '↘'}</text>`
      + `<rect x="${nx + 13}" y="${l.ty - 7}" width="20" height="14" rx="4" style="fill:${fill};"/>`
      + `<text x="${nx + 23}" y="${ty}" text-anchor="middle" font-size="9.5" font-weight="700" style="fill:${ink};">${l.n}</text>`;
  }
  g += `<polygon points="${bx - 2},${yP} ${bx - 9},${yP - 4.5} ${bx - 9},${yP + 4.5}" fill="#0f172a"/>`;
  g += `<text x="${bx - 12}" y="${yP + 4}" font-size="11" font-weight="800" text-anchor="end" fill="#0f172a">${usd(price)}</text>`;
  g += `</svg>`;
  return `<div class="actpop-lvlbar">${g}</div>`;
}

// Two-decimal dollars for the popover header (the file's fmtUsd rounds to whole dollars).
function _fmtUsd2(v) {
  const n = Number(v);
  if (v == null || v === '' || !isFinite(n)) return '';
  return (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Wraps a header control group so it centers on the price/shares/earnings lines (see .actpop-ctrl-c).
function _ctrlC(html, extra) { return html ? `<div class="actpop-ctrl-c${extra ? ' ' + extra : ''}">${html}</div>` : ''; }

// 2026-10-20, user-directed: "Why this action" card -- a plain-English decision trail (Sources, Technical, Position, Rules), one
// sentence for the result and, when there is no signal, what would change it. Built at derive time (etl/why_card.py ->
// drv_actionable.why_card), so the popup, the Gate hover and the grid read the same text. Rows derived before it existed have no card.
// "Stop breached" line (skipped when the stop gated the buy -- the Stop driver row already says it). 2026-08-20: shows the actual line price
// (trade_line_value / trend_line_value, the same fields the Td/Tn header boxes show).
function _actpopStopBannerHtml(row) {
  return '';   // 2026-10-26, user: the "Stop breached" banner is not needed (Technical already reads the Trade/Trend lines)
  if (!(row.stop_breached && !_stopGated(row))) return '';
  const lineVal = row.stop_signal === 'TN SA' ? row.trend_line_value : row.trade_line_value;
  const lineLabel = row.stop_signal === 'TN SA' ? 'Trend' : 'Trade';
  const priceTxt = lineVal != null ? ` (${lineLabel} line ${fmtUsd(Number(lineVal))})` : '';
  return `<div class="actpop-stop-banner">&#9888; Stop breached &mdash; ${escapeHtml(row.stop_signal || 'trade line broke down')}${priceTxt}</div>`;
}

// Centres the banner under the price block AND the Td/Tn boxes together: it spans from the left edge of the price/position group to the
// right edge of the Td/Tn column, text centred. Called right after the popup is shown (it needs real positions).
function _actpopAlignStopBanner() {
  const b = document.querySelector('#sourcePop .actpop-stop-banner');
  if (!b) return;
  const px = document.querySelector('#sourcePop .actpop-px-group');
  const tt = document.querySelector('#sourcePop .actpop-tdtn');
  const par = b.parentElement.getBoundingClientRect();
  if (!px || !par.width) return;
  const l = px.getBoundingClientRect().left, r = (tt || px).getBoundingClientRect().right;
  if (!(r > l)) return;
  // 2026-10-21, user: back to the first position -- centred across the price block AND the Td/Tn boxes together.
  b.style.marginLeft = Math.max(0, l - par.left) + 'px';
  b.style.width = (r - l) + 'px';
  // 2026-10-21, user: move it up -- sit just under whichever is lower, the price/position group or the Td/Tn boxes (not below the whole header,
  // which is as tall as the RR bar column).
  const lowest = Math.max(px.getBoundingClientRect().bottom, (tt || px).getBoundingClientRect().bottom);
  const cur = parseFloat(getComputedStyle(b).marginTop) || 0;
  b.style.marginTop = Math.max(-60, Math.min(cur, cur + (lowest + 2 - b.getBoundingClientRect().top))) + 'px';
}

// 2026-10-21, user: one line above the "Why" card with the same IV / MACD / MACDH / RSI reads the grid columns show (same colours, same IV
// glyph and percentile/HV/IV numbers, same MACD caret); RSI is drawn as a 0-100 range bar (oversold zone green, overbought zone red).
function _actpopIndicatorsLineHtml(row) {
  const cells = [];
  const ivpVal = row.iv_percentile != null ? Math.round(Number(row.iv_percentile)) : null;
  const hvVal = row.hv != null ? Number(row.hv) * 100 : null;
  const ivVal = row.imp_volatility != null ? Number(row.imp_volatility) * 100 : null;
  if (ivpVal != null || hvVal != null || ivVal != null) {
    // 2026-10-21, user: the dashboard's IV-vs-RV premium = implied vol / historical vol - 1 (today's figures here; the dashboard panel smooths it
    // over 5 days). Positive = options priced richer than the actual movement; a historical vol of 10% or less is rounding noise (marked *).
    let ivPrem = '';
    // Matches the grid: its IV glyph colours off iv_to_hv_discount = (1 - IV/HV) * 100 from TOS's own unrounded ratio, so the premium is just
    // that value flipped. (IV/HV from the two rounded fields differed by a point or two, e.g. CRWD 14% vs 12%.) Falls back to the fields.
    if (row.iv_to_hv_discount != null || (ivVal != null && hvVal != null && hvVal > 0)) {
      const pr = row.iv_to_hv_discount != null ? -Number(row.iv_to_hv_discount) : (ivVal / hvVal - 1) * 100;
      ivPrem = `<span class="actpop-iv-prem" style="color:${pr >= 30 ? '#b91c1c' : pr >= 10 ? '#b45309' : pr <= -10 ? '#15803d' : '#64748b'};font-weight:700;margin-left:4px;" `
        + `title="IV / RV - 1 (same value as the grid's IV bars): implied vol ${ivVal != null ? ivVal.toFixed(1) : '—'} vs historical vol ${hvVal != null ? hvVal.toFixed(1) : '—'}. ${pr >= 10 ? 'Options are priced richer than the actual movement.' : pr <= -10 ? 'Options are priced cheaper than the actual movement.' : 'Options are priced about in line with the actual movement.'} Fair = within 10% either way; rich / cheap = 10% or more; very = 30% or more.${hvVal != null && hvVal <= 10 ? ' (historical vol is 10 or less: rounding noise)' : ''}">`
        + `${pr >= 0 ? '+' : ''}${pr.toFixed(0)}%${hvVal != null && hvVal <= 10 ? '*' : ''} ${pr >= 30 ? 'very rich' : pr >= 10 ? 'rich' : pr <= -30 ? 'very cheap' : pr <= -10 ? 'cheap' : 'fair'}</span>`;
    }
    // 2026-10-21, user: the grid's IV-column edge tag (this IV-percentile bucket's historical 20-day edge vs baseline, pp), same function and hover.
    let ivEdge = '';
    try { if (ivpVal != null && typeof _factorEdgeTag === 'function' && typeof _ivBucket === 'function') ivEdge = _factorEdgeTag('IV percentile', _ivBucket(ivpVal), true); } catch (_) {}
    if (ivEdge) ivEdge = '<span style="margin-left:4px;">' + ivEdge + '</span>';
    const glyph = window.ivGlyph ? window.ivGlyph(ivpVal, ivVal, hvVal, row.iv_to_hv_discount) : '';
    const ivpCol = window._ivpBarColor ? window._ivpBarColor(ivpVal) : '#7c3aed';
    const f = v => v != null ? Math.round(v) : '—';
    cells.push(`<span class="actpop-ind-c" title="IV percentile / historical vol / implied vol">`
      + `<span class="actpop-ind-k">IV</span>${glyph}`
      + `<span style="font-variant-numeric:tabular-nums;"><b style="color:${ivpCol};">${f(ivpVal)}</b><span style="color:#cbd5e1;">/</span>`
      + `<span style="color:#374151;">${f(hvVal)}</span><span style="color:#cbd5e1;">/</span><span style="color:#000;">${f(ivVal)}</span></span>`
      + ivPrem + ivEdge
      + (typeof _volSpikeChipHtml === 'function' ? '<span style="margin-left:4px;">' + _volSpikeChipHtml(row) + '</span>' : '') + `</span>`);
  }
  const mk = (label, v) => v == null ? '' : `<span class="actpop-ind-c"><span class="actpop-ind-k">${label}</span>`
    + `<b style="color:${_macdColor(v)};">${Number(v).toFixed(2)}</b>${_macdCaret(row.a_macdh_d_brr)}</span>`;
  if (row.a_macd_brr != null) cells.push(mk('MACD', row.a_macd_brr));
  if (row.a_macdh_d_brr != null) cells.push(mk('MACDH', row.a_macdh_d_brr));
  if (row.rsi != null) {
    const rv = Math.max(0, Math.min(100, Number(row.rsi)));
    const lo = state.rsiOversold != null ? state.rsiOversold : 30, hi = state.rsiOverbought != null ? state.rsiOverbought : 70;
    cells.push(`<span class="actpop-ind-c" title="RSI ${Number(row.rsi).toFixed(1)} (oversold at or below ${lo}, overbought at or above ${hi})">`
      + `<span class="actpop-ind-k">RSI</span><b style="color:${_rsiColor(row.rsi)};min-width:30px;">${Number(row.rsi).toFixed(1)}</b>`
      + `<span class="actpop-rsi-bar" style="background:linear-gradient(to right,#bbf7d0 0,#bbf7d0 ${lo}%,#e5e7eb ${lo}%,#e5e7eb ${hi}%,#fecaca ${hi}%,#fecaca 100%);">`
      + `<span class="actpop-rsi-tick" style="left:${rv}%;"></span></span>`
      + (typeof _factorEdgeTag === 'function' && typeof _rsiBucket === 'function' ? '<span style="margin-left:4px;">' + _factorEdgeTag('RSI', _rsiBucket(row.rsi), true) + '</span>' : '')
      + `</span>`);
  }
  // 2026-10-21, user: the grid's VLM column on this line -- the relative-volume dot plus the VROC (14-day volume rate of change) %.
  try {
    const dot = typeof rvolDot === 'function' ? rvolDot(row.rvol, row.rvol_prior) : '';
    const vroc = typeof _vrocHtml === 'function' ? _vrocHtml(row) : '';
    if (dot || vroc) {
      cells.push(`<span class="actpop-ind-c" data-volpop data-sym="${escapeHtml(row.tos_symbol || '')}" style="cursor:default;">`
        + `<span class="actpop-ind-k">VLM</span>${dot}<span class="actpop-ind-vroc">${vroc}</span></span>`);
    }
  } catch (_) { /* volume is optional */ }
  // 2026-10-21, user: Live (the grid's LIVE column badge) and PVV (moved here from the icon row) on the same line.
  try {
    if (typeof _liveCellHtml === 'function' && state.live && state.live.data) {
      cells.push(`<span class="actpop-ind-c"><span class="actpop-ind-k">Live</span>${_liveCellHtml(row)}</span>`);
    }
  } catch (_) { /* live data is optional */ }
  return cells.length ? `<div class="actpop-ind">${cells.join('')}</div>` : '';
}

// 2026-12-25, user (rule review): "Strong and still moving up". Technical never buys in the upper part of the range, so this says
// when a stock up there is still going: above both lines, over 60% of the range, bands going up (the Technical rules' own "rising",
// bb_rng_strk_rule >= 2), up on the day, not overbought, no Technical signal and not a sell call. Also used by done_glance.js.
// Information only: never changes the call.
const _STRONG_UP_TEXT = 'Strong and still moving up';
function _strongStillUp(row) {
  const n = v => (v == null || v === '' ? NaN : Number(v));
  const px = n(row.last_price), lrr = n(row.lrr), trr = n(row.trr), rsi = n(row.rsi);
  const hot = typeof state !== 'undefined' && state.rsiOverbought != null ? state.rsiOverbought : 70;
  return row.tech_score == null && !['SA', 'SS', 'STM', 'SO'].includes(String(row.final_code || '').toUpperCase())
    && px > n(row.a_trade_value) && px > n(row.a_trend_value)       // a missing value is NaN: every test on it is false
    && trr > lrr && (px - lrr) / (trr - lrr) > 0.6
    && n(row.bb_rng_strk_rule) >= 2 && n(row.pct_change) > 0 && rsi < hot;
}
function _actpopStrongUpHtml(row) {
  if (!_strongStillUp(row)) return '';
  return `<div style="margin:4px 0;font-size:12px;color:#1d9e75;" title="For information only: never changes the call">`
    + `&#9650; <b style="font-weight:600;">${_STRONG_UP_TEXT}:</b> above both lines, upper part of the range, bands going up.</div>`;
}

// 2026-12-25, user (rule review, replaces old rules 783 / 897): the last unusual-volume day was a sharp price drop, the stronger
// version only (-3). A warning on anything that is not a sell; never changes the call. Also used by done_glance.js.
const _HEAVY_SELL_TEXT = 'Heavy-selling day';
function _heavySelling(row) {
  return row.vs_spike_outlook != null && Number(row.vs_spike_outlook) <= -3
    && !['SA', 'SS', 'STM', 'SO'].includes(String(row.final_code || '').toUpperCase());
}
function _actpopHeavySellHtml(row) {
  if (!_heavySelling(row)) return '';
  return `<div style="margin:4px 0;font-size:12px;color:#b45309;" title="For information only: never changes the call">`
    + `&#9888; <b style="font-weight:600;">${_HEAVY_SELL_TEXT}:</b> the last unusually heavy volume day was a sharp price drop.</div>`;
}

// 2026-12-25, user (rule review, old rule 782): a plain note when the price is at the 3-month high or low (within 2%, or beyond).
// '' when neither, or both (a range under 4% says nothing). Information only. Also used by done_glance.js.
const _NEAR_3M = 0.02;
function _threeMonthNote(row) {
  const n = v => (v == null || v === '' ? NaN : Number(v));
  const px = n(row.last_price), hi = n(row.a_3mn_high), lo = n(row.a_3mn_low);
  if (px < lo * 0.8 || px > hi * 1.2) return '';   // far outside: stored on another scale (e.g. /6J), say nothing
  const atHigh = hi > 0 && px >= hi * (1 - _NEAR_3M), atLow = lo > 0 && px > 0 && px <= lo * (1 + _NEAR_3M);
  return atHigh === atLow ? '' : atHigh ? 'At 3-month high' : 'At 3-month low';
}
function _actpopThreeMonthHtml(row) {
  const text = _threeMonthNote(row);
  if (!text) return '';
  return `<div style="margin:4px 0;font-size:12px;color:#64748b;" title="Within 2% of it, or beyond. For information only: never changes the call">`
    + `${text}</div>`;
}

// 2026-12-24, user: the Signs line -- the range making higher lows / lower highs and Trade / Trend line crosses, with one word for
// them. A sign against the stock's outlook is boxed as a warning. The server sends nothing for a neutral or missing outlook
// (etl/range_signs.py). Display only.
function _actpopSignsHtml(row) {
  const s = row.signs;
  if (!s || !s.low) return '';      // no line, rather than a broken popup, while the server still runs an older version
  const col = { up: '#1d9e75', down: '#e5484d' }, grey = '#94a3b8', amber = '#b45309';
  const against = s.side === 'bull' ? 'down' : 'up';
  const sign = (dir, text) => {
    const warn = dir === against;
    return `<span style="white-space:nowrap;color:${dir ? col[dir] : grey};`
      + `${warn ? 'border:1px solid #e2e8f0;border-radius:8px;padding:1px 8px;' : ''}">`
      + `${warn ? '&#9888; ' : ''}${dir ? (dir === 'up' ? '&#9650; ' : '&#9660; ') : ''}${text}</span>`;
  };
  const run = (dir, what, x) => x.days
    ? sign(dir, `${what} ${x.days}${x.capped ? '+' : ''} day${x.days === 1 ? '' : 's'}`) : sign(null, `${what}: none`);
  const line = (name, x) => {
    if (!x.cross) return sign(null, x.now ? `${name}: ${x.now}, no new cross` : `${name}: &mdash;`);
    const when = x.ago === 0 ? 'today' : x.ago === 1 ? '1 day ago' : `${x.ago} days ago`;
    return sign(x.cross, `${x.cross === 'up' ? 'Above' : 'Below'} ${name} ${when}`);
  };
  const word = s.verdict
    ? ` <b style="font-weight:600;color:${s.verdict === 'Bullish' ? col.up : s.verdict === 'Bearish' ? col.down : amber};">${s.verdict}</b>` : '';
  const warning = s.warning ? ` <b style="font-weight:600;color:${amber};">&#9888; Warning</b>` : '';
  const tip = ['Higher low: the bottom of the risk range climbing for this many days, today above all of them',
    'Lower high: the top of the risk range falling for this many days, today below all of them',
    'One small dip or flat day does not restart the count',
    'Above / Below: price crossed that line in the last 5 trading days',
    `Warning (&#9888; in a box): goes against the ${s.side === 'bull' ? 'bullish' : 'bearish'} outlook`, 'Grey: nothing new',
    'For information only: never changes the call'].map(t => '&bull; ' + t).join('&#10;');
  const src = s.source ? `<span style="color:${grey};" title="Risk range from ${s.source === 'HE' ? 'Hedgeye' : 'ThinkOrSwim'}">${s.source}</span>` : '';
  return `<div class="actpop-signs" style="display:flex;flex-wrap:wrap;align-items:baseline;gap:3px 14px;font-size:12px;margin:4px 0 6px;">`
    + `<span style="cursor:help;color:#374151;" title="${tip}">Signs:${word}${warning}</span>`
    + run('up', 'Higher low', s.low) + run('down', 'Lower high', s.high) + line('Trade', s.trade) + line('Trend', s.trend) + src + `</div>`;
}

// 2026-10-23, user: the card's headline is one summary line -- a tag per source (supporting / opposing / warning), Technical, then the
// Final Call:  Sources [CALL ▲★] [PS ▲] [RR ▼] [SSS ⚠]  +  Technical [BUY TO MIN]  →  [BUY MORE].  The relations (drove it / supports /
// opposes) mirror _actpopDriverBullets so the tags and the rows below always agree. The one-sentence reason is shown only when the
// parts do not line up (a mixed or missing lean, a different side, a stop) -- when they agree the tags are enough.
function _actpopSummaryLineHtml(row, c) {
  const side = finalCall(row).side;
  const sources = _sourcesOf(row);
  const winning = (row.winning_source || '').toString();
  const isWin = s => (s.source || s.source_code || '') === winning;
  const winEntry = sources.find(isWin);
  const winSide = winEntry ? actionDisplay((winEntry.action || '').toUpperCase()).side : null;
  const rraUpper = (row.rr_action || '').toUpperCase();
  const techSide = rraUpper ? actionDisplay(rraUpper).side : null;
  const techOverrides = !!(winEntry && side && winSide && winSide !== side && techSide === side);
  const techDecides = _techDecidesSell(row, side, techSide);
  const stopGate = _stopGated(row);
  const rel = sd => (sd === 'buy' || sd === 'sell') ? ((side === 'buy' || side === 'sell') ? (sd === side ? 'supports' : 'opposes') : (winSide && sd === winSide ? 'supports' : 'opposes')) : '';
  const arrow = sd => sd === 'buy' ? '▲' : sd === 'sell' ? '▼' : '';
  // 2026-10-23, user: a tag's colour is the source's own type (BUY green / SELL red), also when it opposes the call; an opposing tag gets a ✗.
  const cls = sd => sd === 'buy' ? 'ok' : sd === 'sell' ? 'no' : 'na';
  const opp = tag => tag === 'opposes' ? ' ✗' : '';
  const tip = (title, lines) => escapeHtml([title].concat((lines || []).filter(Boolean).map(l => '• ' + l)).join('\n'));
  const items = [];
  if (stopGate) items.push({ g: 0, h: `<span class="wc-chip no" title="${tip('Stop breached', [_stopDriverNote(row)])}">Stop ▼</span>` });
  const srcs = sources.filter(s => !s.warning_only);
  srcs.sort((a, b) => {
    const da = String(a.snapshot_date || '').slice(0, 10), db = String(b.snapshot_date || '').slice(0, 10);
    if (da !== db) return da < db ? 1 : -1;
    return (isWin(b) ? 1 : 0) - (isWin(a) ? 1 : 0);
  });
  let nFor = 0, nAgainst = 0, nWarn = 0;
  for (const s of srcs) {
    const code = s.source || s.source_code || (isWin(s) ? winning : '?');
    const sSide = actionDisplay((s.action || '').toUpperCase()).side;
    const tag = isWin(s) ? (stopGate || techOverrides ? 'opposes' : techDecides ? 'supports' : 'drove it')
      : stopGate ? (sSide === 'buy' ? 'opposes' : sSide === 'sell' ? 'supports' : null) : rel(sSide);
    if (tag === 'drove it' || tag === 'supports') nFor++; else if (tag === 'opposes') nAgainst++;
    const d = fmtMD(s.snapshot_date);
    const g = tag === 'drove it' ? 1 : tag === 'supports' ? 2 : tag === 'opposes' ? 3 : 4;
    const lbl = actionDisplay((s.action || '').toUpperCase()).label || s.action || '';
    items.push({ g, h: `<span class="wc-chip ${cls(sSide)}${tag === 'drove it' ? ' drove' : ''}" title="${tip(code + ' ' + lbl + (tag ? ' (' + tag + ')' : ''), [d && 'Snapshot ' + d, s.reason])}">${escapeHtml(code)} ${arrow(sSide)}${tag === 'drove it' ? ' ★' : ''}${opp(tag)}</span>` });
  }
  for (const w of sources.filter(s => s.warning_only)) {
    nWarn++;
    const wd = fmtMD(w.snapshot_date);
    items.push({ g: 7, h: `<span class="wc-chip warn" title="${tip((w.source || w.source_code || '?') + ' warning only (not counted)', [wd && 'Snapshot ' + wd, w.reason])}">${escapeHtml(w.source || w.source_code || '?')} ⚠</span>` });
  }
  const pvvD = row.pvv_decision;
  if (pvvD && pvvD !== 'NO_ACTION' && pvvD !== 'WATCH') {
    const ps = _PVV_BUY_SIDE.includes(pvvD) ? 'buy' : (_PVV_SELL_SIDE.includes(pvvD) ? 'sell' : null);
    if (ps) {
      const tag = (side === 'buy' || side === 'sell') ? (ps === side ? 'supports' : 'opposes') : '';
      const info = _PVV_DECISION_INFO[pvvD];
      items.push({ g: 6, h: `<span class="wc-chip ${cls(ps)}" title="${tip('PVV ' + (_PVV_LABEL[pvvD] || pvvD), [info && info.meaning])}">PVV ${arrow(ps)}${opp(tag)}</span>` });
    }
  }
  items.sort((a, b) => a.g - b.g);
  const counts = (items.length > 4)
    ? `<span class="wc-sum-n">${[nFor && nFor + ' for', nAgainst && nAgainst + ' against', nWarn && nWarn + ' warning'].filter(Boolean).join(' · ')}</span>` : '';
  const srcHtml = items.length ? items.map(i => i.h).join('') : '<span class="wc-chip na">none</span>';
  const techTag = !rraUpper ? '' : stopGate ? (techSide === 'sell' ? 'supports' : techSide === 'buy' ? 'opposes' : '')
    : (techOverrides || techDecides) ? 'drove it' : winEntry ? rel(techSide) : 'drove it';
  const techLbl = rraUpper ? (actionDisplay(rraUpper).label || rraUpper) : '';
  const techHtml = rraUpper
    ? `<span class="wc-chip ${cls(techSide)}${techTag === 'drove it' ? ' drove' : ''}" style="${_actWordCss(techLbl, true)}" title="${tip('Technical ' + techLbl + (techTag ? ' (' + techTag + ')' : ''), [])}">${escapeHtml(techLbl)} ${arrow(techSide)}${opp(techTag)}</span>`
    : '<span class="wc-chip na" title="Technical has no signal">no signal</span>';
  // 2026-12-29, user: the line ends in the same button as the popup header, a little smaller
  const verdict = c.verdict || 'HOLD';
  const finalHtml = String(finalCall(row).label || '').toUpperCase() === verdict.toUpperCase()
    ? _actBtnHtml(row, 'actpop-btn wc-final')
    : `<span class="act-badge act-badge-sm actpop-btn wc-final" style="color:#fff;background:${_actColor(_ACT_WORDS[verdict.toUpperCase()])};">${escapeHtml(verdict)}</span>`;
  // aligned = the Final Call's side is backed by a source lean and by Technical, with nothing against it and no stop in the way
  const aligned = !stopGate && (side === 'buy' || side === 'sell') && techSide === side && nFor > 0 && nAgainst === 0;
  const html = `<div class="wc-sum"><span class="wc-sum-k">Sources</span>${srcHtml}${counts}`
    + `<span class="wc-sum-op">+</span><span class="wc-sum-k">Technical</span>${techHtml}`
    + `<span class="wc-sum-op">→</span>${finalHtml}</div>`;
  return { html, aligned };
}

// 2026-12-03, user: the popup's ONE money table (replaces the account lines under the price, the over-max warning, the per-account
// lines, the NEAR MAX / ESTABLISHED lines and the Held / Max / Bucket line). One line per account: held (and over its max),
// the stock's Min / Max, what the plan says, and ONE amount to trade: with an active plan what the plan allows (signal amount as
// a note), without one the signal amount. Information only: never changes the Final Call.
function _moneyUsd(v) { return '$' + _amtK(v); }
// The account's plan data (api acct-room). {state:'none'} = known to have no active plan; null = not loaded yet.
function _moneyRoom(name) {
  const all = state.acctRoomAll || {};
  if (all[name]) return all[name];
  if (state.acctRoom && state.acctRoom.short === name && state.acctRoom.data) return state.acctRoom.data;
  const h = state.acctHeader;
  if (h && Object.keys(h).length && !(h[name] && h[name].state === 'active')) return { state: 'none' };
  return null;
}
function _moneyZeroShort(a, side) {
  if (a.note === 'already at minimum or more') return 'hold enough';
  const short = { 'at maximum': 'at max', 'not held': 'not held', 'no unit size': 'no unit size' };
  if (a.note === 'at or below minimum') return Number(a.held) < Number(a.min) ? 'below min' : 'at min';
  return short[a.note] || (side === 'buy' ? 'no amount' : 'no suggested trade');
}
function _moneyLimit(b) {
  if (b === 'Cash to spend') return 'no cash';
  if (b === "The stock's own Max") return 'at max';
  return b ? String(b).replace(/ favored \(Bull\)/, '') + ' full' : 'no room';
}
// {text, color, notes[], active} -- the one thing to do with this stock in this account.
function _moneyDo(a, side, d, x, tol) {
  const GREEN = '#15803d', RED = '#b91c1c', AMBER = '#b45309', GREY = '#64748b';
  const sig = _acctTradeAmt(a, side), unknown = a.computed === false && (side === 'buy' || side === 'sell');
  const out = (text, color, notes, active) => ({ text, color, notes: (notes || []).filter(Boolean), active: !!active });
  const signal = sig > 0 ? 'signal ' + _moneyUsd(sig) : '';
  if (d && d.state === 'active') {
    const planned = Number(x && x.planned) || 0, sale = Number(x && x.planned_sell) || 0;
    if (sale > 0) return out('Sell ' + _moneyUsd(sale), RED, ['your plan', side === 'buy' ? '\u26A0 call is Buy' : ''], true);
    if (planned > 0 || side === 'buy') {
      if (!x || x.max == null) return out(sig > 0 ? 'Buy ' + _moneyUsd(sig) : 'Buy', GREY, ['plan limit not known'], true);
      const amt = planned > 0 ? Math.min(planned, x.max) : Math.min(sig, x.max);
      const clash = side === 'sell' ? '\u26A0 call is Sell' : (side !== 'buy' ? 'call is Hold' : '');
      if (amt > tol) return out('Buy ' + _moneyUsd(amt), clash.startsWith('\u26A0') ? AMBER : GREEN,
        [planned > 0 ? 'your plan' : (amt < sig - tol ? _moneyLimit(x.binding).replace(/^(no|at) .*/, 'plan limit') : ''), Math.abs(sig - amt) > tol ? signal : '', clash], true);
      const why = planned > 0 || sig > 0 ? _moneyLimit(x.binding) : (unknown ? 'amount not calculated' : _moneyZeroShort(a, side));
      return out('No buy', sig > 0 || planned > 0 ? AMBER : GREY, [why, planned > 0 ? 'plan ' + _moneyUsd(planned) : signal, clash], sig > 0 || planned > 0);
    }
  }
  if (side !== 'buy' && side !== 'sell') return out('Hold', GREY, [a.over ? 'over max' : ''], false);
  const word = side === 'buy' ? 'Buy' : 'Sell';
  if (unknown) return out(word + ' $\u2014', GREY, ['amount not calculated'], true);
  if (sig > 0) return out(word + ' ' + _moneyUsd(sig), side === 'buy' ? GREEN : RED, [], true);
  return out('No ' + side, GREY, [_moneyZeroShort(a, side)], false);
}
function _moneyTip(row, a, d, x) {
  const t = [a.name + ' holds ' + _moneyUsd(a.held)];
  const q = (Array.isArray(row.held_by_account) ? row.held_by_account : []).find(h => h.name === a.name);
  if (q && Number(q.qty) > 0) t.push(Math.round(Number(q.qty)).toLocaleString() + ' shares');
  if (d && Number(d.value) > 0 && Number(a.held) > 0) t.push((Number(a.held) / Number(d.value) * 100).toFixed(1) + '% of the account');
  t.push('Minimum ' + _moneyUsd(a.min) + ', maximum ' + _moneyUsd(a.max) + ', unit ' + _moneyUsd(a.unit));
  if (d && d.cash != null) t.push('Account cash ' + _moneyUsd(d.cash));
  if (d && d.state === 'active' && x) {
    for (const l of (x.levels || [])) {
      const left = l.kind === 'cash' ? l.plan : l.plan - l.held;
      t.push((l.kind === 'cash' ? 'Cash to spend' : l.name) + ': ' + (left < 0 ? 'over by ' + _moneyUsd(-left) : _moneyUsd(left) + ' left'));
    }
    if (x.max != null) t.push("Fits without using other stocks' planned money: " + _moneyUsd(x.max));
    if (x.done_buy > 0) t.push('Marked Done today: bought ' + _moneyUsd(x.done_buy));
    if (x.done_sell > 0) t.push('Marked Done today: sold ' + _moneyUsd(x.done_sell));
  }
  if (!d || d.state !== 'active') t.push('No active plan: cash and class / sector limits are not checked');
  return escapeHtml(t.map(s => '\u2022 ' + s).join('\n'));
}
// 2026-12-16, user: the call in plain words for this account, plus Today's actions' suggestion (Actionable screen only).
function _plainWordsHtml(row, acct) {
  if (typeof _todoParts !== 'function') return '';
  const done = row.done_accounts || [];
  if (done.includes('*') || done.includes(acct)) return '<span style="color:#94a3b8;">Done</span>';
  const t = _todoParts(row, acct);
  return escapeHtml(t.main) + (t.today ? `<div style="color:#b45309;">${escapeHtml(t.today)}</div>` : '');
}
function _actpopMoneyBody(row) {
  const side = finalCall(row).side;
  const picked = (typeof _pickedAccountShort === 'function') ? _pickedAccountShort() : '';
  const list = (row.account_sizes || []).map(a => {      // 2026-12-03, user: every account; the picked one is highlighted
    const d = _moneyRoom(a.name), x = d && (d.rows || {})[row.tos_symbol];
    const held = Number(a.held) || 0, value = Number(d && d.value) || 0;
    const tol = Math.min(500, 0.005 * value) || 500;
    return { a, d, x, held, tol, todo: _moneyDo(a, side, d, x, tol) };
  });
  if (!list.length) return '';
  const busy = list.filter(l => l.held > 0 || l.todo.active || l.a.name === picked);
  const cell = (html, style) => `<span style="padding:0 7px;${style || ''}">${html}</span>`;
  const head = ['Account', 'Held', 'Min / Max / Unit', 'Plan', 'What to do', 'In plain words'].map(h => cell(h, 'color:#94a3b8;font-size:9px;')).join('');
  const lines = (busy.length ? busy : list).map(l => {
    const { a, d, x, held, tol, todo } = l;
    const over = a.max > 0 ? held - a.max : 0;
    const planned = Number(x && x.planned) || 0, sale = Number(x && x.planned_sell) || 0;
    const plan = !d ? '\u2026' : d.state !== 'active' ? 'no plan'
      : sale > 0 ? 'sell ' + _moneyUsd(sale) : planned > 0 ? 'buy ' + _moneyUsd(planned)
      : (x && x.in_plan) ? 'in plan' : (x && x.not_in_plan) ? 'not in plan' : 'not planned';
    const done = (Number(x && x.done_buy) || 0) + (Number(x && x.done_sell) || 0);
    const tip = _moneyTip(row, a, d, x);
    const sel = a.name === picked;      // the account picked in Acct: blue band and a marker
    const c = (html, style) => `<span title="${tip}" style="padding:0 7px;${sel ? 'background:#dbeafe;' : ''}${style || ''}">${html}</span>`;
    const wrap = 'white-space:normal;';
    const factor = Number(a.mult) > 0 && Number(a.mult) !== 1      // 2026-12-14, user: the account's size factor, when it is not 1
      ? ` <span style="font-weight:400;color:#64748b;">&times;${Number(a.mult)}</span>` : '';
    return c((sel ? '&#9656; ' : '') + escapeHtml(a.name) + factor, 'font-weight:700;color:' + (sel ? '#1d4ed8' : '#0f172a') + ';')
      + c((held > 0 ? _moneyUsd(held) : '-') + (over >= tol ? ` <span style="color:#b45309;">over ${_moneyUsd(over)}</span>` : ''))
      + c(a.max > 0 ? [a.min, a.max, a.unit].map(v => _moneyUsd(v)).join(' / ') : '-')
      + c(escapeHtml(plan), 'color:#64748b;')
      + c(`<b style="color:${todo.color};">${escapeHtml(todo.text)}</b>` + todo.notes.map(n => ` <span style="color:#64748b;">&middot; ${escapeHtml(n)}</span>`).join('')
        + (done > 0 ? ` <span style="color:#94a3b8;">&middot; done ${_moneyUsd(done)}</span>` : ''), wrap)
      + c(_plainWordsHtml(row, a.name), wrap);
  }).join('');
  // 2026-12-14, user: the stock type that sets these sizes (etl/size_class.py)
  const type = row.position_category
    ? `<div style="font-size:11px;color:#334155;margin-top:4px;"><span style="color:#94a3b8;">Stock type</span> <b>${escapeHtml(row.position_category)}</b></div>` : '';
  return type + `<div style="display:grid;grid-template-columns:repeat(4,max-content) auto auto;column-gap:0;row-gap:1px;align-items:baseline;`
    + `font-size:11px;color:#334155;white-space:nowrap;margin:4px 0;padding:4px 0;border-top:1px solid #e2e8f0;border-bottom:1px solid #e2e8f0;">${head}${lines}</div>`;
}
function _actpopMoneyHtml(row) {
  try {
    const need = (row.account_sizes || []).some(a => !_moneyRoom(a.name));
    return `<div class="actpop-money" data-sym="${escapeHtml(row.tos_symbol || '')}"${need ? ' data-need="1"' : ''}>${_actpopMoneyBody(row)}</div>`;
  } catch (e) { console.warn('popup money table:', e); return ''; }
}
// 2026-12-23, user: PVV has its own box beside the account table, with each volume line saying what it compares.
const _PVV_POP_WORDS = [['Today vs month', 'light volume', 'heavy volume'], ['Week vs month', 'volume fading', 'volume rising'],
  ['Today vs week', 'light volume', 'heavy volume']];
function _actpopPvvPanelHtml(row) {
  let plain = typeof _pvvPlainHtml === 'function' ? _pvvPlainHtml(row) : '';
  plain = plain.replace('Price flat', 'Price: normal-sized move');   // "flat" = within a normal day's swing
  const vol = typeof _fadingVolHtml === 'function' ? _fadingVolHtml(row, _PVV_POP_WORDS) : '';
  return `<div class="actpop-pvv-panel" style="flex:0 0 200px;box-sizing:border-box;margin:4px 0;padding:4px 8px;border:1px solid #e2e8f0;border-radius:8px;">`
    + _actpopPvvActionHtml(row) + plain + vol + `</div>`;
}
function _actpopMoneyRowHtml(row) {
  return `<div style="display:flex;gap:8px;align-items:stretch;"><div style="flex:1 1 auto;min-width:0;">${_actpopMoneyHtml(row)}</div>${_actpopPvvPanelHtml(row)}</div>`;
}
// Pages that have not loaded the plan data (Dashboard, Builder): fetch it once, then redraw the table.
async function _actpopFillMoney() {
  const el = document.querySelector('#sourcePop .actpop-money[data-need]');
  if (!el) return;
  const row = (state.allRows || []).find(r => r.tos_symbol === el.dataset.sym);
  if (!row) return;
  const get = u => fetch(u).then(r => (r.ok ? r.json() : null)).catch(() => null);
  const qs = state.date ? 'date=' + encodeURIComponent(state.date) : '';
  const head = (state.acctHeader && Object.keys(state.acctHeader).length) ? state.acctHeader : await get('/api/builder/header' + (qs ? '?' + qs : ''));
  if (!head) return;
  state.acctHeader = head;
  state.acctRoomAll = state.acctRoomAll || {};
  await Promise.all((row.account_sizes || []).filter(a => !_moneyRoom(a.name)).map(async a => {
    const d = await get('/api/builder/acct-room?account=' + encodeURIComponent(a.name) + (qs ? '&' + qs : ''));
    if (d) state.acctRoomAll[a.name] = d;
  }));
  if (el.isConnected) el.innerHTML = _actpopMoneyBody(row);
}

function _actpopWhyCardHtml(row) {
  const c = row && row.why_card;
  if (!c || !Array.isArray(c.steps)) return '';
  // 2026-10-21, user: on the Sources lines a tick is coloured like the Final Call's side (buy green / sell red) and a cross like the other one.
  const _G = '#15803d', _R = '#b91c1c';
  const mark = (ok, ref) => {
    if (ok === null || ok === undefined) return '<span class="wc-dash">&ndash;</span>';
    const sideCol = ref === 'sell' ? _R : ref === 'buy' ? _G : null;
    const col = sideCol ? (ok ? sideCol : (sideCol === _R ? _G : _R)) : null;
    const style = col ? ` style="color:${col}"` : '';
    return ok ? `<span class="wc-ok"${style}>&#10003;</span>` : `<span class="wc-no"${style}>&#10007;</span>`;
  };
  // 2026-10-23, user: the card keeps only the summary line (and What would change it): Sources / Technical are the rows below, Rules and Position are not shown.
  // (A breached stop still shows as the red Stop tag in the summary line and as the Stop row below.)
  const _keep = () => false;
  const steps = c.steps.filter(_keep).map((st, i) => {
    // 2026-10-20, user: on the Sources lines only the action word is colored -- buys green, sells red.
    const _srcWord = t => {
      const m = st.key === 'sources' && String(t).match(/^(\S+ )(INCREASE|ADD|BUY SOME|BUY MORE|BUY TO MIN|REMOVE|REDUCE|SELL SOME|SELL TO MIN|SELL ALL|SELL OVER)(.*)$/);
      if (!m) return escapeHtml(t);
      const col = /^(INCREASE|ADD|BUY)/.test(m[2]) ? '#15803d' : '#b91c1c';
      return `${escapeHtml(m[1])}<b style="color:${col}">${escapeHtml(m[2])}</b>${escapeHtml(m[3])}`;
    };
    // 2026-10-21, user: "sell skipped" (the bounce exception to the below-Trade sell) is highlighted, and a warning line gets a soft amber band.
    const _skipHi = h => h.replace(/sell skipped/i, m => `<span class="wc-skip">${m}</span>`);
    const lines = (st.lines || []).map(l => `<div class="wc-line${l.warn ? ' wc-warnline' : ''}">${mark(l.ok, st.key === 'sources' ? st.ref : null)} ${_skipHi(_srcWord(l.text))}</div>`).join('');
    return `<div class="wc-step wc-${escapeHtml(st.tone || 'neutral')}"><span class="wc-n">!</span>`
      + `<div class="wc-body"><div class="wc-head"><b>${escapeHtml(st.title)}</b> <span class="wc-text">${escapeHtml(st.text)}</span></div>${lines}</div></div>`;
  }).join('');
  const flip = ((c.flip || []).length
    ? `<div class="wc-flip"><b>What would change it:</b><ul>${c.flip.map(f => `<li>${escapeHtml(f)}</li>`).join('')}</ul></div>` : '')
    + (c.notes || []).map(n => `<div class="wc-line wc-warnline">${escapeHtml(n)}</div>`).join('')
    // 2026-11-30, user: past buy signals that no longer show -- listed here only (no warning marker, never scored).
    + (c.past_buys || []).map(n => `<div class="wc-line"><span class="wc-dash">&ndash;</span> ${escapeHtml(n)}</div>`).join('');
  // 2026-12-29, user: a buy call on a stock you do not own that is not listed as a new buy says why, same words as the hand mark.
  let blocked = '';
  if (typeof _notNewBuyReason === 'function' && /^(BM|BS|BMN)$/.test(String(row.final_code || '').toUpperCase())
      && !ActLayout.ownedIn(row, _pickedAccountShort()).length) {
    const why = _notNewBuyReason(row);
    if (why) blocked = `<div class="wc-line wc-warnline"><b>Not a new buy:</b> ${escapeHtml(why)}</div>`;
  }
  // the result sentence is the card header (colored by the verdict side)
  const sum = _actpopSummaryLineHtml(row, c);
  if (sum) {
    const why = (c.result && !sum.aligned) ? `<div class="wc-result">${escapeHtml(c.result)}</div>` : '';
    return `<div class="wc-card">${sum.html}${blocked}${why}${steps}${flip}</div>`;
  }
  const head = c.result
    ? `<b>${escapeHtml(c.verdict || '')}</b> &mdash; ${escapeHtml(c.result)}`
    : `Why ${escapeHtml(c.verdict || 'this action')}`;
  return `<div class="wc-card"><div class="wc-title wc-${escapeHtml(c.side || 'neutral')}">${head}</div>${blocked}${steps}${flip}</div>`;
}

// 2026-12-23, user: grid items the popup did not have (watch bell, "Today:" warning, Bollinger drift).
function _bbDriftHtml(r) {
  const d = r.bb_rr_drift_flag;
  if (!d) return '';
  const pct = v => v != null ? Number(v).toFixed(2) + '%' : 'n/a';
  const title = `BB vs RR band drift (20d median APE) — Top ${pct(r.bb_rr_ape_top_med20)}, `
    + `Bottom ${pct(r.bb_rr_ape_bottom_med20)} — recalibrate: python -m etl.calibrate_tos_rr`;
  return `<div style="white-space:nowrap;color:${d === 'ALERT' ? '#ef4444' : '#f59e0b'};font-weight:700;" title="${escapeHtml(title)}">Drift: ${escapeHtml(d)}</div>`;
}
// r._todayWarn = {account: warning} is filled as the Actionable grid draws each row
function _actpopTodayWarnHtml(r) {
  return Object.entries(r._todayWarn || {}).filter(([, w]) => w).map(([acct, w]) => {
    const tip = '• Today\'s actions' + (w.listedOn ? ' (' + w.listedOn + ' list)' : '') + ' says something else\n• ' + w.text;
    return `<div style="font-size:10px;font-weight:700;color:#b45309;cursor:help;white-space:nowrap;" title="${escapeHtml(tip)}">`
      + `&#9888; Today: ${w.side === 'sell' ? 'sell' : 'buy'} (${escapeHtml(acct)})</div>`;
  }).join('');
}
function _actpopWatchBtnHtml(r) {
  if (typeof openWatchPop !== 'function' || /^cash|\*\*/i.test(r.tos_symbol || '')) return '';
  const on = !!r.watch_id;
  const tip = !on ? 'Watch this stock' : r.watch_triggered ? 'Triggered: ' + (r.watch_triggered_reason || '') : 'Watching';
  return `<span class="watch-quick-btn" data-sym="${escapeHtml(r.tos_symbol)}" title="${escapeHtml(tip)}" style="cursor:pointer;font-size:13px;line-height:1;padding:1px 4px;border-radius:6px;`
    + (r.watch_triggered ? 'background:#fef3c7;' : on ? 'background:#e0f2fe;' : 'filter:grayscale(1);') + `">&#128276;</span>`;
}

function _buildActionPopHtmlV2(row) {
  const fc = finalCall(row);
  const sym = row.tos_symbol || '—';
  const side = fc.side;
  const callCls = side === 'buy' ? 'buy' : side === 'sell' ? 'sell' : 'neutral';
  const ed = row.earnings_days;
  const hasEd = ed != null && Number(ed) >= 0 && Number(ed) < 900;
  const edDays = hasEd ? Math.round(Number(ed)) : null;
  // Earnings highlight reuses the same <=3d yellow .opex-soon treatment the
  // dashboard's own earnings lines use (web/app.js::_earningsLineHtml).
  // 2026-10-02 (user): company name on top, full-decimal price (bold/larger),
  // then shares/avg-cost/amount and earnings lines under the action pill.
  // (The old "$9k . 10d" line, .actpop-co, was removed 2026-10-02.)
  const nameTxt = row.company_name ? `<span class="actpop-name" title="${escapeHtml(row.company_name)}">${escapeHtml(row.company_name)}</span>` : '';
  // 2026-12-18, user: Held on top in the big font, the stock price under it, small, labelled "Stk $".
  const pxTxt = '';
  const hq = Number(row.held_qty), hc = Number(row.held_cost);
  // 2026-12-03 (user): two lines, "Held $12.7K" and "Avg $1,061.42" (avg green below the current price, red above).
  const _px = Number(row.last_price);
  const _avg = hq > 0 && hc > 0 ? hc / hq : null;
  const _avgColor = (_avg != null && _px > 0) ? (_avg < _px ? '#15803d' : _avg > _px ? '#b91c1c' : '') : '';
  const _ownRow = (label, val) => `<div class="actpop-own actpop-acct-line">${label ? `<span style="display:inline-block;width:32px;">${label}</span>` : ''}${val}</div>`;
  const _isHeld = row.held_today && hq > 0;
  // Always three lines (the per-account amounts moved to the money table), so nothing beside them moves.
  const _num = t => `<span style="font-size:12px;font-weight:700;color:#0f172a;">${t}</span>`;   // 2026-12-18, user: numbers 2pt bigger and bold, labels stay small
  const _stkRow = _ownRow('Stk $', row.last_price != null ? _fmtUsd2(row.last_price).replace(/^\$/, '') : '-');
  const _heldBig = txt => `<div class="actpop-px"><span style="font-size:11px;font-weight:600;color:#475569;margin-right:6px;">Held</span>${txt}</div>`;
  const ownLine = (_isHeld
    ? _heldBig(row.current_position_dollar != null ? '$' + _amtK(row.current_position_dollar) : '-') + _ownRow('Sh', _num(Math.round(hq).toLocaleString())) + _stkRow
      + _ownRow('Avg', _avg != null ? `<span${_avgColor ? ` style="color:${_avgColor};font-weight:700;"` : ''}>${_fmtUsd2(_avg)}</span>` : '-')
    : _heldBig('Not held') + _ownRow('', '&nbsp;') + _stkRow + _ownRow('', '&nbsp;'));
  // 2026-12-24, user: within 7 days (as on the Done card) it is highlighted like the "Your watch" note
  const earnLine = hasEd
    ? `<div class="actpop-earn"${edDays <= 7 ? ' style="background:#fef3c7;color:#78350f;border-radius:6px;padding:2px 8px;font-weight:700;margin-top:0;"' : ''}>${edDays <= 7 ? '&#128276; ' : ''}Earnings in ${edDays}d</div>`
    : '';
  // Computed here (not at its original later call site) so its conviction
  // piece is ready in time for the header below -- see _actpopTugHtml's own
  // comment for why it now returns {conviction, html} instead of one string.
  const tug = _actpopTugHtml(row, side);

  let h = `<div class="actpop">`;
  // Header: symbol + Final Call badge on the top line (.actpop-sym), held
  // amount/earnings on their own line below it (.actpop-co). To its right,
  // .actpop-ctrl-row -- 4 equally-gapped control groups (2026-09-02, user:
  // "take exactly controls like that from %CHG column and display it in
  // ...popover, between Supp/Opp controls and Trade/Trend controls...
  // distribute all those controls so there is same white space/gap
  // between [them] as groups"):
  //   1. Conviction tally (tug.conviction, "N Supp / N Opp") -- pulled OUT
  //      of .actpop-sym, where it used to sit inline next to the badge.
  //   2. The %CHG column's own candle+hi/lo%+price+range widget, verbatim
  //      (_chgCandleControlsHtml -- shared with the grid's %CHG cell).
  //   3. Trade/Trend boxes (_actpopTdTnHtml).
  //   4. The RR bar (_actpopRrBarHtml).
  // .actpop-ctrl-row uses a small fixed gap (not justify-content:
  // space-between -- that stretched past the popup's own edge on a wide
  // row, see .actpop-ctrl-row's CSS comment) between ALL 4 groups.
  // 2026-09-02, user: "anchor %CHG controls & td/tn to the RR controls and
  // leave the same gap as between %CHG,Tn/Td control groups" -- %CHG is
  // wrapped in .actpop-ctrl-anchor-rr (margin-left:auto) so it, Td/Tn and
  // RR form one tight cluster flush against the popup's right edge, all 3
  // sharing that same fixed gap; Supp/Opp is left behind on the far side
  // of the auto margin, next to the symbol block instead.
  // 2026-10-03: the rest of what the SYMBOL / ACTION cells show, as short lines under the
  // earnings line (symExtras): actioned tag (not "Done" -- user), over max, sizing stage,
  // low confidence. (Hit rate is no longer here -- the sources section shows each source's own.) Over max is shown once (the tag's own over-max note is skipped).
  let symExtras = '';
  const _ai = row._actionInfo;
  const _at = (_ai && _ai.doneOnly) ? '' : _actionTagHtml(row, true, true);
  // 2026-10-23, user: the Bought/Sold tag now shares the suggested-trade line (e.g. "Bought 10/22  sell $6K") in the price block.
  if (row.low_confidence && side === 'sell') {
    symExtras += `<div class="actpop-xl" style="color:#b45309;"><b>LOW CONF</b> weak sell evidence, cross-check</div>`;
  }

  const _tdtnHtml = _actpopTdTnHtml(row), _rrHtml = _actpopRrBarHtml(row), _lvlHtml = _actpopLevelBarHtml(row);
  // 2026-10-22, user: symbol + action + company name moved to a header row on top of a TRR/LRR/Trade/Trend candle chart
  // (web/chart_modal.js, window.mountRrChart; loaded from _actpopLoadNotes). The old symbol line keeps the action pill
  // (its original place, same 22px height) so nothing below it moves.
  const _pillWord = fc.label || actionText(fc) || '—';
  const _pill = `<span style="${_actWordCss(_pillWord, true)}" class="actpop-call ${callCls}">${escapeHtml(_pillWord)}</span>`;
  // 2026-10-29, user: the top header row (symbol + action + company + close) now sits BELOW the price chart.
  const _hdrRow = `<div class="actpop-symline" style="position:absolute;left:0;right:0;top:-7px;z-index:1;display:flex;align-items:center;justify-content:space-between;font-size:14px;font-weight:800;color:#0f172a;height:18px;line-height:18px;"><div style="display:flex;align-items:center;min-width:0;"><span style="color:${_symOutlookColor(row)}">${escapeHtml(sym)}</span>${typeof _rankChipHtml === 'function' ? _rankChipHtml(row) : ''}`
    // 2026-10-23, user: the action pill sits between the symbol and the company name
    + `<span style="margin-left:10px;display:inline-flex;align-items:center;">${_actBtnHtml(row, 'actpop-btn')}</span>`
    // 2026-10-22, user: symbol always shown; company name bigger, in the outlook colour (falls back to the display name when it differs from the symbol)
    + ((row.company_name || (row.rr_name && row.rr_name !== sym))
        ? `<span style="margin-left:10px;font-size:11px;font-weight:400;color:${_symOutlookColor(row)};overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(row.company_name || row.rr_name)}">${escapeHtml(row.company_name || row.rr_name)}</span>` : '')
    + `</div><div style="display:flex;align-items:center;gap:10px;">`
    + earnLine   // 2026-12-24, user: earnings date on the top row, before Yahoo
    // 2026-11-05, user: link to Yahoo's quote page, where its "What's happening with X" AI summary is shown
    + (/^cash|\*\*/i.test(sym) ? '' : `<a href="https://finance.yahoo.com/quote/${encodeURIComponent((window.yahooTicker || (s => s))(sym))}/" target="_blank" rel="noopener noreferrer" title="Open ${escapeHtml(sym)} on Yahoo Finance (what's happening summary)" style="font-size:12px;font-weight:600;color:#5f259f;text-decoration:none;">Yahoo &#8599;</a>`)
    + _actpopWatchBtnHtml(row)
    + `<span data-actpop-close="1" title="Close" style="cursor:pointer;font-size:18px;font-weight:400;line-height:1;color:#94a3b8;padding:0 2px;">&times;</span></div></div>`;
  const _chartRow = `<div class="actpop-gchart" data-sym="${escapeHtml(sym)}" data-reserve="1" style="position:relative;height:300px;background:#1b1b1b;margin:4px 0 24px;"><div class="scm-own-svg"></div></div>`;   // 24px below = the 6px it had + the 18px the header row used to take, so nothing below it moves
  h += _chartRow;
  // 2026-10-29, user: the duplicate symbol + action line that used to sit here is blanked out (kept as empty space so nothing below it moves).
  h += `<div class="actpop-top" style="border-bottom:0;"><div class="actpop-head" style="position:relative;column-gap:8px;">${_hdrRow}
    <div class="actpop-sym"><div class="actpop-symline" aria-hidden="true" style="visibility:hidden;width:0;overflow:hidden;"><span>${escapeHtml(sym)}</span><span style="margin-left:8px;">${_pill}</span></div>`
    // price / shares / earnings share one fixed band with the right-hand control groups
    // (.actpop-px-group and .actpop-ctrl-c have the same top and height, contents centered)
    + `<div class="actpop-px-group">${pxTxt}${ownLine}${_at ? `<div class="actpop-own actpop-acct-line" style="display:flex;align-items:center;gap:6px;">${_at}</div>` : ''}</div>`   // 2026-10-23, user: "Bought 10/22" tag and "sell $6K" on ONE line
    + `</div>`
    // 2026-12-25, user: fixed height, pinned to the top -- a short row (no Trade/Trend bar, e.g. ANT) was centred lower, over the line below
    + `<div class="actpop-ctrl-row" style="gap:10px;justify-content:flex-end;align-self:flex-start;height:140px;">`
    // 2026-10-02 (user): every control group except the vertical bar is centered on the
    // price / shares / earnings lines (.actpop-ctrl-c), not the whole header.
    // %CHG and Supp/Opp stay at the left, next to the symbol block; the rest are pushed to the
    // right edge by margin-left:auto on the first one present (2026-10-02, user).
    // 2026-12-24, user: %CHG at the left, Supp / Opp under it
    + `<div style="display:flex;flex-direction:column;align-items:center;align-self:center;gap:12px;margin:0 auto 0 36px;">`
    + `${_chgCandleControlsHtml(row, 0, false)}${tug.conviction || ''}</div>`
    // 2026-12-24, user: the line that was under the header (Macro, Bull, P(up), earnings) sits in the middle of the top line
    + `<div class="actpop-hmid" style="display:flex;flex-direction:column;align-items:center;gap:5px;align-self:center;margin:0 auto 0 0;max-width:130px;">`
    + `${_actpopMacroStackHtml(row)}${_actpopBullPillHtml(row)}${_actpopCalcPillHtml(row)}`
    + `${_actpopTodayWarnHtml(row)}${symExtras}</div>`
    + (_lvlHtml ? _lvlHtml : _ctrlC(_tdtnHtml))
    + _ctrlC(_rrHtml)
    + _ctrlC(_actpopSectorEtfHtml(row))     // 2026-12-24, user: sector ETF beside the stock's range bar
    + `</div>`
    + `</div>`
    + _actpopStopBannerHtml(row)   // 2026-10-21, user: under the price and the Td/Tn boxes, centred below both (positioned by _actpopAlignStopBanner)
    + `</div>`;

  // Second row: Macro/PVV/CALC grouped on the left (.actpop-rr-icons);
  // Sector ETF / VLM / stop-proximity stacked on the right
  // (.actpop-rr-info), three lines top to bottom.
  // 2026-08-21: PVV moved next to Tradability; CALC moved below PVV (its
  // own small vertical pair, .actpop-pvv-calc-col) instead of sitting in
  // the same horizontal row as Tradability/Macro.
  // 2026-08-29: Macro moved to the front (was last) -- user wanted the
  // Macro-related controls (action pill, conflict bolt, bar charts) leading
  // the row, ahead of Tradability and PVV/CAL.
  // 2026-08-30: Tradability's journey -- .actpop-rr-icons (original spot,
  // first item) -> header, centered under Td/Tn -> its own middle grid
  // column here, still under Td/Tn but back on this row -> now back inside
  // .actpop-rr-icons, this time BETWEEN Macro and PVV/CALC (user request),
  // in its own .actpop-rr-trad wrapper for the extra side margins that
  // asks for. Row-to-row grid alignment with .actpop-head's Td/Tn column
  // is no longer needed (nothing here targets that column anymore), so
  // .actpop-rr-row itself reverted from grid back to flex -- see its own
  // CSS comment.

  // 2026-10-09: skipped when the stop gated the buy -- the "Stop" driver line
  // (with "drove it") already says this, with the same line price.
  // (the "Stop breached" line now lives in the header -- _actpopStopBannerHtml)
  // Proximity-to-stop ("delta from trade/trend line") moved 2026-08-20 into
  // .actpop-rr-info as a standalone banner, then 2026-08-29 into a per-line
  // badge next to each Td/Tn header box instead -- see _tdtnSdBadge, called
  // from _actpopTdTnHtml.

  // LT conviction-hold conflict (2026-08-20: ported from V1, was dropped in
  // the V2 rewrite) — a SELL-side Final Call fighting an active conviction
  // HOLD note, or a BUY-side Final Call fighting an active AVOID note.
  const ltAvoid = row.conviction_direction === 'AVOID';
  const ltConflict = !!row.conviction_hold && row.conviction_direction !== 'PIPELINE' && side === (ltAvoid ? 'buy' : 'sell');
  if (ltConflict) {
    h += `<div class="actpop-neutral" style="color:#5b21b6;font-weight:700;">`
       + `&#9888; Conflicts with long-term conviction ${ltAvoid ? 'AVOID' : 'HOLD'}</div>`;    // the note itself is in the line above
  }

  // Fresh-signal note (2026-08-20: also ported from V1) — informational,
  // not a risk flag: Technical hasn't had a chance to confirm yet, it's
  // not disagreeing.
  if (row._watchlisted && row._isNew) {
    h += `<div class="actpop-neutral" style="color:#0a84ff;">&#127991; Fresh signal &mdash; winning source data `
       + `just landed, Technical isn't entry-ripe yet</div>`;
  }

  if (window.WatchAlerts) h += WatchAlerts.line(row.tos_symbol);   // 2026-12-24, user: your fired watch, near the top
  h += _ltCardHtml(row);                                           // and your long-term note, as on the Done card
  h += _exDivLineHtml(row);                                        // 2026-12-30: dividend paid / due, under the note
  h += _actpopIndicatorsLineHtml(row);   // 2026-10-21, user: IV / MACD / MACDH / RSI as on the grid, one line above "Why"
  h += _actpopSignsHtml(row);           // 2026-12-24, user: higher low / lower high and Trade / Trend crosses
  h += _actpopStrongUpHtml(row);        // 2026-12-25, user: strong and still moving up
  h += _actpopHeavySellHtml(row);       // 2026-12-25, user: heavy-selling day warning
  h += _actpopThreeMonthHtml(row);      // 2026-12-25, user: at the 3-month high / low
  h += _actpopMoneyRowHtml(row);        // 2026-12-03: the one money table (held, Min / Max, plan, what to do) per account
  h += _actpopWhyCardHtml(row);
  h += _actpopDriverBullets(row, side);
  h += tug.html;
  h += _actpopNeutralLine(row);

  // RVOL moved 2026-08-21 to the VLM line (.actpop-rr-info) -- not
  // duplicated here anymore. Earnings dropped the same day -- already
  // shown in the header (the "Earnings in Nd" line under the action pill).
  // Tradability detail box moved to the bottom (2026-08-20) -- was between
  // driver bullets and Tug; user wanted the score breakdown last, after
  // everything else.
  // 2026-10-21, user: section removed -- see the hover on the Tradability icon (_actpopTradIconHtml).

  // 2026-11-12, user: the Notes block is replaced by a TradingView Today 5m chart (mounted by _actpopLoadNotes).
  const _notesBlock = `<div class="actpop-tv" data-sym="${escapeHtml(row.tos_symbol)}"></div>`;

  h += `</div>`;
  // 2026-10-29, user: popup is twice as wide; the existing content above is untouched (left), studies charts go on the right.
  return `<div class="actpop-wrap">${h}<div class="actpop-studies" data-sym="${escapeHtml(sym)}"></div>${_notesBlock}</div>`;
}

// 2026-12-16, user: what you did against what was advised, shown only when they differ: "SA $13.4K vs SS" (other action)
// or "$6.1K vs $10.1K" (same action, amount more than 5% off).
function _doneUsd(v) { return v >= 1000 ? '$' + (v / 1000).toFixed(1).replace(/\.0$/, '') + 'K' : '$' + Math.round(v); }
function _doneDiff(d) {
  const did = String(d.did || '').toUpperCase(), rec = String(d.rec || '').toUpperCase();
  if (did && rec && did !== rec) return did + (d.amt > 0 ? ' ' + _doneUsd(d.amt) : '') + ' vs ' + rec;
  if (d.amt > 0 && d.sug > 0 && Math.abs(d.amt - d.sug) / d.sug > 0.05) return _doneUsd(d.amt) + ' vs ' + _doneUsd(d.sug);
  return '';
}

// The "vs ..." part takes the advised action's own colour (same as the Action button); the rest stays purple.
function _doneDiffHtml(diff, rec) { return escapeHtml(diff).replace(/ vs .*$/, m => _actSpan(m, _actColor(rec))); }

// 2026-12-31, user: the grid says what you did next to the ✅ date: code (the Action button's colour) and amount, then
// "vs ..." only where the advice differed -- "✅12/31 BS $2K vs $4K". Nothing recorded: the date alone.
function _doneDidHtml(d) {
  if (!d) return '';
  const did = String(d.did || '').toUpperCase(), rec = String(d.rec || '').toUpperCase();
  const amt = d.amt > 0 ? _doneUsd(d.amt) : d.shares > 0 ? Math.round(d.shares).toLocaleString() + 'sh' : '';
  let vs = '';
  if (did && rec && did !== rec) vs = ' vs ' + _actSpan(escapeHtml(rec), _actColor(rec));
  else if (d.amt > 0 && d.sug > 0 && Math.abs(d.amt - d.sug) / d.sug > 0.05) vs = ' vs ' + _doneUsd(d.sug);
  const what = did ? _actSpan(escapeHtml(did), _actColor(did)) : d.side === 'SELL' ? 'Sold' : d.side === 'BUY' ? 'Bought' : '';
  return (what ? ' ' + what : '') + (amt ? ' ' + amt : '') + vs;
}

function _actionTagHtml(r, noOver, words) {   // words: cards and popups keep text; the grid shows icons
  const ai = r._actionInfo;
  const nl = String.fromCharCode(10);
  // 2026-12-16, user: Done earlier today, and the call now asks for more (or the opposite) -- the stock is back; say so.
  const pa = r.prior_action, pacc = (pa && pa.accounts) || [];
  if (pa && pa.user_action === 'DONE' && pacc.length && (!r._ctxAcct || pacc.includes(r._ctxAcct) || pacc.includes('*'))) {
    const now = String(r.final_code || '').toUpperCase();
    return `<div class="action-tag" style="margin-top:1px;font-size:9px;font-weight:700;color:#7c3aed;white-space:nowrap;" title="${escapeHtml('• You marked this Done earlier today, when the call was ' + pa.call_code + nl + '• The call is now ' + now)}">`
      + `Done ${escapeHtml(pa.call_code)} earlier &middot; ${_actSpan('now ' + escapeHtml(now), _actColor(now))}</div>`;
  }
  const nowCall = ai && r.now_call ? ' &middot; ' + _actSpan('now ' + escapeHtml(r.now_call), _actColor(r.now_call)) : '';   // still actioned, call moved
  if (ai) {
    const det = (r.done_detail || {})[r._ctxAcct];
    const diff = det ? _doneDiff(det) : '';
    const tip = [
      ...(det ? [`• You did: ${det.did || '—'}${det.amt > 0 ? ' ' + _doneUsd(det.amt) : ''}${det.shares > 0 ? ', ' + Math.round(det.shares).toLocaleString() + ' sh' : ''}${det.price > 0 ? ' at ' + fmtUsd(det.price) : ''}`,
                  `• Advised when you clicked: ${det.rec || '—'}${det.did === det.rec && det.sug > 0 ? ' ' + _doneUsd(det.sug) : ''}`] : []),
      `• You ${ai.doneOnly ? 'marked this Done' : ai.label.toLowerCase()} on ${ai.date}`,
      ...((ai.bq || ai.sq) ? [`• Today: ${ai.bq ? 'bought ' + Math.round(ai.bq).toLocaleString() + ' sh' : ''}${ai.bq && ai.sq ? ', ' : ''}${ai.sq ? 'sold ' + Math.round(ai.sq).toLocaleString() + ' sh' : ''}`] : []),
      '• The row stays in place, dimmed',
      '• The signal itself is unchanged',
      ...(ai.over ? [`• Over its max: ${ai.over} (sizing still says trim)`] : []),
      ...(ai.doneOnly ? [words ? '• Click this tag twice to undo Done' : '• To undo: open the card, then "Remove it"'] : []),
    ].join(nl);
    // 2026-12-31, user: no undo on the grid tag (the card has "Remove it"); cards and popups keep the two-click undo
    return `<div class="action-tag" ${ai.doneOnly && words ? `data-done-undo="${escapeHtml(r.tos_symbol)}"${r._ctxAcct ? ` data-done-acct="${escapeHtml(r._ctxAcct)}"` : ''}` : ''} `
      + `style="margin-top:1px;font-size:9px;font-weight:700;color:#7c3aed;white-space:nowrap;${ai.doneOnly && words ? 'cursor:pointer;' : ''}" title="${escapeHtml(tip)}">`
      + (words
         ? `${escapeHtml(ai.label)} ${escapeHtml(fmtMD(ai.date) || '')}${_doneDidHtml(det)}${nowCall}${ai.doneOnly ? ' ✎' : ''}`      // 2026-12-31: cards say what you did too
         // one text run, same size, so date, code and amounts sit on one line (the icon's own small date sat higher)
         : riEmoji('✅', tip) + '<span style="vertical-align:middle;">' + escapeHtml(fmtMD(ai.date) || '') + _doneDidHtml(det) + nowCall + '</span>')
      + (ai.over && !noOver ? '<br>' + (words ? `<span style="color:#b45309;">over max ${escapeHtml(ai.over)}</span>` : riDrawn('over', 'Over its max: ' + ai.over)) : '')
      + `</div>`;
  }
  const code = (r.final_code || '').toUpperCase();
  if ((code === 'SA' || code === 'SS' || code === 'STM') && r.last_bought_date) {
    const day = r.as_of_date || state.date;
    const ago = Math.round((new Date(day) - new Date(r.last_bought_date)) / 86400000);
    const tip = [`• Last bought ${r.last_bought_date}` + (ago > 0 ? ` (${ago} day${ago === 1 ? '' : 's'} ago)` : ''),
                 '• Context only: the signal is unchanged'].join(nl);
    return `<div class="action-tag action-tag-ctx" style="margin-top:1px;font-size:9px;font-weight:600;color:#94a3b8;white-space:nowrap;" title="${escapeHtml(tip)}">`
      + (words ? `Bought ${escapeHtml(fmtMD(r.last_bought_date) || '')}` : riBought(fmtMD(r.last_bought_date) || '', 'You last bought this on ' + (fmtMD(r.last_bought_date) || '') + '.\n' + tip)) + '</div>';
  }
  return '';
}

// Per-row decoration shared by the Actionable grid and the Dashboard popups (moved out of loadActionable, unchanged):
// asset class, RR position and the AMT$ figure keyed off the resolved Final Call.
function prepareActionableRow(r) {
  r._assetClass = _normAssetClass(r.real_asset_class);
  // RR column sort key (2026-08-12) — same formula _buildRowEl's rrBarHtml
  // already computes for the bar's tick position, hoisted here so the RR
  // header can sort by it (0 = at LRR, 100 = at TRR) without duplicating
  // the formula at render time.
  {
    const lrrN = r.lrr != null ? Number(r.lrr) : null;
    const trrN = r.trr != null ? Number(r.trr) : null;
    const lastN = r.last_price != null ? Number(r.last_price) : null;
    r._rrPos = (lrrN != null && trrN != null && lastN != null && trrN !== lrrN)
      ? Math.round(Math.max(0, Math.min(100, (lastN - lrrN) / (trrN - lrrN) * 100)))
      : null;
  }
  const act = (r.consolidated_action || '').toUpperCase();
  // 2026-09-12: AMT$ now keys off the RESOLVED Final Call (r.final_code)
  // when the server has computed one, not the raw Source action. A
  // Source-vs-Technical flip or veto -- e.g. Source=INCREASE but
  // Technical is in a sell zone (badge flips to SS), or a buy/reduce
  // vetoed down to HOLD -- used to leave AMT$ showing the raw Source's
  // dollar figure: a buy-direction $ under a SELL badge, or a nonzero $
  // under a HOLD badge. See docs/actionable_logic.md. Rows without a
  // final_code yet (pre-migration fallback) keep the original
  // consolidated_action-based math below, unchanged.
  _setRowAmt(r, (typeof _pickedAccountShort === 'function') ? _pickedAccountShort() : '');
}

// 2026-11-25, user: suggested amounts belong to ONE account and are never added. drv_account_size computes each
// account's buy / sell (etl/account_sizing.py); the screen only picks the right one.
//   r._amt     the picked account's amount for the Final Call's side; null when no account is picked (not shown)
//   r._amtAny  the largest single-account amount -- ordering and "is there anything to do" only, never displayed
function _acctTradeAmt(a, side) { return Number(side === 'sell' ? a.sell : side === 'buy' ? a.buy : 0) || 0; }
function _setRowAmt(r, acctShort) {
  const side = finalCall(r).side;
  const L = r.account_sizes || [];
  r._amtAny = L.reduce((m, a) => Math.max(m, _acctTradeAmt(a, side)), 0);
  const a = acctShort ? L.find(x => x.name === acctShort) : null;
  r._amt = acctShort ? (a ? _acctTradeAmt(a, side) : 0) : null;
  // amounts missing (built by an older run): never treat that as "nothing to do"
  r._amtUnknown = (side === 'buy' || side === 'sell') && L.some(x => x.computed === false);
}
// "IRA: holds $7k · sell $3k" -- one line per account (Action popup, detail window).
function _acctTradeLines(row, side, onlyShort) {
  const trading = side === 'buy' || side === 'sell';
  return (row.account_sizes || []).filter(a => !onlyShort || a.name === onlyShort).map(a => {
    const amt = _acctTradeAmt(a, side);
    // a call with nothing to do in this account shows "Act $0" (hover says why); non-holders stay blank unless picked
    const act = (trading && a.computed === false) ? 'Act $—'
      : amt > 0 ? 'Act $' + _amtK(amt) : (trading && (Number(a.held) > 0 || onlyShort) ? 'Act $0' : '');
    return { name: a.name, held: Number(a.held) || 0, min: Number(a.min) || 0, max: Number(a.max) || 0,
             unit: Number(a.unit) || 0, amt, act, over: !!a.over,
             why: amt > 0 || !act ? '' : a.computed === false ? _zeroWhy(a, side) : _zeroLead(_zeroWhy(a, side), '$0: '),
             plan: _planLine(row.tos_symbol, side, a.name) };
  });
}

// Normalize real_asset_class into a small set of display/filter buckets --
// used for r._assetClass (Asset Class filter chips/dropdown), independent
// of the Portfolio Mix pies this was originally extracted alongside.
// 2026-09-01 BUGFIX: got left behind in web/portfolio_mix.js when that
// script's tag was removed from actionable.html (side panel removal,
// "remove the side panel from actionable screen altogether") -- broke the
// whole page load ("Failed to load actionable: _normAssetClass is not
// defined") since this is called from the main row-normalization loop
// below, not from anything Portfolio-Mix-specific. Restored here directly
// rather than re-adding the whole portfolio_mix.js script tag just for
// these two small definitions -- same "duplicate small helpers per page"
// convention this file's own _quadColor (vs. app.js's copy) already uses.
const _ASSET_CLASS_ALIAS = {
  'domestic equities': 'Equities', 'global equities': 'Equities',
  'international equities': 'Equities', 'emerging markets equities': 'Equities',
  'equities': 'Equities',
  'us fixed income': 'Fixed Income', 'domestic fixed income': 'Fixed Income',
  'fixed income': 'Fixed Income',
  'foreign currencies': 'FX', 'foreign currency': 'FX', 'fx': 'FX',
  'commodities': 'Commodities',
  'crypto': 'Crypto',
  'gold': 'Gold',
  'cash': 'Cash',
};

function _normAssetClass(raw) {
  if (!raw) return 'Unclassified';
  const key = String(raw).trim().toLowerCase();
  return _ASSET_CLASS_ALIAS[key] || raw;
}

// True when a row should be parked in the Watchlist band instead of Tier 1.
// Held rows are never gated — this only governs *initiating* new positions.
// TASK_122: Technical decides WHEN (entry timing), Sources decide WHAT
// (conviction) — a source listing alone (however fresh) never promotes an
// unheld buy out of the gate. The former "new arrival" bypass (any row whose
// winning source's snapshot_date == the row's own as_of_date skipped the
// gate once) leaked daily-refreshing sources like RR/CALL, which re-stamp
// snapshot_date every day, permanently out of the Watchlist band even with
// blank Technical (confirmed case: FAB). Removed — see _isNewSnapshot() for
// the display-only "NEW" pill that replaces it inside the band.
// 2026-09-19 -- checks row.consolidated_action (the raw Sources-side call)
// instead of _chipAction(row) (the reconciled Final Call). _chipAction only
// reports 'ADD' when finalCall's code is BMN, which itself already requires
// Technical to be in a buy state (tech_is_buy/tech_is_buy_min in
// _compute_final_call) -- so "reconciled action is ADD" and "Technical NOT
// yet confirming" could never both be true at once, and this gate silently
// matched zero rows on every date. User: "actionable screen -> WL -> ...
// why is not displaying anything?" Checking the Sources call directly (does
// a source want to buy this unheld symbol) against Technical separately is
// what this gate was actually meant to do.
function _buyNoiseGated(row) {
  if (row.held_today) return false;
  if ((row.consolidated_action || '').toUpperCase() !== 'ADD') return false;
  const tech = (row.rr_action || '').toUpperCase();
  return _ENTRY_RIPE_TECH.indexOf(tech) === -1;
}

// TASK_122: display-only "NEW" pill inside the Watchlist band — never used
// to gate/promote a row. True when the winning source's underlying
// snapshot_date equals the current anchor date (the source data just landed
// for the date being viewed).
function _isNewSnapshot(row) {
  const snap = _winningSnapshot(row);
  const anchor = state.anchorDate || state.date;
  return !!snap && !!anchor && snap === anchor;
}

// 2026-10-01, user: "have actioned today -- for both Buy or Sell -- and they move to
// the bottom" + "display Bought 10/1 for all SELL actions". Display only; never
// changes the Final Call.
//  * Actioned today = you bought or sold the symbol on the screen's date (Schwab/
//    Fidelity files or a share-count change; server-side api/_recent_buys.py) OR
//    you marked the row Done. Such a row is tagged ("Bought 10/1" / "Sold 10/1" /
//    "Traded 10/1" / "Done 10/1") and dimmed in place (the old Trade-view
//    "Actioned today" band no longer exists). Over-max rows keep an
//    "over max $X" note. Never applies to SELL ALL or a breached stop.
//  * Every sell-signal row also shows a quiet gray "Bought <date>" tag when you
//    bought the symbol in the last 60 days (context only; no parking).
// Symbols the user moved back to the main list for a given session day; kept in
// localStorage so a refresh doesn't re-park them (resets naturally on the next day).
function _unparkedSet(day) {
  if (!state.unparkedSyms || state.unparkedDay !== day) {
    state.unparkedDay = day;
    try { state.unparkedSyms = new Set(JSON.parse(localStorage.getItem('act_unparked_' + day) || '[]')); }
    catch (e) { state.unparkedSyms = new Set(); }
  }
  return state.unparkedSyms;
}

function _actionedInfo(r) {
  const code = (r.final_code || '').toUpperCase();
  // 2026-10-02: an explicit Done click still counts on SELL ALL / breached-stop rows
  // (the exclusion is only for auto-detected trades, not the user's own decision).
  if ((r.stop_breached || code === 'SA') && !r.done_today) return null;
  // "Today" = the current market session (server: r.session_day), not the screen/anchor
  // date, which lags during the day. Null on older dates picked in the date picker.
  const day = r.session_day;
  if (!day) return null;
  if (_unparkedSet(day).has(r.tos_symbol)) return null;   // user moved it back to the main list
  const b = r.last_bought_date === day;
  const sd = r.last_sold_date === day;
  const done = !!r.done_today;
  if (!b && !sd && !done) return null;
  // per account only (2026-11-25): "IRA $1,200" for each account over its own max
  const over = _acctOver(r).map(a => `${a.name} ${fmtUsd((a.over_held ?? a.held) - a.max)}`).join(', ');
  // Exact wording from the server (api/_recent_buys.py::classify_today): new position vs
  // adding, sold some vs sold all. Falls back to the plain buy/sell/done wording.
  const KIND = { bought_new: 'Bought', bought_more: 'Bought more', sold_some: 'Sold some',
                 sold_all: 'Sold all', traded: 'Traded' };
  const label = KIND[r.trade_kind_today] || ((b && sd) ? 'Traded' : b ? 'Bought' : sd ? 'Sold' : 'Done');
  return { label, date: day, over, doneOnly: !b && !sd, bq: r.bought_qty_today, sq: r.sold_qty_today };
}

// Find the winning source's entry inside the source_actions JSONB.
// `sourceActions` may be the parsed array or a JSON string.
function _winningSourceEntry(row) {
  let sa = row.source_actions;
  if (typeof sa === 'string') {
    try { sa = JSON.parse(sa); } catch (_) { sa = []; }
  }
  if (!Array.isArray(sa) || !sa.length) return null;
  const want = (row.winning_source || '').toString();
  return sa.find(s => (s.source || s.source_code || '') === want) || sa[0];
}

// Snapshot date of the winning source's underlying record (ISO string).
function _winningSnapshot(row) {
  const e = _winningSourceEntry(row);
  return (e && e.snapshot_date) ? e.snapshot_date : null;
}

const _TECH_BUY  = new Set(['BM', 'BS', 'BMN', 'BR']), _TECH_SELL = new Set(['SA', 'STM', 'SS', 'SO']);
