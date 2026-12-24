/* Trading Dashboard — shared helpers (opt-in)
 *
 * Per-page scripts each redefine fetchJson(), escapeHtml(), fmtUsd(), and the
 * date-picker loader. This module exposes them on window.td_common so pages
 * can adopt them gradually:
 *
 *     <script src="/static/_common.js"></script>
 *     <script src="/static/portfolio.js"></script>
 *
 *     // in portfolio.js:
 *     const { fetchJson, escapeHtml, fmtUsd, loadDates } = window.td_common;
 *
 * The module is self-contained and side-effect-free at load time (it does
 * NOT mount any DOM, populate any dropdown, or auto-fetch). Existing pages
 * keep their own copies of these helpers and are unaffected until they opt in.
 *
 * Available:
 *   - fetchJson(url, opts)           — fetch wrapper that throws on non-OK
 *   - escapeHtml(s)                  — HTML-escape a string
 *   - fmtUsd(v)                      — format a number as USD string
 *   - fmtPct(v, decimals=2)          — format a number as percentage
 *   - fmtDate(d)                     — format a date (YYYY-MM-DD)
 *   - fmtNum(v)                      — generic number formatter
 *   - loadDates({selectId, cache})   — populate a <select> with /api/dates
 *   - clearDateCache()               — invalidate the localStorage cache
 *
 * The loadDates helper caches /api/dates in localStorage for 10 minutes by
 * default so opening multiple pages in succession doesn't repeat the call.
 */
