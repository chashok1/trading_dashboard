/* macro_areas.js — Macro read card for /actionable (TASK_78/TASK_85/TASK_116).
 *
 * Self-contained; reads GET /api/macro-areas?date=<D>.
 *
 * Renders:
 *   - Compact side-rail rows into #macroRailAreas (TASK_85 primary display)
 *   - Full-width collapsible card into #macroReadCard if present (legacy)
 *
 * Per-row compact layout (side rail, TASK_116 consolidation, refined by
 * several user requests through 2026-07-04 — see
 * docs/market_panel_consolidation_design.md):
 *
 *   Regular area row:
 *     [quad glyph][SYM] ... [Td][Tn][range bar+tick][candle][%chg chip]
 *   Td/Tn/range-bar/candle/%chg are grouped into one `.msr-data-cluster`
 *   flex unit (tight 2px internal gap) with `margin-left:auto` on the
 *   WHOLE cluster, not the chip alone — so the group stays packed together
 *   and is pushed flush to the row's right edge as a unit; the free space
 *   lands between SYM and the cluster, not inside it.
 *
 *   Volatility (gauge) row:
 *     [quad glyph][SYM zone-colored] ... [gauge badge, centered]
 *       ... [volBar][candle][%chg chip] (flush right)
 *   `.msr-gauge-wrap` (flex:1, justify-content:center) sits between SYM and
 *   the trailing `.msr-vol-cluster` (volBar+candle+%chg, no auto-margin of
 *   its own) — the wrap absorbs all the row's free space and centers the
 *   badge inside it, which also has the side effect of pushing the
 *   vol-cluster flush right (matching the other panels), since nothing
 *   else in the row competes for that leftover space.
 *
 *   Sectors row (own rail section) — different anatomy, only change here is
 *   railRangeBar(..., showPct=false): the trailing "NN%" range-bar label is
 *   suppressed and the symbol/sector name column grows to fill that freed
 *   space instead (`.msr-name` is already flex:1; `.msr-etf-row .msr-name-
 *   tick` gets a scoped override for the same effect in the ETF sub-row,
 *   which otherwise uses the fixed-width `.msr-name-tick`).
 */
