/* Trading Dashboard — global mini market tape (TASK_116 consolidation)
 *
 * Self-mounting widget. Injects a single sticky ribbon (#rrTape1) below the
 * topbar with a curated pulse: SPX · VIX · [Nasdaq/Dow/Russell/Gold/Oil/Bond
 * Vol] · DXY · GC · WTI · 10Y · HY · BTC (2026-07-04: the 6 bracketed vol
 * gauges were added after VIX, mirroring every entry in the side rail's
 * Volatility area one-for-one; 2026-08-10: SPY/IWM/UUP added alongside their
 * paired index, the top9 area's remaining 'dual'-role members). The full
 * market breadth (ETFs, sectors, tech, FX, indexes, credit, crypto, ...)
 * still lives in the Actionable side rail (web/macro_areas.js,
 * /api/macro-areas) — bars 2/3 (#rrTape2/#rrTape3) were retired in favor of
 * that rail. See docs/market_panel_consolidation_design.md.
 *
 * The Econ panel (#econPanel) is a static div in the page HTML (actionable.html).
 * It is toggled by #econBtn and lazily loaded from GET /api/macro.
 *
 * Color convention: green = up, red = down for all metrics.
 *   Inverted: up → red, down → green (HY credit spread only)
 */
(function () {
  'use strict';

  const REFRESH_MS = 60 * 1000;

  const INVERTED = new Set(['HY', 'HYSPRD', 'HYOAS']);

  // ---- formatting helpers -----------------------------------------------
  function fmtValue(v, fmt) {
    if (v === null || v === undefined) return '—';
    switch (fmt) {
      case 'index':
      case 'price':
        return Number(v).toLocaleString('en-US', {
          minimumFractionDigits: 2, maximumFractionDigits: 2
        });
      case 'pct':
        return Number(v).toFixed(2) + '%';
      case 'level':
        return Number(v).toFixed(1);
      default:
        return String(v);
    }
  }

  function fmtChgPct(chg_pct) {
    if (chg_pct === null || chg_pct === undefined) return '';
    return Math.abs(Number(chg_pct)).toFixed(1) + '%';
  }

  function dirClass(chg_pct, metric_key) {
    if (chg_pct === null || chg_pct === undefined) return 'mt-flat';
    const n = Number(chg_pct);
    if (Math.abs(n) < 0.001) return 'mt-flat';
    const inverted = INVERTED.has((metric_key || '').toUpperCase());
    if (inverted) {
      return n > 0 ? 'mt-down' : 'mt-up';
    }
    return n > 0 ? 'mt-up' : 'mt-down';
  }

  function dirArrow(chg_pct) {
    if (chg_pct === null || chg_pct === undefined) return '';
    const n = Number(chg_pct);
    if (Math.abs(n) < 0.001) return '';
    return n > 0 ? '▲' : '▼';
  }

  function volZoneCls(value, low, high) {
    if (value == null) return 'mt-flat';
    if (value < low)   return 'mt-up';    // green = investable
    if (value <= high) return 'mt-chop';  // amber = chop
    return 'mt-down';                     // red = elevated vol
  }

  // Zone label shown in place of the symbol name on a volatility-gauge mini-
  // tape chip (2026-07-04, user-specified strings, not abbreviations of the
  // zone name) — mirrors volZoneCls's classes.
  function _volZoneLabel(zoneCls) {
    if (zoneCls === 'mt-up')   return 'invst';
    if (zoneCls === 'mt-chop') return 'chop';
    if (zoneCls === 'mt-down') return 'fck';
    return 'none';
  }

  // Solid background+text pill for the zone label (2026-07-04) — same
  // colors as the side panel's .msr-gauge-g/-a/-r badge (macro_areas.js /
  // styles.css), not just colored text.
  function _volZoneBadgeStyle(zoneCls) {
    if (zoneCls === 'mt-up')   return { bg: '#dcfce7', fg: '#166534' };
    if (zoneCls === 'mt-chop') return { bg: '#fef9c3', fg: '#854d0e' };
    if (zoneCls === 'mt-down') return { bg: '#fee2e2', fg: '#991b1b' };
    return { bg: '#f3f4f6', fg: '#6b7280' };
  }

  function escHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  // ---- cell helpers -------------------------------------------------------

  function itemTipObj(item, chipLabel, valStr, chgStr, arrow, cls) {
    const sym  = item.symbol || item.metric_key || '';
    const fmtN = (v) => v != null ? fmtValue(v, item.value_format || 'price') : null;
    return {
      dname:        item.label || chipLabel,
      sym:          sym,
      price:        valStr,
      pct:          chgStr,
      arrow:        arrow,
      pctCls:       cls,
      outlook:      item.rr_outlook || '',
      price_source: item.source || '',
      rr_source:    (item.rr_buy != null && item.rr_sell != null) ? 'hist_rr' : '',
      asof:         (item.as_of || '').slice(0, 10),
      quote_time:   item.quote_time || '',
      buy:          fmtN(item.rr_buy),
      sell:         fmtN(item.rr_sell),
      open:         fmtN(item.open),
      high:         fmtN(item.high),
      low:          fmtN(item.low),
      stale:        !!item.stale,
    };
  }

  function rrItemTipObj(name, item, chgStr, cls, pct) {
    const sym   = item.symbol || '';
    const fmtN2 = (v) => v != null ? Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : null;
    const price = fmtN2(item.bar_price);
    const arrow = pct != null ? (pct > 0 ? '▲' : pct < 0 ? '▼' : '') : '';
    return {
      dname:        item.label || name,
      sym:          sym,
      price:        price,
      pct:          chgStr,
      arrow:        arrow,
      pctCls:       cls,
      outlook:      item.outlook || '',
      price_source: item.price_source || '',
      rr_source:    (item.buy != null && item.sell != null) ? 'hist_rr' : '',
      asof:         (item.as_of || '').slice(0, 10),
      quote_time:   item.quote_time || '',
      buy:          item.buy  != null ? Number(item.buy).toFixed(2)  : null,
      sell:         item.sell != null ? Number(item.sell).toFixed(2) : null,
      open:         fmtN2(item.open),
      high:         fmtN2(item.high),
      low:          fmtN2(item.low),
      stale:        false,
    };
  }

  // ---- rich tooltip -------------------------------------------------------

  let _tipEl = null;

  function _ensureTip() {
    if (_tipEl) return _tipEl;
    _tipEl = document.createElement('div');
    _tipEl.id = 'mtChipTip';
    Object.assign(_tipEl.style, {
      position: 'fixed', zIndex: '9999', pointerEvents: 'none',
      background: '#fff', border: '1px solid #dde', borderRadius: '8px',
      boxShadow: '0 4px 16px rgba(0,0,0,0.13)', padding: '10px 13px',
      fontSize: '12px', lineHeight: '1.5', minWidth: '140px', maxWidth: '240px',
      display: 'none', color: '#1e293b', whiteSpace: 'nowrap',
    });
    document.body.appendChild(_tipEl);
    return _tipEl;
  }

  function _buildTipHtml(d) {
    const showSym  = d.sym && d.sym !== d.dname;
    const pctColor = d.pctCls === 'mt-up' ? '#1d9e75' : d.pctCls === 'mt-down' ? '#d4537e' : '#888';
    const olColor  = (window.outlookColor && d.outlook)
      ? (window.outlookColor(d.outlook) || '#666') : '#666';

    // as-of: prefer time (HH:MM) + date, else just date
    const timeStr    = d.quote_time ? String(d.quote_time).slice(0, 5) : '';
    const dateStr    = d.asof || '';
    const dateTimeStr = timeStr ? `${dateStr} ${timeStr}` : dateStr;

    let h = `<div style="font-weight:700;font-size:13px;margin-bottom:${showSym?'1px':'4px'};">${escHtml(d.dname)}</div>`;
    if (showSym) {
      h += `<div style="color:#888;font-size:10px;margin-bottom:4px;letter-spacing:0.02em;">${escHtml(d.sym)}</div>`;
    }

    // Price + pct change
    if (d.price && d.price !== '—') {
      h += `<div style="display:flex;align-items:baseline;gap:7px;">` +
           `<span style="font-size:13px;font-weight:600;">${escHtml(d.price)}</span>`;
      if (d.pct) h += `<span style="color:${pctColor};font-size:12px;">${escHtml(d.arrow)}${escHtml(d.pct)}</span>`;
      h += `</div>`;
    } else if (d.pct) {
      h += `<div style="color:${pctColor};font-size:13px;font-weight:600;">${escHtml(d.arrow)}${escHtml(d.pct)}</div>`;
    }

    // As-of date + time + price source
    if (dateTimeStr || d.price_source) {
      const srcTxt = d.price_source ? ` · ${escHtml(d.price_source)}` : '';
      h += `<div style="font-size:10px;color:#aaa;margin-top:2px;margin-bottom:5px;">${dateTimeStr ? 'as of ' + escHtml(dateTimeStr) : ''}${srcTxt}</div>`;
    }

    // Open / High / Low
    const ohlParts = [];
    if (d.open) ohlParts.push(`O: ${escHtml(d.open)}`);
    if (d.high) ohlParts.push(`H: ${escHtml(d.high)}`);
    if (d.low)  ohlParts.push(`L: ${escHtml(d.low)}`);
    if (ohlParts.length) {
      h += `<div style="font-size:11px;color:#555;display:flex;gap:14px;margin-bottom:4px;">${ohlParts.map(p => `<span>${p}</span>`).join('')}</div>`;
    }

    if (d.iv_pct != null || d.iv_pctile != null || d.iv_to_hv != null) {
      const hvColor = (d.iv_to_hv != null && d.iv_to_hv < 0) ? '#dc2626' : '#16a34a';
      const ivTxt   = d.iv_pct    != null ? `<span style="color:#374151;">IV <b>${d.iv_pct}%</b></span>`           : '';
      const ivpTxt  = d.iv_pctile != null ? `<span style="color:#374151;">IVP <b>${d.iv_pctile}%</b></span>`       : '';
      const hvTxt   = d.iv_to_hv  != null ? `<span style="color:${hvColor};">IV/HV <b>${d.iv_to_hv}%</b></span>` : '';
      h += `<div style="display:flex;gap:10px;align-items:center;font-size:11px;margin-bottom:3px;">${ivTxt}${ivpTxt}${hvTxt}</div>`;
    }
    if (d.outlook) {
      h += `<div style="font-size:11px;color:${olColor};">Outlook: ${escHtml(d.outlook)}</div>`;
    }
    if (d.buy && d.sell) {
      const rrSrc = d.rr_source ? ` <span style="color:#aaa;font-size:10px;">· ${escHtml(d.rr_source)}</span>` : '';
      h += `<div style="margin-top:3px;font-size:11px;color:#666;">Range: ${escHtml(d.buy)} – ${escHtml(d.sell)}${rrSrc}</div>`;
    }
    if (d.stale) h += `<div style="margin-top:3px;font-size:10px;color:#f97316;">⚠ stale</div>`;
    return h;
  }

  function _posTip(e) {
    if (!_tipEl || _tipEl.style.display === 'none') return;
    const tw = _tipEl.offsetWidth, th = _tipEl.offsetHeight;
    let x = e.clientX + 14, y = e.clientY + 14;
    if (x + tw > window.innerWidth  - 8) x = e.clientX - tw - 8;
    if (y + th > window.innerHeight - 8) y = e.clientY - th - 8;
    _tipEl.style.left = x + 'px';
    _tipEl.style.top  = y + 'px';
  }

  function _showTip(e, chip) {
    const raw = chip.dataset.tip;
    if (!raw) return;
    let d;
    try { d = JSON.parse(raw); } catch { return; }
    const el = _ensureTip();
    el.innerHTML = _buildTipHtml(d);
    el.style.display = 'block';
    _posTip(e);
  }

  function _hideTip() { if (_tipEl) _tipEl.style.display = 'none'; }

  function _attachTooltip(container) {
    container.addEventListener('mouseover',  (e) => { const c = e.target.closest('.rr-chip'); if (c) _showTip(e, c); else _hideTip(); });
    container.addEventListener('mousemove',  _posTip);
    container.addEventListener('mouseleave', _hideTip);
  }

  // ---- mini candlestick SVG -----------------------------------------------

  // vh (2026-09-01): optional taller canvas so a caller with more content
  // stacked beside the candle (e.g. actionable.js's %CHG cell -- chip +
  // price stacked in a column next to it) can make the wick visually span
  // that whole stack instead of just a single ~14px row. Defaults to 14,
  // the original fixed height every existing caller (macro_areas.js) still
  // gets unchanged.
  function _candleSvg(o, h, l, c, vh) {
    if (o == null || h == null || l == null || c == null) return '';
    const range = h - l;
    if (range <= 0) return '';

    // Fixed 7px-wide canvas — VH chosen to match the mt-chg button height (~14px) by default.
    // shape-rendering="crispEdges" disables anti-aliasing on lines/rects for pixel-sharp output.
    const VW = 7, VH = vh || 14, PAD = 1;
    const usable = VH - 2 * PAD;
    const toY = p => Math.round(PAD + usable * (1 - (p - l) / range));

    const color   = c >= o ? '#1d9e75' : '#d4537e';
    const wickTop = toY(h);
    const wickBot = toY(l);
    const bodyTop = toY(Math.max(o, c));
    const bodyH   = Math.max(1, toY(Math.min(o, c)) - bodyTop);

    return `<svg class="rr-candle" width="${VW}" height="${VH}" viewBox="0 0 ${VW} ${VH}" shape-rendering="crispEdges">` +
      `<line x1="3.5" y1="${wickTop}" x2="3.5" y2="${wickBot}" stroke="${color}" stroke-width="1"/>` +
      `<rect x="2" y="${bodyTop}" width="3" height="${bodyH}" fill="${color}"/>` +
      `</svg>`;
  }

  // ---- shared chip helpers -----------------------------------------------

  // D3: delegate entirely to canonical outlookColor (defined in _common.js,
  // always loaded before market_bar.js). No duplicate palette.
  function outlookBg(outlook) {
    if (!outlook) return '#888';
    const c = window.outlookColor ? window.outlookColor(outlook) : 'inherit';
    return (c && c !== 'inherit') ? c : '#888';
  }

  // label (2026-09-01, user request -- "RR bar hover missing the actual
  // values"): had no title at all before -- buy/sell/cur (LRR/TRR/last)
  // were already right here in scope, just never surfaced. Same "SYM last
  // — X% of range (LRR .. / TRR ..)" wording web/app.js's Risk Dial SPX
  // gauge and web/macro_areas.js's railRangeBar both use, for one
  // consistent phrasing everywhere an RR bar shows up.
  function rangeBar(buy, sell, cur, label) {
    if (buy == null || sell == null || sell <= buy || cur == null) {
      return '<div class="rr-rb"></div>';
    }
    const pct = Math.max(0, Math.min(1, (Number(cur) - Number(buy)) / (Number(sell) - Number(buy))));
    const w = Math.round(pct * 100);
    const title = `${label ? label + ' ' : ''}${cur} — ${w}% of range (LRR ${buy} / TRR ${sell})`;
    return `<div class="rr-rb" title="${escHtml(title)}"><div class="rr-rb-tick" style="left:${w}%;"></div></div>`;
  }

  function volRangeBar(value, low, high, label) {
    if (value == null || low == null || high == null) return '<div class="rr-rb"></div>';
    // Zones are equal thirds. Tick uses piecewise scale so it lands inside the right zone:
    //   0 → low  maps to 0–33%,  low → high maps to 33–67%,  high → high×1.5 maps to 67–100%
    let valPct;
    if (value <= 0) {
      valPct = 0;
    } else if (value <= low) {
      valPct = Math.round(value / low * 33);
    } else if (value <= high) {
      valPct = Math.round(33 + (value - low) / (high - low) * 34);
    } else {
      valPct = Math.min(100, Math.round(67 + (value - high) / (high * 0.5) * 33));
    }
    // Colors + tick mark only (2026-07-04) -- the two zone-boundary dot
    // markers are intentionally gone; the colored zones already show the
    // boundaries without them.
    const volTitle = `${label ? label + ' ' : ''}${value} (zones: <${low} calm / ${low}-${high} normal / >${high} elevated)`;
    return `<div class="rr-rb vol-rb" title="${escHtml(volTitle)}">` +
      `<div class="vol-z vol-z-g"></div>` +
      `<div class="vol-z vol-z-a"></div>` +
      `<div class="vol-z vol-z-r"></div>` +
      `<div class="rr-rb-tick" style="left:${valPct}%;"></div>` +
      `</div>`;
  }

  function _msGlyphTape(score) {
    if (score == null) return '';
    const s = Number(score);
    if (s > 0) return '<span style="font-size:6px;color:#16a34a;line-height:1;vertical-align:middle;">▲</span>';
    if (s < 0) return '<span style="font-size:6px;color:#dc2626;line-height:1;vertical-align:middle;">▼</span>';
    return '';
  }

  function chipHtml(name, ol, pctStr, pctCls, buy, sell, cur, tipObj, stale, ohlc, volThresh, scoreSym, pairLead, ySym) {
    const _yl = (h) => (window.symbolLink && ySym) ? window.symbolLink(h, ySym) : h;
    const staleCls = stale ? ' mt-stale' : '';
    // pairLead (2026-07-04): this tile is the "value" half of a value/vol-
    // gauge pair (e.g. SPX before VIX) -- suppress the separator before its
    // paired gauge so the pair reads as one visual unit.
    const pairCls = pairLead ? ' rr-chip-pair-lead' : '';
    const pctBg = pctCls === 'mt-up' ? '#1d9e75' : pctCls === 'mt-down' ? '#d4537e' : '#888';
    const pctBoxStyle = `background:${pctBg};color:#fff;`;
    const symColor = outlookBg(ol);
    const dataTip = tipObj ? ` data-tip="${escHtml(JSON.stringify(tipObj))}"` : '';
    // Inline now (2026-07-04), not the absolutely-positioned corner overlay
    // it used to be -- sits between sym-col and the trailing chip, same as
    // the layout below. #rrTape1 svg.rr-candle in styles.css cancels the
    // base absolute positioning for this context.
    const candle = ohlc ? _candleSvg(ohlc.o, ohlc.h, ohlc.l, ohlc.c) : '';
    const rb = volThresh
      ? volRangeBar(volThresh.value, volThresh.low, volThresh.high, name)
      : rangeBar(buy, sell, cur, name);
    const _pg = _msGlyphTape(scoreSym);
    // Volatility-gauge tile (VIX, currently the only BAR_MINI item carrying
    // a volThresh): badge and range bar stay stacked together in rr-chip-
    // sym-col (badge on top, bar below it, 2026-07-04) -- the candle sits
    // BEFORE that whole stack instead of before a trailing chip, since there
    // is no price chip for this tile anymore. Styled as a solid background+
    // text pill matching the side panel's .msr-gauge badge convention, not
    // just colored text. Regular tiles keep their existing order: sym-col
    // (name/bar), then candle, then the trailing %chg chip. data-sym stays
    // the real instrument name for tooltip/click purposes throughout.
    const symHtml = volThresh
      ? (function () {
          const b = _volZoneBadgeStyle(volThresh.zone);
          const badgeStyle = `background:${b.bg}; color:${b.fg}; padding:0 2px; border-radius:3px; display:inline-block; line-height:1.1;`;
          return `<span class="rr-sym" style="${badgeStyle}">${_pg}${_yl(escHtml(_volZoneLabel(volThresh.zone)))}</span>`;
        })()
      : `<span class="rr-sym" style="color:${symColor};">${_pg}${_yl(escHtml(name))}</span>`;
    const symCol = `<div class="rr-chip-sym-col">${symHtml}${rb}</div>`;
    const trailChip = volThresh ? '' : `<span class="mt-chg" style="${pctBoxStyle}">${pctStr}</span>`;
    // mt-candle-trail/mt-candle-lead mark the candle depending on which side
    // of sym-col it's on (2026-07-04) -- trail for regular tiles (candle
    // after sym-col), lead for volatility-gauge tiles (candle before the
    // badge+bar stack, whose chip has padding-left:0 for tight pairing with
    // its value tile) -- so CSS can tune the space on each side separately.
    const body = volThresh
      ? `<span class="mt-candle-lead">${candle}</span>` + symCol
      : symCol + `<span class="mt-candle-trail">${candle}</span>` + trailChip;
    return `<div class="rr-chip${staleCls}${pairCls}" data-sym="${escHtml(name)}"${dataTip} style="cursor:pointer;">` +
      `<div class="rr-chip-body">` +
      body +
      `</div>` +
      `</div>`;
  }

  // ---- build mini-tape row (#rrTape1) -------------------------------------
  // Grouped PAIRS (2026-07-04, user requests) -- pairLead:true on the first
  // tile of a group suppresses the separator before the next tile, so
  // buildMiniTapeHtml renders the group as one visual unit:
  //   S&P(SPX)+VIX, Nasdaq(COMP)+VXN, Dow(DJI)+VXD, Russell(RUT)+RVX,
  //   Gold(GC)+GVZ, Oil(WTI)+OVX  -- one pair per Volatility-area entry in
  //     db/seeds_macro_area.sql (area_key='volatility')
  //   2Y+10Y+MOVE  -- 3-tile group (2Y in front of 10Y, both paired via
  //     chained pairLead flags)
  //   HY+LQD  -- Credit group
  //   BTC, QQQ  -- unpaired, QQQ added after BTC
  //   Dolr(DXY)+Yen(USD/JPY)  -- moved to the very end, now paired
  // GC/WTI/10Y/DXY/HY/BTC identifiers are verbatim from TASK_115's original
  // preflight (DEV_HANDOFF AGENT_WORK_24); COMP/DJI/RUT/VXN/VXD/RVX/GVZ/
  // OVX/MOVE/2Y/LQD/QQQ/Yen(/6J) were confirmed later directly against
  // ref_market_metric/live /api/marketbar/rr-bar. All 'mkt' entries resolve
  // from /api/marketbar (metric_key); 'rr' entries resolve from
  // /api/rr-bar groups.
  const BAR_MINI = [
    // Display labels renamed 2026-07-04 (S&P/Nas/Rus/Gold/Dolr) -- `key` is
    // still the real metric_key used for the /api/marketbar lookup, only
    // the on-tile text changed.
    { label: 'S&P',  source: 'mkt', key: 'SPX',  pairLead: true },   // S&P 500
    // 2026-08-10 -- SPY added after VIX (VIX's own pairLead:true added so
    // the group renders as one SPX+VIX+SPY unit, same 3-tile pattern as the
    // Rates group below) -- top9 area's 'dual'-role ETF proxy for SPX. User:
    // "check the actionable screen right side panels (volatility and major
    // markets). i need to see all those."
    { label: 'VIX',  source: 'mkt', key: 'VIX',  pairLead: true },   // S&P Vol
    { label: 'SPY',  source: 'mkt', key: 'SPY' },   // S&P 500 ETF proxy
    { label: 'NDQ',  source: 'mkt', key: 'COMP', pairLead: true },  // Nasdaq Composite
    { label: 'VXN',  source: 'mkt', key: 'VXN' },   // Nasdaq Vol
    { label: 'DJI',  source: 'mkt', key: 'DJI',  pairLead: true },   // Dow
    { label: 'VXD',  source: 'mkt', key: 'VXD' },   // Dow Vol
    { label: 'RUS',  source: 'mkt', key: 'RUT',  pairLead: true },   // Russell 2000
    // IWM added after RVX, same reasoning as SPY above.
    { label: 'RVX',  source: 'mkt', key: 'RVX',  pairLead: true },   // Russell Vol
    { label: 'IWM',  source: 'mkt', key: 'IWM' },   // Russell 2000 ETF proxy
    { label: 'GLD', source: 'mkt', key: 'GC',   pairLead: true },    // Gold
    { label: 'GVZ',  source: 'mkt', key: 'GVZ' },   // Gold Vol
    { label: 'OIL',  source: 'mkt', key: 'WTI',  pairLead: true },   // Oil
    { label: 'OVX',  source: 'mkt', key: 'OVX' },   // Oil Vol
    // Rates group (2026-07-04): 2Y in front of 10Y, both grouped with MOVE
    // as one 3-tile unit (2Y pairLead removes its border to 10Y; 10Y's
    // existing pairLead removes its border to MOVE).
    { label: '2Y',   source: 'rr',  group: 'Rates',  symbol: 'DGS2:FRED', pairLead: true }, // 2Y Treasury
    { label: '10Y',  source: 'rr',  group: 'Rates',  symbol: 'TNX:CGI', pairLead: true }, // Bond/Treasury
    { label: 'MOVE', source: 'mkt', key: 'MOVE' },  // Bond Vol (TASK_133: vol zone fixed — _METRIC_TO_VOL_SYM already maps MOVE -> MOVE:GIF)
    // Credit group (2026-07-04): LQD grouped with HY (HY pairLead removes
    // the border to LQD).
    { label: 'HY',   source: 'rr',  group: 'Credit', symbol: 'HYG', pairLead: true },
    { label: 'LQD',  source: 'rr',  group: 'Credit', symbol: 'LQD' },
    { label: 'BTC',  source: 'rr',  group: 'Crypto', symbol: '/BTC' },
    // QQQ (2026-07-04): added after BTC. Needed a new ref_market_metric seed
    // row (db/seeds_market_metric.sql) + _METRIC_TO_RR_SYMBOL entry
    // (api/routers/marketbar.py) since it wasn't exposed by either endpoint
    // before, despite drv_quote already having real data for it.
    { label: 'QQQ',  source: 'mkt', key: 'QQQ' },
    // Dollar group (2026-07-04): moved to the very end, now grouped with
    // USD/JPY (Dolr pairLead removes the border to it). /6J is the FX
    // group's dollar-yen futures entry (label "$JPY" in /api/rr-bar).
    // 2026-08-10 -- UUP added between Dolr and Yen (Dolr's existing
    // pairLead:true already removes the border to it; UUP gets its own
    // pairLead:true so Yen stays grouped too) -- top9 area's 'dual'-role
    // ETF proxy for $DXY, same reasoning as SPY/IWM above.
    { label: 'Dolr', source: 'mkt', key: 'DXY', pairLead: true },
    { label: 'UUP',  source: 'mkt', key: 'UUP', pairLead: true },
    { label: 'Yen',  source: 'rr',  group: 'FX', symbol: '/6J' },
  ];

  function _miniChipFromMkt(spec, item) {
    const volThresh = item.vol_low != null
      ? { low: item.vol_low, high: item.vol_high, value: item.value,
          zone: volZoneCls(item.value, item.vol_low, item.vol_high) } : null;
    const cls    = dirClass(item.chg_pct, item.metric_key);
    const chgStr = fmtChgPct(item.chg_pct);
    const arrow  = dirArrow(item.chg_pct);
    const valStr = fmtValue(item.value, item.value_format);
    const pctStr = volThresh ? valStr : (chgStr || valStr);
    const tipObj = itemTipObj(item, spec.label, valStr, chgStr, arrow, cls);
    const ohlc   = (item.open != null && item.high != null && item.low != null)
      ? { o: item.open, h: item.high, l: item.low, c: item.value } : null;
    return chipHtml(spec.label, item.rr_outlook, pctStr, cls,
                     item.rr_buy, item.rr_sell, item.value, tipObj, item.stale, ohlc, volThresh,
                     item.monthly_score ?? null, spec.pairLead, spec.key);
  }

  function _miniChipFromRr(spec, item) {
    const volThresh = item.vol_low != null
      ? { low: item.vol_low, high: item.vol_high, value: item.bar_price,
          zone: volZoneCls(item.bar_price, item.vol_low, item.vol_high) } : null;
    const pct    = item.pct != null ? Number(item.pct) : null;
    // Pass the mini-tape label (not null) so INVERTED (HY) actually applies —
    // pre-existing bug in the retired bar2/3 path always passed null here.
    const cls    = dirClass(pct, spec.label);
    const chgStr = volThresh
      ? (item.bar_price != null ? Number(item.bar_price).toFixed(2) : '—')
      : (pct != null ? Math.abs(pct).toFixed(1) + '%' : '—');
    const tipObj = rrItemTipObj(spec.label, item, chgStr, cls, pct);
    const ohlc   = (item.open != null && item.high != null && item.low != null && item.bar_price != null)
      ? { o: item.open, h: item.high, l: item.low, c: item.bar_price } : null;
    return chipHtml(spec.label, item.outlook, chgStr, cls,
                     item.buy, item.sell, item.bar_price, tipObj, false, ohlc, volThresh,
                     item.monthly_score, spec.pairLead, spec.symbol);
  }

  // Cluster consecutive pairLead-chained tiles into one <div
  // class="mt-group"> so CSS can give each group a shared background box
  // (2026-07-04, kept after an A/B compare against a font-only tweak) --
  // makes grouping an explicit visual cue instead of relying on the mere
  // absence of a border to imply it. A tile with pairLead:true continues
  // the current group; a tile without it closes the group.
  function buildMiniTapeHtml(mktData, rrData) {
    const mktItems = (mktData && mktData.items) || [];
    const byKey    = Object.fromEntries(mktItems.map(it => [it.metric_key, it]));
    const rrGroups = (rrData && rrData.groups) || {};
    const groups = [];
    let current = [];
    for (const spec of BAR_MINI) {
      let cellHtml = null;
      if (spec.source === 'mkt') {
        const item = byKey[spec.key];
        if (item) cellHtml = _miniChipFromMkt(spec, item);
      } else {
        const items = rrGroups[spec.group] || [];
        const item  = items.find(it => it.symbol === spec.symbol);
        if (item) cellHtml = _miniChipFromRr(spec, item);
      }
      if (cellHtml == null) continue;
      current.push(cellHtml);
      if (!spec.pairLead) {
        groups.push(current);
        current = [];
      }
    }
    if (current.length) groups.push(current);
    return groups.map(g => `<div class="mt-group">${g.join('')}</div>`).join('');
  }

  // ---- build econ expander panel ----------------------------------------
  function buildEconHtml(macro) {
    const groups = macro.groups || {};
    const entries = Object.entries(groups);
    if (!entries.length) return '<span style="color:var(--text-3);font-size:11px;">No econ data available.</span>';

    return entries.map(([groupName, items]) => {
      const rows = (items || []).map(item => {
        let val;
        if (item.latest_value !== null && item.latest_value !== undefined) {
          const n = Number(item.latest_value);
          val = (item.unit === '%')
            ? n.toFixed(2) + '%'
            : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        } else {
          val = '—';
        }

        const chgRaw = (item.chg_abs !== null && item.chg_abs !== undefined) ? Number(item.chg_abs) : null;
        const chgStr = chgRaw !== null
          ? (chgRaw >= 0 ? '+' : '') + chgRaw.toFixed(2)
          : '';
        const chgCls = chgRaw === null ? '' : chgRaw > 0 ? 'mt-up' : chgRaw < 0 ? 'mt-down' : 'mt-flat';

        const pctPart = (item.chg_pct !== null && item.chg_pct !== undefined)
          ? ` (${Number(item.chg_pct).toFixed(2)}%)`
          : '';
        const tip = escHtml(`${item.label} — as of: ${item.latest_date || '?'}${pctPart}`);

        let dateLbl = '--';
        if (item.latest_date && /^\d{4}-\d{2}-\d{2}$/.test(item.latest_date)) {
          const parts = item.latest_date.split('-');
          dateLbl = parts[1] + '/' + parts[2];
        }

        return `<div class="mt-econ-row" title="${tip}">` +
          `<span class="mt-econ-name">${escHtml(item.label)}</span>` +
          `<span class="mt-econ-val">${val}</span>` +
          (chgStr ? `<span class="mt-econ-chg ${chgCls}">${chgStr}</span>` : '') +
          `<span class="mt-econ-date">${dateLbl}</span>` +
          `</div>`;
      }).join('');

      return `<div class="mt-econ-group">` +
        `<div class="mt-econ-group-label">${escHtml(groupName)}</div>` +
        rows +
        `</div>`;
    }).join('');
  }

  // ---- DOM mount --------------------------------------------------------
  let tapeEl = null;

  // '/' removed -- Dashboard now loads dashboard_tv_chart_tape.js instead
  // (TradingView live mini-chart tape), not this file, per user request.
  const TAPE_PAGES = new Set(['/actionable', '/portfolio']);

  function ensureMount() {
    if (tapeEl) return;

    const path = window.location.pathname.replace(/\/+$/, '') || '/';
    if (!TAPE_PAGES.has(path)) return;

    const topbar = document.querySelector('header.topbar');
    if (!topbar) return;

    // Single mini-tape row — curated 8-instrument pulse
    tapeEl = document.createElement('div');
    tapeEl.id = 'rrTape1';
    tapeEl.className = 'market-tape';
    tapeEl.innerHTML = '<span style="color:var(--text-3);padding:0 8px;font-size:11px;">Loading market data…</span>';
    topbar.insertAdjacentElement('afterend', tapeEl);

    // Attach rich tooltip (event delegation — once only)
    _attachTooltip(tapeEl);

    // Wire [data-econ-toggle] buttons → #econPanel (any button with the attribute)
    document.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-econ-toggle]');
      if (!btn) return;
      const panel = document.getElementById('econPanel');
      if (!panel) return;
      const open = panel.classList.toggle('open');
      document.querySelectorAll('[data-econ-toggle]').forEach(b => {
        b.classList.toggle('active', open);
      });
      if (open && !panel.dataset.loaded) loadEcon();
    });
  }

  // ---- fetch & render ---------------------------------------------------
  let _lastMktData = null;
  let _lastRrData  = null;

  // 2026-09-21, user-directed correction: the label and the auto-refresh
  // staleness check originally read _lastMktData's quote_time (from
  // /api/marketbar) -- but that's the WINNING PRICE SOURCE's timestamp
  // after derive_quote's TL/TD/Y/CACHE merge, not "when did we last check
  // Yahoo". User: "I need to see the date and time for last intraday/or
  // any yfinance fetch" -- that's cache_yahoo_quote.fetched_at/
  // detail_fetched_at directly, already exposed by the existing
  // GET /api/yahoo-fetch/status endpoint. Switched both to it: no derive/
  // anchor logic involved at all, so a stray/wrong drv_quote row (a real
  // bug found separately) can't affect either one.
  let _lastYahooStatus = null;        // {last_fetched, last_detail_fetched} from /api/yahoo-fetch/status
  let _autoRefreshAttempted = false;  // one-shot guard for this stale episode
  let _lastSeenFetchKey = null;       // detects a real new Yahoo fetch landing (any source)

  // MM/DD HH:MM (24h), local time -- last_fetched/last_detail_fetched are
  // ISO timestamps with an explicit UTC offset, so `new Date(...)` +
  // getMonth/getDate/getHours/getMinutes already resolve to the browser's
  // local time correctly (no manual UTC/ET conversion needed).
  function _fmtFetchDateTime(iso) {
    const dt = iso ? new Date(iso) : null;
    if (!dt || isNaN(dt.getTime())) return null;
    const p2 = n => String(n).padStart(2, '0');
    return p2(dt.getMonth() + 1) + '/' + p2(dt.getDate()) + ' ' + p2(dt.getHours()) + ':' + p2(dt.getMinutes());
  }

  function _mostRecentYahooFetch(status) {
    if (!status) return null;
    // last_tosl_loaded (2026-10-01): a TOSL load has the same prices, so it counts
    // as a fresh quote. It is a naive local ISO string; compare as real times.
    const isos = [status.last_fetched, status.last_detail_fetched, status.last_tosl_loaded].filter(Boolean);
    if (!isos.length) return null;
    const t = s => new Date(s).getTime();
    isos.sort((a, b) => t(a) - t(b));
    return isos[isos.length - 1];
  }

  function _renderAll() {
    if (_lastMktData && tapeEl)
      tapeEl.innerHTML = buildMiniTapeHtml(_lastMktData, _lastRrData || {});  // 2026-10-09: as-of label removed (showed the anchor date beside today's prices); the toolbar time is the freshness readout
    const timeLabel = document.getElementById('mtQuotesTimeLabel');
    if (timeLabel) timeLabel.textContent = _fmtFetchDateTime(_mostRecentYahooFetch(_lastYahooStatus)) || '';
  }
  window._refreshTapeGlyphs = _renderAll;

  // Auto-refresh-when-stale (2026-09-21, user-directed): if the last real
  // Yahoo fetch (intraday or full) is >30 min old and this tab is actually
  // visible, trigger one refresh -- never more than once per stale episode
  // client-side, and never more than once per 30 min server-side regardless
  // of how many tabs ask (see etl/yahoo_fetch.py::auto_trigger_on_cooldown,
  // ref_settings-backed so it survives API reloads). The guard only clears
  // when a real new fetch lands, from ANY source (this trigger, a manual
  // click, or the 10am/3pm scheduled job) -- not on a timer.
  //
  // 2026-09-23, user-directed: a tab left open overnight was firing real
  // yfinance pulls around 1 AM -- this check only ever looked at staleness,
  // never the clock. Mirrors etl/yahoo_fetch.py::is_auto_refresh_window
  // (weekday, 9:30 AM-4 PM ET -- regular market hours) so an off-hours tab
  // doesn't even issue the request (server would skip it anyway, but
  // skipping here avoids the persistent '!' icon _runQuoteRefresh shows on
  // any non-ok auto result).
  // 2026-09-24, user-directed: narrowed from 9:30 AM-8 PM (deliberately
  // wider, for after-hours coverage) down to the actual 9:30 AM-4 PM market
  // session -- "market hours are 9:30AM - 4PM ET not 8PM ... narrow it to
  // only market hours".
  function _isAutoRefreshWindowET() {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York', hour12: false,
        weekday: 'short', hour: 'numeric', minute: 'numeric',
      }).formatToParts(new Date());
      const get = t => parts.find(p => p.type === t).value;
      const weekday = get('weekday');
      if (weekday === 'Sat' || weekday === 'Sun') return false;
      const hm = [parseInt(get('hour'), 10), parseInt(get('minute'), 10)];
      const cmp = (a, b) => a[0] - b[0] || a[1] - b[1];
      return cmp(hm, [9, 30]) >= 0 && cmp(hm, [16, 0]) < 0;   // close-ok: pre-filter, /api/market-session decides
    } catch (e) {
      return true; // if ET conversion fails for some reason, let the server decide
    }
  }

  // Holidays and early closes come from the saved market calendar; the
  // weekday/clock check above is only the fallback if that call fails.
  async function _isMarketOpenNow() {
    try {
      const r = await fetch('/api/market-session');
      if (r.ok) return (await r.json()).open;
    } catch (_) {}
    return _isAutoRefreshWindowET();
  }

  async function _checkAutoRefresh() {
    const btn = document.getElementById('mtQuotesIconBtn');
    if (!btn) return;
    const lastIso = _mostRecentYahooFetch(_lastYahooStatus);
    if (!lastIso) return;
    if (_lastSeenFetchKey !== lastIso) {
      _lastSeenFetchKey = lastIso;
      _autoRefreshAttempted = false;
    }
    if (_autoRefreshAttempted) return;
    const fetchDt = new Date(lastIso);
    if (isNaN(fetchDt.getTime())) return;
    const staleMinutes = (Date.now() - fetchDt.getTime()) / 60000;
    if (staleMinutes <= 30) return;
    if (document.visibilityState !== 'visible') return;
    if (!_isAutoRefreshWindowET()) return;
    if (!(await _isMarketOpenNow())) return;
    if (_autoRefreshAttempted) return;   // another check got here while we waited
    _autoRefreshAttempted = true;
    _runQuoteRefresh(btn, true);
  }

  // Shared by the manual toolbar click and the auto-refresh-when-stale
  // trigger above. Manual clicks (auto=false) keep the original transient
  // ✓/–/! feedback that reverts after 3s. Auto clicks that don't succeed
  // (error OR server-side skip, e.g. market closed / cooldown) show a
  // persistent '!' instead -- no revert, no retry -- until a real fresh
  // quote lands (see _checkAutoRefresh's key-change reset above).
  async function _runQuoteRefresh(btn, auto) {
    if (btn.disabled) return;
    // Spin/glyph target the inner .mt-quotes-icon span, not the button
    // itself -- see ensureToolbarIcon's own comment on why.
    const icon = btn.querySelector('.mt-quotes-icon') || btn;
    btn.disabled = true;
    icon.classList.add('mt-spin');
    // The user's own click reloads the page without asking (auto_reload.js).
    const reloader = auto ? null : window.autoReload;
    if (reloader) reloader.start();
    let ok = false;
    try {
      const url = '/api/yahoo-fetch/quotes-now' + (auto ? '?auto=1' : '');
      const r = await fetch(url, {method: 'POST'});
      const d = await r.json();
      icon.classList.remove('mt-spin');
      ok = !d.error && !d.skipped;
      if (ok) {
        icon.textContent = '✓';
        loadTape();
        if (typeof window.reloadMacroAreas === 'function') window.reloadMacroAreas();
      } else if (auto && d.reason === 'quotes_fresh') {
        // Tab's status was older than a TOSL load / Yahoo pull: not an error, just reload it.
        icon.textContent = '⟳';
        btn.disabled = false;
        loadTape();
        return;
      } else if (auto) {
        icon.textContent = '!';
        btn.disabled = false;
        return;
      } else {
        icon.textContent = d.error ? '!' : '–';
      }
    } catch (e) {
      icon.classList.remove('mt-spin');
      icon.textContent = '!';
      if (auto) { btn.disabled = false; return; }
    }
    if (reloader) reloader.done(ok);
    setTimeout(() => { icon.textContent = '⟳'; btn.disabled = false; }, 3000);
  }

  async function loadTape() {
    ensureMount();

    try {
      // /api/yahoo-fetch/status is cheap (a single MAX() query) and carries
      // no derive/anchor logic at all -- fetched on every page for the
      // toolbar label, independent of the tape's own market data below.
      const yahooStatusPromise = fetch('/api/yahoo-fetch/status')
        .then(r => r.ok ? r.json() : null).catch(() => null);

      if (tapeEl) {
        const [mktRes, rrRes, yahooStatus] = await Promise.all([
          fetch('/api/marketbar'),
          fetch('/api/rr-bar'),
          yahooStatusPromise,
        ]);
        if (!mktRes.ok) throw new Error('HTTP ' + mktRes.status);
        if (!rrRes.ok)  throw new Error('HTTP ' + rrRes.status);
        [_lastMktData, _lastRrData] = await Promise.all([mktRes.json(), rrRes.json()]);
        _lastYahooStatus = yahooStatus;
        _renderAll();
        _checkAutoRefresh();
      } else {
        // 2026-09-21, user-directed: "display time below the icon on all
        // screens" -- pages without the tape still need the toolbar label.
        // No /api/marketbar fetch needed here anymore now that the label
        // reads /api/yahoo-fetch/status directly. 2026-10-01, user: "i need
        // it to be refreshed [on] any screen" -- the stale check now runs on
        // every page (the toolbar button exists everywhere); same 30-min /
        // market-hours / visible-tab guards apply.
        _lastYahooStatus = await yahooStatusPromise;
        _renderAll();
        _checkAutoRefresh();
      }
    } catch (err) {
      if (tapeEl) {
        tapeEl.innerHTML =
          '<span style="color:var(--bear,#b91c1c);padding:0 8px;font-size:11px;">Market data unavailable</span>';
      }
    }
  }

  async function loadEcon() {
    const panel = document.getElementById('econPanel');
    if (!panel) return;
    try {
      const r = await fetch('/api/macro');
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const data = await r.json();
      panel.innerHTML = buildEconHtml(data);
      panel.dataset.loaded = '1';
    } catch (err) {
      if (panel) {
        panel.innerHTML =
          '<span style="color:var(--bear,#b91c1c);font-size:11px;">Econ data unavailable</span>';
      }
    }
  }

  // ---- main-toolbar icon button (all pages, 2026-09-19) ------------------
  // Same manual Yahoo-quote-refresh trigger as the tape-row button above,
  // but icon-only and mounted into header.topbar .controls -- present on
  // every page (not just /actionable and /portfolio, where the tape lives),
  // since the underlying refresh covers all ~555 Yahoo-tracked symbols, not
  // just the tape's curated 8. User: "Add a button on the main toolbar just
  // with icon."
  function ensureToolbarIcon() {
    if (document.getElementById('mtQuotesIconBtn')) return;
    const controls = document.querySelector('header.topbar .controls');
    if (!controls) return;

    // Wrapped in a column so the last-fetch-time label sits below the icon
    // (2026-09-21, user-directed: "display time below the icon on all
    // screens" -- was briefly tried "next to" it, reverted).
    const wrap = document.createElement('span');
    wrap.style.cssText = 'display:inline-flex;flex-direction:column;align-items:center;line-height:1;';

    const btn = document.createElement('button');
    btn.id = 'mtQuotesIconBtn';
    btn.className = 'btn';
    btn.type = 'button';
    btn.title = 'Fetch latest Yahoo quotes now (auto-runs at 10 AM/3 PM ET, or here if stale >30 min while visible)';
    btn.setAttribute('aria-label', 'Fetch latest Yahoo quotes now');
    btn.style.cssText = 'font-size:14px;line-height:1;padding:2px 8px;';
    // 2026-09-24, user-directed: "when fetching the whole button is
    // rotating instead of just the curved arrow -- fix it" -- the glyph now
    // lives in its own inner span (.mt-quotes-icon) so the spin animation
    // (styles.css) can target just that span, not the button's own
    // border/background box.
    const icon = document.createElement('span');
    icon.className = 'mt-quotes-icon';
    icon.textContent = '⟳';
    btn.appendChild(icon);
    btn.addEventListener('click', () => _runQuoteRefresh(btn, false));
    wrap.appendChild(btn);

    // 2026-09-21, user-directed: last-fetch-time readout on EVERY page now
    // (was Actionable/Portfolio only) -- loadTape() fetches /api/marketbar
    // everywhere for this label, skipping /api/rr-bar and the tape render
    // itself on pages without tapeEl.
    const timeLabel = document.createElement('span');
    timeLabel.id = 'mtQuotesTimeLabel';
    timeLabel.className = 'mt-fetch-time';
    wrap.appendChild(timeLabel);
    _renderAll(); // populate immediately if data's already loaded

    const health = document.getElementById('health');
    if (health) controls.insertBefore(wrap, health);
    else controls.appendChild(wrap);
  }

  // 2026-10-09: lets a screen's own Refresh button reload the bar too.
  window._reloadMarketBar = loadTape;

  // ---- entry ------------------------------------------------------------
  function init() {
    loadTape();
    setInterval(loadTape, REFRESH_MS);
    ensureToolbarIcon();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // Public tooltip API — lets other scripts (actionable.js, macro_areas.js) reuse
  // the same tooltip + candle + volatility 3-zone range bar (TASK_116: macro_areas.js
  // rail rows port volRangeBar from here instead of duplicating it).
  window.mtTip = {
    showObj: function(e, obj) {
      const el = _ensureTip();
      el.innerHTML = _buildTipHtml(obj);
      el.style.display = 'block';
      _posTip(e);
    },
    move: _posTip,
    hide: _hideTip,
    candleSvg: _candleSvg,
    volRangeBar: volRangeBar,
  };
})();