(function () {
  'use strict';

  const DATE_CACHE_KEY = 'td_dates_cache_v1';
  const DATE_CACHE_TTL_MS = 10 * 60 * 1000;   // 10 minutes

  async function fetchJson(url, opts = {}) {
    const r = await fetch(url, {
      headers: { 'Content-Type': 'application/json' },
      ...opts,
    });
    if (!r.ok) {
      let detail;
      try {
        const body = await r.json();
        detail = body && body.detail ? body.detail : r.statusText;
      } catch (_) {
        detail = r.statusText;
      }
      throw new Error(detail || ('HTTP ' + r.status));
    }
    return r.json();
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[c]);
  }

  /**
   * Format a number as USD.
   * @param {*}       v     — the value
   * @param {object} [opts]
   * @param {boolean} [opts.compact]  — use K/M suffixes (portfolio.js style)
   * @param {boolean} [opts.sign]     — prepend + for positive values
   */
  function fmtUsd(v, opts = {}) {
    if (v === null || v === undefined || v === '') return '';
    const n = Number(v);
    if (!isFinite(n)) return '';
    const abs = Math.abs(n);
    let s;
    if (opts.compact && abs >= 1e6) {
      s = (abs / 1e6).toLocaleString(undefined,
          { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + 'M';
    } else if (opts.compact && abs >= 1e3) {
      s = (abs / 1e3).toLocaleString(undefined,
          { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + 'K';
    } else if (abs >= 1000) {
      s = Math.round(abs).toLocaleString();
    } else {
      s = abs.toFixed(0);
    }
    const prefix = (n < 0 ? '-$' : (opts.sign && n > 0 ? '+$' : '$'));
    return prefix + s;
  }

  /**
   * Format a number as a percentage.
   * @param {*}      v        — the value (treated as already-a-percent, e.g. 5.3 → "5.30%")
   * @param {number} [decimals=2]
   * @param {boolean} [opts.sign]  — prepend + for positive
   */
  function fmtPct(v, decimals = 2, opts = {}) {
    if (v === null || v === undefined || v === '') return '';
    const n = Number(v);
    if (!isFinite(n)) return '';
    const sign = (opts && opts.sign) ? (n >= 0 ? '+' : '') : '';
    return sign + n.toFixed(decimals) + '%';
  }

  function fmtDate(d) {
    if (!d) return '—';
    return String(d).slice(0, 10);
  }

  /**
   * Generic number formatter.
   * @param {*}      v
   * @param {number} [digits=2]  — max decimal places
   */
  function fmtNum(v, digits = 2) {
    if (v === null || v === undefined || v === '') return '';
    const n = Number(v);
    if (!isFinite(n)) return '';
    if (Number.isInteger(n)) return String(n);
    return n.toFixed(digits).replace(/\.?0+$/, '');
  }

  function _readDateCache() {
    try {
      const raw = localStorage.getItem(DATE_CACHE_KEY);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (!obj || !Array.isArray(obj.dates) || !obj.expires_at) return null;
      if (Date.now() > obj.expires_at) return null;
      return obj.dates;
    } catch (_) {
      return null;
    }
  }

  function _writeDateCache(dates) {
    try {
      localStorage.setItem(DATE_CACHE_KEY, JSON.stringify({
        dates,
        expires_at: Date.now() + DATE_CACHE_TTL_MS,
      }));
    } catch (_) { /* quota / private mode — ignore */ }
  }

  function clearDateCache() {
    try { localStorage.removeItem(DATE_CACHE_KEY); } catch (_) { /* */ }
  }

  /**
   * Populate a <select> with the list of snapshot dates from /api/dates.
   * @param {object} opts
   * @param {string} opts.selectId   ID of the <select> element.
   * @param {boolean} [opts.cache]   Use localStorage cache (default true).
   * @returns {Promise<string[]>}    The dates, newest first.
   */
  async function loadDates({ selectId, cache = true } = {}) {
    let dates = cache ? _readDateCache() : null;
    if (!dates) {
      dates = await fetchJson('/api/dates');
      if (cache && Array.isArray(dates)) _writeDateCache(dates);
    }
    if (selectId) {
      const sel = document.getElementById(selectId);
      if (sel) {
        sel.innerHTML = '';
        for (const d of dates) {
          const o = document.createElement('option');
          o.value = d;
          o.textContent = d;
          sel.appendChild(o);
        }
      }
    }
    return dates;
  }

  // ── Yahoo Finance lookup link ─────────────────────────────────────
  // Returns an inline HTML snippet (small "Y!" badge) that opens the
  // symbol's Yahoo Finance quote page in a new tab. Empty string when
  // the symbol is a pseudo / cash marker that Yahoo doesn't index.
  function yahooLink(symbol) {
    if (!symbol) return '';
    const sym = String(symbol).trim();
    if (!sym) return '';
    if (sym.includes('**') || /^cash/i.test(sym) ||
        sym === 'Cash & Cash Investments') return '';
    const url = 'https://finance.yahoo.com/quote/' + encodeURIComponent(sym) + '/';
    const safe = escapeHtml(sym);
    return '<a href="' + url + '" target="_blank" rel="noopener noreferrer" '
         + 'onclick="event.stopPropagation()" '
         + 'title="Open ' + safe + ' on Yahoo Finance" '
         + 'style="margin-right:6px; font-size:9px; font-weight:700; '
         + 'color:#5f259f; background:#f3eafe; padding:1px 4px; '
         + 'border:1px solid #c3a4ed; border-radius:3px; '
         + 'text-decoration:none; vertical-align:middle; '
         + 'line-height:1.2; display:inline-block;">Y!</a>';
  }

  // ── TOS/internal code -> real Yahoo Finance ticker ────────────────
  // Covers macro/index/futures/FX codes used internally (market_bar.js
  // BAR_MINI keys+rr symbols, macro_areas.js member symbols) that aren't
  // themselves valid Yahoo tickers. Values sourced from ref_rrt.y_ticker
  // (2026-08-24; re-run `SELECT tos_ticker, y_ticker FROM ref_rrt` if this
  // ever drifts). Anything NOT in this map (plain stock/ETF tickers like
  // AAPL, SPY, XLK, HYG, IWM, QQQ, UUP, LQD, country ETFs, ...) is already
  // a valid Yahoo ticker as-is.
  const _YAHOO_TICKER_MAP = {
    SPX: '^SPX', VIX: '^VIX',
    COMP: '^IXIC', '$COMP': '^IXIC',
    DJI: '^DJI', '$INDU': '^DJI', INDU: '^DJI',
    RUT: '^RUT',
    VXN: '^VXN', '$VXN': '^VXN', 'VXN:CGI': '^VXN',
    VXD: '^VXD',
    RVX: '^RVX',                              // not in ref_rrt; CBOE-pattern best-effort
    GVZ: '^GVZ', '$GVZ': '^GVZ', 'GVZ:CGI': '^GVZ',
    OVX: '^OVX', '$OVX': '^OVX', 'OVX:CGI': '^OVX',
    MOVE: '^MOVE', '$MOVE': '^MOVE', 'MOVE:GIF': '^MOVE',
    VOLQ: '^VOLQ', '$VOLQ': '^VOLQ',
    VVIX: '^VVIX',
    GC: 'GC=F', '/GC': 'GC=F',
    WTI: 'CL=F', '/CL': 'CL=F',
    '/SI': 'SI=F', '/HG': 'HG=F', '/NG': 'NG=F', '/BZ': 'BZ=F',
    DXY: 'DX=F', '$DXY': 'DX=F',
    '/BTC': 'BTC-USD', BTCUSD: 'BTC-USD',
    '/6J': 'JPYUSD=X', '/6E': 'EURUSD=X', '/6B': 'GBPUSD=X', '/6C': 'CADUSD=X',
    'DGS2:FRED': '2YY=F', '2-Year Treasury': '2YY=F',
    'TNX:CGI': '^TNX', 'TYX:CGI': '^TYX',
    'GDAXI:DE': '^GDAXI', 'N225:JP': '^N225', '$SSEC': '000001.SS',
  };

  function yahooTicker(symbol) {
    if (!symbol) return '';
    const raw = String(symbol).trim();
    return _YAHOO_TICKER_MAP[raw] || raw;
  }

  // ── Yahoo Finance symbol wrap ──────────────────────────────────────
  // Wraps existing display HTML in a link to that symbol's Yahoo Finance
  // quote page -- no separate icon/badge (see yahooLink() above for that
  // style); the text itself becomes the click target. Cash/pseudo markers
  // pass through unlinked, same exclusions as yahooLink().
  // Optional `desc` (company/index/fund name) prints ahead of the "Open ...
  // on Yahoo Finance" title text when the caller has one on hand -- user:
  // "for symbols -> popover -> add company names before saying open in
  // finance." Omit it (existing callers) for unchanged behavior.
  function symbolLink(displayHtml, symbol, desc) {
    if (!symbol) return displayHtml;
    const sym = String(symbol).trim();
    if (!sym || sym.includes('**') || /^cash/i.test(sym) ||
        sym === 'Cash & Cash Investments') return displayHtml;
    const url = 'https://finance.yahoo.com/quote/' + encodeURIComponent(yahooTicker(sym)) + '/';
    const namePrefix = (desc && String(desc).trim() && desc !== sym)
      ? escapeHtml(String(desc).trim()) + ' — ' : '';
    return '<a href="' + url + '" target="_blank" rel="noopener noreferrer" '
         + 'data-ysym="' + escapeHtml(sym) + '" '
         + 'onclick="event.stopPropagation()" '
         + 'title="' + namePrefix + 'Open ' + escapeHtml(sym) + ' on Yahoo Finance" '
         + 'style="color:inherit; text-decoration:inherit;">' + displayHtml + '</a>';
  }

  // ── Right-click symbol menu: Yahoo Finance / Hedgeye page ───────────
  // One global handler. Right-click any symbol: a Yahoo link (a[data-ysym],
  // made by symbolLink), an Actionable symbol cell ([data-sym-cell]) or a
  // Macro Rail row (.msr-row[data-sym]). Left-click behaviour is unchanged.
  function _symMenuSym(t) {
    const a = t.closest('a[data-ysym]');
    if (a) return a.getAttribute('data-ysym');
    const c = t.closest('[data-sym-cell]');
    if (c) return c.getAttribute('data-sym-cell');
    const r = t.closest('.msr-row[data-sym]');
    return r ? r.getAttribute('data-sym') : '';
  }
  function _symMenuClose() {
    const m = document.getElementById('symCtxMenu');
    if (m) m.remove();
  }
  document.addEventListener('contextmenu', function (e) {
    const sym = (_symMenuSym(e.target) || '').trim();
    if (!sym || sym.includes('**') || /^cash/i.test(sym)) { _symMenuClose(); return; }
    e.preventDefault();
    _symMenuClose();
    const yUrl = 'https://finance.yahoo.com/quote/' + encodeURIComponent(yahooTicker(sym)) + '/';
    const hUrl = '/symbol-hedgeye?sym=' + encodeURIComponent(sym);
    const m = document.createElement('div');
    m.id = 'symCtxMenu';
    m.style.cssText = 'position:fixed;z-index:100000;background:#fff;color:#111;border:1px solid #cbd5e1;'
      + 'border-radius:6px;box-shadow:0 4px 14px rgba(0,0,0,.25);padding:4px 0;font:13px system-ui,sans-serif;min-width:170px;';
    const item = (label, url) => '<a href="' + url + '" target="_blank" rel="noopener noreferrer" '
      + 'style="display:block;padding:6px 14px;color:inherit;text-decoration:none;white-space:nowrap;" '
      + 'onmouseover="this.style.background=\'#eef2ff\'" onmouseout="this.style.background=\'\'">' + label + '</a>';
    m.innerHTML = '<div style="padding:3px 14px;font-weight:700;color:#475569;">' + escapeHtml(sym) + '</div>'
      + item('Yahoo Finance &#8599;', yUrl) + item('Hedgeye page &#8599;', hUrl);
    document.body.appendChild(m);
    const w = m.offsetWidth, h = m.offsetHeight;
    m.style.left = Math.max(0, Math.min(e.clientX, window.innerWidth - w - 4)) + 'px';
    m.style.top  = Math.max(0, Math.min(e.clientY, window.innerHeight - h - 4)) + 'px';
  });
  document.addEventListener('click', function (e) {
    if (!e.target.closest || !e.target.closest('#symCtxMenu') || e.target.closest('#symCtxMenu a')) _symMenuClose();
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') _symMenuClose(); });
  window.addEventListener('scroll', _symMenuClose, true);

  // ── Outlook color — canonical hex map (D3: single source of truth).
  // Matches actions.js _OUTLOOK_COLOR exactly; _common.js exposes it so pages
  // that load _common.js but NOT actions.js (trace, dbstats…) still have one color.
  // If actions.js is also loaded, window.outlookColor is simply overwritten with the
  // identical implementation — no conflict.
  var _OUTLOOK_COLOR_MAP = {
    'bullish':       '#16a34a',
    'mild bullish':  '#4ade80',
    'light bullish': '#a3e635',
    'neutral':       '#9ca3af',
    'mild bearish':  '#fb923c',
    'bearish':       '#ef4444',
  };
  function outlookColor(label) {
    if (!label) return 'inherit';
    return _OUTLOOK_COLOR_MAP[('' + label).toLowerCase()] || 'inherit';
  }

  // ─── Risk Range Chart ────────────────────────────────────────────────────────
  // renderRRAnalysis(data, el, symbol, date) — render the Risk Range chart + stats.
  function renderRRAnalysis(data, el, symbol, date) {
    if (!data) { el.innerHTML = '<p style="color:#888;font-size:12px;">No Risk Range data.</p>'; return; }
    const p  = data.price   || {};
    const lv = data.levels  || {};
    const sd = data.sd      || {};
    const ix = data.idx     || {};
    const ru = data.rules   || {};
    const rrOutlookRaw = data.rr_outlook || null;

    const cur = p.current, prev = p.prev_close, hi = p.high, lo = p.low;
    const trend = lv.trend, trade = lv.trade, lrr = lv.lrr, mrr = lv.mrr, trr = lv.trr;
    const sdVal = sd.value;

    const fmt   = v => v == null ? '—' : Number(v).toFixed(2);
    const fmtSd = v => v == null ? '—' : (v >= 0 ? '+' : '') + Number(v).toFixed(2);
    const scoreColor = v => v == null ? '#94a3b8' : v > 0 ? '#16a34a' : v < 0 ? '#dc2626' : '#94a3b8';
    const dot = (v, label, sdv) => {
      const c = scoreColor(v);
      const sdStr = sdv != null ? ` ${fmtSd(sdv)}SD` : '';
      return `<span style="display:inline-flex;align-items:center;gap:2px;font-size:8px;color:#475569;">
        <span style="width:7px;height:7px;border-radius:50%;background:${c};display:inline-block;flex-shrink:0;"></span>
        <span style="font-weight:600;">${label}</span><span style="color:#94a3b8;font-size:7px;">${sdStr}</span>
      </span>`;
    };

    // ── Today's price bar (current snapshot) ─────────────────────────────────
    // ── Chart 1: Today's price bar vs RR bands ────────────────────────────────
    // Y scale = RR range only (lrr..trr + price); Trade/Trend in separate chart
    const vals1 = [cur, prev, hi, lo, lrr, trr].filter(v => v != null);
    const rawMin1 = Math.min(...vals1), rawMax1 = Math.max(...vals1);
    const W1 = 210, H = 120, PAD_L = 44, PAD_R = 102, PAD_T = 10, PAD_B = 14;
    const chartW1 = W1 - PAD_L - PAD_R, chartH = H - PAD_T - PAD_B;
    const pad1 = sdVal ? sdVal * 0.35 : (rawMax1 - rawMin1) * 0.08;
    const yMin1 = rawMin1 - pad1, yMax1 = rawMax1 + pad1, yRng1 = yMax1 - yMin1 || 1;
    const yPx1 = v => PAD_T + chartH * (1 - (v - yMin1) / yRng1);
    const x0 = PAD_L, x1 = PAD_L + chartW1, xMid1 = PAD_L + chartW1 * 0.5;

    const hline1 = (y, color, dash, label) =>
      `<line x1="${x0}" y1="${y}" x2="${x1+40}" y2="${y}" stroke="${color}" stroke-width="1.2" stroke-dasharray="${dash}"/>
       ${label ? `<text x="${x1+44}" y="${y+4}" fill="${color}" font-size="8" text-anchor="start" font-weight="600">${label}</text>` : ''}`;

    const prevYe = prev != null && prev >= yMin1 && prev <= yMax1 ? yPx1(prev) : null;
    const curYe  = cur  != null && cur  >= yMin1 && cur  <= yMax1 ? yPx1(cur)  : null;
    const MIN_GAP = 10;
    let prevLY = prevYe, curLY = curYe;
    if (prevLY != null && curLY != null && Math.abs(prevLY - curLY) < MIN_GAP) {
      const half = (MIN_GAP - Math.abs(prevLY - curLY)) / 2;
      if (prev > cur) { prevLY -= half; curLY += half; } else { prevLY += half; curLY -= half; }
    }

    const priceDashes1 = [
      prevYe != null ? `<line x1="${x0}" y1="${prevYe}" x2="${x1}" y2="${prevYe}" stroke="#94a3b8" stroke-width="0.8" stroke-dasharray="3 3"/>` : '',
      curYe  != null ? `<line x1="${x0}" y1="${curYe}"  x2="${x1+2}"  y2="${curYe}"  stroke="#374151" stroke-width="0.8" stroke-dasharray="3 3"/>` : '',
      prevLY != null ? `<text x="${x0-3}" y="${prevLY+4}" fill="#64748b" font-size="9" text-anchor="end">${fmt(prev)}</text>
                        <text x="${x0-3}" y="${prevLY+12}" fill="#94a3b8" font-size="7" text-anchor="end">prev</text>` : '',
      curLY  != null ? `<text x="${x1+4}" y="${curLY+4}" fill="#111" font-size="9" text-anchor="start" font-weight="700">${fmt(cur)}</text>
                        <text x="${x1+4}" y="${curLY+12}" fill="#94a3b8" font-size="7" text-anchor="start">today</text>` : '',
    ].join('');

    const rrZone = (lrr != null && trr != null)
      ? `<rect x="${x0}" y="${yPx1(trr)}" width="${chartW1}" height="${Math.max(yPx1(lrr)-yPx1(trr),1)}" fill="#f0fdf4"/>` : '';

    // TRR/LRR lines extend to x1+40 (almost touching labels at x1+44)
    const rrLabel = (y, label) =>
      `<line x1="${x0}" y1="${y}" x2="${x1+40}" y2="${y}" stroke="#15803d" stroke-width="1.2" stroke-dasharray="5 2"/>
       <text x="${x1+44}" y="${y+4}" fill="#15803d" font-size="8" text-anchor="start" font-weight="600">${label}</text>`;
    const lines1 = [];
    if (trr != null && trr >= yMin1 && trr <= yMax1) lines1.push(rrLabel(yPx1(trr), `TRR ${fmt(trr)}`));
    if (mrr != null && mrr >= yMin1 && mrr <= yMax1) lines1.push(hline1(yPx1(mrr), '#4ade80', '2 3', null));
    if (lrr != null && lrr >= yMin1 && lrr <= yMax1) lines1.push(rrLabel(yPx1(lrr), `LRR ${fmt(lrr)}`));

    const priceBar1 = () => {
      if (cur == null) return '';
      const top = yPx1(Math.max(cur, prev ?? cur)), bot = yPx1(Math.min(cur, prev ?? cur));
      const bH = Math.max(bot - top, 2), up = cur >= (prev ?? cur);
      const fill = up ? '#16a34a' : '#dc2626';
      const wT = hi != null ? `<line x1="${xMid1}" y1="${yPx1(hi)}" x2="${xMid1}" y2="${top}" stroke="${fill}" stroke-width="1.5"/>` : '';
      const wB = lo != null ? `<line x1="${xMid1}" y1="${bot}" x2="${xMid1}" y2="${yPx1(lo)}" stroke="${fill}" stroke-width="1.5"/>` : '';
      return `${wT}${wB}<rect x="${xMid1-8}" y="${top}" width="16" height="${bH}" fill="${fill}" stroke="${up?'#15803d':'#b91c1c'}" stroke-width="1" rx="1"/>`;
    };

    const svgToday = `<svg width="${W1}" height="${H}" style="overflow:visible;display:block;">
      ${rrZone}${lines1.join('')}${priceDashes1}${priceBar1()}
    </svg>`;

    // ── Chart 2: Trend/Trade — fixed positions, price indicator ──────────────
    const svgTT = (() => {
      if (trend == null && trade == null) return '';
      const W2 = 120, H2 = 120, PAD_L2 = 42, PAD_R2 = 50, PAD_T2 = 14, PAD_B2 = 14;
      const cW2 = W2 - PAD_L2 - PAD_R2, cH2 = H2 - PAD_T2 - PAD_B2;
      const xa = PAD_L2, xb = PAD_L2 + cW2, xm2 = PAD_L2 + cW2 * 0.5;

      const yTrade = PAD_T2 + cH2 * 0.25;
      const yTrend = PAD_T2 + cH2 * 0.75;

      const hline2 = (y, color, dash, label) =>
        `<line x1="${xa}" y1="${y}" x2="${xb}" y2="${y}" stroke="${color}" stroke-width="1.2" stroke-dasharray="${dash}"/>
         ${label ? `<text x="${xb+3}" y="${y+4}" fill="${color}" font-size="8" text-anchor="start" font-weight="600">${label}</text>` : ''}`;

      const tradeLine = trade != null ? hline2(yTrade, '#f97316', '3 2', `Trade ${fmt(trade)}`) : '';
      const trendLine = trend != null ? hline2(yTrend, '#818cf8', '3 2', `Trend ${fmt(trend)}`) : '';

      // Price indicator relative to Trade and Trend
      let priceIndicator = '';
      if (cur != null) {
        const aboveTrade = trade != null && cur > trade;
        const belowTrend = trend != null && cur < trend;
        if (aboveTrade) {
          priceIndicator = `<text x="${xm2}" y="${PAD_T2-2}" fill="#374151" font-size="9" text-anchor="middle" font-weight="700">↑ ${fmt(cur)}</text>`;
        } else if (belowTrend) {
          priceIndicator = `<text x="${xm2}" y="${H2-PAD_B2+10}" fill="#374151" font-size="9" text-anchor="middle" font-weight="700">↓ ${fmt(cur)}</text>`;
        } else {
          const ttSpan = (trade ?? trend) - (trend ?? trade);
          const ttFrac = ttSpan > 0 ? (cur - (trend ?? cur)) / ttSpan : 0.5;
          const py2 = yTrend - ttFrac * (yTrend - yTrade);
          priceIndicator = `
            <line x1="${xa}" y1="${py2}" x2="${xb}" y2="${py2}" stroke="#374151" stroke-width="0.8" stroke-dasharray="3 3"/>
            <text x="${xa-3}" y="${py2+4}" fill="#374151" font-size="9" text-anchor="end" font-weight="700">${fmt(cur)}</text>`;
        }
      }

      return `<svg width="${W2}" height="${H2}" style="overflow:visible;display:block;">
        ${tradeLine}${trendLine}${priceIndicator}
      </svg>`;
    })();

    // ── Historical chart ──────────────────────────────────────────────────────
    const histId = 'rrHist_' + Math.random().toString(36).slice(2);
    const histSvg = `<svg id="${histId}" width="100%" height="${H}" style="overflow:visible;display:block;">
      <text x="50%" y="${H/2}" fill="#94a3b8" font-size="10" text-anchor="middle">Loading history…</text>
    </svg>`;

    // ── Action colour ─────────────────────────────────────────────────────────
    const actionCode = ru.action || '—';
    const priority   = ru.priority != null ? ru.priority : '—';
    // D5: use canonical actionDisplay if available (actions.js); else fall back
    // to the same side-list that actions.js encodes so both can't drift.
    var _adSide = (window.actionDisplay ? window.actionDisplay(actionCode).side : null);
    var isBull = _adSide ? (_adSide === 'buy')
      : ['B','BM','BS','BN','BMN','BRW','BW','BSW','BR','BC'].includes(actionCode);
    var isBear = _adSide ? (_adSide === 'sell')
      : ['SA','S','STM','SS','SO','SW','SWW','SN'].includes(actionCode);
    const actionColor = isBull ? '#16a34a' : isBear ? '#dc2626' : '#64748b';
    const actionBg    = isBull ? '#f0fdf4' : isBear ? '#fef2f2' : '#f8fafc';

    const descRow = (label, text) => text
      ? `<div style="margin-bottom:6px;">
           <div style="font-size:9px;font-weight:700;color:#94a3b8;text-transform:uppercase;letter-spacing:0.04em;margin-bottom:1px;">${label}</div>
           <div style="font-size:11px;color:#1e293b;line-height:1.35;">${text}</div>
         </div>` : '';

    // ── tagged descRow — label + "short_name: description" ──────────────────
    const taggedRow = (shortName, label, text, score) => (shortName || text || score != null)
      ? `<div style="margin-bottom:8px;">
           <div style="display:flex;align-items:center;gap:6px;margin-bottom:2px;">
             <span style="font-size:9px;font-weight:700;color:#94a3b8;text-transform:uppercase;letter-spacing:0.04em;">${label}</span>
             ${score != null ? `<span style="font-size:10px;font-weight:700;color:${scoreColor(score)};background:${score>0?'#f0fdf4':score<0?'#fef2f2':'#f8fafc'};border:1px solid ${score>0?'#bbf7d0':score<0?'#fecaca':'#e2e8f0'};padding:0 5px;border-radius:4px;">${score}</span>` : ''}
           </div>
           <div style="font-size:11px;color:${scoreColor(score)};line-height:1.35;">
             ${shortName ? `<span style="font-weight:700;">${escapeHtml(shortName)}</span>${text ? ': ' : ''}` : ''}${escapeHtml(text)}
           </div>
         </div>` : '';

    // ── Assemble ──────────────────────────────────────────────────────────────
    // ── Shared box style ──────────────────────────────────────────────────────
    const infoBox = (content, extraStyle = '') =>
      `<div style="padding:2px 6px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:4px;font-size:8px;${extraStyle}">${content}</div>`;

    // ── Box above Graph1: TRR MRR LRR centered close together ───────────────
    const rrIdxBox = infoBox(`
      <div style="display:flex;align-items:center;justify-content:center;gap:12px;">
        ${dot(ix.trr, 'TRR', sd.trr_sd)}
        ${dot(ix.mrr, 'MRR', sd.mrr_sd)}
        ${dot(ix.lrr, 'LRR', sd.lrr_sd)}
      </div>`);

    // ── Box above Graph2: SD Trend Trade centered close together ─────────────
    const sdBox = infoBox(`
      <div style="display:flex;align-items:center;justify-content:center;gap:12px;color:#64748b;">
        <span><span style="color:#94a3b8;">SD</span> <strong>${fmt(sdVal)}</strong></span>
        <span><span style="color:#94a3b8;">Trend</span> <strong style="color:${scoreColor(sd.trend_sd)}">${fmtSd(sd.trend_sd)}</strong></span>
        <span><span style="color:#94a3b8;">Trade</span> <strong style="color:${scoreColor(sd.trade_sd)}">${fmtSd(sd.trade_sd)}</strong></span>
      </div>`);

    // ── Box below Graph1: TRR MRR LRR centered (always shown) ───────────────
    const graph1Box = infoBox(`
      <div style="display:flex;justify-content:center;gap:12px;">
        <span><span style="color:#94a3b8;">TRR</span> <strong style="color:#be185d;">${fmt(trr)}</strong></span>
        <span><span style="color:#94a3b8;">MRR</span> <strong style="color:#4ade80;">${fmt(mrr)}</strong></span>
        <span><span style="color:#94a3b8;">LRR</span> <strong style="color:#be185d;">${fmt(lrr)}</strong></span>
      </div>`);

    // ── Box below Graph2: Trade Trend centered, same width as top box ────────
    const graph2Box = infoBox(`
      <div style="display:flex;justify-content:center;gap:12px;width:100%;">
        <span><span style="color:#94a3b8;">Trade</span> <strong style="color:#f97316;">${fmt(trade)}</strong></span>
        <span><span style="color:#94a3b8;">Trend</span> <strong style="color:#818cf8;">${fmt(trend)}</strong></span>
      </div>`, 'width:100%;box-sizing:border-box;');

    // ── Graph4 top bar: TRR/MRR/LRR + SD/Trend/Trade left; OHLC right ────────
    const graph3TopBox = infoBox(
      `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">` +
      `<div style="display:flex;align-items:center;gap:10px;flex-shrink:0;">` +
        `${dot(ix.trr,'TRR',sd.trr_sd)}${dot(ix.mrr,'MRR',sd.mrr_sd)}${dot(ix.lrr,'LRR',sd.lrr_sd)}` +
        `<span style="color:#94a3b8;font-size:8px;">SD</span><strong style="font-size:8px;">${fmt(sdVal)}</strong>` +
        `<span style="color:#94a3b8;font-size:8px;">Trend</span><strong style="font-size:8px;color:${scoreColor(sd.trend_sd)};">${fmtSd(sd.trend_sd)}</strong>` +
        `<span style="color:#94a3b8;font-size:8px;">Trade</span><strong style="font-size:8px;color:${scoreColor(sd.trade_sd)};">${fmtSd(sd.trade_sd)}</strong>` +
      `</div>` +
      `<div id="${histId}_ohlc" style="font-size:9px;color:#64748b;white-space:nowrap;min-height:13px;text-align:right;flex-shrink:0;"></div>` +
      `</div>`);

    el.innerHTML = `
    <div style="display:grid;grid-template-columns:minmax(165px,0.75fr) 1fr minmax(0,2.25fr);gap:14px;align-items:stretch;width:100%;overflow-x:auto;">

      <!-- Left panel: header (top, aligns with graph) + action line + descriptions + decision -->
      <div style="display:flex;flex-direction:column;gap:6px;min-width:0;">

        <div style="font-size:12px;color:#64748b;display:flex;align-items:center;gap:8px;padding:2px 0;">
          <span>Tn/Td BB RR Action</span>
          ${(() => {
            const _d = window.actionDisplay && ru.action ? window.actionDisplay(ru.action) : null;
            const _cls = _d ? `act-badge ${_d.colorCls}-tint` : 'act-badge act-neutral-tint';
            const _code = _d ? (_d.code || ru.action || '—') : '—';
            return `<span class="${_cls}">${_code}</span>`;
          })()}
        </div>

        <div style="padding:7px 11px;background:#fff;border:1px solid #e2e8f0;border-radius:6px;flex:1;min-height:0;">
          ${taggedRow(null, 'Trend/Trade',     ru.tn_td_desc, ru.tn_td_action)}
          ${taggedRow(null, 'BB Range Streak', ru.bb_desc,   ru.bb_action)}
          ${taggedRow(null, 'RR',              ru.rr_desc,   ru.rr_action)}
          ${rrOutlookRaw ? (() => {
            const olColor = (outlookColor(rrOutlookRaw) !== 'inherit' ? outlookColor(rrOutlookRaw) : null) || '#64748b';
            const olLabel = rrOutlookRaw.charAt(0).toUpperCase() + rrOutlookRaw.slice(1).toLowerCase();
            return `<div style="margin-top:4px;display:flex;align-items:center;gap:6px;font-size:10px;">` +
              `<span style="color:#94a3b8;font-weight:700;text-transform:uppercase;letter-spacing:.04em;font-size:9px;">Outlook</span>` +
              `<span style="font-weight:700;color:${olColor};">${escapeHtml(olLabel)}</span>` +
              `</div>`;
          })() : ''}
        </div>

        <!-- Decision Path -->
        <div style="padding:6px 8px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;font-family:monospace;font-size:10px;line-height:1.8;">
          ${(() => {
            const qf = ru.tn_td_action, qk = ru.bb_action, qo = ru.rr_action, qr = ru.final_score;
            const vc = v => v == null ? '#94a3b8' : v < 0 ? '#dc2626' : v > 0 ? '#16a34a' : '#64748b';
            const vspan = v => `<span style="font-weight:700;color:${vc(v)};">${v != null ? v : '—'}</span>`;
            const arr = '<span style="color:#4338ca;">→</span>';
            let html = '';
            if (qf == null) return '<span style="color:#94a3b8;">No data</span>';
            if (qf < 0) {
              html = `Trend/Trade ${vspan(qf)} ${arr} <span style="color:#dc2626;">bearish wins</span>`;
            } else if (qf > 0) {
              html = `Trend/Trade ${vspan(qf)} ${arr} <span style="color:#475569;">bullish → check BB</span><br>`;
              if (qk != null && qk < 0) {
                html += `&nbsp;&nbsp;BB Range Streak ${vspan(qk)} ${arr} <span style="color:#dc2626;">bearish wins</span>`;
              } else {
                html += `&nbsp;&nbsp;BB Range Streak ${vspan(qk)} ${arr} <span style="color:#475569;">bullish → use RR</span><br>`;
                html += `&nbsp;&nbsp;&nbsp;&nbsp;RR ${vspan(qo)} ${arr} Score ${vspan(qr)}`;
              }
            } else {
              html = `Trend/Trade ${vspan(qf)} ${arr} <span style="color:#94a3b8;">neutral → null</span>`;
            }
            return html;
          })()}
        </div>

      </div>

      <!-- Middle spacer -->
      <div></div>

      <!-- Historical chart: combined top bar + graph + bottom bar -->
      <div style="overflow:hidden;display:flex;flex-direction:column;min-width:0;">
        ${graph3TopBox}
        <div style="flex:1;display:flex;align-items:center;justify-content:center;padding:6px 0;">
          <div id="${histId}_wrap" style="width:100%;">${histSvg}</div>
        </div>
        ${infoBox(`<div style="display:flex;align-items:center;gap:12px;">` +
          `<span><span style="color:#94a3b8;">TRR</span> <strong style="color:#be185d;">${fmt(trr)}</strong></span>` +
          `<span><span style="color:#94a3b8;">MRR</span> <strong style="color:#4ade80;">${fmt(mrr)}</strong></span>` +
          `<span><span style="color:#94a3b8;">LRR</span> <strong style="color:#be185d;">${fmt(lrr)}</strong></span>` +
          `<span><span style="color:#94a3b8;">Trade</span> <strong style="color:#f97316;">${fmt(trade)}</strong></span>` +
          `<span><span style="color:#94a3b8;">Trend</span> <strong style="color:#818cf8;">${fmt(trend)}</strong></span>` +
          `</div>`)}
      </div>

    </div>`;

    // ── Async: fetch and render historical chart ──────────────────────────────
    if (symbol && date) {
      fetch(`/api/actionable/rr-history?symbol=${encodeURIComponent(symbol)}&date=${encodeURIComponent(date)}&days=60`)
        .then(r => r.ok ? r.json() : null)
        .then(h => {
          const svgEl = document.getElementById(histId);
          if (!svgEl || !h || !h.dates || !h.dates.length) return;
          _renderHistChart(svgEl, h, H, lv, symbol);
        })
        .catch(() => {});
    }
  }

  // ── Historical RR line chart ──────────────────────────────────────────────
  function _renderHistChart(svgEl, h, H, levels, symbol) {
    const dates = h.dates;
    const n = dates.length;
    if (!n) return;

    // Client-side backward+forward fill for LRR/TRR
    const lrrs = [...(h.lrr || [])], trrs = [...(h.trr || [])];
    const firstLrr = lrrs.find(v => v != null), firstTrr = trrs.find(v => v != null);
    for (let i = 0; i < n; i++) { if (lrrs[i] == null) lrrs[i] = firstLrr ?? null; else break; }
    for (let i = 0; i < n; i++) { if (trrs[i] == null) trrs[i] = firstTrr ?? null; else break; }

    // Raw OHLC — no fill; bars only rendered where data exists
    const closes = h.price  || [];
    const opens  = h.open   || [];
    const highs  = h.high   || [];
    const lows   = h.low    || [];

    // Forward-fill close only — for the current-price reference line
    const prices = [...closes];
    let lastP = null;
    for (let i = 0; i < n; i++) { if (prices[i] != null) lastP = prices[i]; else if (lastP != null) prices[i] = lastP; }

    const W = Math.max(svgEl.parentElement ? svgEl.parentElement.offsetWidth || 700 : 700, 400);
    const PAD_L = 44, PAD_R = 115, PAD_T = 10, PAD_B = 22;
    // Right-side zones (from right edge): Trade/Trend at W-4, TRR/LRR at W-70, price ticks left-only
    const cW = W - PAD_L - PAD_R, cH = H - PAD_T - PAD_B;

    const tradeLevel = levels && levels.trade != null ? levels.trade : null;
    const trendLevel = levels && levels.trend != null ? levels.trend : null;
    const allVals = [...closes, ...opens, ...highs, ...lows, ...lrrs, ...trrs,
                     tradeLevel, trendLevel].filter(v => v != null);
    if (!allVals.length) return;
    const yMin = Math.min(...allVals), yMax = Math.max(...allVals);
    const pad = (yMax - yMin) * 0.05 || 1;
    const yMinP = yMin - pad, yMaxP = yMax + pad, yRangeP = yMaxP - yMinP;

    const nExt = n; // bars fill to right edge of chart area
    const xPx = i => PAD_L + (nExt > 1 ? (i / (nExt - 1)) * cW : cW / 2);
    const yPx = v => PAD_T + cH * (1 - (v - yMinP) / yRangeP);

    // Smooth cubic-Bezier path (Catmull-Rom → cubic control points)
    const smoothPath = (arr, color, lw, dash = '') => {
      const pts = [];
      for (let i = 0; i < n; i++) { if (arr[i] != null) pts.push([xPx(i), yPx(arr[i])]); }
      if (!pts.length) return '';
      if (pts.length === 1) return `<circle cx="${pts[0][0].toFixed(1)}" cy="${pts[0][1].toFixed(1)}" r="2" fill="${color}"/>`;
      let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
      for (let i = 0; i < pts.length - 1; i++) {
        const p0 = pts[Math.max(0, i-1)], p1 = pts[i], p2 = pts[i+1], p3 = pts[Math.min(pts.length-1, i+2)];
        const cp1x = p1[0] + (p2[0] - p0[0]) / 6, cp1y = p1[1] + (p2[1] - p0[1]) / 6;
        const cp2x = p2[0] - (p3[0] - p1[0]) / 6, cp2y = p2[1] - (p3[1] - p1[1]) / 6;
        d += ` C${cp1x.toFixed(1)},${cp1y.toFixed(1)} ${cp2x.toFixed(1)},${cp2y.toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
      }
      return `<path d="${d}" fill="none" stroke="${color}" stroke-width="${lw}" stroke-linecap="round" ${dash ? `stroke-dasharray="${dash}"` : ''}/>`;
    };

    // Green zone fill between TRR and LRR (step-function polygon)
    let rrFill = '';
    const rrPts = lrrs.map((lv, i) => ({ i, lv, tv: trrs[i] })).filter(d => d.lv != null && d.tv != null);
    if (rrPts.length >= 1) {
      // Build step-function polygon top (TRR) then reverse bottom (LRR)
      const topPts = [], botPts = [];
      for (let k = 0; k < rrPts.length; k++) {
        const { i, lv, tv } = rrPts[k];
        topPts.push(`${xPx(i).toFixed(1)},${yPx(tv).toFixed(1)}`);
        if (k + 1 < rrPts.length) topPts.push(`${xPx(rrPts[k+1].i).toFixed(1)},${yPx(tv).toFixed(1)}`);
        botPts.unshift(`${xPx(i).toFixed(1)},${yPx(lv).toFixed(1)}`);
        if (k + 1 < rrPts.length) botPts.unshift(`${xPx(rrPts[k+1].i).toFixed(1)},${yPx(lv).toFixed(1)}`);
      }
      rrFill = `<polygon points="${[...topPts,...botPts].join(' ')}" fill="#fdf2f8" stroke="none"/>`;
    }

    // Right-side labels for TRR/LRR — offset left from Trade/Trend to avoid overlap
    const latestTrr = [...trrs].reverse().find(v => v != null);
    const latestLrr = [...lrrs].reverse().find(v => v != null);
    const rrLabels = [
      latestTrr != null && latestTrr >= yMinP && latestTrr <= yMaxP
        ? `<text x="${W-70}" y="${yPx(latestTrr)+4}" fill="#be185d" font-size="9" font-weight="600" text-anchor="end">TRR ${latestTrr.toFixed(0)}</text>` : '',
      latestLrr != null && latestLrr >= yMinP && latestLrr <= yMaxP
        ? `<text x="${W-70}" y="${yPx(latestLrr)+4}" fill="#be185d" font-size="9" font-weight="600" text-anchor="end">LRR ${latestLrr.toFixed(0)}</text>` : '',
    ].join('');

    // Date labels — fit as many as possible without overlap (~30px per label)
    const dateLabel = i => { const d = dates[i]; if (!d) return ''; const p = d.split('-'); return p.length >= 3 ? `${p[1]}/${p[2]}` : d; };
    const maxLbls = Math.max(2, Math.floor(cW / 50));
    const lblStep = Math.max(1, Math.floor((n - 1) / (maxLbls - 1)));
    const lblIdxs = [];
    for (let i = 0; i < n - 1; i += lblStep) lblIdxs.push(i);
    lblIdxs.push(n - 1);
    const xLabels = lblIdxs.map(i =>
      `<text x="${xPx(i).toFixed(1)}" y="${H-4}" fill="#94a3b8" font-size="8" text-anchor="middle">${dateLabel(i)}</text>`
    ).join('');

    // Right Y-axis: price labels at regular intervals + horizontal grid lines
    const _niceStep = r => {
      const rough = r / 5, mag = Math.pow(10, Math.floor(Math.log10(rough || 1)));
      const n = rough / mag;
      return n < 1.5 ? mag : n < 3.5 ? 2*mag : n < 7.5 ? 5*mag : 10*mag;
    };
    const step = _niceStep(yMax - yMin || 1);
    const firstTick = Math.ceil(yMinP / step) * step;
    let rightAxis = '';
    for (let v = firstTick; v <= yMaxP + 0.001; v = Math.round((v + step) * 1e6) / 1e6) {
      if (v < yMinP || v > yMaxP) continue;
      const yv = yPx(v).toFixed(1);
      rightAxis +=
        `<line x1="${PAD_L}" y1="${yv}" x2="${PAD_L+cW}" y2="${yv}" stroke="#e2e8f0" stroke-width="0.5"/>` +
        `<text x="${PAD_L-4}" y="${parseFloat(yv)+3.5}" fill="#64748b" font-size="8" text-anchor="end">${v.toFixed(0)}</text>`;
    }
    // Max-price badge: computed here, rendered as SVG element later (toggled by hover)
    const priceMax = Math.max(...highs.filter(v => v != null));
    const priceMaxIdx = isFinite(priceMax) ? highs.indexOf(priceMax) : -1;
    const priceMaxDate = priceMaxIdx >= 0 ? dateLabel(priceMaxIdx) : '';
    const priceMaxY = (isFinite(priceMax) && priceMax >= yMinP && priceMax <= yMaxP)
      ? yPx(priceMax) : null;
    const maxPriceBadge = priceMaxY != null
      ? `<rect id="${svgEl.id}_mpbg" x="${PAD_L+4}" y="${(priceMaxY-11).toFixed(1)}" width="38" height="22" rx="2" fill="#475569"/>` +
        `<text id="${svgEl.id}_mpt"  x="${PAD_L+23}" y="${(priceMaxY-4).toFixed(1)}" fill="#fff" font-size="8" font-weight="600" text-anchor="middle" dominant-baseline="middle">${priceMax.toFixed(2)}</text>` +
        `<text id="${svgEl.id}_mpdt" x="${PAD_L+23}" y="${(priceMaxY+6).toFixed(1)}" fill="#94a3b8" font-size="7" text-anchor="middle" dominant-baseline="middle">${priceMaxDate}</text>`
      : '';

    const tradeLine = (tradeLevel != null && tradeLevel >= yMinP && tradeLevel <= yMaxP)
      ? `<line x1="${PAD_L}" y1="${yPx(tradeLevel).toFixed(1)}" x2="${W-2}" y2="${yPx(tradeLevel).toFixed(1)}" stroke="#f97316" stroke-width="2" stroke-dasharray="2 5" stroke-linecap="round"/>` +
        `<text x="${W-4}" y="${(yPx(tradeLevel)+3.5).toFixed(1)}" fill="#f97316" font-size="8" font-weight="700" text-anchor="end">Trade</text>` : '';
    const trendLine = (trendLevel != null && trendLevel >= yMinP && trendLevel <= yMaxP)
      ? `<line x1="${PAD_L}" y1="${yPx(trendLevel).toFixed(1)}" x2="${W-2}" y2="${yPx(trendLevel).toFixed(1)}" stroke="#818cf8" stroke-width="2" stroke-dasharray="2 5" stroke-linecap="round"/>` +
        `<text x="${W-4}" y="${(yPx(trendLevel)+3.5).toFixed(1)}" fill="#818cf8" font-size="8" font-weight="700" text-anchor="end">Trend</text>` : '';

    const todayX = xPx(n - 1);
    const todayMark = `<line x1="${todayX}" y1="${PAD_T}" x2="${todayX}" y2="${PAD_T+cH}" stroke="#cbd5e1" stroke-width="1" stroke-dasharray="2 2"/>`;
    const curPrice = prices[n-1];
    const curPriceY = curPrice != null ? yPx(curPrice) : null;
    const curLine = curPriceY != null
      ? `<line x1="${PAD_L}" y1="${curPriceY.toFixed(1)}" x2="${PAD_L+cW}" y2="${curPriceY.toFixed(1)}" stroke="#374151" stroke-width="0.7" stroke-dasharray="3 3"/>` : '';
    const lastPriceBadge = (curPriceY != null && curPrice != null)
      ? `<rect x="${W-68}" y="${(curPriceY-8).toFixed(1)}" width="36" height="16" rx="2" fill="#374151"/>` +
        `<text x="${W-50}" y="${curPriceY.toFixed(1)}" fill="#fff" font-size="9" font-weight="700" text-anchor="middle" dominant-baseline="middle">${curPrice.toFixed(2)}</text>`
      : '';

    // OHLC candlestick bars
    const barW = Math.max(2, (cW / n) * 0.7);
    const candlesticks = closes.map((close, i) => {
      if (close == null) return '';
      const open = opens[i] ?? close, high = highs[i] ?? close, low = lows[i] ?? close;
      const isUp = close >= open;
      const clr = isUp ? '#16a34a' : '#dc2626';
      const x = xPx(i);
      const bodyTop = yPx(Math.max(close, open)).toFixed(1);
      const bodyBot = yPx(Math.min(close, open)).toFixed(1);
      const bodyH = Math.max(parseFloat(bodyBot) - parseFloat(bodyTop), 1).toFixed(1);
      return `<line x1="${x.toFixed(1)}" y1="${yPx(high).toFixed(1)}" x2="${x.toFixed(1)}" y2="${yPx(low).toFixed(1)}" stroke="${clr}" stroke-width="1"/>` +
             `<rect x="${(x - barW/2).toFixed(1)}" y="${bodyTop}" width="${barW.toFixed(1)}" height="${bodyH}" fill="${clr}"/>`;
    }).join('');

    svgEl.setAttribute('width', W);
    svgEl.innerHTML = `
      ${rightAxis}
      ${rrFill}
      ${todayMark}${curLine}
      ${tradeLine}${trendLine}
      ${smoothPath(trrs, '#ec4899', 1.5, '5 3')}
      ${smoothPath(lrrs, '#ec4899', 1.5, '5 3')}
      ${candlesticks}
      ${rrLabels}${xLabels}
      ${lastPriceBadge}
      ${maxPriceBadge}
      <line id="${svgEl.id}_chv" x1="0" y1="${PAD_T}" x2="0" y2="${PAD_T+cH}" stroke="#94a3b8" stroke-width="1" stroke-dasharray="4 3" display="none" pointer-events="none"/>
      <line id="${svgEl.id}_chh" x1="${PAD_L}" y1="0" x2="${PAD_L+cW}" y2="0" stroke="#94a3b8" stroke-width="1" stroke-dasharray="4 3" display="none" pointer-events="none"/>
      <rect id="${svgEl.id}_chxbg" width="32" height="13" rx="2" fill="#475569" display="none" pointer-events="none"/>
      <text id="${svgEl.id}_chxt"  fill="#fff" font-size="8" text-anchor="middle" dominant-baseline="middle" display="none" pointer-events="none"/>
      <rect id="${svgEl.id}_chybg" width="40" height="22" rx="2" fill="#374151" display="none" pointer-events="none"/>
      <text id="${svgEl.id}_chyt"  fill="#fff" font-size="8" font-weight="600" text-anchor="middle" dominant-baseline="middle" display="none" pointer-events="none"/>
      <text id="${svgEl.id}_chydt" fill="#94a3b8" font-size="7" text-anchor="middle" dominant-baseline="middle" display="none" pointer-events="none"/>
    `;

    // ── OHLC hover: update top box on mouse move, revert to last day on leave ─
    const ohlcEl = document.getElementById(svgEl.id + '_ohlc');
    const lastIdx = closes.reduceRight((a, v, i) => a < 0 && v != null ? i : a, -1);

    const fmtOHLC = i => {
      const d = dates[i], o = opens[i], hv = highs[i], l = lows[i], c = closes[i];
      if (c == null) return '';
      const fmt = v => v != null ? Number(v).toFixed(2) : '—';
      const clr = c >= (o ?? c) ? '#16a34a' : '#dc2626';
      const ds = d ? d.slice(5).replace('-', '/') : '';
      return `<span style="color:#94a3b8;">${ds}</span>` +
             ` <span>O <b>${fmt(o)}</b></span>` +
             ` <span style="margin-left:6px;">H <b>${fmt(hv)}</b></span>` +
             ` <span style="margin-left:6px;">L <b>${fmt(l)}</b></span>` +
             ` <span style="margin-left:6px;color:${clr};">C <b>${fmt(c)}</b></span>`;
    };

    if (ohlcEl && lastIdx >= 0) ohlcEl.innerHTML = fmtOHLC(lastIdx);

    const wrap = svgEl.parentElement;
    const chV   = document.getElementById(svgEl.id + '_chv');
    const chH   = document.getElementById(svgEl.id + '_chh');
    const chXbg = document.getElementById(svgEl.id + '_chxbg');
    const chXt  = document.getElementById(svgEl.id + '_chxt');
    const chYbg = document.getElementById(svgEl.id + '_chybg');
    const chYt  = document.getElementById(svgEl.id + '_chyt');
    const chYdt = document.getElementById(svgEl.id + '_chydt');
    const lpBg  = document.getElementById(svgEl.id + '_lpbg');
    const lpT   = document.getElementById(svgEl.id + '_lpt');
    const mpBg  = document.getElementById(svgEl.id + '_mpbg');
    const mpT   = document.getElementById(svgEl.id + '_mpt');
    const mpDt  = document.getElementById(svgEl.id + '_mpdt');

    const showCH = show => {
      [chV, chH, chXbg, chXt, chYbg, chYt, chYdt].forEach(el => {
        if (!el) return;
        if (show) el.removeAttribute('display'); else el.setAttribute('display', 'none');
      });
      // static badges (last price + max price): hide while hovering
      [lpBg, lpT, mpBg, mpT, mpDt].forEach(el => {
        if (!el) return;
        if (show) el.setAttribute('display', 'none'); else el.removeAttribute('display');
      });
    };

    if (wrap) {
      wrap.addEventListener('mousemove', e => {
        const rect = svgEl.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        const ix = Math.max(0, Math.min(n - 1, Math.round((mx - PAD_L) / cW * (nExt - 1))));
        if (ohlcEl && closes[ix] != null) ohlcEl.innerHTML = fmtOHLC(ix);

        const cx = xPx(ix);
        const cy = Math.max(PAD_T, Math.min(PAD_T + cH, my));

        if (chV) { chV.setAttribute('x1', cx); chV.setAttribute('x2', cx); }
        if (chH) { chH.setAttribute('y1', cy); chH.setAttribute('y2', cy); }

        // Date label on x-axis
        const dlbl = dateLabel(ix);
        if (chXbg) { chXbg.setAttribute('x', cx - 16); chXbg.setAttribute('y', PAD_T + cH + 2); }
        if (chXt)  { chXt.setAttribute('x', cx); chXt.setAttribute('y', PAD_T + cH + 8); chXt.textContent = dlbl; }

        // Price + date badge on LEFT y-axis — snap to candle close price
        const closePrice = closes[ix];
        if (closePrice != null) {
          const pval = closePrice.toFixed(2);
          const pY = yPx(closePrice);
          if (chYbg) { chYbg.setAttribute('x', PAD_L + 4);  chYbg.setAttribute('y', (pY - 11).toFixed(1)); }
          if (chYt)  { chYt.setAttribute('x', PAD_L + 24);  chYt.setAttribute('y', (pY - 4).toFixed(1));  chYt.textContent = pval; }
          if (chYdt) { chYdt.setAttribute('x', PAD_L + 24); chYdt.setAttribute('y', (pY + 5).toFixed(1)); chYdt.textContent = dlbl; }
        }

        showCH(true);
      });
      wrap.addEventListener('mouseleave', () => {
        if (ohlcEl && lastIdx >= 0) ohlcEl.innerHTML = fmtOHLC(lastIdx);
        showCH(false);
      });

      // Click → expand chart into full-viewport modal
      wrap.style.cursor = 'crosshair';
      wrap.addEventListener('click', () => {
        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.75);z-index:9999;display:flex;align-items:center;justify-content:center;';

        const box = document.createElement('div');
        box.style.cssText = 'background:#fff;border-radius:8px;padding:16px 16px 8px;width:94vw;height:88vh;display:flex;flex-direction:column;position:relative;box-shadow:0 20px 60px rgba(0,0,0,0.4);';

        const closeBtn = document.createElement('button');
        closeBtn.textContent = '×';
        closeBtn.style.cssText = 'position:absolute;top:8px;right:12px;font-size:22px;line-height:1;border:none;background:transparent;cursor:pointer;color:#64748b;';
        closeBtn.onclick = () => document.body.removeChild(overlay);

        // Symbol + OHLC header
        const header = document.createElement('div');
        header.style.cssText = 'display:flex;align-items:center;gap:12px;margin-bottom:6px;';
        const symSpan = document.createElement('span');
        symSpan.textContent = symbol || '';
        symSpan.style.cssText = 'font-size:18px;font-weight:700;color:#1e293b;';

        const newSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        newSvg.id = 'rrHistExp_' + Math.random().toString(36).slice(2);
        newSvg.setAttribute('width', '100%');
        newSvg.style.cssText = 'overflow:visible;display:block;';

        const ohlcDiv = document.createElement('div');
        ohlcDiv.id = newSvg.id + '_ohlc';
        ohlcDiv.style.cssText = 'font-size:11px;color:#64748b;';
        header.appendChild(symSpan);
        header.appendChild(ohlcDiv);

        const svgWrap = document.createElement('div');
        svgWrap.style.cssText = 'flex:1;width:100%;overflow:hidden;';
        svgWrap.appendChild(newSvg);

        box.appendChild(closeBtn);
        box.appendChild(header);
        box.appendChild(svgWrap);
        overlay.appendChild(box);
        document.body.appendChild(overlay);

        // Render at full box height after layout
        requestAnimationFrame(() => {
          const bigH = svgWrap.clientHeight || Math.floor(window.innerHeight * 0.8);
          newSvg.setAttribute('height', bigH);
          _renderHistChart(newSvg, h, bigH, levels, symbol);
        });

        overlay.addEventListener('click', ev => { if (ev.target === overlay) document.body.removeChild(overlay); });
      });
    }
  }

  // ── Percent Ring ──────────────────────────────────────────────────────────
  // pctRing(value, opts) -> SVG string. value is in PERCENT units (42 = 42%, 300 = 300%).
  // Each 100% adds a concentric ring working inward: outermost = first loop, next = second, etc.
  // Colors: green (1st), deep-green (2nd), amber (3rd), red (4th+).
  // null/undefined/<=0 -> empty track ring. Tooltip shows exact value.
  function pctRing(value, opts) {
    opts = opts || {};
    var size  = opts.size   || 22;
    var sw    = opts.stroke || 2;
    var gap   = opts.gap    || 1;
    var track = opts.track  || '#eef0f3';
    var c = size / 2;
    var v = (value == null || isNaN(value)) ? null : Number(value);
    var label = v == null ? '—' : Math.round(v) + '%';
    // opts.color overrides all ring colors with a single hue (caller picks green/red/etc.)
    var baseColor = opts.color || null;
    var COLORS = baseColor
      ? [baseColor, baseColor, baseColor, baseColor]
      : ['#22c55e', '#16a34a', '#f59e0b', '#ef4444'];

    var svg = '<svg width="'+size+'" height="'+size+'" viewBox="0 0 '+size+' '+size+
              '" role="img" aria-label="'+label+'"><title>'+label+'</title>';

    if (v == null || v <= 0) {
      var r0 = c - sw / 2;
      svg += '<circle cx="'+c+'" cy="'+c+'" r="'+r0+'" fill="none" stroke="'+track+'" stroke-width="'+sw+'"/>';
      return svg + '</svg>';
    }

    var laps = Math.floor(v / 100);
    var frac = (v % 100) / 100;
    var maxRings = Math.floor(c / (sw + gap));
    var totalRings = laps + (frac > 0 ? 1 : 0);
    var rings = Math.min(totalRings, maxRings);

    for (var i = 0; i < rings; i++) {
      var r = c - sw / 2 - i * (sw + gap);
      var C = 2 * Math.PI * r;
      var color = COLORS[Math.min(i, COLORS.length - 1)];
      // track
      svg += '<circle cx="'+c+'" cy="'+c+'" r="'+r+'" fill="none" stroke="'+track+'" stroke-width="'+sw+'"/>';
      if (i < laps) {
        // complete loop
        svg += '<circle cx="'+c+'" cy="'+c+'" r="'+r+'" fill="none" stroke="'+color+'" stroke-width="'+sw+'"/>';
      } else if (frac > 0) {
        // partial arc for the current incomplete loop
        svg += '<circle cx="'+c+'" cy="'+c+'" r="'+r+'" fill="none" stroke="'+color+
               '" stroke-width="'+sw+'" stroke-linecap="round" stroke-dasharray="'+
               (frac*C).toFixed(2)+' '+C.toFixed(2)+'" transform="rotate(-90 '+c+' '+c+')"/>';
      }
    }
    return svg + '</svg>';
  }

  // ── RVOL Dot (TASK 61) ───────────────────────────────────────────────────
  // rvolDot(value, prior, opts) -> SVG string + trailing trend-arrow span.
  //   value = today's RVOL in x-units (1.0 = average volume). null -> dotted ring.
  //   prior = yesterday's RVOL (for the trend caret); null -> no caret.
  // Fill = magnitude band; caret (▲/▼/→) rendered next to the dot = day-over-day
  // trend (±10% = flat →).
  var _RVOL_BANDS = [
    // [maxExclusive, filled?, color]
    [0.5,      false, '#B4B2A9'],
    [0.8,      false, '#888780'],
    [1.2,      true,  '#D3D1C7'],
    [1.8,      true,  '#EF9F27'],
    [Infinity, true,  '#639922'],
  ];
  var _RVOL_FLAT = 0.10;   // ±10% day-over-day = flat (no arrow)
  function rvolDot(value, prior, opts) {
    opts = opts || {};
    var size = opts.size || 18, sw = opts.stroke || 1.5;
    var cx = 8, cy = 13, r = 4;               // dot low-left; arrowhead top-right
    var v = (value == null || isNaN(value)) ? null : Number(value);
    var p = (prior == null || isNaN(prior)) ? null : Number(prior);
    var dir = '';                              // '', 'up', 'down', 'flat'
    if (v != null && p != null && p > 0) {
      var rel = v / p;
      dir = rel > 1 + _RVOL_FLAT ? 'up' : rel < 1 - _RVOL_FLAT ? 'down' : 'flat';
    }
    var arrow = dir === 'up' ? '↑' : dir === 'down' ? '↓' : dir === 'flat' ? '→' : '';
    var label = (v == null ? 'RVOL —' : 'RVOL ' + v.toFixed(1) + '×') +
                (arrow ? ' ' + arrow + ' vs prior' : '');
    // viewBox always 20×20 (content coords); size controls display px only
    var VB = 20;
    var svg = '<svg width="' + size + '" height="' + size + '" viewBox="0 0 ' + VB + ' ' + VB +
              '" style="vertical-align:middle;" role="img" aria-label="' + label + '"><title>' + label + '</title>';
    if (v == null) {
      svg += '<circle cx="' + cx + '" cy="' + cy + '" r="' + r + '" fill="none" stroke="#D3D1C7"' +
             ' stroke-width="' + sw + '" stroke-dasharray="2 2"/>';
    } else {
      var band = _RVOL_BANDS.find(function (b) { return v < b[0]; }) ||
                 _RVOL_BANDS[_RVOL_BANDS.length - 1];
      svg += band[1]
        ? '<circle cx="' + cx + '" cy="' + cy + '" r="' + r + '" fill="' + band[2] + '"/>'
        : '<circle cx="' + cx + '" cy="' + cy + '" r="' + r + '" fill="none" stroke="' + band[2] +
          '" stroke-width="' + sw + '"/>';
    }
    svg += '</svg>';
    // Trend arrow rendered next to the dot (not overlaid on it — a corner
    // caret on an 18px dot was tried and dropped as too cramped to read).
    if (arrow) {
      var arrowColor = dir === 'up' ? '#16a34a' : dir === 'down' ? '#dc2626' : '#9ca3af';
      svg += '<span style="color:' + arrowColor + ';font-size:9px;font-weight:700;' +
             'margin-left:2px;vertical-align:middle;" title="' + label + '">' + arrow + '</span>';
    }
    return svg;
  }

  // ── IV Bar Glyph (TASK 62) ──────────────────────────────────────────────────
  // ivGlyph(ivp, iv, hv, discount, opts) -> SVG string.
  //   ivp      = IV percentile 0–100 (iv_percentile)
  //   iv, hv   = IV and HV levels in PERCENT units (35 = 35%); pass *100 if fractions
  //   discount = iv_to_hv_discount = (1-IV/HV)*100; >0 cheap (green), <0 rich (red)
  // Bars on a shared 0–100 frame: IVP (blue) · HV (light) · IV (dark); a bracket
  // ties the HV and IV tops, colored by discount.
  // Bar colors — HV/IV driven by discount; IVP bar driven by percentile level.
  var _IV_COLOR_HV   = '#374151';  // near-black (gray-700)
  var _IV_COLOR_IV   = '#000000';  // black
  var _IV_COLOR_UP   = '#16a34a';  // green (IV cheap vs HV)
  var _IV_COLOR_DOWN = '#dc2626';  // red   (IV rich vs HV)
  var _IV_COLOR_PAR  = '#888780';  // gray  (parity)
  // IVP color: <50 bright green, >=90 bright red, 50-70 green shades, 70-90 red shades.
  // Green anchor = pct-positive (#1c6c30), red anchor = pct-negative (#c41e3a).
  function _ivpBarColor(ivp) {
    if (ivp == null) return '#7c3aed';  // fallback violet when no data
    var v = Math.max(0, Math.min(100, ivp));
    if (v < 50) return '#1c6c30';   // bright green
    if (v >= 90) return '#c41e3a';  // bright red
    var lp = function(a, b, t) { return Math.round(a + (b - a) * t); };
    var hx = function(r, g, b) {
      return '#' + [r, g, b].map(function(n) { return n.toString(16).padStart(2, '0'); }).join('');
    };
    if (v < 70) {
      // 50→70: bright green #1c6c30 to light green #7abf96
      var t = (v - 50) / 20;
      return hx(lp(0x1c, 0x7a, t), lp(0x6c, 0xbf, t), lp(0x30, 0x96, t));
    } else {
      // 70→90: light red #e89aaa to bright red #c41e3a
      var t = (v - 70) / 20;
      return hx(lp(0xe8, 0xc4, t), lp(0x9a, 0x1e, t), lp(0xaa, 0x3a, t));
    }
  }
  function ivGlyph(ivp, iv, hv, discount, opts) {
    opts = opts || {};
    var H = opts.size || 20;                              // display height in px
    var BW_IVP = 4, BW_HV_IV = 3;                         // IVP wider; HV/IV medium
    // IVP at x=2, wide gap, then HV at x=17, IV at x=23; VW sized to fit
    var VW = 28, VH = 32, y100 = 5, y0 = 27, FH = y0 - y100;
    // allow explicit width override (stretches bars horizontally)
    function num(v) { return (v == null || isNaN(v)) ? null : Number(v); }
    function clamp(v) { return Math.max(0, Math.min(100, v)); }
    function top(v) { return v == null ? null : y0 - clamp(v) / 100 * FH; }
    function bar(x, v, fill, bw) {
      var t = top(v); if (t == null) return '';
      return '<rect x="' + x + '" y="' + t.toFixed(2) + '" width="' + bw + '" height="' + (y0 - t).toFixed(2) + '" fill="' + fill + '"/>';
    }
    ivp = num(ivp); iv = num(iv); hv = num(hv); var dc = num(discount);
    var ivpCol = _ivpBarColor(ivp);
    var W = opts.width ? opts.width : (H * VW / VH).toFixed(1);
    var label = 'IVP ' + (ivp == null ? '—' : Math.round(ivp)) +
                ', IV ' + (iv == null ? '—' : Math.round(iv)) +
                ', HV ' + (hv == null ? '—' : Math.round(hv)) +
                ', IV/HV ' + (dc == null ? '—' : Math.round(dc) + '%');
    var svg = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + VW + ' ' + VH +
              '" role="img" aria-label="' + label + '">';
    // frame rules
    svg += '<line x1="1" y1="' + y100 + '" x2="27" y2="' + y100 + '" stroke="rgba(30,30,30,.90)" stroke-width="1.1" stroke-dasharray="2 2"/>';
    svg += '<line x1="1" y1="' + (y0 - FH * 0.5).toFixed(1) + '" x2="27" y2="' + (y0 - FH * 0.5).toFixed(1) + '" stroke="rgba(30,30,30,.65)" stroke-width="0.9" stroke-dasharray="2 2"/>';
    svg += '<line x1="1" y1="' + y0 + '" x2="27" y2="' + y0 + '" stroke="rgba(60,60,60,.9)" stroke-width="1.2"/>';
    // bar colors: discount drives HV/IV color; magnitude scales opacity (0.45→1.0)
    var hvCol, ivCol;
    if (dc == null) {
      hvCol = _IV_COLOR_HV;
      ivCol = _IV_COLOR_IV;
    } else {
      var mag   = Math.min(Math.abs(dc) / 30, 1);
      var alpha = (0.45 + mag * 0.55).toFixed(2);
      var barCol = dc > 0 ? 'rgba(22,163,74,' + alpha + ')' : 'rgba(220,38,38,' + alpha + ')';
      hvCol = barCol;
      ivCol = barCol;
    }
    // bars: IVP at x=2, wide gap, HV at x=17, IV at x=23
    svg += bar(2, ivp, ivpCol, BW_IVP) + bar(17, hv, hvCol, BW_HV_IV) + bar(23, iv, ivCol, BW_HV_IV);
    return svg + '</svg>';
  }

  window.td_common = {
    fetchJson,
    escapeHtml,
    fmtUsd,
    fmtPct,
    fmtDate,
    fmtNum,
    loadDates,
    clearDateCache,
    yahooLink,
    yahooTicker,
    symbolLink,
    outlookColor,
    renderRRAnalysis,
    pctRing,
    rvolDot,
    ivGlyph,
    _ivpBarColor,
  };
  // TASK_58: expose helpers directly on window so pages that previously defined
  // their own local copies can remove them and use the canonical versions without
  // updating every call site.
  window.fetchJson    = fetchJson;
  window.escapeHtml   = escapeHtml;
  window.fmtUsd       = fmtUsd;
  window.fmtPct       = fmtPct;
  window.fmtDate      = fmtDate;
  window.fmtNum       = fmtNum;
  // fetchJSON is a common alias used in ref.js, dbstats.js, explore.js, trig.js
  window.fetchJSON    = fetchJson;
  window.yahooLink    = yahooLink;
  window.yahooTicker  = yahooTicker;
  window.symbolLink   = symbolLink;
  // D3: outlookColor canonical single source. actions.js re-exports the same
  // function so loading order doesn't matter — last write wins, same value.
  window.outlookColor = outlookColor;
  window.pctRing      = pctRing;
  window.rvolDot      = rvolDot;
  window.ivGlyph      = ivGlyph;
  window._ivpBarColor = _ivpBarColor;
})();

/* TASK_103 — single canonical top-nav, rendered identically on every page.
 * The nav used to be copy-pasted into all ~22 HTML files and had drifted apart
 * (different items, order and counts per page). We now define it ONCE here and
 * render it into each page's <nav class="nav-menu"> on load, REPLACING whatever
 * static markup that page shipped with. So every page shows the same bar, and
 * adding / renaming / reordering a link is a one-line change in NAV_LINKS below
 * — no per-page edits. (Pages keep an inert <nav class="nav-menu"> placeholder;
 * its contents are overwritten here. This is the one intentional load-time
 * side effect in this module; everything above remains side-effect-free.) */
(function () {
  'use strict';
  // Canonical nav — display order. Excludes /cockpit (301 → /actionable) and
  // /composite-edit (sub-editor; highlights Rules via ACTIVE_ALIAS).
  var NAV_LINKS = [
    { href: '/',                 label: 'Dashboard' },
    { href: '/actionable',       label: 'Actionable' },
    { href: '/portfolio',        label: 'Portfolio' },
    { href: '/builder',          label: 'Builder' },
    { href: '/universe',         label: 'Universe' },
    { href: '/rules',            label: 'Rules' },
    { href: '/groups',           label: 'Rule Groups' },
    { href: '/param-sets',       label: 'Param Sets' },
    { href: '/rule-performance', label: 'Performance' },
    { href: '/rules-health',     label: 'Health' },
    { href: '/trace',            label: 'Trace' },
    { href: '/rule-flow',        label: 'Rule Flow' },
    { href: '/trig',             label: 'Trig' },
    { href: '/ref',              label: 'Ref Data' },
    { href: '/explore',          label: 'DB Data' },
    { href: '/dbstats',          label: 'DB Stats' },
    { href: '/file-monitor',     label: 'File Monitor' },
    { href: '/jobs',             label: 'Jobs' },
    { href: '/symbol-hedgeye',   label: 'Stock Hedgeye' },
  ];
  // Sub-pages not shown in the bar → highlight a parent item instead.
  // /risk-detail is reached via the Risk Dial card's own link (TASK_138),
  // not the nav bar -- it's a drill-down of the Dashboard, not a peer screen.
  var ACTIVE_ALIAS = { '/composite-edit': '/rules', '/risk-detail': '/' };

  function renderNav() {
    var nav = document.querySelector('nav.nav-menu');
    if (!nav) return;
    var path = location.pathname.replace(/\/+$/, '') || '/';
    var active = ACTIVE_ALIAS[path] || path;
    var html = '';
    for (var i = 0; i < NAV_LINKS.length; i++) {
      var L = NAV_LINKS[i];
      var cls = 'nav-item' + (L.href === active ? ' active' : '');
      html += '<a href="' + L.href + '" class="' + cls + '">' + L.label + '</a>';
    }
    nav.innerHTML = html;
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', renderNav);
  } else {
    renderNav();
  }
})();

/* Show/hide checkboxes for multi-line dashboard charts (2026-10-18, user-directed).
 * Each chart panel puts SeriesToggle.item(...) checkboxes in its existing legend, bind()s one change listener, and skips hidden series
 * when it draws. Choices are remembered per chart in localStorage; the last visible line cannot be switched off. */
window.SeriesToggle = (function () {
  var defs = {};
  // Lines that start switched off for a chart (until the viewer ticks them): SeriesToggle.defaults('mv', { gvz: 1 }).
  function defaults(key, off) { defs[key] = off; }
  // Hidden lines as { k: truthy }. A saved choice (1 = hidden, 0 = shown) beats the chart's default.
  function hidden(key) {
    var saved = {};
    try { saved = JSON.parse(localStorage.getItem('st_' + key)) || {}; } catch (e) { saved = {}; }
    return Object.assign({}, defs[key] || {}, saved);
  }
  function save(key, h) {
    try { localStorage.setItem('st_' + key, JSON.stringify(h)); } catch (e) { /* storage blocked: toggles still work for this view */ }
  }
  // Wraps `inner` (swatch + label html) in a labelled checkbox for series k of chart `key`.
  function item(key, k, inner) {
    var off = hidden(key)[k];
    return '<label class="st-i' + (off ? ' off' : '') + '"><input type="checkbox" data-st="' + key + '" data-k="' + k + '"' + (off ? '' : ' checked') + '>' + inner + '</label>';
  }
  // `keys` = all series keys of the chart (array, or a function returning one); `rerender` redraws the panel and any open popup.
  function bind(host, key, keys, rerender) {
    if (!host) return;
    // Hovering a legend item highlights its line (thicker) and fades the others; leaving restores them (2026-11-13, user-directed).
    function hl(ev, on) {
      var lab = ev.target && ev.target.closest && ev.target.closest('label.st-i');
      var cb = lab && lab.querySelector('input[data-st="' + key + '"]');
      if (!cb || (lab.contains(ev.relatedTarget))) return;
      var k = cb.getAttribute('data-k');
      host.querySelectorAll('svg.yc-svg [data-k]').forEach(function (el) {
        if (!on) { el.style.opacity = ''; el.style.strokeWidth = ''; return; }
        var me = el.getAttribute('data-k') === k;
        el.style.opacity = me ? '1' : '0.2';
        if (me && el.tagName === 'path') el.style.strokeWidth = (parseFloat(el.getAttribute('stroke-width')) * 1.8) + 'px';
      });
    }
    host.addEventListener('mouseover', function (ev) { hl(ev, true); });
    host.addEventListener('mouseout', function (ev) { hl(ev, false); });
    host.addEventListener('change', function (ev) {
      var cb = ev.target;
      if (!cb || !cb.matches || !cb.matches('input[data-st="' + key + '"]')) return;
      var h = hidden(key), k = cb.getAttribute('data-k'), all = typeof keys === 'function' ? keys() : keys;
      h[k] = cb.checked ? 0 : 1;
      if (all.every(function (x) { return h[x]; })) { cb.checked = true; return; }
      save(key, h);
      rerender();
    });
  }
  return { hidden: hidden, defaults: defaults, item: item, bind: bind };
})();

/* Shared Quad / style-tag helpers (moved out of universe.js 2026-10-26 so the Builder reuses the same wording; behaviour-neutral).
 * Quad outlook text is compared case-insensitively: ref_quad_outlook carries both 'Bullish' and 'BULLISH'. */
window.TD_QUAD = {
  IS_BULLISH: function (v) { return (v || '').toUpperCase() === 'BULLISH'; },
  IS_BEARISH: function (v) { return (v || '').toUpperCase() === 'BEARISH'; },
  STANCE_CLASS: function (v) {
    var u = (v || '').toUpperCase();
    return u === 'BULLISH' ? 'bull' : (u === 'BEARISH' ? 'bear' : 'neutral');
  },
};
window.TD_STYLE_TAG_ABBR = {
  'Cyclical': 'Cyc', 'Defensives': 'Def', 'Dividend': 'Div',
  'High Beta': 'Hi-B', 'Low Beta': 'Lo-B', 'Mid Caps': 'Mid',
  'Momentum': 'Mom', 'Secular': 'Sec', 'Small Caps': 'Small', 'Value': 'Val',
};

// 2026-12-10, user: busy cursor while the app works (Actionable, Builder).
//  - window.busyCursor.inc()/dec(): counted; the progress cursor shows on the whole page (html.app-busy).
//  - Every fetch() that starts right after a click / key press / change (or while already busy) also shows it, after
//    250 ms so quick calls never flash it. Background polling is left alone.
//  - busyCursor.watch({buttons: [ids]}): a change on a select / checkbox / radio / date box (and a click on the listed
//    buttons) waits for one paint before its handlers run, so the cursor really shows during a long redraw.
(function () {
  if (window.busyCursor) return;
  var st = document.createElement('style');
  st.textContent = 'html.app-busy, html.app-busy * { cursor: progress !important; }';
  document.head.appendChild(st);
  var n = 0, timers = 0, lastUser = 0;
  function paint() { document.documentElement.classList.toggle('app-busy', n > 0); }
  function inc() { n++; paint(); }
  function dec() { if (n > 0) n--; paint(); }
  ['click', 'keydown', 'change'].forEach(function (t) {
    document.addEventListener(t, function () { lastUser = Date.now(); }, true);
  });
  var origFetch = window.fetch;
  if (origFetch) window.fetch = function () {
    var p = origFetch.apply(this, arguments);
    if (Date.now() - lastUser > 1500 && n === 0) return p;     // background call: no cursor
    var shown = false, t = setTimeout(function () { shown = true; inc(); }, 250);
    var done = function () { clearTimeout(t); if (shown) dec(); };
    p.then(done, done);
    return p;
  };
  var redispatching = false;
  function watch(opts) {
    var buttons = new Set((opts && opts.buttons) || []);
    function defer(e) {
      if (redispatching) return;
      var el = e.target;
      if (!el || !el.tagName || el.hasAttribute('data-nobusy')) return;
      if (e.type === 'change') {
        var tag = el.tagName, ty = (el.type || '').toLowerCase();
        if (!(tag === 'SELECT' || (tag === 'INPUT' && (ty === 'checkbox' || ty === 'radio' || ty === 'date')))) return;
      } else {
        var b = el.closest && el.closest('button');
        if (!b || !buttons.has(b.id)) return;
        el = b;
      }
      e.stopImmediatePropagation();
      var type = e.type;
      inc();
      requestAnimationFrame(function () {
        setTimeout(function () {
          redispatching = true;
          try {
            el.dispatchEvent(type === 'change' ? new Event('change', { bubbles: true })
              : new MouseEvent('click', { bubbles: true, cancelable: true }));
          } finally { redispatching = false; }
          setTimeout(dec, 0);      // handlers ran synchronously; the cursor clears after the redraw is painted
        }, 0);
      });
    }
    document.addEventListener('change', defer, true);
    document.addEventListener('click', defer, true);
  }
  window.busyCursor = { inc: inc, dec: dec, watch: watch };
})();