(function () {
  'use strict';

  /* ── utilities ──────────────────────────────────────────────────────── */
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;',
                 '"': '&quot;', "'": '&#39;' }[c];
      });
  }

  // Wraps _common.js's symbolLink() defensively (same guard style this file
  // already uses for window.mtTip below) -- Yahoo Finance quote-page link on
  // the member symbol text, no separate icon. `desc` (the friendly name
  // already shown as the row's display text, e.g. "Gold" for /GC) prints
  // ahead of "Open ... on Yahoo Finance" in the hover title when it differs
  // from the raw symbol -- user: "for symbols -> popover -> add company
  // names before saying open in finance."
  function symLink(html, sym, desc) {
    return (typeof window.symbolLink === 'function') ? window.symbolLink(html, sym, desc) : html;
  }

  function fmtPct(v, digits) {
    if (v === null || v === undefined) return '—';
    return (v * 100).toFixed(digits === undefined ? 0 : digits) + '%';
  }

  /* ── Td / Tn diagonal arrows ──────────────────────────────────────── */
  /* val: >0 up (↗), <0 down (↘), 0 flat (–), null/undefined = no data at
     all for this symbol (e.g. Dollar/DXY has no Trade/Trend value) -- that
     case renders BLANK, not a "Td–" placeholder. Still keeps the fixed
     22px .msr-dur box (styles.css) so columns line up; just nothing in it.
     User: "Just replace with blanks when there is no values for TD and TN
     ex: Dollar." (Labels print normally whenever there IS a value.) */
  function durArrow(val, label) {
    if (val === null || val === undefined) {
      return '<span class="msr-dur" title="' + esc(label) + ': no data"></span>';
    }
    if (val > 0) {
      return '<span class="msr-dur msr-dur-up" title="' + esc(label) + ' up">' +
        esc(label) + '&#8599;</span>';
    }
    if (val < 0) {
      return '<span class="msr-dur msr-dur-down" title="' + esc(label) + ' down">' +
        esc(label) + '&#8600;</span>';
    }
    return '<span class="msr-dur msr-dur-flat" title="' + esc(label) + '">' + esc(label) + '&ndash;</span>';
  }

  /* ── ETF proxy sub-row (single sector ETF: price/%chg/Td/Tn/Risk Range) ── */
  // Symbol-name color, same convention as rrTape's chips (market_bar.js
  // outlookBg): color by RR outlook, falling back to muted gray when there
  // isn't one.
  function _nameColor(outlook) {
    if (!outlook) return '#888';
    var c = window.outlookColor ? window.outlookColor(outlook) : 'inherit';
    return (c && c !== 'inherit') ? c : '#888';
  }

  // Zone color for Volatility members (TASK_116) — same palette as rrTape's
  // chipHtml zoneColor: investable=green, chop=amber, elevated=red. Used to
  // color the volatility SYMBOL name (not outlook) so an investable VIX
  // reads green on the rail the same way it does on the mini-tape.
  function _zoneColor(zone) {
    if (zone === 'investable') return '#1d9e75';
    if (zone === 'chop')       return '#eab308';
    if (zone === 'elevated')   return '#e5484d';
    return '#888';
  }

  // 7×14 mini candle, reusing market_bar.js's SVG builder via the shared
  // mtTip API (window.mtTip.candleSvg) — no duplicate candle-drawing code.
  // 2026-09-23, user-directed: "2 year treasury -> align the value and
  // range bar with others in that panel (it doesn't have candle stick like
  // others, that is skewing)" -- candleSvg() returns nothing for a
  // degenerate/flat OHLC (DGS2:FRED's open=high=low=last, since the RR-
  // sourced quote override has no real intraday range) -- that missing
  // element shrank the row's .msr-data-cluster, and since the cluster is
  // right-anchored (margin-left:auto on .msr-row), everything before the
  // candle (price, range bar) shifted right relative to rows that DO get a
  // candle. Always reserving its 7px slot -- present or not -- keeps every
  // row's cluster the same total width regardless of candle content, same
  // principle as .msr-dur's fixed-width-even-when-empty spans.
  function _candleHtml(m) {
    var svg = (window.mtTip && window.mtTip.candleSvg)
      ? (window.mtTip.candleSvg(m.open, m.high, m.low, m.last) || '')
      : '';
    return '<span class="msr-candle-slot">' + svg + '</span>';
  }

  // 2026-09-24, user-directed: "% and $ radio buttons in the header -- if i
  // choose $ display the actual value instead (with same colors, no
  // change)", then a 3rd option added: "add one more radio button 'Price',
  // use that for price, use $ for dollar change" -- one global toggle (not
  // per-panel) covering every rail panel + the Accounts panel, since they
  // all render through this one chip helper. 'pct' = %chg (default),
  // 'price' = the symbol's current price, 'dollar' = the $ change (net_chng,
  // NOT price -- see _chipCompactDollarChg). _chgMode persists across
  // reloads (localStorage) the same way _railSort's per-panel choices
  // persist in memory. Color logic is untouched by any of this -- still
  // driven by pct's up/down/flat sign regardless of which text is printed.
  var _CHG_MODE_KEY = 'macroRailChgMode';
  var _CHG_MODES = { pct: 1, price: 1, dollar: 1, macro: 1, held: 1, perf: 1, vol: 1, rng: 1, pk: 1, ext: 1 };   // rng (2026-11-10): every rail row shows Pos / Lo / Hi (where the price sits in its risk range)   // vol (2026-10-19): every rail row shows Prem / vs / Wk / M / Rk (options vol vs actual vol) instead of the usual cluster   // perf (2026-10-19): every rail row shows Day / 1WK / 3W / 3M pills instead of candle + chg + Td/Tn + range bar   // held (2026-10-17, Accounts): the chip shows the $K held in the stock   // macro (2026-10-16): chips stay %, the marker slot shows the macro stance
  // 2026-09-30, user-directed: "radio buttons should control its own
  // panels" -- one independent mode per radio group: 'rail' (Macro Rail
  // header -> every rail panel), 'accounts', 'sss' (Signal Strength rows).
  // _chgMode is the mode for the panel currently being rendered (set by
  // _useMode before each render).
  // 2026-10-17, user-directed: ONE chip-mode radio set (% / $ / Price / Act / Hld) in the Macro Rail header now controls every rail
  // panel ('rail'). Accounts and Signal Strength keep only a view toggle (Rows / Sect / Style): 'accounts' / 'sss'.
  var _MODE_KEYS = { rail: _CHG_MODE_KEY, accounts: 'macroRailChgMode_accounts', sss: 'macroRailChgMode_sss' };
  var _MODE_OF_AREA = {};   // unused now: every area follows the 'rail' chip mode
  var _modes = {};
  Object.keys(_MODE_KEYS).forEach(function (g) {
    var v = null;
    try { v = localStorage.getItem(_MODE_KEYS[g]); } catch (e) {}
    if (g === 'rail') { _modes[g] = _CHG_MODES[v] ? v : 'pct'; return; }
    // view groups: older saved values were chip modes (they meant "rows")
    _modes[g] = (v === 'cards' || v === 'style' || v === 'rows' || v === 'list') ? v : (_CHG_MODES[v] ? 'rows' : (g === 'sss' ? 'cards' : 'rows'));
  });
  var _chgMode = _modes.rail;
  var _macroOn = false;   // true while rendering with the 'Act' radio selected
  var _perfOn = false;    // true while rendering with the 'Perf' radio selected
  var _volOn = false;     // true while rendering with the 'Vol' radio selected
  var _rngOn = false;     // true while rendering with the 'Rng' radio selected
  var _extOn = false;     // true while rendering with the 'Ext' radio selected
  var _pkOn = false;      // true while rendering with the 'Peak' radio selected (2026-12-09)
  function _useMode() {
    var m = _modes.rail;
    _macroOn = (m === 'macro');
    _perfOn = (m === 'perf');
    _volOn = (m === 'vol');
    _rngOn = (m === 'rng');
    _extOn = (m === 'ext');
    _pkOn = (m === 'pk');
    _chgMode = (m === 'macro' || m === 'perf' || m === 'vol' || m === 'rng' || m === 'pk' || m === 'ext') ? 'pct' : (m || 'pct');
  }
  // Radio group picks the view too: Accounts shows rows unless 'cards';
  // Signal Strength shows cards only when 'cards', rows otherwise.
  // 2026-09-30 -- 'style' option: same cards, grouped by equity style tag.
  // Bands carry data-view (rows|cards|style); bodies declare which views they
  // serve via data-vb (styles.css .msr-band-views).
  function _applyViews() {
    var a = document.getElementById('macroAccountsBand');
    if (a) a.setAttribute('data-view', _modes.accounts === 'style' ? 'style' : _modes.accounts === 'cards' ? 'cards' : 'rows');
    var b = document.getElementById('marketReadSectorsBand');
    if (b) b.setAttribute('data-view', _modes.sss === 'style' ? 'style' : _modes.sss === 'cards' ? 'cards' : 'rows');
  }

  // Solid %chg chip (tape convention, TASK_116) — replaces the plain colored
  // % text. Honors the member `inverted` flag (HY/HYSPRD: rising = risk-off
  // = red), same convention as market_bar.js's dirClass/INVERTED.
  // opts.price / opts.dollarChg (2026-09-24): the row's already-formatted
  // price / $-change strings (see railAreaRow's two call sites) -- one of
  // them is shown instead of the %chg text depending on _chgMode. Falls
  // back to the % text whenever the mode's own value is unavailable for
  // this member, so a missing price/$chg never blanks the chip.
  function _chgChipHtml(pct, inverted, opts) {
    if (pct === null || pct === undefined) return '<span class="msr-chg"></span>';
    var n = Number(pct);
    var flat = Math.abs(n) < 0.001;
    var up = !flat && (inverted ? n < 0 : n > 0);
    var down = !flat && (inverted ? n > 0 : n < 0);
    var bg = up ? 'var(--pct-up,#0f9d58)' : down ? 'var(--pct-down,#e5484d)' : 'var(--pct-flat,#8a93a6)';   // global %chg pill palette (:root in styles.css) -- 2026-10-19
    opts = opts || {};
    var altTxt = _chgMode === 'price' ? opts.price
               : _chgMode === 'dollar' ? opts.dollarChg
               : _chgMode === 'held' ? opts.held
               : null;
    if (_chgMode === 'held' && altTxt == null && !opts.pctOnly) { altTxt = '–'; bg = '#bbb'; }   // not held: dash, grey
    var txt = altTxt != null ? altTxt
            : flat ? '0.0%' : (n > 0 ? '+' : '') + n.toFixed(1) + '%';
    var cls = 'msr-chg' + (altTxt != null ? ' msr-chg-alt' : '');
    var ttl = (_chgMode === 'held' && opts.heldTip) ? ' title="' + esc(opts.heldTip) + '"'
            : (opts.tip ? ' title="' + esc(opts.tip) + '"' : '');
    return '<span class="' + cls + '" style="background:' + bg + ';"' + ttl + '>' + esc(txt) + '</span>';
  }

  // Friendly display name for a non-gauge member (2026-07-04) — ref_macro_
  // area.label is a per-row column that's the AREA's own label repeated for
  // most members (stocks/ETFs: already-readable tickers, left alone) but a
  // genuine override for cryptic ones (futures /XX, $-index tickers, FRED/
  // CGI-suffixed yields, foreign indices — e.g. '/GC' -> 'Gold'). Detect a
  // real override by checking it differs from the area's own label; only
  // then prefer it over the raw symbol.
  function _memberDisplayName(m, area) {
    return (m.label && m.label !== area.label) ? m.label : m.symbol;
  }

  // Native title-attribute tooltip for the compact row (symbol/price/%chg/
  // outlook) — the anatomy no longer shows a separate price column (tape
  // convention: price lives in the hover, only %chg is a visible chip).
  // Includes both the friendly name (if the row is showing one) and the raw
  // symbol, so a renamed row like "Gold" doesn't lose its "/GC" identity.
  // 2026-10-19, user-directed: hovering a %chg pill lists the day's Open / High / Low / Current (plus the change and the prior close).
  // Curve members (10Y / 30Y) are stored x10 -- shown as a real yield %.
  function _ohlcTip(m, displayName) {
    var NL = String.fromCharCode(10), curve = m.role === 'curve';
    var f = function (v) {
      if (v === null || v === undefined || !isFinite(v)) return '--';
      var x = curve ? v / 10 : v;
      return curve ? x.toFixed(3) + '%' : x.toLocaleString('en-US', { minimumFractionDigits: Math.abs(x) >= 1000 ? 1 : 2, maximumFractionDigits: Math.abs(x) >= 1000 ? 1 : 2 });
    };
    var L = [(displayName && m.symbol && displayName !== m.symbol) ? displayName + ' (' + m.symbol + ')' : (m.symbol || '')];
    var pc = m.pct_change;
    L.push('• Day change: ' + (pc == null ? '--' : (pc > 0 ? '+' : '') + Number(pc).toFixed(2) + '%') +
           (m.net_chng != null ? ' (' + (m.net_chng > 0 ? '+' : '') + f(m.net_chng) + ')' : ''));
    L.push('• Open: ' + f(m.open));
    L.push('• High: ' + f(m.high));
    L.push('• Low: ' + f(m.low));
    L.push('• Current: ' + f(m.last));
    if (m.last != null && m.net_chng != null) L.push('• Prev close: ' + f(m.last - m.net_chng));
    return L.join(NL);
  }
  function _rowTitle(m, displayName) {
    var parts = [];
    if (displayName && m.symbol && displayName !== m.symbol) {
      parts.push(displayName + ' (' + m.symbol + ')');
    } else if (m.symbol) {
      parts.push(m.symbol);
    }
    var priceTxt = _fmtPrice(m.last);
    if (priceTxt !== null) parts.push(priceTxt);
    if (m.pct_change !== null && m.pct_change !== undefined) {
      parts.push((m.pct_change > 0 ? '+' : '') + Number(m.pct_change).toFixed(2) + '%');
    }
    if (m.outlook) parts.push(m.outlook);
    // 2026-08-31 -- raw Trade/Trend $ values (the row already shows their
    // direction as Td/Tn arrows -- see durArrow() -- this adds the actual
    // numbers) + Actionable's final_action (post-suppression -- NOT
    // consolidated_action, see the MSFT investigation this session) where
    // one exists. User: "for hover/popovers can i see this data (Trade/
    // Trend values and action)?"
    if (m.trade_val !== null && m.trade_val !== undefined) {
      parts.push('Td ' + _fmtPrice(m.trade_val));
    }
    if (m.trend_val !== null && m.trend_val !== undefined) {
      parts.push('Tn ' + _fmtPrice(m.trend_val));
    }
    if (m.action) parts.push(m.action);
    // 2026-09-01 -- Hedgeye risk range for curve-role members (10Y/30Y
    // Treasury in Rates & Duration -- TNX/TYX's own 10x-yield convention,
    // converted back to a real %) -- the position-in-range bar stays off
    // (that formula doesn't apply to a yield index), but the range itself
    // is real Hedgeye data that was never surfaced anywhere before. User:
    // "in HE risk ranges, i get 10 year risk range 30 year risk range.
    // can we display that (RR) in Rates & Duration panel?"
    if (m.curve_lrr_pct != null && m.curve_trr_pct != null) {
      parts.push('RR ' + m.curve_lrr_pct.toFixed(2) + '%–' + m.curve_trr_pct.toFixed(2) + '%');
    }
    return parts.join(' — ');
  }

  // 6-caret MacroNet breakdown shown before the symbol (replaces the old
  // single monthly-score glyph, 2026-08-27) — 60D window, this/next/
  // following month, Qtr, Next Qtr: the same 6 legs, same glyph set
  // (▲/▼/→, green/red/grey) as the Actionable grid's Category Drivers
  // caret rows (web/actionable.js ~line 690: `st > 0 ? '▲' : st < 0 ? '▼'
  // : '→'`), sourced from api/routers/macro_areas.py::_macro6_from_detail
  // (per-member `macro6`). All 6 on ONE line (user: "same way ... same
  // sizes all on the same line with same ratio, but smaller") — same
  // glyph/color proportions as that reference, just shrunk to font-size
  // 5px so 6 fit ahead of the symbol name instead of Category Drivers'
  // one-per-row layout. Hover -> bulleted popover with the full breakdown
  // (label/quad/weight/value per leg), same Rich Tooltips convention as
  // the rest of the app (structured list, not a flat string — a native
  // title= attribute can't render that, hence the custom popover below
  // instead of just a longer title=).
  // 3rd element: true = the "headline" legs (60D window = the blended
  // summary of the 3 months; Qtr = the live current-quarter leg, as
  // opposed to Next Qtr's often-~0%-weight preview) render bigger than
  // the 4 supporting-detail legs. User: "60D and Qtr should be bigger
  // than the others."
  var _MACRO6_ORDER = [
    ['window',   '60D window', true],
    ['month1',   'This month', false],
    ['month2',   'Next month', false],
    ['month3',   'Following month', false],
    ['qtr',      'Qtr', true],
    ['next_qtr', 'Next Qtr', false],
  ];
  var _macro6BySymbol = {};   // symbol -> macro6 obj, for the hover popover
  var _macro6DriversBySymbol = {};   // symbol -> drivers[] (Sector/Asset Class/Style), same popover

  function _macro6Dir(stance) {
    if (stance === null || stance === undefined) return { g: '→', c: '#9ca3af' };
    var n = Number(stance);
    if (n > 0) return { g: '▲', c: '#16a34a' };
    if (n < 0) return { g: '▼', c: '#dc2626' };
    return { g: '→', c: '#9ca3af' };
  }

  function _macro6CaretsHtml(macro6, sym, drivers) {
    // Fixed-width empty slot when there's no data, so rows still line up
    // the same way the old single-caret slot did. A separate flex-item
    // sibling of .msr-name-tick (NOT nested inside it) -- text-overflow:
    // ellipsis on a container with mixed inline content (this caret strip
    // + the symbol text) measures unreliably, which is what was cutting
    // "S&P" down to just "S" while leaving visible slack before Td. Extra
    // margin-right beyond .msr-row's own gap:2px -- user: "add a space
    // after Carets and Symbol."
    if (!macro6 || !sym) {
      return '<span style="display:inline-block; width:20px; vertical-align:middle;"></span>';
    }
    _macro6BySymbol[sym] = macro6;
    _macro6DriversBySymbol[sym] = drivers;
    var cells = _MACRO6_ORDER.map(function (pair) {
      var leg = macro6[pair[0]];
      var dir = _macro6Dir(leg ? leg.stance : null);
      var big = pair[2];
      return '<span style="color:' + dir.c + '; font-size:' + (big ? '7px' : '5px') +
        '; line-height:1;">' + dir.g + '</span>';
    }).join('');
    return '<span class="mra-macro6" data-mra-sym="' + esc(sym) + '" ' +
      'style="display:inline-flex; align-items:center; gap:0.5px; margin-right:4px; ' +
      'vertical-align:middle; cursor:help;">' + cells + '</span>';
  }

  /* ── 6-caret popover (bulleted, per Rich Tooltips convention) ─────────── */
  var _macro6PopEl = null;
  function _macro6Pop() {
    if (_macro6PopEl) return _macro6PopEl;
    var el = document.createElement('div');
    el.id = 'mra-macro6-pop';
    // max-width widened + white-space:nowrap (2026-08-27) -- user: "increase
    // the popover width so everything fits in single lines." 230px wrapped
    // the longer leg/driver lines (e.g. "Following month (Q2) x41.7%:
    // +0.500 (2026-10)"); nowrap + a generous cap keeps every <li> on one
    // line instead of relying on natural wrap width guessing.
    el.style.cssText = 'display:none; position:fixed; z-index:3000; background:#fff; ' +
      'border:1px solid #d1d5db; border-radius:6px; box-shadow:0 4px 16px rgba(0,0,0,0.18); ' +
      'padding:8px 10px; font-size:10px; color:#1f2937; max-width:360px; white-space:nowrap; ' +
      'pointer-events:none;';
    document.body.appendChild(el);
    _macro6PopEl = el;
    return el;
  }
  function _macro6PopHtml(macro6, sym) {
    var lis = _MACRO6_ORDER.map(function (pair) {
      var leg = macro6[pair[0]];
      var dir = _macro6Dir(leg ? leg.stance : null);
      var label = (leg && leg.label) ? leg.label : pair[1];
      var quadTxt = (leg && leg.quad != null) ? ' (Q' + leg.quad + ')' : '';
      var wTxt = (leg && leg.w != null) ? ' ×' + Math.round(leg.w * 100) + '%' : '';
      var valTxt = (leg && leg.stance != null)
        ? (leg.stance >= 0 ? '+' : '') + leg.stance.toFixed(3) : '—';
      return '<li style="margin:2px 0;">' +
        '<span style="color:' + dir.c + ';font-weight:700;">' + dir.g + '</span> ' +
        '<strong>' + pair[1] + '</strong>' + esc(quadTxt) +
        '<span style="color:#94a3b8;">' + esc(wTxt) + '</span>: ' +
        '<span style="color:' + dir.c + ';font-weight:600;">' + esc(valTxt) + '</span>' +
        (label && label !== pair[1] ? ' <span style="color:#94a3b8;">(' + esc(label) + ')</span>' : '') +
        '</li>';
    }).join('');
    return '<div style="font-weight:700;margin-bottom:4px;">' + esc(sym) + ' — MacroNet legs</div>' +
      '<ul style="margin:0;padding-left:15px;list-style:disc;">' + lis + '</ul>' +
      _driversHtml(_macro6DriversBySymbol[sym]);
  }
  // Category Drivers (Sector/Asset Class/Style membership) -- same content
  // as the Actionable grid's MACRO-cell popover section of the same name
  // (api/routers/macro_areas.py::_category_drivers_for), added to this
  // popover too. User: "display the same popover that is just fixed on
  // dashboard screen carets popover." One bullet per membership: category/
  // sub-category, its weight, and a Q1-Q4 strip (green/red/grey per quad's
  // outlook) instead of a single caret -- there's no one "current quad"
  // baked into this popover the way the 6 MacroNet legs above have their
  // own per-leg stance, so the full 4-quad read is shown instead.
  function _driverQuadColor(v) {
    var u = (v || '').toUpperCase();
    if (u === 'BULLISH') return '#16a34a';
    if (u === 'BEARISH') return '#dc2626';
    return '#9ca3af';
  }
  function _driversHtml(drivers) {
    if (!drivers || !drivers.length) return '';
    var lis = drivers.map(function (dr) {
      var quads = ['quad1', 'quad2', 'quad3', 'quad4'].map(function (k, i) {
        var c = _driverQuadColor(dr[k]);
        return '<span title="Q' + (i + 1) + ': ' + esc(dr[k] || '?') + '" ' +
          'style="display:inline-block;width:6px;height:6px;border-radius:1px;' +
          'background:' + c + ';margin-right:1px;"></span>';
      }).join('');
      return '<li style="margin:2px 0;">' +
        '<strong>' + esc(dr.category) + '</strong>: ' + esc(dr.sub_cat) +
        ' <span style="color:#94a3b8;">(×' + dr.weight + ')</span> ' + quads +
        '</li>';
    }).join('');
    return '<div style="font-weight:700;margin:6px 0 4px;border-top:1px solid #e5e7eb;padding-top:4px;">' +
      'Category Drivers</div><ul style="margin:0;padding-left:15px;list-style:disc;">' + lis + '</ul>';
  }
  function _macro6Show(target, macro6, sym) {
    if (!macro6) return;
    var pop = _macro6Pop();
    pop.innerHTML = _macro6PopHtml(macro6, sym);
    pop.style.display = 'block';
    var rect = target.getBoundingClientRect();
    pop.style.top = (rect.bottom + 4) + 'px';
    pop.style.left = rect.left + 'px';
    requestAnimationFrame(function () {
      var vw = window.innerWidth, vh = window.innerHeight;
      var pr = pop.getBoundingClientRect();
      if (pr.right > vw - 8) pop.style.left = Math.max(8, vw - pr.width - 8) + 'px';
      if (pr.bottom > vh - 8) pop.style.top = Math.max(8, rect.top - pr.height - 4) + 'px';
    });
  }
  function _macro6Hide() {
    if (_macro6PopEl) _macro6PopEl.style.display = 'none';
  }
  // Delegated (rows are rebuilt via innerHTML on every refresh, so a
  // per-element listener would need re-attaching every render).
  document.addEventListener('mouseover', function (ev) {
    var el = ev.target.closest && ev.target.closest('.mra-macro6');
    if (!el) return;
    var sym = el.getAttribute('data-mra-sym');
    var macro6 = _macro6BySymbol[sym];
    if (macro6) _macro6Show(el, macro6, sym);
  });
  document.addEventListener('mouseout', function (ev) {
    var el = ev.target.closest && ev.target.closest('.mra-macro6');
    if (!el) return;
    if (ev.relatedTarget && el.contains(ev.relatedTarget)) return;
    _macro6Hide();
  });

  /* ── range bar (compact rail version) ──────────────────────────────── */
  // showPct (default true): the trailing "42%"-style label. railAreaRow's
  // regular rows (2026-07-04) pass false since the row is already dense with
  // the candle + Td/Tn + %chg chip; the tick + hover title (still present)
  // carry the same info. renderSectorsPanel's own row doesn't pass it, so
  // it keeps the label unchanged.
  //
  // vals (2026-09-01, user request -- "RR bar hover missing the actual
  // values, just says X% of range"): optional {last, lrr, trr} so the
  // title can show the real numbers instead of just the bare percentage --
  // same "SYM last — X% of range (LRR .. / TRR ..)" wording web/app.js's
  // Risk Dial SPX gauge already uses (parsed from its own detail string),
  // reused here verbatim for one consistent phrasing app-wide. Falls back
  // to the old bare-percentage title when vals/last/lrr/trr aren't
  // available (e.g. a gauge-role member with no RR line at all).
  function railRangeBar(rr_pos, hot_pct, cold_pct, showPct, vals) {
    if (rr_pos === null || rr_pos === undefined) {
      return '<span class="mra-muted" style="font-size:9px;">n/a</span>';
    }
    if (showPct === undefined) showPct = true;
    var actualPct = Math.round(rr_pos * 100);   // unclamped, for the label
    var pct    = Math.max(0, Math.min(1, rr_pos));
    var tickPx = Math.round(pct * 100);          // clamped, for bar positioning
    var isHot  = (hot_pct  !== null && hot_pct  !== undefined) ? (rr_pos >= hot_pct)  : (rr_pos >= 0.80);
    var isCold = (cold_pct !== null && cold_pct !== undefined) ? (rr_pos <= cold_pct) : (rr_pos <= 0.20);
    // 2026-09-23, user-directed: the tick used to share one "extreme" class
    // (red) for both ends of the range -- split into .hot/.cold so the
    // bottom (cold, near LRR) can get its own color (light bright green)
    // distinct from the top (hot, near TRR, still red). See styles.css's
    // own comment on .msr-rb-tick.cold.
    var tickCls = isHot ? ' hot' : isCold ? ' cold' : '';
    // 2026-09-30, user-directed: the tick's travel range is inset 3px at each
    // end so it never sits on top of the end dots (0% -> 3px, 100% -> width-3px).
    var tickPos = 'calc(3px + (100% - 6px) * ' + pct.toFixed(4) + ')';
    // 2026-09-30, user-directed: tiny solid dot at each end of the bar -- green
    // if today's edge >= the previous reading, red if lower (left = LRR, right
    // = TRR). No dot when there is no previous reading to compare.
    var dotL = '', dotR = '';
    if (vals) {
      var _dot = function (side, cur, prev) {
        if (cur == null || prev == null) return '';
        return '<span class="msr-rb-dot ' + side + (Number(cur) >= Number(prev) ? ' up' : ' dn') + '"></span>';
      };
      dotL = _dot('l', vals.lrr, vals.prev_lrr);
      dotR = _dot('r', vals.trr, vals.prev_trr);
    }
    var title = actualPct + '% of range';
    if (vals && vals.last != null && vals.lrr != null && vals.trr != null) {
      title = (vals.label ? vals.label + ' ' : '') + vals.last + ' — ' + actualPct +
        '% of range (LRR ' + vals.lrr + (vals.prev_lrr != null ? ' (was ' + vals.prev_lrr + ')' : '') +
        ' / TRR ' + vals.trr + (vals.prev_trr != null ? ' (was ' + vals.prev_trr + ')' : '') + ')';
    }
    return (
      '<div class="msr-rb-wrap">' +
        '<div class="msr-rb" title="' + esc(title) + '">' +
          dotL + dotR +
          '<div class="msr-rb-fill" style="width:' + tickPos + '"></div>' +
          '<div class="msr-rb-tick' + tickCls +
               '" style="left:' + tickPos + '"></div>' +
        '</div>' +
        (showPct ? '<span class="msr-pct">' + actualPct + '%</span>' : '') +
      '</div>'
    );
  }


  /* ── compact area row for side rail ────────────────────────────────── */
  // One row per member symbol, for every area (Volatility already worked this
  // way; every other area used to collapse to a single aggregate row — now
  // all of them break out individually, using the same per-member fields the
  // API already computes (member.trade/trend are already signed ints
  // matching durArrow; member.rr_pos is already a 0-1 fraction matching
  // railRangeBar), so no backend change was needed for this.
  function _fmtPrice(v) {
    if (v === null || v === undefined) return null;
    return v.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  }

  // 2026-09-23, user-directed ("USD, Rates & Duration -> i need to see the
  // actual price values. display the price between text and range bar with
  // small font"): plain .msr-price span (already existed, 8px, unused until
  // now) inserted between the symbol name and the Td/Tn+range-bar cluster in
  // railAreaRow below. role='curve' members (TNX:CGI/TYX:CGI/DGS2:FRED) are
  // stored in the internal x10 "index level" scale (see etl/derive.py's
  // reverse-symbol scale-fix) -- showing that raw number (e.g. "47.6") isn't
  // an "actual price" a person recognizes, so those divide back down and
  // print as a real yield ("4.76%") instead.
  function _railPriceTxt(m) {
    if (m.last == null) return null;
    if (m.role === 'curve') return (m.last / 10).toFixed(2) + '%';
    return _fmtPrice(m.last);
  }

  // $-mode chip text (2026-09-24). The chip's fixed width was built for a
  // 6-char %chg ("-99.9%") — a full "$1,234.5"-style price (leading "$",
  // thousands comma) was overflowing that box and spilling past the panel
  // edge, per user report ("too much buffer ... pushing it outside the
  // panel"). No "$" prefix, no thousands separator, and 0 decimals once the
  // value clears 1000 (SPX/BTC-sized numbers don't need the extra decimal
  // digit) keeps this close to the same length range as the %chg text it
  // replaces. Curve members already print a compact "N.NN%" yield via
  // _railPriceTxt — left as-is, nothing to shrink there.
  function _chipCompactPrice(v) {
    if (v === null || v === undefined) return null;
    var digits = Math.abs(v) >= 1000 ? 0 : 1;
    return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }
  // Amount held in the stock, compact for the 46px chip: $850, $4.2K, $48K, $1.2M (null when the row carries no holding).
  function _heldFullK(v) {
    var a = Math.abs(v);
    return '$' + (a >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : a >= 1000 ? (v / 1000).toFixed(1) + 'K' : Math.round(v));
  }
  // Hover text for the Hld pill on non-Accounts rails: the total, then the per-account split (bulleted).
  function _heldTip(m, area) {
    if ((area && area.area_key === 'accounts') || !m.held_accounts || !m.held_accounts.length) return null;
    var tot = Number(m.held_total) || 0;
    var L = [m.symbol + ': ' + _heldFullK(tot) + ' held in total'];
    m.held_accounts.forEach(function (x) {
      L.push('• ' + x[0] + ': ' + _heldFullK(x[1]) + (tot > 0 ? ' (' + Math.round(x[1] / tot * 100) + '%)' : ''));
    });
    return L.join(String.fromCharCode(10));
  }
  function _heldKTxt(m, area) {
    // Accounts rows carry the per-account holding (market_value); every other rail shows the total held across all accounts.
    var raw = (area && area.area_key === 'accounts') ? m.market_value : m.held_total;
    var v = Number(raw);
    if (raw == null || !isFinite(v)) return null;
    var a = Math.abs(v);
    if (a >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
    if (a >= 10000) return '$' + Math.round(v / 1000) + 'K';
    if (a >= 1000) return '$' + (v / 1000).toFixed(1) + 'K';
    return '$' + Math.round(v);
  }
  function _chipPriceTxt(m) {
    if (m.role === 'curve') return _railPriceTxt(m);
    return _chipCompactPrice(m.last);
  }

  // $-change chip text (2026-09-24, "use $ for dollar change") — same
  // compact/no-thousands-comma shaping as _chipCompactPrice (same 46px
  // pill, same worst-case length), plus an explicit sign since a bare
  // "1.25" doesn't read as up/down the way "+1.25"/"-1.25" does (the %chg
  // text it replaces already carries that same leading sign). Curve
  // members' net_chng is in the same x10 "index level" scale their price
  // is (etl/derive.py's reverse-symbol scale-fix) — divided back down here
  // too, same treatment _railPriceTxt gives their price.
  function _chipCompactDollarChg(v) {
    if (v === null || v === undefined) return null;
    var digits = Math.abs(v) >= 1000 ? 0 : 1;
    var txt = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    return (v > 0 ? '+' : v < 0 ? '-' : '') + txt;
  }
  function _chipDollarChgTxt(m) {
    if (m.net_chng === null || m.net_chng === undefined) return null;
    var v = m.role === 'curve' ? (m.net_chng / 10) : m.net_chng;
    return _chipCompactDollarChg(v);
  }

  // Standalone, fixed-width price and %chg columns — siblings of
  // .msr-name-tick (not nested inside it, and not nested inside each other),
  // so both line up at the same x-position on every row regardless of
  // symbol length or how many digits the price/chg happen to have.
  function _priceChgSpan(m) {
    var priceTxt = _fmtPrice(m.last);
    if (priceTxt === null) return '<span class="msr-price"></span><span class="msr-price-chg"></span>';
    var chg = m.pct_change;
    var chgCls = chg > 0 ? 'msr-price-chg-up' : chg < 0 ? 'msr-price-chg-down' : 'msr-price-chg-flat';
    var chgTxt = (chg !== null && chg !== undefined)
      ? (chg > 0 ? '+' : '') + chg.toFixed(2) + '%'
      : '';
    return '<span class="msr-price">' + esc(priceTxt) + '</span>' +
           '<span class="msr-price-chg ' + chgCls + '">' + esc(chgTxt) + '</span>';
  }

  // Row anatomy (TASK_116): [quad glyph][SYM][candle][Td/Tn][range bar+tick]
  // [%chg chip]. Volatility (gauge) swaps Td/Tn+range-bar for the 3-zone
  // volRangeBar and colors SYM by zone instead of outlook; the trailing zone
  // badge stays.
  // Areas that skip the 6-caret MacroNet strip entirely -- user: "for
  // country ETFs & USD&Currency no carets" (Volatility already skips it
  // via its own gauge-role branch below).
  var _MACRO6_EXCLUDED_AREAS = { usd_currency: true, country_etfs: true, ai_bubble: true };   // ai_bubble: no caret strip (2026-10-16)

  // 2026-09-24, user-directed: "display a separator row as a header for
  // account symbols start" -- the "accounts" area's members carry an
  // account_group (short_name, e.g. "F-A") tagged server-side; every other
  // area's members don't (account_group is undefined/null for them), so
  // this is a no-op everywhere except that one panel. Flows as a normal
  // column-flow item (not column-span:all -- see styles.css's own comment
  // on why that first pass was wrong).
  // 2026-09-24 follow-up -- "each account should have sort arrows": own
  // .msr-sort-btn per separator (data-area + data-group, see the shared
  // click handler's composite-key handling below); glyph/title computed
  // from the CURRENT _railSort state at render time since this markup is
  // rebuilt from scratch on every renderRail() call, unlike the static
  // per-area header buttons in index.html.
  // 2026-11-30, user-directed: each account's header shows today's profit / loss beside the copy button -- the same "Today's change"
  // as the dashboard's Today figure (/api/portfolio/summary value_change_dollar: account value change, deposits / withdrawals left out).
  var _acctPl = {}, _acctPlSeq = 0, _acctPlDay = null;   // _acctPlDay = the day the figures are for
  async function _loadAcctPl(dateEl) {
    var seq = ++_acctPlSeq;
    _acctPl = {};
    _acctPlDay = null;
    try {
      var qs = 'latest_prices=true' + (dateEl && dateEl.value ? '&date=' + encodeURIComponent(dateEl.value) : '');
      var res = await fetch('/api/portfolio/summary?' + qs);
      if (!res.ok) throw new Error(res.status);
      var sum = {}, missing = {};
      var j = await res.json();
      (j.by_account || []).forEach(function (a) {
        var tag = a.account_tag || a.account;
        if (a.value_change_dollar == null) missing[tag] = true; else sum[tag] = (sum[tag] || 0) + Number(a.value_change_dollar);
      });
      if (seq !== _acctPlSeq) return;   // a newer date was picked meanwhile
      Object.keys(missing).forEach(function (t) { delete sum[t]; });
      _acctPl = sum;
      _acctPlDay = (j.pricing === 'live' && j.live_date) || j.snapshot_date || null;
      if (_lastAreasData) renderRail(_lastAreasData);
    } catch (e) { /* the header simply shows no figure */ }
  }
  // 2026-12-01, user-directed: with the 'Aft' radio on, the header shows the day's profit / loss PLUS the pre-market / after-hours move
  // (shares held x (extended price - last regular close)). Display only. Only prices that follow the P/L's own day are added: an
  // after-hours price from that day, or a pre-market price from a later one. Holdings with no such price add nothing.
  function _acctExtMove(shortName) {
    if (_modes.rail !== 'ext' || !_extMap || !_acctPlDay) return null;
    var area = ((_lastAreasData && _lastAreasData.areas) || []).filter(function (a) { return a.area_key === 'accounts'; })[0];
    var total = 0, sess = {};
    ((area && area.members) || []).forEach(function (m) {
      var e = m.account_group === shortName && _extMap[m.symbol];
      if (!e || m.qty == null || e.ref == null || !e.d) return;
      if (e.sess === 'PRE' ? !(e.d > _acctPlDay) : e.d !== _acctPlDay) return;
      total += Number(m.qty) * (e.px - e.ref);
      sess[e.sess] = true;
    });
    var kinds = Object.keys(sess);
    if (!kinds.length) return null;
    return { move: total, label: kinds.length > 1 ? 'Extended-hours' : kinds[0] === 'PRE' ? 'Pre-market' : 'After-hours' };
  }
  function _signedK(v) {
    var d = Math.round(v);   // 2026-12-24, user: under $1K show the dollars (+523), not +0.5K
    if (Math.abs(d) < 1000) return (d > 0 ? '+' : d < 0 ? '-' : '') + Math.abs(d);
    var k = Math.round(v / 100) / 10;
    return (k > 0 ? '+' : k < 0 ? '-' : '') + Math.abs(k).toFixed(1) + 'K';
  }
  function _acctPlParts(shortName) {
    var day = _acctPl[shortName];
    if (day == null || !isFinite(day)) return null;
    var ext = _acctExtMove(shortName), v = ext ? day + ext.move : day;
    var k = Math.round(v), cls = k > 0 ? ' up' : k < 0 ? ' dn' : '';
    var lines = ext
      ? [esc(shortName) + " today's change + " + ext.label.toLowerCase(), "• Day's change: " + _signedK(day),
         '• ' + ext.label + ' move: ' + _signedK(ext.move), '• Total: ' + _signedK(v), '• Deposits and withdrawals left out']
      : [esc(shortName) + " today's change", '• Change in account value', '• Deposits and withdrawals left out'];
    return { cls: cls, tip: lines.join('&#10;'), txt: _signedK(v) };
  }
  function _acctPlHtml(shortName) {
    var p = _acctPlParts(shortName);
    return p ? '<span class="msr-acct-pl' + p.cls + '" title="' + p.tip + '">' + p.txt + '</span>' : '';
  }
  // 2026-12-01, user-directed: the same figure beside each right-column account checkbox (web/app.js builds the chips and calls this).
  function paintSideAcctPl() {
    document.querySelectorAll('#sideAccountFilter [data-acct-pl]').forEach(function (el) {
      el.innerHTML = _acctPlHtml(el.getAttribute('data-acct-pl'));
    });
  }
  window.paintSideAcctPl = paintSideAcctPl;

  function _accountGroupSepHtml(shortName, areaKey) {
    var mode = _rs(areaKey + ':' + shortName);
    var cols = _perfOn || _volOn || _rngOn || _pkOn || _extOn;   // clickable column headers shown: they do the sorting (2026-11-30, user)
    // 2026-10-20, user-directed: each group (each account / each Signal Strength sector ...) gets its own copy button for just ITS symbols.
    return '<div class="msr-group-sep">' + esc(shortName) +
      '<button type="button" class="msr-copy-btn" data-area="' + esc(areaKey) + '" data-group="' + esc(shortName) +
      '" title="Copy all symbols in ' + esc(shortName) + '">&#10697;</button>' +
      (areaKey === 'accounts' ? _acctPlHtml(shortName) : '') +
      (cols ? '<span class="msr-colhdr">' + _periodHeader({ area_key: areaKey }, true, shortName) + '</span>'
            : '<button class="msr-sort-btn" data-area="' + esc(areaKey) + '" data-group="' + esc(shortName) +
              '" title="' + esc(_SORT_TITLE[mode]) + '">' + _SORT_GLYPH[mode] + '</button>') + '</div>';
  }

  // 2026-11-30, user-directed: Signal Strength 'List' radio -- the Rows view as one list without the sector sub-headers, one row per
  // symbol, sorted across all sectors. Each column starts with a slim line (no title): the column headings, or the sort arrow.
  function _flatArea(area) {
    var seen = {};
    var members = (area.members || []).filter(function (m) { if (seen[m.symbol]) return false; seen[m.symbol] = 1; return true; });
    var box = document.getElementById(_AREA_CONTAINER_ID[area.area_key]);
    var cols = box ? parseInt(window.getComputedStyle(box).columnCount, 10) : 0;
    return Object.assign({}, area, { members: members, flat: true, cols: cols > 0 ? cols : 1 });
  }
  function _flatSepHtml(areaKey) {
    var mode = _rs(areaKey);
    var cols = _perfOn || _volOn || _rngOn || _pkOn || _extOn;
    return '<div class="msr-group-sep msr-flat-sep">' +
      (cols ? '<span class="msr-colhdr">' + _periodHeader({ area_key: areaKey }, true) + '</span>'
            : '<button class="msr-sort-btn" data-area="' + esc(areaKey) + '" title="' + esc(_SORT_TITLE[mode]) + '">' +
              _SORT_GLYPH[mode] + '</button>') + '</div>';
  }

  // 2026-10-15 -- MTD% / QTD% / YTD% after the +change chip, Major Markets + Sectors only.
  // 2026-10-19, user-directed: Day / 1WK / 3W / 3M columns on Major Markets + Sectors only (the other panels have no room).
  var _PERIOD_AREAS = { top9: 1, sector_etfs: 1, sector_breadth: 1 };   // sector_breadth = the Rotate-in stock-list popup (2026-11-09)
  // 2026-10-17 -- "vs SPX" toggle (Sectors panel header): Day / 1WK / 3W / 3M pills show the sector minus the S&P 500 over the same
  // period (deck page 19). SPX's own numbers come from the Major Markets panel (top9) already loaded for the rails.
  var _VSSPX_KEY = 'macroRailVsSpx';
  var _vsSpx = false;
  try { _vsSpx = localStorage.getItem(_VSSPX_KEY) === '1'; } catch (e) {}
  function _spxRef() {
    var areas = (_lastAreasData && _lastAreasData.areas) || [];
    for (var i = 0; i < areas.length; i++) {
      if (areas[i].area_key !== 'top9') continue;
      var ms = areas[i].members || [];
      for (var j = 0; j < ms.length; j++) if (ms[j].symbol === 'SPX') return ms[j];
    }
    return null;
  }
  function _relMember(m, area) {
    if (!_vsSpx || area.area_key !== 'sector_etfs') return m;
    var ref = _spxRef();
    if (!ref) return m;
    var sub = function (a, b) { return (a == null || b == null) ? null : a - b; };
    return Object.assign({}, m, {
      pct_change: _chgMode === 'pct' ? sub(m.pct_change, ref.pct_change) : m.pct_change,   // the Day pill only when it shows %
      w1_pct: sub(m.w1_pct, ref.w1_pct), w3_pct: sub(m.w3_pct, ref.w3_pct), m3_pct: sub(m.m3_pct, ref.m3_pct)
    });
  }

  function _periodCols(m, area, force) {
    if (!force && !_PERIOD_AREAS[area.area_key]) return '';
    return [['w1_pct', '1WK'], ['w3_pct', '3W'], ['m3_pct', '3M']].map(function (c) {
      // Same solid pill as the %chg chip (no price/$ opts, so it stays a % in every mode).
      // Chip stays a direct flex child of the cluster so its fixed 46px width keeps the columns aligned.
      return _chgChipHtml(m[c[0]], m.inverted, { pctOnly: true })
        .replace('<span class="msr-chg', '<span title="' + c[1] + (_vsSpx && area.area_key === 'sector_etfs' ? ' % minus the S&P 500 (same period)' : ' % (vs the close that long ago)') + '" class="msr-chg');
    }).join('');
  }

  // 'Perf' mode: the row's data cluster is just the four period pills (Day, 1WK, 3W, 3M), whatever the panel.
  function _perfPills(m, area) {
    var rm = _relMember(m, area);
    var day = _chgChipHtml(rm.pct_change, m.inverted, { pctOnly: true, tip: _ohlcTip(m) });
    return day + _periodCols(rm, area, true);
  }

  // Column headers (Day / 1WK / 3W / 3M) right-anchored over the pills; click = sort by that column.
  // In 'Vol' mode (2026-10-19) the same header carries the five options-vol columns instead, on every panel.
  var _PERIOD_COLS = [['pct_change', 'Day'], ['w1_pct', '1WK'], ['w3_pct', '3W'], ['m3_pct', '3M']];
  var _VOL_COLS = [['v_prem', 'Prem', 'Premium: implied volatility vs actual volatility, 5-day average, in %'],
                   ['v_vs', 'vs', "Premium vs the symbol's own normal (its median premium since April), in %. Red = Rich (over 15% above its normal), green = Cheap (over 15% below)"],
                   ['v_w1', 'Wk', 'Premium 1 week ago, in %'], ['v_m1', 'M', 'Premium 1 month ago, in %'],
                   ['v_rk', 'Rk', 'IV rank: where implied volatility sits in its own range (from TOS)']];
  // 2026-11-10, user-directed: 'Rng' radio -- where each row's price sits between its low line (LRR) and high line (TRR). Display only.
  var _RNG_COLS = [['r_pos', 'Pos', 'Where the price sits in its risk range, 0 = at the low line (LRR), 100 = at the high line (TRR). Below 0 or above 100 = outside the range'],
                   ['r_lo', 'Lo', 'How far the price is above its low line (LRR), in %. Negative = below it'],
                   ['r_hi', 'Hi', 'How far the price is below its high line (TRR), in %. Negative = above it']];
  // 2026-11-10, user-directed: 'Ext' radio -- pre-market / after-hours price and its move from the last regular close. Display only.
  // 2026-11-21, user-directed: a 'Day' column first -- the regular-session % change (same number as the % radio) -- then the extended-hours move.
  var _EXT_COLS = [['pct_change', 'Day', 'The regular-session % change (today\'s move to the close)'],
                   ['e_pct', '%', 'Move of the pre-market / after-hours price from the last regular close, in %'],
                   ['e_ses', 'Ses', 'Session: Pre = before the open, Post = after the close. Hover a number for the time of the price']];
  function _periodHeader(area, force, group) {
    if (!force && !_volOn && !_rngOn && !_pkOn && !_extOn && !_PERIOD_AREAS[area.area_key]) return '';
    var alt = _volOn || _rngOn || _pkOn || _extOn;
    var key = area.area_key, mode = _rs(group ? key + ':' + group : key), f = _sortFieldOf(key);
    return (_extOn ? _EXT_COLS : _pkOn ? _PK_COLS : _rngOn ? _RNG_COLS : _volOn ? _VOL_COLS : _PERIOD_COLS).map(function (c) {
      var on = mode && f === c[0];
      return '<button type="button" class="msr-colhdr-btn' + (alt ? ' vol' : '') + (on ? ' on' : '') + '" data-area="' + esc(key) +
        '"' + (group ? ' data-group="' + esc(group) + '"' : '') + ' data-field="' + c[0] + '" title="' + (alt ? esc(c[2]) + ' (click to sort; again to reverse; third click resets)' : 'Sort by ' + c[1] + ' % (click again to reverse, third click resets)') + '">' + c[1] +
        '<span class="msr-colhdr-ic">' + (on ? (mode === 1 ? '↓' : '↑') : '⇅') + '</span></button>';
    }).join('');
  }


  // 2026-10-19, user-directed: 'Vol' radio (next to Perf) -- the IV vs RV table folded into the rails. Each row with options data shows
  // Prem / vs / Wk / M / Rk; hovering the symbol lists everything (IV, HV, premium, its normal, vs normal, band, Wk, M, IV rank).
  // Data: GET /api/cockpit/iv-rv (hist_td, TOS exports), keyed by symbol; SPY's numbers stand in for the S&P 500 (SPX) row.
  var _volMap = null;
  function _volNum(v) { return v == null ? null : Math.round((v - 1) * 100); }
  function _volOf(m) { return (_volMap && m && _volMap[m.symbol]) || null; }
  function _volAttach(m) {
    var v = _volOf(m), r = v && v.r;
    m.v_prem = r ? _volNum(r.prem) : null;
    m.v_vs = v && v.rel != null ? Math.round((v.rel - 1) * 100) : null;
    m.v_w1 = r ? _volNum(r.w1) : null;
    m.v_m1 = r ? _volNum(r.m1) : null;
    m.v_rk = r && r.ivp != null ? r.ivp : null;
  }
  // The hover (every value, from _volTip) sits on the five number cells, not on the symbol (whose own hover stays the name + Yahoo link).
  // Prem carries a triangle against a week ago (more than 2 points): red up = options got pricier, green down = cheaper.
  function _volCells(m, dispName) {
    var v = _volOf(m);
    var tip = v ? ' title="' + esc(_volTip(m, dispName)).split(String.fromCharCode(10)).join('&#10;') + '"' : '';
    var cell = function (txt, cls) { return '<span class="msr-volc' + (cls ? ' ' + cls : '') + '"' + tip + '>' + txt + '</span>'; };
    var f = function (x) { return x == null ? '–' : String(x); };
    if (!v) return cell('–', 'na') + cell('', 'na') + cell('', 'na') + cell('', 'na') + cell('', 'na');
    var r = v.r, tri = r.w1 == null ? '' : (r.prem > r.w1 + 0.02 ? '<i class="msr-vtri up">&#9650;</i>' : r.prem < r.w1 - 0.02 ? '<i class="msr-vtri dn">&#9660;</i>' : '');
    return cell(f(m.v_prem) + tri) + cell(f(m.v_vs), v.band === 'Rich' ? 'rich' : v.band === 'Cheap' ? 'cheap' : '') +
           cell(f(m.v_w1)) + cell(f(m.v_m1)) + cell(f(m.v_rk));
  }
  // 2026-12-09, user-directed: 'Hi-Lo' radio -- how far each row's price is below its highest price of the last 6 months and above its
  // lowest, with the trading sessions since each. Data: GET /api/cockpit/peaks (hist_td daily prices), keyed by symbol. Display only.
  var _PK_COLS = [['k_off', 'Off', 'How far the price is below its highest price of the last 6 months, in % (0 = at the high)'],
                  ['k_days', 'Dys', 'Trading sessions since that highest price'],
                  ['k_up', 'Up', 'How far the price is above its lowest price of the last 6 months, in % (0 = at the low)'],
                  ['k_udays', 'Dys', 'Trading sessions since that lowest price']];
  var _peakMap = null;
  function _pkAttach(m) {
    var k = _peakMap && _peakMap[m.symbol], ok = k && m.last != null && m.last > 0;
    m.k_off = ok ? Math.min(0, Math.round((m.last / k.hi - 1) * 1000) / 10) : null;
    m.k_days = ok ? (m.last >= k.hi ? 0 : k.days) : null;
    m.k_up = ok ? Math.max(0, Math.round((m.last / k.lo - 1) * 1000) / 10) : null;
    m.k_udays = ok ? (m.last <= k.lo ? 0 : k.lo_days) : null;
  }
  function _pkCells(m) {
    var k = _peakMap && _peakMap[m.symbol];
    var tip = k && m.k_off != null ? ' title="' + esc([(m.label || m.symbol) + ' (' + m.symbol + ')',
      '• Price: ' + _fmtPrice(m.last),
      '• 6-month high: ' + _fmtPrice(k.hi) + ' on ' + k.date + ' (' + m.k_days + ' sessions ago)',
      '• Below the high: ' + (m.k_off === 0 ? 'at the high' : Math.abs(m.k_off) + '%'),
      '• 6-month low: ' + _fmtPrice(k.lo) + ' on ' + k.lo_date + ' (' + m.k_udays + ' sessions ago)',
      '• Above the low: ' + (m.k_up === 0 ? 'at the low' : m.k_up + '%'),
      '• Direction: ' + (m.k_udays === m.k_days ? 'no clear direction' : m.k_udays < m.k_days ? 'rising (the low is more recent than the high)' : 'falling (the high is more recent than the low)')].join(String.fromCharCode(10))).split(String.fromCharCode(10)).join('&#10;') + '"' : '';
    var cell = function (txt, cls) { return '<span class="msr-volc' + (cls ? ' ' + cls : '') + '"' + tip + '>' + txt + '</span>'; };
    if (m.k_off == null) return cell('–', 'na') + cell('', 'na') + cell('', 'na') + cell('', 'na');
    var f = function (x) { return x === 0 ? '0' : x.toFixed(1); };
    // Direction = whichever extreme is MORE RECENT: low more recent -> rising off the low (up arrow); high more recent -> falling from the high.
    var rising = m.k_udays < m.k_days, flat = m.k_udays === m.k_days;
    var arrow = flat ? '' : rising ? '<i class="msr-vtri pk-up">&#9650;</i>' : '<i class="msr-vtri pk-dn">&#9660;</i>';
    var offTxt = f(m.k_off), upTxt = f(m.k_up), c1 = m.k_off <= -20 ? 'hot' : m.k_off > -3 ? 'cold' : '', c2 = m.k_up <= 3 ? 'hot' : m.k_up >= 20 ? 'cold' : '';
    return cell(offTxt, c1) + cell(String(m.k_days) + (!flat && !rising ? arrow : '')) +
           cell(upTxt, c2) + cell(String(m.k_udays) + (!flat && rising ? arrow : ''));
  }
  async function _loadPeakMap() {
    try {
      var res = await fetch('/api/cockpit/peaks' + ((window._dateQS ? window._dateQS() : '') || ''));
      if (!res.ok) throw new Error(res.status);
      _peakMap = (await res.json()).rows || {};
      if (_lastAreasData && _modes.rail === 'pk') renderRail(_lastAreasData);
    } catch (e) { _peakMap = {}; }
  }
  function _rngAttach(m) {
    var ok = m.last != null && m.lrr != null && m.trr != null && m.lrr > 0 && m.last > 0;
    m.r_pos = m.rr_pos != null ? Math.round(m.rr_pos * 100) : null;
    m.r_lo = ok ? Math.round((m.last / m.lrr - 1) * 1000) / 10 : null;
    m.r_hi = ok ? Math.round((m.trr / m.last - 1) * 1000) / 10 : null;
  }
  function _rngCells(m) {
    var hasAny = m.r_pos != null || m.r_lo != null;
    var tip = hasAny ? ' title="' + esc([(m.label || m.symbol) + ' (' + m.symbol + ')',
      '• Price: ' + (m.last == null ? '--' : _fmtPrice(m.last)),
      '• Low line (LRR): ' + (m.lrr == null ? '--' : _fmtPrice(m.lrr)),
      '• High line (TRR): ' + (m.trr == null ? '--' : _fmtPrice(m.trr)),
      '• Position: ' + (m.r_pos == null ? '--' : m.r_pos + ' of 100')].join(String.fromCharCode(10))).split(String.fromCharCode(10)).join('&#10;') + '"' : '';
    var cell = function (txt, cls) { return '<span class="msr-volc' + (cls ? ' ' + cls : '') + '"' + tip + '>' + txt + '</span>'; };
    var f = function (x) { return x == null ? '–' : String(x); };
    if (!hasAny) return cell('–', 'na') + cell('', 'na') + cell('', 'na');
    var hot = m.rr_pos != null && m.rr_pos >= 0.8, cold = m.rr_pos != null && m.rr_pos <= 0.2;
    return cell(f(m.r_pos), hot ? 'hot' : cold ? 'cold' : '') + cell(f(m.r_lo)) + cell(f(m.r_hi));
  }
  // 'Ext' (2026-11-10): numbers come from GET /api/cockpit/ext-quotes (cache_ext_quote), keyed by symbol. Empty during regular hours.
  var _extMap = null, _extOpen = false, _extAutoDone = false;
  function _extAttach(m) {
    var e = _extMap && _extMap[m.symbol];
    m.e_pct = e && e.pct != null ? Math.round(e.pct * 100) / 100 : null;
    m.e_px = e ? e.px : null;
    m.e_ses = e ? (e.sess === 'PRE' ? 1 : 2) : null;
  }
  function _extCells(m) {
    var e = _extMap && _extMap[m.symbol];
    var cell = function (txt, cls) { return '<span class="msr-volc' + (cls ? ' ' + cls : '') + '"' + tip + '>' + txt + '</span>'; };
    var tip = e ? ' title="' + esc([(m.label || m.symbol) + ' (' + m.symbol + ')',
      '• ' + (e.sess === 'PRE' ? 'Pre-market' : 'After-hours') + ' price: ' + _fmtPrice(e.px),
      '• Last regular close: ' + (e.ref == null ? '--' : _fmtPrice(e.ref)),
      '• Price as of: ' + (e.t || '--') + ' ET'].join(String.fromCharCode(10))).split(String.fromCharCode(10)).join('&#10;') + '"' : '';
    // Day cell (regular-session % change), coloured like the extended-hours one; no hover of its own.
    var d = m.pct_change, dcls = d == null ? 'na' : d > 0 ? 'up' : d < 0 ? 'dn' : '';
    if (m.inverted && (dcls === 'up' || dcls === 'dn')) dcls = dcls === 'up' ? 'dn' : 'up';
    var dayCell = '<span class="msr-volc' + (dcls ? ' ' + dcls : '') + '">' + (d == null ? '–' : (d > 0 ? '+' : '') + Number(d).toFixed(2) + '%') + '</span>';
    if (!e) return dayCell + cell(_extOpen ? '' : '–', 'na') + cell('', 'na');
    var p = e.pct, cls = p == null ? '' : p > 0 ? 'up' : p < 0 ? 'dn' : '';
    if (m.inverted && cls) cls = cls === 'up' ? 'dn' : 'up';
    return dayCell + cell(p == null ? '–' : (p > 0 ? '+' : '') + p.toFixed(2) + '%', cls) + cell(e.sess === 'PRE' ? 'Pre' : 'Post');
  }
  async function _loadExtMap() {
    try {
      var res = await fetch('/api/cockpit/ext-quotes');
      if (!res.ok) throw new Error(res.status);
      var j = await res.json();
      _extMap = j.rows || {};
      _extOpen = !!j.market_open;
      // 2026-11-21, user-directed: when the screen opens, default the radio to Aft outside market hours and to % during market hours.
      // Only switches between those two (a saved Perf / Vol / Rng / $ / Act pick is left alone); manual clicks afterwards stick.
      var switched = false;
      if (!_extAutoDone) {
        _extAutoDone = true;
        var want = _extOpen ? 'pct' : 'ext';
        if ((_modes.rail === 'pct' || _modes.rail === 'ext') && _modes.rail !== want) {
          _modes.rail = want; switched = true;
          try { localStorage.setItem(_MODE_KEYS.rail, want); } catch (e) {}
          document.querySelectorAll('input[name="msrValueMode"]').forEach(function (r) { r.checked = (r.value === want); });
        }
      }
      if (_lastAreasData && (switched || _modes.rail === 'ext')) renderRail(_lastAreasData);
    } catch (e) { _extMap = {}; }
  }
  function _altCells(m, dispName) { return _extOn ? _extCells(m) : _pkOn ? _pkCells(m) : _rngOn ? _rngCells(m) : _volCells(m, dispName); }
  // Hover text for the symbol: name plus every value, one bullet each.
  // Hover on the Investable/Chop/Elevated badge: the bucket ranges for this symbol (same edges as api/_helpers.py::vol_zone:
  // investable <= low, chop <= high, elevated above high) with the current bucket marked.
  function _zoneTipAttr(m, zone) {
    if (m.vol_low == null || m.vol_high == null) return '';
    var lo = Number(m.vol_low), hi = Number(m.vol_high);
    var f = function (x) { return String(Math.round(x * 100) / 100); };
    var mark = function (z) { return z === zone ? '  <-- now' : ''; };
    var nl = String.fromCharCode(10);
    var tip = [(m.label || m.symbol) + (m.last != null ? ' ' + f(Number(m.last)) : ''),
      '• Investable: up to ' + f(lo) + mark('investable'),
      '• Chop: ' + f(lo) + ' - ' + f(hi) + mark('chop'),
      '• Elevated: above ' + f(hi) + mark('elevated')].join(nl);
    return ' title="' + esc(tip).split(nl).join('&#10;') + '"';
  }
  function _volTip(m, dispName) {
    var v = _volOf(m);
    if (!v) return null;
    var r = v.r, sg = function (x) { return x == null ? '--' : (x > 0 ? '+' : '') + x + '%'; };
    var head = (dispName && dispName !== m.symbol ? dispName + ' (' + m.symbol + ')' : m.symbol) + (v.alias ? ' - options data from ' + v.alias : '');
    return [head,
      '• Implied vol: ' + r.iv.toFixed(1) + '%',
      '• Actual vol: ' + r.hv.toFixed(1) + '%' + (r.noisy ? ' (rough: 10% or lower)' : ''),
      '• Premium: ' + sg(m.v_prem),
      '• Its normal: ' + sg(_volNum(r.med)),
      '• vs normal: ' + sg(m.v_vs),
      '• Band: ' + v.band,
      '• 1 week ago: ' + sg(m.v_w1),
      '• 1 month ago: ' + sg(m.v_m1),
      '• IV rank: ' + (r.ivp == null ? '--' : r.ivp)].join(String.fromCharCode(10));
  }
  async function _loadVolMap() {
    try {
      var res = await fetch('/api/cockpit/iv-rv' + ((window._dateQS ? window._dateQS() : '') || ''));
      if (!res.ok) throw new Error(res.status);
      var map = {};
      ((await res.json()).rows || []).forEach(function (r) {
        var rel = r.med ? r.prem / r.med : null;
        map[r.s] = { r: r, rel: rel, band: rel == null ? '' : rel > 1.15 ? 'Rich' : rel < 0.85 ? 'Cheap' : 'Fair' };
      });
      if (map.SPY && !map.SPX) map.SPX = Object.assign({}, map.SPY, { alias: 'SPY' });
      _volMap = map;
      if (_lastAreasData && _modes.rail === 'vol') renderRail(_lastAreasData);
    } catch (e) { _volMap = {}; }
  }

  // Outlook-change slot (web/outlook_changes.js): fixed-width, empty unless this symbol's outlook changed this week.
  // 2026-10-16, user-directed: with a panel's 'Macro' radio on, the change-marker slot shows the symbol's macro stance instead
  // (BS / SA / BM / HOLD / STM -- same source as the Macro Stance pie, /api/portfolio/macro-map).
  var _macroMap = null;
  var _MS_NAME = { BS: 'Buy some', BM: 'Buy more', SA: 'Sell all', STM: 'Sell to min', HOLD: 'Hold' };
  // 2026-10-17, user-directed: the 'Macro' radio (now labelled 'Action') shows the symbol's FINAL action (drv_actionable.final_action,
  // the same call as the Actionable grid) instead of its macro stance. Symbols with no Actionable row (VIX, futures, FX, indices) stay blank.
  function _macroSlot(sym, act, code0) {
    if (!act && !code0) return '<span class="oc-slot ms"></span>';
    // final_action is the label text ("BUY TO MIN"); final_code is the code (BMN) that actionDisplay understands.
    var d = window.actionDisplay ? window.actionDisplay(code0 || act) : null;
    var code = d && d.code ? d.code : (d && d.side === 'neutral' ? 'HOLD' : String(act));
    // HOLD is the default for most symbols and swamps the screen: show nothing for it (the slot stays reserved so rows keep aligned).
    if (code === 'HOLD' || code === 'N') return '<span class="oc-slot ms"></span>';
    var cc = d && d.colorCls ? d.colorCls : 'act-neutral';
    // No native title here: hovering the tag shows the Actionable Action popup (web/actionable_pops_dash.js).
    return '<span class="oc-slot ms"><i class="ms-tag ms-c-' + esc(cc) + '">' + esc(code) + '</i></span>';
  }
  function _oc(sym, act, code) { return _macroOn ? _macroSlot(sym, act, code) : (window.ocMarker ? window.ocMarker(sym) : ''); }
  async function _loadMacroMap() {
    try {
      var res = await fetch('/api/portfolio/macro-map' + ((window._dateQS ? window._dateQS() : '') || ''));
      if (!res.ok) throw new Error(res.status);
      _macroMap = await res.json();
      if (_lastAreasData && Object.keys(_modes).some(function (g) { return _modes[g] === 'macro'; })) renderRail(_lastAreasData);
    } catch (e) { _macroMap = {}; }
  }
  function _ocCls(sym) { return window.ocHas && window.ocHas(sym) ? ' has-oc' : ''; }
  // 2026-10-17 -- row tags for the Macro Rail header filters (outlook All/Bullish/Bearish/Neutral, action All/Buy/Sell/Hold);
  // the filtering itself is CSS on body[data-rf-ol] / body[data-rf-act] (styles.css), set by web/outlook_changes.js.
  function _rfAttrs(m) {
    var o = String(m.outlook || ''), ol = /bull/i.test(o) ? 'bull' : /bear/i.test(o) ? 'bear' : (o ? 'neu' : '');
    var ac = '';
    if (m.action_code || m.action) {
      var d = window.actionDisplay ? window.actionDisplay(m.action_code || m.action) : null;
      ac = d && d.side === 'buy' ? 'buy' : d && d.side === 'sell' ? 'sell' : 'hold';
    }
    var pc = m.pct_change, dir = pc == null ? '' : pc > 0 ? 'up' : pc < 0 ? 'dn' : 'flat';   // day %chg direction (Up/Dn radios)
    return ' data-ol="' + ol + '" data-act="' + ac + '" data-dir="' + dir + '"';
  }
  document.addEventListener('oc-loaded', function () { if (_lastAreasData) renderRail(_lastAreasData); });

  function railAreaRow(area) {
    _useMode(_MODE_OF_AREA[area.area_key] || 'rail');
    // Perf mode does not apply to Major Markets / Sectors: they already carry the Day / 1WK / 3W / 3M columns, always on (2026-10-19, user-directed).
    var perf = _perfOn && !_PERIOD_AREAS[area.area_key];
    var vol = _volOn || _rngOn || _pkOn || _extOn;   // Vol mode applies to every panel, Major Markets and Sectors included (2026-10-19)
    var members = _sortedMembers(area);
    var noCarets = !!_MACRO6_EXCLUDED_AREAS[area.area_key];
    var prevGroup;
    var perCol = area.flat ? Math.max(1, Math.ceil(members.length / area.cols)) : 0;
    return members.map(function (m, i) {
      var sep = '';
      if (perCol) {
        if (i % perCol === 0) sep = _flatSepHtml(area.area_key);
      } else if (m.account_group != null && m.account_group !== prevGroup) {
        sep = _accountGroupSepHtml(m.account_group, area.area_key);
        prevGroup = m.account_group;
      }
      if (m.role === 'gauge') {
        var zone = m.zone || '—';
        var gaugeClass = zone === 'investable' ? 'msr-gauge-g'
                       : zone === 'elevated'   ? 'msr-gauge-r'
                       : 'msr-gauge-a';
        return (
          // Volatility (gauge) rows: no 6-caret MacroNet strip -- user:
          // "For Volatility -> don't display carets." (the zone badge
          // already carries this row's own signal). volRangeBar (the
          // low/high threshold bar between the zone text and the candle/
          // %chg) dropped too -- user: "what is bar between investable
          // text and Value? Can we remove that."
          '<div class="msr-row' + _ocCls(m.symbol) + '" data-sym="' + esc(m.symbol) + '"' + _rfAttrs(m) + ' title="' + esc(_rowTitle(m)) + '">' +
            '<span class="msr-name msr-name-tick" style="color:' + _zoneColor(zone) + ';">' +
              // Prefer a real per-symbol label override; when there isn't
              // one (label just repeats the area's own name, e.g. VIX's
              // is "Volatility"), fall back to ref_sector.description
              // (m.desc) instead of nothing.
              symLink(esc(m.label || area.label), m.symbol,
                      (m.label && m.label !== area.label) ? m.label : m.desc) +
            '</span>' +
            ((perf || vol) ? '' : _oc(m.symbol, m.action, m.action_code)) +
            // 2026-09-23, user-directed: "display the actual values in
            // small font between desc and the text Investable/Elevated" --
            // .msr-gauge-vix already existed in styles.css (9px, gray) but
            // was never wired in anywhere until now.
            '<span class="msr-gauge-vix">' + esc(_fmtPrice(m.last) || '') + '</span>' +
            '<div class="msr-gauge-wrap">' +
              '<span class="msr-gauge ' + gaugeClass + '"' + _zoneTipAttr(m, zone) + '>' + esc(zone) + '</span>' +
            '</div>' +
            '<div class="msr-vol-cluster">' +
              (vol ? _altCells(m, m.label) : perf ? _perfPills(m, area) :
              // 2026-10-22, user-directed: the risk range bar (LRR..TRR position) on the Volatility rows, narrower than elsewhere (see .msr-vol-cluster .msr-rb).
              railRangeBar(m.rr_pos, area.hot_pct, area.cold_pct, false,
                           { last: m.last, lrr: m.lrr, trr: m.trr, prev_lrr: m.prev_lrr, prev_trr: m.prev_trr, label: m.label || area.label }) +
              _candleHtml(m) +
              _chgChipHtml(m.pct_change, m.inverted,
                           { price: _chipCompactPrice(m.last), dollarChg: _chipDollarChgTxt(m), held: _heldKTxt(m, area), heldTip: _heldTip(m, area), tip: _ohlcTip(m) })) +
            '</div>' +
          '</div>'
        );
      }
      var dispName = _memberDisplayName(m, area);
      // 2026-09-23 -- rates_duration's Td/Tn slots (.msr-dur, 22px each =
      // 44px reserved) render EMPTY for every row here (DXY/DGS2:FRED/
      // TNX:CGI/TYX:CGI all have no drv_technicals a_trade_value/
      // a_trend_value -- durArrow() returns a title-only blank span when
      // val is null, see its own definition) -- that reserved-but-unused
      // 44px is the actual "space in between" the user meant, not free
      // slack in the row as a whole (a 2-line stack and a shrinkable
      // sibling were both tried first; genuinely no spare width existed
      // anywhere else). Swapping the price into that exact slot instead of
      // Td/Tn adds zero net width -- same row, same line, same length.
      var isRates = area.area_key === 'rates_duration';
      var leadCluster = isRates
        ? '<span class="msr-price msr-price-fit">' + esc(_railPriceTxt(m) || '') + '</span>'
        : durArrow(m.trade, 'Td') + durArrow(m.trend, 'Tn');
      var ocHtml = (perf || vol) ? '' : _oc(m.symbol, m.action, m.action_code);   // Perf mode gives the outlook-change slot's width to the name + pills (2026-10-19)
      var _rm = _relMember(m, area);   // sector minus SPX when the Sectors 'vs SPX' toggle is on
      return sep + (
        '<div class="msr-row' + _ocCls(m.symbol) + '" data-sym="' + esc(m.symbol) + '"' + _rfAttrs(m) + ' title="' + esc(_rowTitle(m, dispName)) + '">' +
          (noCarets ? '' : _macro6CaretsHtml(m.macro6, m.symbol, m.drivers)) +
          '<span class="msr-name msr-name-tick" style="color:' + _nameColor(m.outlook) + ';">' +
            // Same fallback as the gauge row above: dispName only differs
            // from the raw symbol when there's a real label override
            // (_memberDisplayName); otherwise use ref_sector.description
            // (m.desc) -- user: "Why HYG is not saying High yield credit?"
            // (HYG's own ref_macro_area.label is just "Credit", its area's
            // name, so dispName fell back to the bare symbol with nothing
            // to show).
            symLink(esc(dispName), m.symbol, dispName !== m.symbol ? dispName : m.desc) +
          '</span>' +
          ocHtml +
          '<div class="msr-data-cluster">' +
            (vol ? _altCells(m, dispName) : perf ? _perfPills(m, area) :
            leadCluster +
            railRangeBar(m.rr_pos, area.hot_pct, area.cold_pct, false,
                         { last: m.last, lrr: m.lrr, trr: m.trr, prev_lrr: m.prev_lrr, prev_trr: m.prev_trr, label: dispName }) +
            _candleHtml(m) +
            _chgChipHtml(_rm.pct_change, m.inverted,
                         { price: _chipPriceTxt(m), dollarChg: _chipDollarChgTxt(m), held: _heldKTxt(m, area), heldTip: _heldTip(m, area), tip: _ohlcTip(m, dispName) }) +
            _periodCols(_rm, area)) +
          '</div>' +
        '</div>'
      );
    }).join('');
  }

  /* ── sectors panel (own side-rail section) ────────────────────────── */
  // 2026-08-27 -- trimmed from a full per-sector list (stance arrow + Td/Tn
  // + range bar + breadth-stats sub-row, one row per GICS sector) down to
  // just the Leaders/Laggards/Rotate-in summary, each name tagged with your
  // own $ exposure. The dropped per-sector rows visually duplicated the new
  // Sectors ETF rail panel (col 4) -- same arrow/bar widgets, unrelated math
  // underneath (breadth % vs. one ETF's price-vs-line/RR-position) -- which
  // read as "the same info again" rather than a distinct signal, per
  // analysis: "if breadth-vs-price divergence isn't a signal you
  // specifically watch for, this panel is largely redundant with the new
  // Sectors ETF panel ... keep just Leaders/Laggards/Rotate-in + your $
  // exposure." User: "do right-rail recommendation."
  // 2026-08-27 follow-up -- a numbers table under "Rotate in" for each
  // flagged sector: the raw breadth % (behind the rotate_in threshold rule
  // itself -- pct_above_trend>=50% AND pct_above_trade<50%) plus that
  // sector's own SPDR ETF read (outlook/Td/Tn/RR%), same fields as the
  // Signal|Read table shown in chat. User: "I don't need thesis, i need
  // numbers. The table you have shown, can we display that below 'Rotate
  // in'".
  function rotateDetailHtml(sectorObj, showName) {
    if (!sectorObj) return '';
    var etf = sectorObj.etf || {};
    var rows = [];
    if (sectorObj.pct_above_trade != null || sectorObj.pct_above_trend != null) {
      // User: "rename Sector Td/Tn to Sec Bredth [sic] in the details,
      // number of stocks" -- label now includes n (the breadth universe
      // size behind the two %s) instead of a bare "Td / Tn" tag.
      // 2026-11-09, user-directed: the label opens a popup of the stocks behind this breadth (data: sectorObj.breadth_members).
      var breadthLbl = 'Sec Breadth' + (sectorObj.n != null ? ' (' + sectorObj.n + ')' : '');
      if (sectorObj.breadth_members && sectorObj.breadth_members.length) {
        breadthLbl = '<a href="#" class="msr-sec-breadth-link" data-sector="' + esc(sectorObj.sector) + '" title="Show the stocks behind this breadth">' + breadthLbl + '</a>';
      }
      rows.push([breadthLbl,
        (sectorObj.pct_above_trade != null ? Math.round(sectorObj.pct_above_trade * 100) + '% Td' : '—')
        + ' / ' + (sectorObj.pct_above_trend != null ? Math.round(sectorObj.pct_above_trend * 100) + '% Tn' : '—')]);
    }
    // 2026-09-30 -- Rotate-in is driven by the Trade line: show how its breadth
    // moved over ~5 market days (was -> now).
    if (sectorObj.td_change != null && sectorObj.pct_above_trade_prev != null) {
      var dch = Math.round(sectorObj.td_change * 100);
      rows.push(['Td breadth, 5 days',
        Math.round(sectorObj.pct_above_trade_prev * 100) + '% &rarr; ' + Math.round(sectorObj.pct_above_trade * 100) +
        '% (' + (dch >= 0 ? '+' : '') + dch + ' pts)']);
    }
    if (etf.symbol) {
      // Caution (Rotate-in sector whose ETF outlook is Bearish) sits right next to
      // the outlook word, coloured, instead of in its own row.
      if (etf.wow_pct != null) {
        rows.push([esc(etf.symbol) + ' price, 5 days', (etf.wow_pct >= 0 ? '+' : '') + etf.wow_pct.toFixed(1) + '%']);
      }
      if (etf.outlook) {
        var bearish = String(etf.outlook).trim().toLowerCase() === 'bearish';
        rows.push([esc(etf.symbol) + ' RR Outlook',
        (bearish ? '<span style="color:#991b1b;">' + esc(etf.outlook) + '</span>' : esc(etf.outlook)) +
        (sectorObj.caution ? ' <span style="color:#d97706;font-weight:700;" title="Breadth is turning up but the ETF outlook is Bearish">&#9888; Caution</span>' : '')]);
      }
      // Td/Tn arrows + RR bar combined into one row, same
      // [durArrow(Td)][durArrow(Tn)][railRangeBar] cluster every other
      // rail-panel row uses (railAreaRow's .msr-data-cluster) -- was two
      // separate rows. Same hot/cold thresholds (0.8/0.2) too. User:
      // "Combine Td/TN and RR% like others".
      if (etf.td || etf.tn || etf.rr_pos != null) {
        // 2026-08-27 -- was durArrow() (the shared rail-panel helper),
        // which wraps each arrow in .msr-dur: fixed 22px width + right-
        // justified, so a SERIES of rows' arrows all line up in a column.
        // That's correct for a repeating column of many rows (every other
        // use of durArrow in this file) but wrong for this ONE-OFF row --
        // right-justifying "Td" inside its own empty 22px box reads as a
        // phantom leading space before it. Local arrowHtml() reuses just
        // the color classes (.msr-dur-up/-down/-flat), no fixed width/
        // justify. &nbsp; (not a bare space) separates the pieces -- a
        // literal " " between flex-item siblings can collapse to nothing.
        // User: "Align Td with top rows" -> "there is one space before Td
        // and no space between arrow[Tn] and [bar]".
        var arrowHtml = function (dir, label) {
          var cls = dir === 'up' ? 'msr-dur-up' : dir === 'down' ? 'msr-dur-down' : 'msr-dur-flat';
          var glyph = dir === 'up' ? '&#8599;' : dir === 'down' ? '&#8600;' : '&ndash;';
          return '<span class="' + cls + '">' + esc(label) + glyph + '</span>';
        };
        // Quad carets next to the ETF symbol, same strip as the macro rail rows.
        rows.push([_macro6CaretsHtml(etf.macro6, etf.symbol, etf.drivers) + esc(etf.symbol),
          '<span class="msr-data-cluster" style="margin-left:0;">'
          + arrowHtml(etf.td, 'Td') + '&nbsp;'
          + arrowHtml(etf.tn, 'Tn') + '&nbsp;'
          + railRangeBar(etf.rr_pos, 0.8, 0.2, true,
                         { last: etf.last, lrr: etf.lrr, trr: etf.trr, prev_lrr: etf.prev_lrr, prev_trr: etf.prev_trr, label: etf.symbol })
          + '</span>']);
      }
    }
    if (!rows.length) return '';
    var trs = rows.map(function (r) {
      return '<tr><td style="color:var(--text-3);padding:1px 6px 1px 0;">' + r[0] + '</td>'
        + '<td style="font-weight:600;">' + r[1] + '</td></tr>';
    }).join('');
    // Per-sector name header only when there's more than one rotate-in
    // sector to tell apart -- with just one, the "Rotate in:" chip line
    // right above already names it (redundant, per "you don't need header
    // Consumer Discretionary as you already have it above Rotate in");
    // with several, each table needs its own label or they run together
    // indistinguishably. User: "you need to display details under the
    // sector name if you have multiple."
    var nameHtml = showName
      ? '<div style="font-size:9px;font-weight:600;color:var(--text-3);margin:4px 0 1px 14px;">' + esc(sectorObj.sector) + '</div>'
      : '';
    return nameHtml + '<table style="font-size:10px;margin:2px 0 2px 14px;border-collapse:collapse;">' + trs + '</table>';
  }

  function renderSectorsPanel(sectors, exposureMap) {
    var container = document.getElementById('macroRailSectors');
    if (!container) return;
    if (!sectors) { container.innerHTML = '<div class="msr-loading">No sector data.</div>'; return; }

    var all = sectors.all || [];
    function findSector(name) {
      for (var i = 0; i < all.length; i++) { if (all[i].sector === name) return all[i]; }
      return null;
    }
    var cautionSet = {};
    (sectors.rotate_caution || []).forEach(function (n) { cautionSet[n] = true; });
    function chip(name) {
      var exp = exposureMap && exposureMap[name];
      var expTxt = (exp && exp.market_value)
        ? ' (' + (typeof fmtUsd === 'function' ? fmtUsd(exp.market_value, { compact: true }) : '$' + Math.round(exp.market_value)) + ')'
        : '';
      return esc(name) + expTxt + (cautionSet[name] && this_rotate ? ' <span style="color:#d97706;font-weight:700;" title="ETF outlook is Bearish">&#9888;&#xFE0E;</span>' : '');
    }
    var this_rotate = false;
    function chipList(names) { return (names || []).map(chip).join(' &middot; '); }

    var leaders  = chipList(sectors.leaders);
    var laggards = chipList(sectors.laggards);
    this_rotate = true;
    var rotateIn = chipList(sectors.rotate_in);
    this_rotate = false;
    var subrows = '';
    if (leaders)  subrows += '<div class="msr-sec-subrow"><span class="msr-sec-up">&#9650;</span> <span class="msr-sec-lbl" title="Current snapshot: Trade AND Trend breadth both 50%+. Not a forecast.">Leaders:</span> ' + leaders + '</div>';
    if (laggards) subrows += '<div class="msr-sec-subrow"><span class="msr-sec-down">&#9660;</span> <span class="msr-sec-lbl" title="Current snapshot: Trade breadth under 30%. Not a forecast.">Laggards:</span> ' + laggards + '</div>';
    if (rotateIn) {
      subrows += '<div class="msr-sec-subrow"><span class="msr-sec-rotate">&#8635;</span> <span class="msr-sec-lbl" title="Trade breadth under 60% but up 10+ points over ~5 market days (early turn)">Rotate in:</span> ' + rotateIn + '</div>';
      var rotateNames = sectors.rotate_in || [];
      var showRotateNames = rotateNames.length > 1;
      subrows += rotateNames.map(function (name) {
        var so = findSector(name);
        if (so) so.caution = !!cautionSet[name];
        return rotateDetailHtml(so, showRotateNames);
      }).join('');
    }

    if (!subrows) subrows = '<span class="mra-muted">—</span>';

    _sectorsInfoData = sectors;
    container.innerHTML = '<div class="msr-sec-block"><div class="msr-section-hdr msr-sec-hdr">Leaders &amp; rotation <button type="button" class="msr-sec-info" title="What are Leaders, Laggards and Rotate in?" aria-label="Explain Leaders, Laggards and Rotate in"><svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" stroke-width="1.4"/><rect x="7.2" y="7" width="1.6" height="5" rx=".6" fill="currentColor"/><circle cx="8" cy="4.6" r="1" fill="currentColor"/></svg></button></div>' + subrows + '</div>';
    if (!container._infoBound) {
      container._infoBound = true;
      container.addEventListener('click', function (ev) {
        if (ev.target.closest('.msr-sec-info')) { openSectorsInfo(); return; }
        var bl = ev.target.closest('.msr-sec-breadth-link');
        if (bl) { ev.preventDefault(); openSectorBreadth(bl.getAttribute('data-sector')); }
      });
    }
  }

  // 2026-10-19, user-directed: plain-English popup for the Leaders / Laggards / Rotate in summary (same modal + .cr-desc look as the
  // Credit and Yield curve popups). Rules mirror api/routers/macro_areas.py (sectors block).
  var _sectorsInfoData = null;
  function closeSectorsInfo() { var m = document.getElementById('sectorsInfoModal'); if (m) m.remove(); }
  function sectorsInfoHtml(sc) {
    var names = function (a) { return a && a.length ? a.map(esc).join(', ') : 'none'; };
    var live = sc ? '<p><b>Right now.</b> Leaders: ' + names(sc.leaders) + '. Laggards: ' + names(sc.laggards) + '. Rotate in: ' + names(sc.rotate_in) +
      (sc.rotate_caution && sc.rotate_caution.length ? ' (caution on ' + names(sc.rotate_caution) + ': the ETF outlook is Bearish)' : '') + '.</p>' : '';
    return '<div class="cr-desc cr-desc-lg">' +
      '<p><b>What this panel does.</b> It looks at each sector (such as Technology or Energy) and asks what share of its stocks are in an uptrend. <b>Td</b> is the short-term Trade line and <b>Tn</b> is the longer Trend line. <b>Breadth</b> means the percentage of the sector&#39;s stocks trading above that line. The stocks counted are the ones in your tracked universe.</p>' +
      '<ul>' +
      '<li><b>&#9650; Leaders</b> (up to 3): sectors where at least half the stocks are above <i>both</i> lines. They are strong now, ranked by Trade breadth. <span class="cr-key">This is a snapshot of today, not a forecast.</span></li>' +
      '<li><b>&#9660; Laggards</b> (up to 2): sectors where fewer than 30% of the stocks are above the Trade line. They are weak right now, weakest first.</li>' +
      '<li><b>&#8635; Rotate in</b> (up to 3): sectors that are still weak or middling but turning up. The rule is Trade breadth still under 60%, up 10 points or more over about 5 market days, <i>and</i> the sector ETF itself up at least 1% over the same days. <span class="cr-key">It is an early-turn flag, and the ETF check stops a sector from qualifying just because a few stocks nudged over a flat line.</span></li>' +
      '</ul>' +
      '<p><b>Why Rotate in looks the way it does.</b> In your own history test (153 days of sector ETF returns against the other sectors), sectors that were already strong and rising did worse than the rest. The turning-up bucket did best: about +1.0% over the next 10 days, with a 55% hit rate. <span class="cr-key">That sample is small, so treat it as a lean, not a rule.</span></p>' +
      '<p><b>The table under each Rotate-in sector</b> shows the sector&#39;s breadth now (stocks counted in brackets), how Trade breadth moved over 5 days (for example 40% &rarr; 52%), the ETF&#39;s own price change over the same 5 days, and its outlook with its Td/Tn arrows and risk-range bar.</p>' +
      '<p><b>&#9888; Caution</b> appears when a sector is rotating in but its ETF outlook is Bearish. The stocks say &quot;turning up&quot; while the ETF disagrees, so be careful.</p>' +
      '<p><b>The dollar amounts</b> next to a sector name are your own holdings in that sector.</p>' +
      live + '</div>';
  }
  function openSectorsInfo() {
    closeSectorsInfo();
    var m = document.createElement('div');
    m.id = 'sectorsInfoModal';
    m.className = 'modal-overlay active';
    m.innerHTML = '<div class="modal-content" style="max-width:760px;"><div class="modal-header"><div><h2 style="margin:0;">Sectors: Leaders, Laggards and Rotate in</h2>' +
      '<p style="margin:0;">How the sector summary is built</p></div>' +
      '<button class="close-btn" type="button" aria-label="Close">&times;</button></div>' +
      '<div class="modal-body">' + sectorsInfoHtml(_sectorsInfoData) + '</div></div>';
    document.body.appendChild(m);
    m.addEventListener('click', function (ev) { if (ev.target === m || ev.target.closest('.close-btn')) closeSectorsInfo(); });
  }
  document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') { closeSectorsInfo(); closeSectorBreadth(); } });

  // 2026-11-09, user-directed: popup of the stocks behind a Rotate-in sector's breadth, in the same row format as the rail
  // (railAreaRow), plus a per-stock mark for above/below its Trade (Td) and Trend (Tn) line.
  function closeSectorBreadth() { var m = document.getElementById('sectorBreadthModal'); if (m) m.remove(); }
  function openSectorBreadth(name) {
    var all = (_sectorsInfoData && _sectorsInfoData.all) || [];
    var so = null;
    for (var i = 0; i < all.length; i++) { if (all[i].sector === name) { so = all[i]; break; } }
    if (!so || !so.breadth_members || !so.breadth_members.length) return;
    closeSectorBreadth();
    var pct = function (v) { return v != null ? Math.round(v * 100) + '%' : '—'; };
    // Grouped by where each stock sits against its two lines; sorted inside each group by the chosen column (default 1WK, best first).
    var GROUPS = [
      { title: 'Above both lines (Td and Tn)', test: function (x) { return x.above_trade && x.above_trend; } },
      { title: 'Above Trade (Td) only',        test: function (x) { return x.above_trade && !x.above_trend; } },
      { title: 'Above Trend (Tn) only',        test: function (x) { return !x.above_trade && x.above_trend; } },
      { title: 'Below both lines',             test: function (x) { return !x.above_trade && !x.above_trend; } }
    ];
    var COLS = [['pct_change', 'Day'], ['w1_pct', '1WK'], ['w3_pct', '3W'], ['m3_pct', '3M']];
    var sortState = { field: 'w1_pct', dir: 1 };   // dir 1 = best first, 2 = worst first (the rail's own sort codes)
    var flat = false;   // false = grouped by the two lines (default); true = one list sorted by the clicked column
    var m = document.createElement('div');
    m.id = 'sectorBreadthModal';
    m.className = 'modal-overlay active';
    m.innerHTML = '<div class="modal-content" style="max-width:760px;"><div class="modal-header"><div><h2 style="margin:0;">' + esc(name) + ': stocks behind the breadth</h2>' +
      '<p style="margin:0;">' + so.breadth_members.length + ' stocks &middot; ' + pct(so.pct_above_trade) + ' above Trade (Td) &middot; ' + pct(so.pct_above_trend) +
      ' above Trend (Tn). &#10003; = above the line, &#10007; = below it. Click Day / 1WK / 3W / 3M to sort all stocks together; click Group to go back to groups.</p></div>' +
      '<button class="close-btn" type="button" aria-label="Close">&times;</button></div>' +
      '<div class="modal-body"><div class="sb-colhdr"></div><div class="sb-rows"></div></div></div>';
    document.body.appendChild(m);
    var hdr = m.querySelector('.sb-colhdr'), rowsEl = m.querySelector('.sb-rows');
    var bySym = {};
    so.breadth_members.forEach(function (mm) { bySym[mm.symbol] = mm; });
    var mark = function (on, lbl) {
      return '<span class="sb-flag ' + (on ? 'sb-yes' : 'sb-no') + '">' + lbl + (on ? '&#10003;' : '&#10007;') + '</span>';
    };
    function renderBody() {
      // The rail's own sorter orders each group's rows: mode 1/2 by field (rows with no value sink to the bottom).
      _railSort.sector_breadth = sortState.dir;
      _railSortField.sector_breadth = sortState.field;
      rowsEl.innerHTML = flat
        ? railAreaRow({ area_key: 'sector_breadth', label: name, hot_pct: 0.8, cold_pct: 0.2, members: so.breadth_members })
        : GROUPS.map(function (g) {
            var ms = so.breadth_members.filter(g.test);
            if (!ms.length) return '';
            return '<div class="sb-grp">' + esc(g.title) + ' <span class="sb-grp-n">' + ms.length + '</span></div>' +
              railAreaRow({ area_key: 'sector_breadth', label: name, hot_pct: 0.8, cold_pct: 0.2, members: ms });
          }).join('');
      Array.prototype.forEach.call(rowsEl.querySelectorAll('.msr-row[data-sym]'), function (row) {
        var mm = bySym[row.getAttribute('data-sym')];
        if (!mm) return;
        // Before the data cluster (not after) so the Day / 1WK / 3W / 3M pills stay flush right under their column header.
        var cl = row.querySelector('.msr-data-cluster');
        var flags = '<span class="sb-flags">' + mark(!!mm.above_trade, 'Td') + mark(!!mm.above_trend, 'Tn') + '</span>';
        if (cl) cl.insertAdjacentHTML('beforebegin', flags); else row.insertAdjacentHTML('beforeend', flags);
      });
      hdr.innerHTML = '<button type="button" class="sb-grpbtn' + (flat ? '' : ' on') + '" data-act="group" title="' +
          (flat ? 'Group the stocks by where they sit against the Trade and Trend lines' : 'Showing groups; click a column to sort everything together') + '">' +
          (flat ? 'Group' : 'Grouped') + '</button>' +
        COLS.map(function (c) {
          var on = sortState.field === c[0];
          return '<button type="button" class="sb-hbtn' + (on ? ' on' : '') + '" data-field="' + c[0] + '" title="Sort all stocks by this column">' +
            c[1] + (on ? (sortState.dir === 1 ? ' &#9660;' : ' &#9650;') : '') + '</button>';
        }).join('');
      // Centre each label over its real column: take the position and width of the first row's last four pills (offsetLeft is
      // relative to the row, whose left edge is the header's left edge) instead of assuming fixed widths.
      var firstRow = rowsEl.querySelector('.msr-row[data-sym]');
      var pills = firstRow ? Array.prototype.slice.call(firstRow.querySelectorAll('.msr-chg'), -4) : [];
      if (pills.length === 4) {
        Array.prototype.forEach.call(hdr.querySelectorAll('.sb-hbtn'), function (b, i) {
          b.style.left = pills[i].offsetLeft + 'px';
          b.style.width = pills[i].offsetWidth + 'px';
        });
      }
    }
    renderBody();
    m.addEventListener('click', function (ev) {
      if (ev.target === m || ev.target.closest('.close-btn')) { closeSectorBreadth(); return; }
      if (ev.target.closest('.sb-grpbtn')) { flat = !flat; renderBody(); return; }
      var hb = ev.target.closest('.sb-hbtn');
      if (hb) {
        var f = hb.getAttribute('data-field');
        // A column click sorts EVERYTHING together (flat list); the Group button brings the groups back.
        if (flat && sortState.field === f) sortState.dir = sortState.dir === 1 ? 2 : 1; else { sortState.field = f; sortState.dir = 1; }
        flat = true;
        renderBody();
      }
    });
  }

  /* ── render into side rail ──────────────────────────────────────────── */
  // Each area_key now has its own side-panel section/container (was one
  // blob container for every area concatenated together).
  // sector_etfs -> macroRailSectorEtfs (2026-09-22, restored): this is the
  // ETF-row-style Sectors rail panel, same row format as Volatility/Major
  // Markets/etc -- it briefly shared its container with web/market_read.js's
  // own SSS-based sector cards (that script overwrote this one's render a
  // moment later, producing a visible flash), fixed by giving market_read.js
  // its own separate container (#marketReadSectorCards, see index.html and
  // market_read.js's own renderSectors()) instead of two scripts fighting
  // over one id. User: "bring back Sectors panel like volatility panel in
  // (volatility/major markets/etc) panel."
  var _AREA_CONTAINER_ID = {
    volatility:          'macroRailVolatility',
    top9:                'macroRailTop9',
    rates_duration:      'macroRailRates',
    credit:              'macroRailCredit',
    // 2026-09-23 -- commodities_credit retired, split into 3 by commodity
    // type -- user: "Commodities -> Is there way to separate them into
    // multple panels by some grouping?" See db/seeds_macro_area.sql.
    commodities_energy:  'macroRailEnergy',
    commodities_metals:  'macroRailMetals',
    commodities_ag:      'macroRailAg',
    commodities_industrial: 'macroRailIndustrial',   // 2026-11-11: split from Industrial & Ag; sits under Other RR
    usd_currency:        'macroRailUsd',
    country_etfs:        'macroRailCountry',
    cannabis:            'macroRailCannabis',
    software:            'macroRailSoftware',   // 2026-11-23, user-directed: Software panel, bottom of the last column
    crypto:               'macroRailCrypto',
    sector_etfs:         'macroRailSectorEtfs',
    remaining:           'macroRailRemaining',
    rr_other:            'macroRailOtherRr',   // 2026-10-16 -- Hedgeye RR symbols not on any other panel
    // 2026-09-24 -- "Accounts" panel: live current holdings (not a
    // ref_macro_area row) -- user: "add a new panel for accounts ...
    // display all stocks in all accounts." One merged area (was briefly 2,
    // one per broker -- "I only need one header bar 'Accounts'"), laid out
    // in 5 columns via CSS (see styles.css's own comment). See
    // api/routers/macro_areas.py's own comment on holdings_by_source.
    accounts:            'macroRailAccounts',
    // 2026-09-30 -- Hedgeye Signal Strength list as rows (alt view of the
    // Sectors (Signal Strength) panel), one separator per SSS sector.
    sss_signal:          'marketReadSectorRows',
    // 2026-10-17 -- PS & ETF Pro (two groups) and CALL panels under Signal Strength (full lists).
    ps_etf:              'macroRailPsEtf',
    call_list:           'macroRailCall',
  };

  // Areas whose members carry an account_group tag (separator row + per-group
  // sort) -- Accounts groups by account, Signal Strength rows by sector.
  var _GROUPED_AREAS = { accounts: true, sss_signal: true, ps_etf: true, call_list: true };   // call_list: CALL + II Long + II Short (2026-12-09)

  // Per-panel member sort, toggled by each panel's header .msr-sort-btn
  // (index.html) -- keyed by area_key, in-memory only (resets on reload).
  // 0 = default (API order) / 1 = pct_change descending (gainers first,
  // losers sink to the bottom) / 2 = pct_change ascending (losers first).
  // Plain high-to-low / low-to-high, same as clicking a table column's sort
  // arrow twice -- NOT sorted by |pct_change| (that mixed reds into the
  // "descending" state: a -5% loser ranked above a +2% gainer since both
  // sides' magnitudes were compared together). Cycled on click, re-applied
  // to the last-fetched data (_lastAreasData) on every renderRail() call so
  // it survives a date-change/manual refresh until the user picks something
  // else.
  var _railSort = {};
  // 2026-11-11, user: every rail panel (and each account/sector group) starts sorted by % change, best first. The state is "untouched"
  // until the user clicks an arrow: _rs() reads it as 1 (% change high to low); the cycle is then 2 (low to high), 0 (most bullish first), 1 ...
  function _rs(key) { return _railSort[key] === undefined ? 1 : _railSort[key]; }
  var _lastAreasData = null;
  var _SORT_GLYPH = ['⇅', '↓', '↑'];   // ⇅ ↓ ↑
  var _SORT_TITLE = [
    'Sort: most bullish first (click to sort % change high to low)',
    'Sort: % change high to low (click for low to high)',
    'Sort: % change low to high (click to return to most bullish first)',
  ];

  // 2026-09-30, user-directed default order for every rail panel, the Accounts
  // groups and the Signal Strength rows: most bullish on top (outlook Bullish,
  // quad glyphs green) down to most bearish (outlook Bearish, glyphs red).
  // Key = outlook (Bullish > none/neutral > Bearish), then net quad-glyph
  // score (each of the 6 carets +1 green / -1 red, the two big ones -- 60D
  // window and Qtr -- count double), then the API's own order. Gauge rows
  // (Volatility) have no carets/outlook logic and keep their API order.
  function _bullScore(m) {
    if (!m || m.role === 'gauge') return [0, 0];
    var o = String(m.outlook || '').trim().toLowerCase();
    var oRank = o === 'bullish' ? 1 : o === 'bearish' ? -1 : 0;
    var net = 0;
    if (m.macro6) {
      _MACRO6_ORDER.forEach(function (pair) {
        var leg = m.macro6[pair[0]];
        var n = leg && leg.stance != null ? Number(leg.stance) : 0;
        net += (n > 0 ? 1 : n < 0 ? -1 : 0) * (pair[2] ? 2 : 1);
      });
    }
    return [oRank, net];
  }
  function _bullishFirst(list) {
    return list.map(function (m, i) { return { m: m, i: i, k: _bullScore(m) }; })
      .sort(function (a, b) { return (b.k[0] - a.k[0]) || (b.k[1] - a.k[1]) || (a.i - b.i); })
      .map(function (x) { return x.m; });
  }

  // 2026-10-15 -- Major Markets / Sectors also sort by any of their Day / MTD / QTD / YTD
  // column headers (_railSortField[area] = the member field, default pct_change).
  var _railSortField = {};
  // 2026-11-21, user-directed: with the Aft radio on, a panel that has not been sorted by hand orders by the after-hours % change.
  function _sortFieldOf(area) { return _railSortField[area] || (_modes.rail === 'ext' ? 'e_pct' : 'pct_change'); }
  // 2026-10-19, user-directed: a futures (or index) row and its ETF sit side by side. ETF -> its partner row; in the default order
  // the ETF is moved to sit directly under the partner whenever both are in the same panel. Column sorts still order purely by the column.
  var _ETF_PAIR = { GLD: '/GC', SLV: '/SI', CPER: '/HG', CORN: '/ZC', WEAT: '/ZW', SOYB: '/ZS',
                    FXB: '/6B', FXC: '/6C', FXE: '/6E', FXY: '/6J', EWJ: 'N225:JP', EWG: 'GDAXI:DE' };
  function _pairUp(list) {
    var out = list.slice(), have = {};
    out.forEach(function (m) { have[m.symbol] = true; });
    Object.keys(_ETF_PAIR).forEach(function (etf) {
      var p = _ETF_PAIR[etf];
      if (!have[etf] || !have[p]) return;
      var i = out.findIndex(function (m) { return m.symbol === etf; });
      var item = out.splice(i, 1)[0];
      out.splice(out.findIndex(function (m) { return m.symbol === p; }) + 1, 0, item);
    });
    return out;
  }
  function _sortByMode(list, mode, field, untouched) {
    if (untouched) {
      // Default: a plain sort by % change, best first -- no pinned-on-top and no futures/ETF pairing, so the panel reads in true order
      // (2026-11-11: pins and pairs left Precious Metals out of order). Pins and pairs still apply in the "most bullish first" state.
      return _sortByMode(list, 1, field);
    }
    if (!mode) {
      // Pinned members (ref_macro_area.pinned) stay on top in their configured order; the rest sort bullish-first.
      var pins = list.filter(function (m) { return m.pinned; });
      return _pairUp(pins.length ? pins.concat(_bullishFirst(list.filter(function (m) { return !m.pinned; }))) : _bullishFirst(list));
    }
    field = field || 'pct_change';
    return list.slice().sort(function (a, b) {
      var av = (a && a[field] != null) ? a[field] : null;
      var bv = (b && b[field] != null) ? b[field] : null;
      if (av == null && bv == null) return 0;
      if (av == null) return 1;   // no-data members sink to the bottom
      if (bv == null) return -1;
      return mode === 1 ? (bv - av) : (av - bv);
    });
  }

  // 2026-09-24, user-directed: "each account should have sort arrows" --
  // the "accounts" area's members carry an account_group tag (see
  // railAreaRow's separator logic) and need sorting WITHIN each group
  // independently (a click on one account's arrow must not reorder any
  // other account, and must never merge/reorder across the group
  // boundaries the separators rely on) -- every other area still sorts as
  // one flat list, unchanged.
  // 2026-12-15, user-directed: With the Buy+Sell radio picked, Buy rows then Sell rows sit at the top of each rail (stable: the chosen sort holds inside each part).
  function _actSide(m) {
    if (!(m.action_code || m.action) || !window.actionDisplay) return '';
    var d = window.actionDisplay(m.action_code || m.action);
    return d && (d.side === 'buy' || d.side === 'sell') ? d.side : '';
  }
  function _buySellFirst(list) {   // all Buys, then all Sells, then the rest (stable inside each part)
    if (document.body.getAttribute('data-rf-act') !== 'buysell') return list;   // only when the Buy+Sell radio is picked
    var buy = [], sell = [], rest = [];
    list.forEach(function (m) { var s = _actSide(m); (s === 'buy' ? buy : s === 'sell' ? sell : rest).push(m); });
    return buy.concat(sell, rest);
  }
  document.addEventListener('rf-act-changed', function () { if (_lastAreasData) renderRail(_lastAreasData); });
  function _sortedMembers(area) {
    var out = _sortedMembers0(area);
    if (!out.some(function (m) { return m.account_group != null; })) return _buySellFirst(out);
    var order = [], by = {};   // account-grouped rails: group the Buy/Sell rows inside each account, keep the account order
    out.forEach(function (m) { var g = String(m.account_group); if (!by[g]) { by[g] = []; order.push(g); } by[g].push(m); });
    return order.reduce(function (acc, g) { return acc.concat(_buySellFirst(by[g])); }, []);
  }
  function _sortedMembers0(area) {
    var members = area.members || [];
    if (_modes.rail === 'rng') members.forEach(_rngAttach);
    if (_modes.rail === 'pk') members.forEach(_pkAttach);
    if (_modes.rail === 'ext') members.forEach(_extAttach);
    if (_modes.rail === 'vol') members.forEach(_volAttach);   // Vol mode: numbers on the members so the column headers can sort by them
    if (_GROUPED_AREAS[area.area_key] && !area.flat) {
      var order = [], byGroup = {};
      members.forEach(function (m) {
        var g = m.account_group || '';
        if (!byGroup[g]) { byGroup[g] = []; order.push(g); }
        byGroup[g].push(m);
      });
      var out = [];
      order.forEach(function (g) {
        var gk = area.area_key + ':' + g;
        out = out.concat(_sortByMode(byGroup[g], _rs(gk), _sortFieldOf(area.area_key), _railSort[gk] === undefined));
      });
      return out;
    }
    return _sortByMode(members, _rs(area.area_key), _sortFieldOf(area.area_key), _railSort[area.area_key] === undefined);
  }

  document.addEventListener('click', function (ev) {
    var hb = ev.target.closest && ev.target.closest('.msr-colhdr-btn');
    if (hb) {
      var a = hb.getAttribute('data-area'), f = hb.getAttribute('data-field'), g0 = hb.getAttribute('data-group'), k0 = g0 ? a + ':' + g0 : a;
      if (_sortFieldOf(a) !== f || !_rs(k0)) { _railSortField[a] = f; _railSort[k0] = 1; }
      else { _railSort[k0] = (_rs(k0) + 1) % 3; }
      if (_lastAreasData) renderRail(_lastAreasData);
      return;
    }
    var btn = ev.target.closest && ev.target.closest('.msr-sort-btn');
    if (!btn) return;
    var area = btn.getAttribute('data-area');
    if (!area) return;
    var group = btn.getAttribute('data-group');
    _railSortField[area] = 'pct_change';   // the header arrow always sorts by Day %
    var key = group ? (area + ':' + group) : area;
    var mode = (_rs(key) + 1) % 3;
    _railSort[key] = mode;
    btn.textContent = _SORT_GLYPH[mode];
    btn.title = _SORT_TITLE[mode];
    if (_lastAreasData) renderRail(_lastAreasData);
  });

  // 2026-10-16, user-directed: AI Bubble panel -- a panel like Major Markets: one column per supply-chain layer
  // (ref_ai_layer, area ai_bubble, group = layer), each member an ordinary rail row (outlook-coloured name, Td/Tn, risk range
  // bar, candle, % change), bullish first. Everything is live data; nothing about bullish/bearish is stored.
  var _AB_KEY = 'aiBubbleCollapsed';
  function _abSide(m) {
    var o = String(m.outlook || '').toLowerCase();
    return o.indexOf('bull') >= 0 ? 'bull' : o.indexOf('bear') >= 0 ? 'bear' : o ? 'neutral' : 'none';
  }
  function renderAiBubble(areas) {
    var band = document.getElementById('aiBubbleBand'), body = document.getElementById('aiBubbleBody');
    if (!band || !body) return;
    var area = (areas || []).filter(function (a) { return a.area_key === 'ai_bubble'; })[0];
    if (!area || !(area.members || []).length) { band.hidden = true; return; }
    band.hidden = false;
    var order = [], by = {};
    area.members.forEach(function (m) {
      var g = m.account_group || '';
      if (!by[g]) { by[g] = []; order.push(g); }
      by[g].push(m);
    });
    var tb = 0, tr = 0, tn = 0, tx = 0;
    // Pack the layers into columns of AB_PER_COL stocks each (a layer longer than that continues in the next column under a
    // "(cont.)" header), so the panel takes the least height. Rows keep the rail's order: bullish first inside a layer.
    var AB_PER_COL = 6, pcols = [[]], used = 0;
    order.forEach(function (g) {
      var sorted = _sortedMembers({ area_key: 'ai_bubble', members: by[g].map(function (m) { var c = Object.assign({}, m); delete c.account_group; return c; }) });
      var nb = 0, nr = 0;
      sorted.forEach(function (m) {
        var sd = _abSide(m);
        if (sd === 'bull') { nb++; tb++; } else if (sd === 'bear') { nr++; tr++; } else if (sd === 'neutral') tn++; else tx++;
      });
      var left = sorted.slice(), first = true;
      while (left.length) {
        if (used >= AB_PER_COL) { pcols.push([]); used = 0; }
        var take = left.splice(0, AB_PER_COL - used);
        used += take.length;
        var rows = railAreaRow({ area_key: 'ai_bubble', label: 'AI Bubble', hot_pct: area.hot_pct, cold_pct: area.cold_pct, members: take });
        pcols[pcols.length - 1].push('<div class="ab-colhdr"><span>' + esc(g) + (first ? '' : ' (cont.)') + '</span>' +
          (first ? '<span class="ab-cnt"><b class="up">' + nb + '</b> | <b class="dn">' + nr + '</b></span>' : '') +
          ((_modes.rail === 'perf' || _modes.rail === 'vol' || _modes.rail === 'rng' || _modes.rail === 'pk' || _modes.rail === 'ext') ?'<span class="msr-colhdr">' + _periodHeader({ area_key: 'ai_bubble' }, true) + '</span>' : '') + '</div>' + rows);
        first = false;
      }
    });
    var cols = pcols.map(function (c) { return '<div class="ab-col">' + c.join('') + '</div>'; }).join('');
    body.innerHTML = '<div class="ab-grid">' + cols + '</div>';
    var tot = document.getElementById('aiBubbleTotals');
    if (tot) tot.innerHTML = '<span class="ab-up">\u25B2 ' + tb + '</span> bullish \u00B7 <span class="ab-dn">\u25BC ' + tr + '</span> bearish \u00B7 ' + tn + ' neutral \u00B7 ' + tx + ' no data \u00B7 RR outlook';
    var collapsed = false;
    try { collapsed = localStorage.getItem(_AB_KEY) === '1'; } catch (e) {}
    band.classList.toggle('ab-collapsed', collapsed);
    var btn = document.getElementById('aiBubbleToggle');
    if (btn && !btn._abWired) {
      btn._abWired = true;
      btn.addEventListener('click', function () {
        var c = !band.classList.contains('ab-collapsed');
        band.classList.toggle('ab-collapsed', c);
        btn.innerHTML = c ? '&#9652;' : '&#9662;';
        try { localStorage.setItem(_AB_KEY, c ? '1' : '0'); } catch (e) {}
      });
    }
    if (btn) btn.innerHTML = collapsed ? '&#9652;' : '&#9662;';
  }

  // 2026-10-16, user-directed: the Accounts rail follows the right-column account checkboxes (state.sideAccounts): a group (F-A, F-M,
  // IRA ...) shows when any of its accounts is checked; nothing checked = all. data.account_groups maps group -> account numbers.
  function _filterAccounts(areas, data) {
    var sel = ((window.state && window.state.sideAccounts) || []).map(String);
    if (!sel.length) return areas;
    var gmap = (data && data.account_groups) || {};
    return areas.map(function (a) {
      if (a.area_key !== 'accounts') return a;
      var c = Object.assign({}, a);
      c.members = (a.members || []).filter(function (m) {
        return (gmap[m.account_group] || []).some(function (n) { return sel.indexOf(String(n)) >= 0; });
      });
      return c;
    });
  }
  document.addEventListener('side-accounts-changed', function () { if (_lastAreasData) renderRail(_lastAreasData); });

  // 2026-10-20, user-directed: every rail panel header gets a copy button that copies the panel's WHOLE symbol list (all of its members,
  // e.g. every Signal Strength name, including ones TOS does not carry), comma separated so it pastes straight into a TOS watchlist.
  function _copyToClipboard(text, done) {
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); } catch (e) { /* nothing more to do */ }
      ta.remove(); done();
    }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, fallback); else fallback();
  }
  function _areaSymbols(areaKey, group) {
    var a = ((_lastAreasData && _lastAreasData.areas) || []).filter(function (x) { return x.area_key === areaKey; })[0];
    var out = [], seen = {};
    ((a && a.members) || []).forEach(function (m) {
      if (group != null && m.account_group !== group) return;   // one group of the panel (e.g. a single account)
      if (m.symbol && !seen[m.symbol]) { seen[m.symbol] = 1; out.push(m.symbol); }
    });
    return out;
  }
  function _addCopyButtons(areas) {
    (areas || []).forEach(function (a) {
      var cid = _AREA_CONTAINER_ID[a.area_key];
      var c = cid && document.getElementById(cid);
      var band = c && c.closest ? c.closest('section') : null;
      if (!band && a.area_key === 'ai_bubble') band = document.getElementById('aiBubbleBand');   // AI Bubble has no rail container of its own
      var hh = band && band.querySelector('.msr-section-hdr');
      if (!hh) return;
      var btn = hh.querySelector(':scope > .msr-copy-btn');
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'msr-copy-btn';
        btn.innerHTML = '&#10697;';
        hh.insertBefore(btn, hh.childNodes[1] || null);   // right after the panel title
      }
      btn.setAttribute('data-area', a.area_key);
      btn.title = 'Copy all ' + _areaSymbols(a.area_key).length + ' symbols in this panel';
    });
  }
  document.addEventListener('click', function (ev) {
    var b = ev.target && ev.target.closest ? ev.target.closest('.msr-copy-btn') : null;
    if (!b) return;
    ev.preventDefault(); ev.stopPropagation();
    var syms = _areaSymbols(b.getAttribute('data-area'), b.hasAttribute('data-group') ? b.getAttribute('data-group') : null);
    if (!syms.length) return;
    _copyToClipboard(syms.join(', '), function () {
      b.innerHTML = '&#10003;';
      setTimeout(function () { b.innerHTML = '&#10697;'; }, 1200);
    });
  }, true);

  function renderRail(data) {
    _lastAreasData = data;
    var areas = _filterAccounts((data && data.areas) || [], data);
    var byContainer = {};
    areas.forEach(function (area) {
      var containerId = _AREA_CONTAINER_ID[area.area_key];
      if (!containerId) return;
      var shown = (area.area_key === 'sss_signal' && _modes.sss === 'list') ? _flatArea(area) : area;
      byContainer[containerId] = (byContainer[containerId] || '') + railAreaRow(shown);
    });

    Object.keys(_AREA_CONTAINER_ID).forEach(function (key) {
      var containerId = _AREA_CONTAINER_ID[key];
      var container = document.getElementById(containerId);
      if (!container) return;
      container.innerHTML = byContainer[containerId] || '<div class="msr-loading">No data.</div>';
    });
    // A panel left with no members (Crypto, after its two rows moved to Major Markets) hides itself.
    ['crypto'].forEach(function (k) {
      var c = document.getElementById(_AREA_CONTAINER_ID[k]), band = c && c.closest ? c.closest('section.rail-band') : null;
      if (band) band.hidden = !byContainer[_AREA_CONTAINER_ID[k]];
    });
    renderAiBubble(areas);   // AI Bubble cards (SS-style panel)
    var orBand = document.getElementById('macroOtherRrBand');   // Other RR hides itself when empty
    if (orBand) orBand.hidden = !byContainer.macroRailOtherRr;
    // Perf mode: every rail panel gets the Day / 1WK / 3W / 3M column header (injected here, removed in every other mode).
    Object.keys(_AREA_CONTAINER_ID).forEach(function (k) {
      var c = document.getElementById(_AREA_CONTAINER_ID[k]), band = c && c.closest ? c.closest('section.rail-band') : null;
      var hh = band && band.querySelector('.msr-section-hdr');
      if (!hh || _PERIOD_AREAS[k] || _GROUPED_AREAS[k]) return;   // grouped panels (Accounts, PS & ETF, ...) carry the header on each group row instead
      var ex = hh.querySelector(':scope > .msr-colhdr[data-perf]');
      var ar2 = areas.filter(function (a) { return a.area_key === k; })[0];
      if ((_modes.rail === 'perf' || _modes.rail === 'vol' || _modes.rail === 'rng' || _modes.rail === 'pk' || _modes.rail === 'ext') && ar2) {
        if (!ex) { ex = document.createElement('span'); ex.className = 'msr-colhdr'; ex.setAttribute('data-perf', '1'); hh.appendChild(ex); }
        ex.innerHTML = _periodHeader(ar2, true);
      } else if (ex) { ex.remove(); }
    });
    Object.keys(_PERIOD_AREAS).forEach(function (k) {
      var hdr = document.getElementById('colhdr_' + k);
      var ar = areas.filter(function (a) { return a.area_key === k; })[0];
      if (hdr && ar) hdr.innerHTML = _periodHeader(ar);
    });
    // 2026-12-09, user-directed: when a panel's rows scroll (a scroll bar), the rows end one scroll-bar width to the left of the column
    // header, which sits outside the scroller. Push the header in by the same width so the columns line up.
    Object.keys(_AREA_CONTAINER_ID).forEach(function (k) {
      var c = document.getElementById(_AREA_CONTAINER_ID[k]), band = c && c.closest ? c.closest('section.rail-band') : null;
      var hdr = (_PERIOD_AREAS[k] && document.getElementById('colhdr_' + k)) || (band && band.querySelector('.msr-section-hdr > .msr-colhdr'));
      if (!hdr || !c) return;
      var w = 0;
      for (var e = c; e && e !== document.body; e = e.parentElement) {
        var o = getComputedStyle(e).overflowY;
        if ((o === 'auto' || o === 'scroll') && e.offsetWidth - e.clientWidth > 0) { w = e.offsetWidth - e.clientWidth; break; }
        if (e.classList && e.classList.contains('rail-band')) break;
      }
      hdr.style.marginRight = w ? 'calc(-6.8px + ' + w + 'px)' : '';
    });
    renderAccountsCards(areas);
    _addCopyButtons(areas);
    paintSideAcctPl();
    // TASK_149: area-verdict pills on the rails (web/area_verdicts.js; no-op until its data lands).
    if (window.AreaVerdicts) window.AreaVerdicts.decorateRails();
  }

  // 2026-09-30, user-directed: Accounts panel "Cards" view -- the same
  // holdings, grouped into sector cards like Sectors (Signal Strength). One
  // pill per distinct symbol (a stock held in 2 accounts shows once), outline
  // green/red = actionable buy/sell, else gray; same classes as
  // market_read.js's member pills.
  function _styleTags(m) {
    var t = (m.drivers || []).filter(function (d) { return d.category === 'Equity Style'; })
                             .map(function (d) { return d.sub_cat; });
    return t.length ? t : ['No style'];
  }

  // Cards for one area's members, grouped by sector or (style) by each
  // style tag -- a stock can sit in several style cards.
  function _groupedCardsHtml(members, byStyle, showHolding) {
    var groups = {}, seen = {};
    members.forEach(function (m) {
      (byStyle ? _styleTags(m) : [m.sector || 'Unclassified']).forEach(function (g) {
        // Accounts cards: one pill per (stock, account) holding.
        var k = g + '|' + m.symbol + (showHolding ? '|' + m.account_group : '');
        if (seen[k]) return;
        seen[k] = true;
        (groups[g] = groups[g] || []).push(m);
      });
    });
    // Total held across the panel (each stock/account holding counted once, even when a style puts it in several cards).
    var holdTotal = 0, holdSeen = {};
    if (showHolding) members.forEach(function (m) {
      var hk = m.symbol + '|' + m.account_group;
      if (holdSeen[hk]) return;
      holdSeen[hk] = true;
      holdTotal += Number(m.market_value) || 0;
    });
    var buy = { ADD: 1, INCREASE: 1 }, sell = { REMOVE: 1, REDUCE: 1 };
    var cards = Object.keys(groups).sort().map(function (g) {
      var pills = groups[g].map(function (m) {
        var cls = buy[m.action] ? 'mr-mem-buy' : sell[m.action] ? 'mr-mem-sell' : 'mr-mem-noact';
        var pct = '';
        if (m.pct_change != null) {
          var txt = (m.pct_change >= 0 ? '+' : '') + Number(m.pct_change).toFixed(1) + '%';
          pct = ' <span class="mr-mem-pct ' + (m.pct_change < 0 ? 'dn' : 'up') + '">' + esc(txt) + '</span>';
        }
        // Accounts cards only: account + held amount in $K, e.g. "F-A $5.3K".
        var hold = '';
        if (showHolding && m.account_group) {
          var mv = m.market_value;
          var k$ = mv == null ? '' : ' $' + (Math.abs(mv) < 10000 ? (mv / 1000).toFixed(1) : Math.round(mv / 1000)) + 'K';
          hold = ' <span class="mr-mem-hold">' + esc(m.account_group) + k$ + '</span>';
        }
        return '<span class="mr-mem ' + cls + '" title="' + esc(m.symbol + (m.action ? ' - ' + m.action : '')) + '">' +
               symLink(esc(m.symbol), m.symbol, m.desc) + hold + pct + '</span>';
      }).join(' ');
      // Accounts cards: also the amount held in this group ($K) and its share of everything held in the panel.
      var gSum = groups[g].reduce(function (t, m) { return t + (Number(m.market_value) || 0); }, 0);
      var share = '';
      if (showHolding && holdTotal > 0) {
        var gk = Math.abs(gSum) < 10000 ? (gSum / 1000).toFixed(1) : Math.round(gSum / 1000);
        share = ' &middot; $' + gk + 'K &middot; ' + (gSum / holdTotal * 100).toFixed(gSum / holdTotal < 0.1 ? 1 : 0) + '%';
      }
      return '<div class="mr-sm"><div class="mr-sm-name"><span class="mr-sm-name-left"><b>' + esc(g) +
             '</b></span><span class="mr-tile-curmax">' + groups[g].length + share + '</span></div>' +
             '<div class="mr-sm-members">' + pills + '</div></div>';
    }).join('');
    return '<div class="mr-sect">' + cards + '</div>';
  }

  // Accounts: Sectors or Style cards (one container, per the radio).
  // Signal Strength: Style cards only (its Sectors cards are market_read.js's).
  function renderAccountsCards(areas) {
    var byKey = {};
    areas.forEach(function (a) { byKey[a.area_key] = a; });
    var el = document.getElementById('macroRailAccountsCards');
    if (el) {
      var acct = byKey.accounts;
      el.innerHTML = (acct && (acct.members || []).length)
        ? _groupedCardsHtml(acct.members, _modes.accounts === 'style', true)
        : '<div class="msr-loading">No holdings.</div>';
    }
    var sl = document.getElementById('marketReadSectorStyle');
    if (sl) {
      var sss = byKey.sss_signal;
      sl.innerHTML = (sss && (sss.members || []).length)
        ? _groupedCardsHtml(sss.members, true)
        : '<div class="msr-loading">No data.</div>';
    }
  }

  /* ── legacy full-width card (kept for backward-compat) ─────────────── */
  function stancePillHtml(stance, conviction) {
    if (!stance) return '<span class="mra-stance mra-neutral">—</span>';
    var cls = stance === 'Long' ? 'mra-long'
            : stance === 'Short' ? 'mra-short'
            : 'mra-neutral';
    var convTxt = (conviction !== null && conviction !== undefined)
      ? ' <span class="mra-conv">' + Math.round(conviction * 100) + '%</span>'
      : '';
    return '<span class="mra-stance ' + cls + '">' + esc(stance) + convTxt + '</span>';
  }

  function durationChip(val, label) {
    if (val === null || val === undefined) return '<span class="mra-chip mra-chip-na">' + label + ':—</span>';
    var cls = val > 0 ? 'mra-chip-bull' : val < 0 ? 'mra-chip-bear' : 'mra-chip-flat';
    var arrow = val > 0 ? '▲' : val < 0 ? '▼' : '—';
    return '<span class="mra-chip ' + cls + '">' + label + ':' + arrow + '</span>';
  }

  // label (2026-09-01, user request -- "RR bar hover missing the actual
  // values"): this bar is an AREA-LEVEL median across every member's own
  // rr_pos, not one symbol's LRR/TRR -- there's no single "LRR X / TRR Y"
  // pair to show here the way railRangeBar's per-symbol bars can. Naming
  // it as a median instead is still strictly more informative than the
  // old bare percentage, without fabricating numbers that don't exist for
  // an aggregate.
  function rrBarHtml(rr_pos, is_hot, is_cold, label) {
    if (rr_pos === null || rr_pos === undefined) return '<span class="mra-no-rr">n/a</span>';
    var pct = Math.max(0, Math.min(1, rr_pos));
    var tickPct = Math.round(pct * 100);
    var fillCls = is_hot ? ' mra-rb-hot' : is_cold ? ' mra-rb-cold' : '';
    var title = (label ? label + ': ' : '') + tickPct + '% of range (area median across members)';
    return (
      '<div class="rr-rb mra-rb" title="' + esc(title) + '">' +
        '<div class="rr-rb-fill' + fillCls + '" style="width:' + tickPct + '%"></div>' +
        '<div class="rr-rb-tick" style="left:' + tickPct + '%"></div>' +
      '</div>' +
      '<span class="mra-rb-label">' + tickPct + '%</span>'
    );
  }

  function extremesHtml(hot, cold) {
    var out = '';
    (hot || []).forEach(function (sym) {
      out += '<span class="mra-ext-hot" title="Overbought — trim">' + esc(sym) + ' ▲</span> ';
    });
    (cold || []).forEach(function (sym) {
      out += '<span class="mra-ext-cold" title="Oversold — add">' + esc(sym) + ' ▼</span> ';
    });
    return out || '<span class="mra-muted">—</span>';
  }

  // 2026-09-21 (TASK_145) -- areaRowHtml/sectorsHtml/corrPlaceholderHtml
  // removed alongside renderLegacyCard below: dead code, no remaining
  // caller (they only ever fed the legacy full-width card's <table> rows).
  // renderLegacyCard/injectLegacyCard removed:
  // dead code, never mounted (no screen ever had a #macroReadCard anchor),
  // superseded by web/market_read.js's Band ① headline sentence (rendered
  // into #regimeLineBand) + Band ③ theme grid, which read the richer
  // /api/market-read endpoint instead of /api/macro-areas.
  function renderError(msg) {
    var rail = document.getElementById('macroRailAreas');
    if (rail) rail.innerHTML = '<div class="msr-err">Unavailable: ' + esc(msg) + '</div>';
  }

  // 2026-08-27 -- your own $ exposure per sector, tagged onto each name in
  // renderSectorsPanel's Leaders/Laggards/Rotate-in chip lists -- same
  // drv_category_perf table (via /api/cockpit/factor-scorecard?axis=
  // sector) the Sector factor-scorecard grid and Portfolio Mix's Sector
  // pie both read, so this agrees with those rather than recomputing its
  // own $ totals from raw held rows. Whole-portfolio (no accounts= filter)
  // -- this rail panel has no Accounts-filter UI of its own to scope it
  // further. Best-effort: a failure here still lets the chip lists render,
  // just without the $ exposure tag.
  async function _fetchSectorExposure(dateParam) {
    try {
      var qs = dateParam ? dateParam + '&axis=sector' : '?axis=sector';
      var resp = await fetch('/api/cockpit/factor-scorecard' + qs);
      if (!resp.ok) return {};
      var data = await resp.json();
      var map = {};
      (data.rows || []).forEach(function (r) { map[r.category] = r; });
      return map;
    } catch (e) { return {}; }
  }

  /* ── main load ──────────────────────────────────────────────────────── */
  async function load() {
    var dateEl    = document.getElementById('datePicker');
    var dateParam = dateEl && dateEl.value ? '?date=' + dateEl.value : '';
    try {
      _loadExtMap();   // pre-market / after-hours prices for the 'Ext' radio (display only)
      _loadPeakMap();   // 6-month highs and lows for the 'Hi-Lo' radio (display only)
      _loadVolMap();   // options-vol numbers for the 'Vol' radio (re-renders the rails itself when they land and Vol is on)
      _loadAcctPl(dateEl);   // today's profit / loss on each account header (re-renders the rails when it lands)
      var resp = await fetch('/api/macro-areas' + dateParam);
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      var data = await resp.json();
      var exposureMap = await _fetchSectorExposure(dateParam);

      /* Primary: render side rail */
      renderRail(data);
      renderSectorsPanel(data && data.sectors, exposureMap);

      /* Notify USD-corr listener that areas card is ready */
      document.dispatchEvent(new CustomEvent('macroReadReady', { detail: data }));
    } catch (e) {
      renderError(e && e.message ? e.message : String(e));
    }
  }

  // 2026-08-10 -- Dashboard (/) has no `main .card` element (Actionable's
  // own layout marker) but does have #macroRailVolatility once this script
  // loads there too -- widened rather than replaced so Actionable's
  // original check still stands unchanged. User: "add Volatility & Major
  // Market panels that you see on actionable screen to dashboard screen on
  // the right side."
  // 2026-09-24, user-directed: "Accounts bar should have collapsable arrow
  // at the end" -- same self-contained toggle pattern as market_read.js's
  // Macro Rail/Sectors toggles (static header bar, own localStorage key,
  // wired once here since #macroRailAccounts is static markup too, not
  // rebuilt by renderRail() itself -- only its inner content is).
  var ACCOUNTS_COLLAPSE_KEY = 'macroRailAccounts_collapsed';
  function _applyAccountsCollapse(collapsed) {
    var body = document.getElementById('macroRailAccounts');
    var btn = document.getElementById('accountsToggle');
    if (body) body.style.display = collapsed ? 'none' : '';
    var band = document.getElementById('macroAccountsBand');
    if (band) band.classList.toggle('panel-collapsed', collapsed);
    if (btn) {
      btn.innerHTML = collapsed ? '&#9652;' : '&#9662;';
      btn.setAttribute('aria-label', (collapsed ? 'Expand' : 'Collapse') + ' Accounts panel');
    }
  }

  // 2026-09-24 -- %/Price/$ radio group (index.html's "Macro Rail" header)
  // -- global toggle, so flipping it re-renders every panel including
  // Accounts in one shot via the same renderRail(_lastAreasData) path the
  // per-panel sort arrows already use. Reflects the persisted _chgMode on
  // load so a refresh doesn't silently reset back to %.
  function _initChgModeToggle() {
    // msrValueMode = chip mode for every rail panel; msrValueModeAcct / msrValueModeSss = that panel's view (rows / cards / style; Signal Strength also list).
    var GROUP_OF_NAME = { msrValueMode: 'rail', msrValueModeAcct: 'accounts', msrValueModeSss: 'sss' };
    var radios = document.querySelectorAll('input[name^="msrValueMode"]');
    if (!radios.length) return;
    radios.forEach(function (r) {
      var g = GROUP_OF_NAME[r.name] || 'rail';
      r.checked = (r.value === _modes[g]);
      r.addEventListener('change', function () {
        if (!r.checked) return;
        _modes[g] = r.value;
        try { localStorage.setItem(_MODE_KEYS[g], _modes[g]); } catch (e) {}
        _applyViews();
        if (_lastAreasData) renderRail(_lastAreasData);
      });
    });
  }

  // 2026-10-17 -- collapse arrows for the PS & ETF and CALL panels (own localStorage key each; same arrow convention as the others).
  function _wirePanelToggle(btnId, bodyId, key, title) {
    var btn = document.getElementById(btnId), body = document.getElementById(bodyId);
    if (!btn || !body) return;
    function apply(c) {
      body.style.display = c ? 'none' : '';
      btn.innerHTML = c ? '&#9652;' : '&#9662;';
      btn.setAttribute('aria-label', (c ? 'Expand ' : 'Collapse ') + title + ' panel');
    }
    var c0 = false;
    try { c0 = localStorage.getItem(key) === '1'; } catch (e) {}
    apply(c0);
    btn.addEventListener('click', function () {
      var c = body.style.display !== 'none';
      try { localStorage.setItem(key, c ? '1' : '0'); } catch (e) {}
      apply(c);
    });
  }

  function init() {
    if (!document.querySelector('main .card') && !document.getElementById('macroRailVolatility')) return;
    load();
    _loadMacroMap();
    _initChgModeToggle();
    _applyViews();
    _wirePanelToggle('psEtfToggle', 'macroRailPsEtf', 'macroRailPsEtf_collapsed', 'PS & ETF');
    _wirePanelToggle('callToggle', 'macroRailCall', 'macroRailCall_collapsed', 'CALL');
    var vsBtn = document.getElementById('vsSpxToggle');
    if (vsBtn) {
      vsBtn.classList.toggle('on', _vsSpx);
      vsBtn.addEventListener('click', function () {
        _vsSpx = !_vsSpx;
        try { localStorage.setItem(_VSSPX_KEY, _vsSpx ? '1' : '0'); } catch (e) {}
        vsBtn.classList.toggle('on', _vsSpx);
        if (_lastAreasData) renderRail(_lastAreasData);
      });
    }
    var dp = document.getElementById('datePicker');
    if (dp) dp.addEventListener('change', load);
    var acctToggle = document.getElementById('accountsToggle');
    if (acctToggle) {
      _applyAccountsCollapse(localStorage.getItem(ACCOUNTS_COLLAPSE_KEY) === '1');
      acctToggle.addEventListener('click', function () {
        var collapsed = localStorage.getItem(ACCOUNTS_COLLAPSE_KEY) !== '1';
        localStorage.setItem(ACCOUNTS_COLLAPSE_KEY, collapsed ? '1' : '0');
        _applyAccountsCollapse(collapsed);
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // Exposed so actionable.js's Refresh button (loadActionable) can re-pull
  // the Macro rail too -- previously only the #datePicker "change" event
  // reloaded it, so the volatility gauges (and the rest of the rail) went
  // stale after the initial page load until the date was changed.
  window.reloadMacroAreas = load;

})();
