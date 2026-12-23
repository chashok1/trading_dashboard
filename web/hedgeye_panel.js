/* Hedgeye action panel — renders intraday Hedgeye signals on the Actionable screen.
 * Reads: GET /api/actionable/hedgeye?date=<#datePicker value>
 * Renders into #hedgeyePanel. Re-renders on date change and Refresh.
 */
(function () {
  'use strict';

  var fetchJson = (window.td_common && window.td_common.fetchJson) || async function (url) {
    var r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // Bold "(TICKER)" and "#QuadN" mentions within a paragraph of prose (e.g. Macro Commentary).
  function boldTickers(s) {
    return esc(s)
      .replace(/\(([A-Z][A-Z0-9.\-]{0,9})\)/g, '<strong>($1)</strong>')
      .replace(/#Quad[1-4]/gi, '<strong>$&</strong>');
  }

  function sideColor(side) {
    var v = String(side || '').toLowerCase();
    if (v.indexOf('long') >= 0 || v.indexOf('bull') >= 0 || v.indexOf('buy') >= 0) return '#1d9e75';
    if (v.indexOf('short') >= 0 || v.indexOf('bear') >= 0 || v.indexOf('sell') >= 0) return '#e5484d';
    return '#888780';
  }

  function symLink(sym) {
    var u = '/symbol-hedgeye?sym=' + encodeURIComponent(sym);
    return '<a href="' + u + '" style="color:inherit; text-decoration:none; border-bottom:1px dotted #aaa;">' + esc(sym) + '</a>';
  }

  // Shrunk to the smallest legible size (2026-08-11, user: "use smallest
  // font for TRADE TREND TAIL buttons and reduce the size as much as
  // possible") -- only used for RTA's duration/CORR chips, so the freed
  // horizontal space is what let the RTA column narrow and hand its width
  // over to Call (see GRID_ROW2).
  function chip(text, color) {
    return '<span style="display:inline-block; padding:0 2px; border-radius:2px; font-size:6.5px; ' +
      'font-weight:700; color:#fff; background:' + color + '; margin-left:2px;">' + esc(text) + '</span>';
  }

  // Rich tooltips (reuses actionable.js's #sourcePop / _showDataPop / hideSourcePop,
  // globals since actionable.js loads un-deferred before this deferred script runs).
  // Each hoverable element gets data-hetip="<index>" instead of a plain title=;
  // _tipHtml is rebuilt every render() so indices always match the current DOM.
  var _tipHtml = [];
  function _richTip(html) {
    _tipHtml.push(html);
    return _tipHtml.length - 1;
  }
  function _popBox(titleHtml, body) {
    return '<div class="sp-title">' + titleHtml + '</div>' +
      '<div style="max-width:320px; white-space:pre-wrap;">' + esc(body || '') + '</div>';
  }

  // mm/dd from YYYY-MM-DD
  function fmtMD(iso) {
    if (!iso) return '';
    var p = String(iso).split('-');
    return p.length >= 3 ? p[1] + '/' + p[2] : iso;
  }

  // mm/dd H:MM AM/PM from ISO timestamp (email received time)
  function fmtRecv(ts) {
    if (!ts) return '';
    var dt = new Date(ts);
    var mo = dt.getMonth() + 1;
    var dd = String(dt.getDate()).padStart(2, '0');
    var hh = dt.getHours(), mn = String(dt.getMinutes()).padStart(2, '0');
    var ap = hh >= 12 ? 'PM' : 'AM';
    if (hh > 12) hh -= 12; else if (hh === 0) hh = 12;
    return mo + '/' + dd + ' ' + hh + ':' + mn + ' ' + ap;
  }

  // White card box for each panel section
  function sectionHtml(title, bodyHtml, empty) {
    var inner = bodyHtml ||
      '<span style="color:#bbb; font-size:10px;">' + esc(empty || 'none') + '</span>';
    return '<div style="background:#fff; border:1px solid #e0daf5; border-radius:5px; ' +
      'padding:7px 10px; flex:1; min-width:145px; ' +
      'box-shadow:0 1px 4px rgba(83,74,183,0.07);">' +
      '<div style="font-weight:700; font-size:8.5px; text-transform:uppercase; ' +
      'letter-spacing:0.55px; color:#534ab7; padding-bottom:4px; margin-bottom:5px; ' +
      'border-bottom:1px solid #edeafb;">' + title + '</div>' +
      inner + '</div>';
  }

  function top5Html(rows) {
    if (!rows || !rows.length) return '';
    return rows.map(function (r) {
      var idx = _richTip(_popBox(
        '#' + esc(r.rank) + ' &middot; ' + esc(r.symbol) + ' &middot; ' + esc(r.side || ''),
        r.rationale));
      return '<div data-hetip="' + idx + '" style="font-size:11px; line-height:1.4;">' +
        '<span style="color:#bbb; font-size:9px;">#' + esc(r.rank) + '</span> ' +
        '<strong style="font-size:9px; display:inline-block; width:38px; vertical-align:bottom; white-space:nowrap; overflow:hidden;">' + symLink(r.symbol) + '</strong>' +
        '<span style="color:' + sideColor(r.side) + '; font-size:10px;">' + esc(r.side || '') + '</span>' +
        '</div>';
    }).join('');
  }

  function fmtTime(iso) {
    // "2026-06-29T10:27:02-04:00" → "10:27" (slices the ET time directly from ISO string)
    if (!iso) return '';
    var t = String(iso).split('T')[1];
    return t ? t.slice(0, 5) : '';
  }

  function alertsHtml(rows) {
    if (!rows || !rows.length) return '';
    return rows.map(function (a) {
      var sc = sideColor(a.side);
      // 2026-11-13, user: TRADE / TREND / TAIL sit in three fixed slots at the row's right edge, so they line up down every row (a missing one leaves an empty slot).
      var have = {}; (a.durations || []).forEach(function (d) { have[String(d).toUpperCase()] = 1; });
      var durs = ['TRADE', 'TREND', 'TAIL'].map(function (d) {
        return '<span style="flex:0 0 26px; text-align:left;">' + (have[d] ? chip(d, sc) : '') + '</span>';
      }).join('');
      var corr = a.is_correction ? chip('CORR', '#993c1d') : '';
      var px = (a.price != null) ? ' <span style="color:#888; font-size:10px;">@ ' + esc(a.price) + '</span>' : '';
      var tm = fmtTime(a.ts);
      var tmHtml = tm ? ' <span style="color:#bbb; font-size:9px;">' + esc(tm) + '</span>' : '';
      var idx = _richTip(_popBox(
        esc(a.symbol) + ' &middot; RTA' + (tm ? ' &middot; ' + esc(tm) : ''),
        a.notes));
      return '<div data-hetip="' + idx + '" style="font-size:9px; line-height:1.6; display:flex; align-items:center;">' +
        '<span style="flex:1 1 auto; min-width:0; overflow:hidden; white-space:nowrap; text-overflow:ellipsis;">' +
        '<strong style="color:' + sc + ';">' + esc(a.action || a.side || '') + '</strong> ' +
        '<strong>' + symLink(a.symbol) + '</strong>' + px + tmHtml + corr + '</span>' + durs +
        '</div>';
    }).join('');
  }

  // "BULLISH" -> "Bullish" for display only; sideColor()/comparisons upstream
  // still see the raw uppercase value.
  function titleCase(s) {
    s = String(s || '');
    return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
  }

  function flipsHtml(rows) {
    if (!rows || !rows.length) return '';
    // Widths/gap trimmed 2026-08-11 -- narrower Risk Range track (see
    // GRID_ROW2) was forcing this row's fixed-width symbol+from+arrow+to
    // layout past the card's content box, causing a horizontal scrollbar.
    // User: "reduce the space between the stock and text 'bullish ->
    // neutral' etc, so no horizontal scroll bar appears."
    return rows.map(function (f) {
      return '<div style="display:flex; align-items:center; gap:2px; font-size:9px; line-height:1.4;">' +
        '<strong style="display:inline-block; width:30px; flex:0 0 auto; overflow:hidden;">' + symLink(f.symbol) + '</strong>' +
        '<span style="display:inline-block; width:38px; flex:0 0 auto; text-align:right; font-size:7.5px; font-weight:700; color:' + sideColor(f.from) + ';">' + esc(titleCase(f.from)) + '</span>' +
        '<span style="flex:0 0 auto; color:#ccc;">&rarr;</span>' +
        '<span style="display:inline-block; width:38px; flex:0 0 auto; font-size:7.5px; font-weight:700; color:' + sideColor(f.to) + ';">' + esc(titleCase(f.to)) + '</span>' +
        '</div>';
    }).join('');
  }

  // Portfolio movers -- today's top-3 / bottom-3 symbols by % change in
  // price (data.movers from /api/actionable/hedgeye) -- price move only,
  // not $ gain/loss. A thin rule separates the two groups instead of text
  // labels (2026-08-11, user: "remove texts 'Top' and 'Bottom' put a thin
  // line between top 3 stock and bottom 3 stocks"); row font-size trimmed
  // so all 6 rows fit without the card's scrollbar kicking in.
  // 2026-11-11, user: split into two tiles, 7 each -- `which` is 'gainers' or 'losers'.
  function moversHtml(m, which) {
    var gainers = (m && m.gainers) || [];
    var losers = (m && m.losers) || [];
    if (!gainers.length && !losers.length) return '';
    function row(r) {
      var up = r.pct >= 0;
      var color = up ? '#1d9e75' : '#e5484d';
      var pctStr = (up ? '+' : '') + r.pct.toFixed(2) + '%';
      return '<div style="display:flex; justify-content:space-between; align-items:center; ' +
        'font-size:9px; line-height:1.4;">' +
        '<strong>' + symLink(r.symbol) + '</strong>' +
        '<span style="color:' + color + '; font-weight:700;">' + esc(pctStr) + '</span>' +
        '</div>';
    }
    var none = '<span style="color:#bbb; font-size:9px;">none</span>';
    var list = which === 'losers' ? losers : gainers;
    return list.length ? list.map(row).join('') : none;
  }

  // "Watching" tile (2026-09-02) -- user: "move watchlist from filter bar
  // to the panels above... Display Symbol %chg and something about watch
  // (what i am watching, up arrow or down arrow etc, use icons or css to
  // represent)". Reads GET /api/actionable/watch?status=ACTIVE directly
  // (own fetch in load(), see its own comment) -- that endpoint is
  // "always now", unlike the rest of this panel's date-scoped feeds, so
  // it deliberately ignores the #datePicker value. One icon per row:
  // 🔔 (amber) once triggered: a directional ▲/▼ for a %-move watch
  // (colored by trigger_pct_dir, not by whether it's fired yet); a plain
  // dot for a level watch (LRR/TRR/Trade/Trend/$) or a no-condition
  // reminder, where "up or down" isn't a single fixed direction.
  function watchDirIcon(w) {
    if (w.triggered_at) return '<span title="Triggered" style="color:#d97706; font-weight:700;">&#128276;</span>';
    if (w.trigger_pct_dir === 'UP')   return '<span title="Watching for a rally" style="color:#1d9e75; font-weight:700;">&#9650;</span>';
    if (w.trigger_pct_dir === 'DOWN') return '<span title="Watching for a drop" style="color:#e5484d; font-weight:700;">&#9660;</span>';
    return '<span title="Watching (level/reminder)" style="color:#7c93c9;">&#9679;</span>';
  }
  // Rich hover tooltip for a Watching row -- bulleted breakdown of the
  // note + full trigger config + trigger status, not a flat string (see
  // web/actionable.js's own _watchConfigSummary for the same bullets used
  // on the main grid's 🔔 badge). Native title= only supports plain text,
  // so bullets are "\n• " lines per the project's rich-tooltip convention.
  function watchTip(w) {
    var lines = [];
    if (w.note) lines.push(w.note);
    var since = w.added_at ? new Date(w.added_at).toLocaleDateString() : null;
    if (since) lines.push('Since ' + since);
    var cond = [];
    if (w.trigger_pct != null) cond.push((w.trigger_pct_dir === 'DOWN' ? '↓' : '↑') + w.trigger_pct + '%');
    if (w.trigger_lrr) cond.push('LRR');
    if (w.trigger_trr) cond.push('TRR');
    if (w.trigger_trade) cond.push('Trade line');
    if (w.trigger_trend) cond.push('Trend line');
    if (w.trigger_price != null) cond.push('$' + Number(w.trigger_price).toFixed(2));
    if (w.trigger_call) cond.push('Final Call turns ' + (w.trigger_call === 'SELL' ? 'Sell' : 'Buy'));
    lines.push(cond.length ? 'Watching for: ' + cond.join(', ') : 'Plain reminder (no condition)');
    if (w.baseline_price != null) lines.push('Baseline price: $' + Number(w.baseline_price).toFixed(2));
    if (w.triggered_at) lines.push('Triggered: ' + (w.triggered_reason || '(no reason recorded)'));
    return lines.map(function (l) { return '• ' + l; }).join('\n');
  }
  function watchingHtml(list) {
    if (!list || !list.length) return '';
    function row(w) {
      var pct = w.pct_change;
      var up = pct != null && Number(pct) >= 0;
      var color = pct == null ? '#999' : (up ? '#1d9e75' : '#e5484d');
      var pctStr = pct == null ? '—' : (up ? '+' : '') + Number(pct).toFixed(2) + '%';
      return '<div title="' + esc(watchTip(w)) + '" style="display:flex; justify-content:space-between; align-items:center; gap:4px; ' +
        'font-size:9px; line-height:1.4;">' +
        '<strong>' + symLink(w.tos_symbol) + '</strong>' +
        '<span style="display:flex; align-items:center; gap:3px;">' +
        '<span style="color:' + color + '; font-weight:700;">' + esc(pctStr) + '</span>' +
        watchDirIcon(w) +
        '</span></div>';
    }
    // 2026-11-12, user: back to a single column (scrolls inside the tile) at the original narrow width.
    return list.map(row).join('');
  }

  function earlyLookHtml(el) {
    if (!el || !el.takeaways) return '';
    // 2026-10-19: the email's "suggested follow-up" buttons ("Make the Quad2 thesis more direct", "Clarify the positioning takeaway")
    // get glued onto the end of the stored text -- not part of the note, so drop them.
    el = Object.assign({}, el, { takeaways: String(el.takeaways)
      .replace(/\s*Make the .{0,80}?direct\s*Clarify the positioning takeaway\s*$/i, '')
      .replace(/\s*Clarify the positioning takeaway\s*$/i, '') });
    // Current parser joins takeaway paragraphs with "\n• "; older stored
    // notes instead used a bare bullet/replacement-char between items with no
    // newline. Split on either convention.
    var bullets = el.takeaways.split(/\n+\s*[•�]+\s*|[•�]+/).map(function (s) {
      return s.replace(/\s+/g, ' ').trim();
    }).filter(function (s) { return s.length > 10; });
    // A handful of older notes carry no bullet/replacement-char markers at
    // all — the "Key Takeaways" section arrives as one continuous paragraph.
    // Split that into one bullet per sentence so it still reads as a list.
    if (bullets.length <= 1) {
      var whole = (bullets[0] || el.takeaways).replace(/\s+/g, ' ').trim();
      // 2026-10-19: the old matcher needed whitespace right after EVERY '.', so a sentence containing a decimal ("+11.7%") or
      // "U.S." lost everything before it. Split between sentences instead: after . ! ? when a capital / # / quote follows (not after "U.S.").
      var sentences = whole.split(/(?<!U\.S\.)(?<=[.!?])\s+(?=[A-Z#"“(])/)
        .map(function (s) { return s.trim(); })
        .filter(function (s) { return s.length > 10; });
      bullets = sentences.length ? sentences : [whole];
    }
    // No per-bullet truncation and no cap on bullet count — CARD_BODY scrolls
    // (overflow-y:auto), so showing everything relies on scroll, not cutoff.
    // Numbered "1) 2) 3) ..." instead of bullet points, all flowing in one
    // continuous inline span (2026-07-04) -- rendered via _inlineHdrCard, so
    // this text itself starts right where the card's title span ends (no
    // separate header row/indent needed here).
    return '<span style="font-size:11px; line-height:1.5;">' +
      bullets.map(function (b, i) {
        return '<span style="color:#534ab7; font-weight:700;">' + (i + 1) + ')</span> ' + esc(b);
      }).join(' ') +
      '</span>';
  }

  // "Hedgeye's Top 3 Things" from THE MACRO SHOW — note_text is 1-3 lines,
  // each pre-formatted by parse_macro_show_top3 as "N) LABEL – takeaway".
  function top3Html(t3) {
    if (!t3 || !t3.note_text) return '';
    var lines = t3.note_text.split(/\n+/).map(function (s) { return s.trim(); }).filter(Boolean);
    // All items flowing in one continuous inline span (2026-07-04, same
    // treatment as earlyLookHtml) -- "N)" numbering is already in the
    // source text (parse_macro_show_top3), kept as-is. Rendered via
    // _inlineHdrCard, so this text starts right where the card's title
    // span ends.
    return '<span style="font-size:11px; line-height:1.5;">' +
      lines.map(function (line) {
        var m = line.match(/^(\d\)\s*[^–—-]+?)\s*([–—-])\s*(.+)$/);
        var head = m ? m[1] : '';
        var body = m ? m[3] : line;
        return (head ? '<strong style="color:#534ab7;">' + esc(head) + '</strong> – ' : '') +
          boldTickers(body);
      }).join(' ') +
      '</span>';
  }

  // Click-to-enlarge overlay, shared by any panel image (built lazily, reused
  // across calls). Exposed on window since inline onclick="" runs outside
  // this IIFE's closure.
  function _showImagePopup(url) {
    var modal = document.getElementById('heImgModal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'heImgModal';
      modal.style.cssText = 'display:none; position:fixed; inset:0; z-index:2000; ' +
        'background:rgba(15,15,20,0.82); cursor:zoom-out; align-items:center; justify-content:center;';
      modal.innerHTML = '<img id="heImgModalImg" style="max-width:92vw; max-height:92vh; ' +
        'border-radius:6px; box-shadow:0 8px 40px rgba(0,0,0,0.5);">';
      modal.addEventListener('click', function () { modal.style.display = 'none'; });
      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') modal.style.display = 'none';
      });
      document.body.appendChild(modal);
    }
    document.getElementById('heImgModalImg').src = url;
    modal.style.display = 'flex';
  }
  window._heShowImagePopup = _showImagePopup;

  // 2026-10-20, user-directed: MKT SIT click opens ONE window like the Jobless / Quad popups (.modal-overlay):
  // header line (title + report date + close), the report image, today's readings (what the hover box shows),
  // then a plain-English "How to read this" guide at the end. Strike / PV-band wording is our reading of the
  // Hedgeye report, not a published Hedgeye definition.
  var _msrForPopup = null;
  function _closeMktSitWindow() { var m = document.getElementById('mktSitWindow'); if (m) m.remove(); }
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') _closeMktSitWindow(); });

  // Colour helpers for the MKT SIT window's "Today's readings" only (global %chg palette --pct-up / --pct-down).
  var _MS_GREEN = 'var(--pct-up,#0f9d58)', _MS_RED = 'var(--pct-down,#e5484d)', _MS_AMBER = '#d97706';
  function _msPill(text, color, fs) {
    return '<span style="display:inline-flex; align-items:center; white-space:nowrap; padding:1px 6px; border-radius:3px; line-height:1.3; font-weight:700; font-size:' + (fs || 11) + 'px; ' +
      'color:' + color + '; border:1px solid ' + color + '; background:rgba(127,127,127,0.08);">' + text + '</span>';
  }

  function _mktSitReadingsHtml(msr) {
    if (!msr) return '';
    var row = function (h, valHtml, color, body) {
      return '<div style="margin:0 0 8px; padding:4px 0 4px 10px; border-left:4px solid ' + (color || '#9ca3af') + ';">' +
        '<b style="color:var(--text-1,#111827);">' + h + '</b> ' + (valHtml || '') +
        (body ? '<div style="white-space:pre-wrap; margin-top:2px;">' + esc(body) + '</div>' : '') + '</div>';
    };
    var out = '';
    // Top-box lights (read from the report image server-side, etl/hedgeye/msr_lights.py). Colour follows the cell:
    // left = green, middle = amber, right = red -- the same as the lit colour in the report.
    var L = msr.lights;
    if (L) {
      var LIGHTS = [
        ['SPX Gamma Exposure', L.gamma, { Positive: 'dealers calm the market', Neutral: 'dealers have little effect', Negative: 'dealers make moves bigger' }],
        ['Systematic Flow Risk', L.flow, { Bullish: 'funds have room to buy more', Neutral: 'no big push either way', Bearish: 'the report sees high risk these funds must sell if volatility rises' }],
        ['PV Band Risk/Reward', L.pv, { Long: 'more room up than down', Neutral: 'room is balanced', Short: 'more room down than up' }],
        ['Strategic Allocation', L.alloc, { 'Risk On': 'favors stocks', Neutral: 'no strong stance', 'Risk Off': 'defensive' }]
      ];
      var lightColor = function (v) {
        return /^(Positive|Bullish|Long|Risk On)$/.test(v) ? _MS_GREEN : (v === 'Neutral' ? _MS_AMBER : _MS_RED);
      };
      LIGHTS.forEach(function (x) {
        if (!x[1]) return;
        var c = lightColor(x[1]);
        out += row(x[0] + ':', _msPill(esc(x[1]), c) + ' <span style="color:var(--text-2,#4b5563);">&middot; ' + esc(x[2][x[1]] || '') + '</span>', c);
      });
    }
    if (msr.received_at) out += row('Received:', '<b>' + esc(fmtRecv(msr.received_at)) + '</b>', '#9ca3af');
    if (msr.gamma_throttle != null) {
      var gc = msr.gamma_throttle >= 0 ? _MS_GREEN : _MS_RED;
      out += row('Gamma Throttle:', _msPill(esc(msr.gamma_throttle.toFixed(2)) + (msr.gamma_throttle >= 0 ? ' &middot; calm' : ' &middot; jumpy'), gc),
        gc, _gammaThrottleTip(msr.gamma_throttle));
    }
    if (msr.rvol_10day != null) {
      var rc = msr.vix == null ? '#9ca3af' : (msr.vix - msr.rvol_10day >= 0 ? _MS_GREEN : _MS_RED);
      out += row('Realized Vol:', '<b style="color:' + rc + ';">' + esc(msr.rvol_10day.toFixed(2)) + '</b>', rc, _rvolTip(msr.rvol_10day, msr.vix));
    }
    return out ? '<div class="qm-help"><div class="qm-help-h">Today&rsquo;s readings</div>' + out + '</div>' : '';
  }

  // Help text is deliberately plain (no colours / highlights) -- only "Today's readings" above it is coloured.
  function _mktSitHelpHtml() {
    var p = function (h, t) { return '<div><b style="color:var(--text-1,#111827);">' + h + '</b> ' + t + '</div>'; };
    return '<div class="qm-help"><div class="qm-help-h">How to read this</div>' +
      p('What it is.', 'A daily Hedgeye snapshot of how the market is likely to behave today: calm or jumpy. It is not a buy or sell signal.') +
      p('Snapshot, not live.', 'The lights and the Gamma Throttle, Realized Vol and Flip numbers are fixed when the morning report is made and are not updated during the day. ' +
        'The only live part is SPX itself, compared with the flip line.') +
      p('Gamma Thrtle pill.', 'Its colour follows where SPX is now against the flip line: red = below it, green = above it, amber = within 0.3%. ' +
        '&#9660; = below, &#9650; = above. &ldquo;Below flip&rdquo; or &ldquo;Above flip&rdquo; with &#9888; means the morning throttle (shown after &ldquo;AM&rdquo;) no longer matches the live side (for example, a positive throttle while SPX is below the flip), so do not rely on the number. ' +
        'It clears again by itself if SPX moves back. Without a flip line the colour just follows the sign of the throttle.') +
      p('Panel header.', 'Gamma Throttle above 0 = dealers calm the market; below 0 (red badge) = they make moves bigger. ' +
        'Realized Vol is how much the market actually moved over the last 10 days. A VIX above it means options are expensive, which usually goes with calm. ' +
        'The border is green when Gamma Throttle is 0 or more, red below 0.') +
      p('Calm or jumpy? (Gamma Exposure light, GEX Throttle, GEX Flip).', 'Light: Positive / Neutral / Negative. ' +
        'Calmer = dealers sell into rallies and buy dips. Jumpier = they buy into rallies and sell into drops. ' +
        'GEX Flip is the price where they switch: above it is steadier, below it is jumpier. Neutral usually means price is sitting close to the flip.') +
      p('The flip line.', 'The price where dealer gamma is zero. The email does not include it, so you type it in (use the amber button on the panel). ' +
        'Find it as &ldquo;GEX Flip&rdquo; in the report&rsquo;s key-levels box. It only counts for the day it was entered; an older one is ignored.') +
      p('Funds buying or selling? (Systematic Flow light).', 'Light: Bullish / Neutral / Bearish. Rule-based funds (vol-control, CTA, risk parity) ' +
        'set how much stock they hold from recent volatility: they buy when it falls and sell when it rises, whatever the news or price. ' +
        'Bullish = the report sees room for them to buy more. Neutral = no big push either way. ' +
        'Bearish = the report judges the risk of these funds being forced to sell (cut exposure) to be high if volatility rises or prices fall. ' +
        'The more stock these funds already hold, the more they have to sell when volatility jumps, so the risk is highest when their holdings are high and volatility starts to rise. ' +
        'It is a risk warning, not a forecast that stocks will fall. The report does not say why the risk is high; ' +
        'the app only stores this light, so the detail is in the report’s Systematic Positioning pages. ' +
        'Read it together with the Gamma light and the flip line: a Bearish flow with SPX below the flip is the shakiest combination.') +
      p('Where is the range? (PV Band light and the levels).', 'Light: Long / Neutral / Short. ' +
        'The Upper and Lower PV Band are the expected high and low. Upside and Downside Risk are how far price is from each band, in %. ' +
        'Spread is the total width. Implied Move is what options traders expect today, in %. The light turns room-up versus room-down into Long, Neutral or Short.') +
      p('Big picture (Strategic Allocation light).', 'Light: Risk On / Neutral / Risk Off. Hedgeye&rsquo;s longer-term stance. Risk On has meant calmer, better days for stocks.') +
      p('Option strikes.', 'Resistance (above price) tends to slow rallies. Support (below) tends to cushion drops. ' +
        'Focal is the busiest strike, and price often drifts toward it. These are estimates, not hard walls.') +
      p('Charts.', 'Return Distribution: a tall, narrow hump means calm days. The donut is the suggested Core vs High Beta split. ' +
        'The regime chart shows the S&amp;P 500 with green Risk On, yellow Neutral and red Risk Off dots.') +
      p('Reading them together.', 'These are the report&rsquo;s lights plus live SPX, not a trading signal. ' +
        '&bull; Flow Bearish and SPX below the flip: the shakiest mix, because dealers add to moves and the funds may be forced to sell. ' +
        '&bull; Flow Bearish and SPX above the flip: the risk is there, but dealers are still calming moves. ' +
        '&bull; Gamma Neutral with SPX near the flip: it can tip either way, so watch which side it settles on. ' +
        '&bull; Flow Bullish or Neutral with SPX above the flip: the calmest mix. ' +
        '&bull; Calm days can end quickly when price crosses the flip, so the colour change on the Gamma Thrtle pill matters more than the number.') +
      p('Risk Dial.', 'The Risk Dial&rsquo;s &ldquo;Dealer gamma negative&rdquo; warning also fires when SPX is below the flip line, even if the morning throttle is positive, so the panel and the dial agree.') +
      '</div>';
  }

  function _showMktSitWindow(url) {
    _closeMktSitWindow();
    var msr = _msrForPopup || {};
    var sub = 'Market Situation Report' + (msr.date ? ' &middot; ' + esc(msr.date) : '');
    var m = document.createElement('div');
    m.id = 'mktSitWindow';
    m.className = 'modal-overlay active';
    m.innerHTML = '<div class="modal-content" style="max-width:900px;"><div class="modal-header"><div>' +
      '<h2 style="margin:0;">MKT SIT</h2><p style="margin:0;">' + sub + '</p></div>' +
      '<button class="close-btn" type="button" aria-label="Close">&times;</button></div>' +
      '<div class="modal-body"><img src="' + esc(url) + '" alt="Market Situation Report" ' +
      'style="display:block; width:100%; max-width:780px; height:auto; margin:0 auto 4px; border-radius:4px;">' +
      _mktSitReadingsHtml(msr) + _mktSitHelpHtml() + '</div></div>';
    document.body.appendChild(m);
    m.addEventListener('click', function (ev) { if (ev.target === m || ev.target.closest('.close-btn')) _closeMktSitWindow(); });
  }
  window._heShowMktSitWindow = _showMktSitWindow;

  // 2026-08-10 -- moved out of the purple Hedgeye card grid into its own
  // standalone .cockpit-band section (#heMktSituationPanel, just below Risk
  // Dial in index.html's left column) -- no nested white/shadow box of its
  // own anymore, the parent section already supplies that chrome, so this
  // only fills it. Image now stretches to the section's full content width
  // (width:100%, height:auto) instead of capping at a small fixed pixel
  // height, so it matches Risk Dial's column width above it instead of
  // sitting at some arbitrary smaller size. User: "adjust the width and
  // height of Mkt situation graph so it matches with risk dial width.
  // don't make it odd."
  // 2026-08-14 -- rich hover tooltips (always this codebase's pattern for
  // this kind of "what does this number mean" explainer -- see _richTip/
  // _popBox above -- per user: "always rich tool tips") on Gamma Throttle
  // and Realized Vol, explaining what a +ve/-ve print means practically.
  // Gamma Throttle reads its own sign (dealer positioning is naturally
  // signed). Realized Vol has no natural sign of its own (a vol number is
  // always >=0), so its tooltip instead compares rvol_10day against VIX
  // (added to the API response alongside msr -- see api/routers/hedgeye.py)
  // -- the same Volatility Risk Premium framing as the vrp_gone risk gauge,
  // just using MSR's faster 10-day realized vol instead of the 21-day one.
  // 2026-08-14 follow-up -- "make sure to add your answers into these
  // tooltips about affecting stocks" -- each branch now ends with an
  // explicit stocks-market-behavior line (grinding/pinned tape vs sharper,
  // extended selloffs/rallies), not just the dealer-hedging mechanics.
  // 2026-08-23 -- expanded per user request: explain WHY dealers end up on
  // that side (what the public is doing with options) and walk through the
  // actual hedging mechanics (what a dealer has to buy/sell as price moves),
  // not just the net effect -- so the tooltip teaches the "why", not only
  // the "so what". Kept as plain text + '\n' (this file's own rich-tooltip
  // convention -- _popBox renders the body through esc() with
  // white-space:pre-wrap, so real HTML tags here would just show up
  // literally; '- ' prefixed lines read as a bulleted list once wrapped).
  function _gammaThrottleTip(v) {
    return v >= 0
      ? 'Positive (' + v.toFixed(2) + '): the public is selling options for income ' +
        '(covered calls, cash-secured puts, overwriting programs) → dealers end up net ' +
        'long options.\n\n' +
        'To stay hedged, a dealer who\'s long options has to:\n' +
        '- Sell stock when price rises (their long-call delta grew, so trim it back)\n' +
        '- Buy stock when price falls (their long-put delta grew, so trim it back)\n\n' +
        'Net effect: dealers buy dips and sell rips → pins price, dampens realized vol, ' +
        'mean-reversion more reliable. Stocks: tape tends to grind/range-bound, dips get bought.'
      : 'Negative (' + v.toFixed(2) + '): the public is buying lots of options ' +
        '(protective puts, chasing calls, 0DTE) → dealers end up net short options.\n\n' +
        'To stay hedged, a dealer who\'s short options has to:\n' +
        '- Buy stock when price rises (their short-call exposure gets worse as price climbs)\n' +
        '- Sell stock when price falls (their short-put exposure gets worse as price drops)\n\n' +
        'Net effect: dealers sell weakness and buy strength → amplifies moves, bigger ranges ' +
        'both ways, breakouts more likely to run. Stocks: selloffs and rallies can extend ' +
        'further/faster than usual — size and stops matter more here.';
  }
  function _rvolTip(rvol, vix) {
    if (vix == null) return null;
    var vrp = vix - rvol;
    return vrp >= 0
      ? 'VIX ' + vix.toFixed(1) + ' > Realized Vol ' + rvol.toFixed(2) + ' (VRP +' + vrp.toFixed(1) + '): options priced richer than what’s actually moving → historically favors premium sellers. Stocks: calmer, grinding/range-bound tape while this holds — heavy premium-selling flow keeps dealers net long gamma, reinforcing the calm.'
      : 'Realized Vol ' + rvol.toFixed(2) + ' ≥ VIX ' + vix.toFixed(1) + ' (VRP ' + vrp.toFixed(1) + '): actual movement has caught up to/exceeded what was priced in → the premium-seller edge is gone, IV likely to reprice higher. Stocks: often coincides with sharper selloffs or two-way volatility — dealer hedging can flip with-trend here, amplifying whatever move is already underway.';
  }

  // SPX vs the hand-entered GEX flip line: above = steadier, below = jumpier; amber when within 0.3%; bold when crossed since last close.
  // 2026-11-11, user: the SPX number + side take the state colour (same as the Gamma Throttle pill); the Flip number is a fixed blue so the two read apart.
  function _flipBadge(msr) {
    var f = msr.flip, lbl = '<span style="text-transform:none;">SPX Flip ' + esc(msr.spx_flip_line.toFixed(0)) + '</span>';
    if (!f) return lbl;
    var above = f.side === 'above';
    var c = f.crossed ? (above ? _MS_GREEN : _MS_RED) : (f.near ? _MS_AMBER : (above ? _MS_GREEN : _MS_RED));
    var txt = (f.crossed ? '&#9888; CROSSED &middot; ' : '') +
      'SPX ' + esc(f.spx.toFixed(0)) + (above ? ' &gt; ' : ' &lt; ') + 'Flip <span style="color:#3b82f6;">' + esc(f.flip.toFixed(0)) + '</span>' +
      ' (' + esc(Math.abs(f.diff).toFixed(0)) + ' pts ' + f.side + ')' + (f.near && !f.crossed ? ' near flip' : '');
    var tip = [
      '&bull; Flip line ' + f.flip.toFixed(0) + ' is the price where dealer hedging switches sides.',
      '&bull; Above it dealers calm the market (steadier). Below it they make moves bigger (jumpier).',
      '&bull; SPX ' + f.spx.toFixed(0) + ' is ' + Math.abs(f.diff).toFixed(0) + ' points (' + Math.abs(f.pct).toFixed(2) + '%) ' + f.side + ' it.',
      f.crossed ? '&bull; SPX crossed the flip since the last close: today’s behaviour may differ from yesterday’s.' : '',
      f.near ? '&bull; Within 0.3% of the line: a cross is easy from here.' : ''
    ].filter(Boolean).join('\n');
    var idx = _richTip(_popBox('SPX vs Flip line', tip));
    return '<span data-hetip="' + idx + '">' + _msPill(txt, c, 10) + '</span>';
  }

  // 2026-10-22, user-directed: the Gamma Throttle is a snapshot from the morning report and nobody updates it, but the flip line is where
  // dealer gamma is zero, so SPX's CURRENT side of it says what gamma is now. The colour follows that side (below = red, above = green,
  // within the "near" band = amber); when its sign disagrees with the live side the pill reads Below/Above flip with the AM number. Every
  // refresh re-checks, so a dip below the flip and back above clears the wording and the red again. Without a flip line it is as before.
  function _gammaThrottlePill(msr) {
    var val = msr.gamma_throttle, f = msr.flip;
    var sign = val >= 0 ? 'var(--pct-up,#0f9d58)' : 'var(--pct-down,#e5484d)';
    var color = sign, conflict = false, arrow = '', note = '';
    if (f) {
      var below = f.side === 'below';
      color = f.near ? '#f59e0b' : (below ? 'var(--pct-down,#e5484d)' : 'var(--pct-up,#0f9d58)');
      conflict = (val >= 0 && below) || (val < 0 && !below);
      arrow = below ? ' &#9660;' : ' &#9650;';
      var NL2 = String.fromCharCode(10, 10), NL1 = String.fromCharCode(10);
      note = NL2 + 'Live check: SPX ' + f.spx.toFixed(0) + ' is ' + Math.abs(f.diff).toFixed(0) + ' pts ' + f.side + ' the flip line ' + f.flip.toFixed(0) +
        (below ? ' -- dealers are in negative gamma now.' : ' -- dealers are in positive gamma now.') +
        (f.crossed ? NL1 + 'SPX crossed the flip since the last close.' : '') +
        (conflict ? NL1 + 'The ' + val.toFixed(2) + ' throttle is the morning report snapshot (taken before this move), so the pill says where SPX is now.' : '');
    }
    var warn = (conflict || val < 0) ? '&#9888; ' : '';
    var inner = '<span style="text-transform:none; letter-spacing:0;">' + _msPill(warn + (conflict ? (below ? 'Below flip' : 'Above flip') + arrow + ' &middot; AM ' + esc(val.toFixed(2))
      : 'Gamma Thrtle ' + esc(val.toFixed(2)) + arrow), color, 10) + '</span>';
    var idx = _richTip(_popBox('Gamma Thrtle', _gammaThrottleTip(val) + note));
    return '<span data-hetip="' + idx + '">' + inner + '</span>';
  }

  function msrCardHtml(msr, loadedAt) {
    _msrForPopup = msr;
    var msrMetricsHtml = '', flipHtml = '';
    if (msr) {
      var metricParts = [];
      // 2026-08-23 -- highlightNeg (opt-in, per-call -- not a global rule
      // for every metric run through _metricLabel) wraps the label+value in
      // a red badge when val<0, per user: "highlight Gamma Throttle somehow
      // if it is negative (more visible)". Only passed true for Gamma
      // Throttle -- Realized Vol is never negative (it's a volatility
      // number), so it stays plain either way, but this keeps the badge
      // opt-in rather than an accidental side effect of a shared helper.
      var _metricLabel = function (label, val, tipBody, highlightNeg) {
        // 2026-10-19, user-directed: MKT SIT uses the global %chg pill palette (--pct-up / --pct-down, as the US Dollar pill).
        // 2026-10-21: every reading on both header lines is the same 10px pill; a negative Gamma Throttle gets a leading warning mark.
        var color = val >= 0 ? 'var(--pct-up,#0f9d58)' : 'var(--pct-down,#e5484d)';
        var inner = '<span style="text-transform:none; letter-spacing:0;">' + _msPill((highlightNeg && val < 0 ? '&#9888; ' : '') + label + ' ' + esc(val.toFixed(2)), color, 10) + '</span>';
        if (!tipBody) return inner;
        var idx = _richTip(_popBox(esc(label), tipBody));
        return '<span data-hetip="' + idx + '">' + inner + '</span>';
      };
      if (msr.gamma_throttle != null)
        metricParts.push(_gammaThrottlePill(msr));
      if (msr.rvol_10day != null)
        metricParts.push(_metricLabel('Relzd Vol', msr.rvol_10day, _rvolTip(msr.rvol_10day, msr.vix)));
      if (msr.spx_flip_line != null) flipHtml = _flipBadge(msr);
      // 2026-10-22, user-directed: the email never carries the SPX flip line, so when it is missing say so loudly -- an amber
      // button in the badge's place that opens the entry form with that field ready to type in.
      else flipHtml = '<a href="#" id="msrFlipEnter" title="The SPX flip line is not in the email -- click and type it in (find it in the Hedgeye GEX note)" ' +
        'style="text-decoration:none; text-transform:none; letter-spacing:0; font-weight:700; font-size:10px; color:#92400e; background:#fef3c7; ' +
        'border:1px solid #f59e0b; border-radius:9px; padding:0 8px;">&#9888; Enter SPX flip value &#9998;</a>';
      msrMetricsHtml = metricParts.join('');
    }
    var img = (msr && msr.image_url)
      ? (function () {
          var titleHtml = 'Market Situation Report' + (msr.date ? ' &middot; ' + esc(msr.date) : '');
          var bodyParts = [];
          if (msr.received_at) bodyParts.push('Received: ' + fmtRecv(msr.received_at));
          if (msr.gamma_throttle != null) bodyParts.push('Gamma Throttle: ' + msr.gamma_throttle.toFixed(2));
          if (msr.rvol_10day != null) bodyParts.push('Realized Vol: ' + msr.rvol_10day.toFixed(2));
          var idx = _richTip(_popBox(titleHtml, bodyParts.join('\n')));
          // 2026-10-17 -- Quad-card style box (1px border, thicker left edge, 4px radius) around the
          // image, green when Gamma Throttle >= 0 else red. box-sizing:border-box keeps the
          // panel's outer width/height unchanged (the border eats into the image, not the layout).
          var gtc = msr.gamma_throttle == null ? null : (msr.gamma_throttle >= 0 ? 'var(--pct-up,#0f9d58)' : 'var(--pct-down,#e5484d)');
          var gtBox = gtc ? 'border:1px solid ' + gtc + '; border-left:4px solid ' + gtc + '; border-radius:4px;' : 'border-radius:4px;';
          // width:100% (not max-width/auto) -- deliberately stretches to
          // fill the section's full content width, matching its
          // .cockpit-band siblings (Risk Dial etc.) in the same column.
          // height:auto preserves the image's own aspect ratio, so it just
          // scales proportionally rather than being cropped or distorted.
          // 2026-10-17 -- the report image has its own baked-in outer box; the img is
          // enlarged by 4px per side inside an overflow:hidden wrapper so that inner box is
          // cropped away and only the colored gamma border shows (wrapper size unchanged).
          return '<div style="overflow:hidden; box-sizing:border-box; ' + gtBox + '">' +
            '<img src="' + esc(msr.image_url) + '" ' +
            'style="width:calc(100% + 8px); max-width:none; margin:-4px; height:auto; display:block; cursor:zoom-in;" ' +
            'data-hetip="' + idx + '" ' +
            'onclick="window._heShowMktSitWindow(\'' + esc(msr.image_url) + '\')" ' +
            'onerror="this.parentNode.style.display=\'none\'"></div>';
        })()
      : '<span style="color:#bbb; font-size:10px;">none</span>';
    var msrLabel = (msr && msr.received_at) ? fmtRecv(msr.received_at)
                 : (msr && msr.date)        ? fmtMD(msr.date) : '';
    var msrTileTs = msrLabel
      ? ' <span style="font-size:8px; color:#bbb; font-weight:400;">· ' + esc(msrLabel) + '</span>'
      : '';
    // 2026-08-14 -- renamed "Mkt Situation" -> "MKT SIT" and the redundant
    // second date dropped -- this line was showing BOTH the report's own
    // date (msrTileTs, from msr.received_at/date) AND loadedAt (when the
    // panel last fetched/rendered, a different, less useful timestamp) side
    // by side. Kept msrTileTs (the report's actual date) since it's the one
    // that answers "how current is this report", not "when did my browser
    // last poll". User: "rename Mkt situation to MKT SIT. Why do i see two
    // dates next to that text. i only need one."
    // 2026-08-14 follow-up -- a second Yahoo Finance/CNBC link pair was
    // briefly added here too, reverted same day -- user: "links should be
    // on 'Market News' panel" (see web/dashboard_news_list.js instead).
    // This panel's own link (linked(), ext_links['mkt_situation']) is back
    // to its original Hedgeye Market Situation Report URL, unchanged.
    // 2026-12-23, user: line 1: MKT SIT, SPX-vs-flip badge, enter; line 2: date left, Gamma and Vol right. Same 10px type on both.
    var rowCss = 'display:flex; align-items:center; justify-content:space-between; gap:8px; font-size:10px; ';
    var panelTitle = '<div style="' + rowCss + 'font-weight:700; text-transform:uppercase; letter-spacing:0.6px; color:#534ab7;">' +
      '<span>' + linked('MKT SIT', 'mkt_situation') + '</span>' + flipHtml +
      '<a href="#" id="msrManualLink" title="The email has no Gamma Throttle / 10-day vol / SPX flip line -- type them in" ' +
      'style="text-decoration:none; text-transform:none; letter-spacing:0; font-weight:400;">&#9998; enter</a>' +
      '</div>' +
      '<div style="' + rowCss + 'color:#888; margin:7px 0 6px; flex-wrap:wrap; gap:4px;">' +
      '<span style="white-space:nowrap; font-size:8px; line-height:9px; color:#000; display:inline-flex; flex-direction:column; margin:-3px 0;">' +
        // 2026-11-13, user: date and time on two lines ("11/13" over "6:30 AM") in the space on the left; 9px lines, so the row is no taller than before.
        (function () { var m = /^(\S+)\s+(.+)$/.exec(msrLabel || ''); return m ? '<span>' + esc(m[1]) + '</span><span>' + esc(m[2]) + '</span>' : '<span>' + esc(msrLabel || '') + '</span>'; })() + '</span>' +
      // 2026-11-11, user: "vol funds selling" sits next to the SPX-vs-Flip pill; filled by web/spx_rv.js (window.spxRvSellPillHtml).
      '<span style="display:inline-flex; flex-wrap:wrap; align-items:center; justify-content:flex-end; gap:3px 6px; margin:2px 0 2px auto;"><span id="msrVolFundsSlot" style="display:inline-flex;">' +
      (window.spxRvSellPillHtml ? window.spxRvSellPillHtml() : '') + '</span>' + msrMetricsHtml + '</span></div>';
    var mDate = (msr && msr.date) || currentDate() || '';
    var mForm = '<form id="msrManualForm" data-date="' + esc(mDate) + '" style="display:none; margin:0 0 6px; font-size:11px; ' +
      'text-transform:none; font-weight:400; color:var(--text-1,#111827);">' +
      'Gamma Throttle <input name="gamma_throttle" type="number" step="any" style="width:70px;" value="' +
      (msr && msr.gamma_throttle != null ? esc(msr.gamma_throttle) : '') + '"> ' +
      '10-day vol <input name="rvol_10day" type="number" step="any" style="width:70px;" value="' +
      (msr && msr.rvol_10day != null ? esc(msr.rvol_10day) : '') + '"> ' +
      'SPX flip line <input name="spx_flip_line" type="number" step="any" style="width:80px;" value="' +
      (msr && msr.spx_flip_line != null ? esc(msr.spx_flip_line) : '') + '"> ' +
      '<button type="submit">Save</button> <button type="button" id="msrManualCancel">Cancel</button> <span id="msrManualMsg" style="color:#888;"></span></form>';
    return panelTitle + mForm + img;
  }

  // Delegated so the handlers survive the card being re-rendered by load().
  document.addEventListener('click', function (e) {
    if (!e.target) return;
    if (e.target.id === 'msrManualCancel') {
      var cf = document.getElementById('msrManualForm');
      if (cf) { cf.reset(); cf.style.display = 'none'; document.getElementById('msrManualMsg').textContent = ''; }
      return;
    }
    var lk = e.target.closest ? e.target.closest('#msrManualLink, #msrFlipEnter') : null;
    if (!lk) return;
    e.preventDefault();
    var f = document.getElementById('msrManualForm');
    if (!f) return;
    // The flip button always opens the form (never closes it) and puts the cursor in the flip field.
    var open = lk.id === 'msrFlipEnter' ? true : f.style.display === 'none';
    f.style.display = open ? 'block' : 'none';
    if (open && lk.id === 'msrFlipEnter' && f.elements.spx_flip_line) f.elements.spx_flip_line.focus();
  });
  document.addEventListener('submit', async function (e) {
    var f = e.target;
    if (!f || f.id !== 'msrManualForm') return;
    e.preventDefault();
    var msg = document.getElementById('msrManualMsg');
    msg.textContent = 'saving...';
    try {
      var r = await fetch('/api/msr/manual', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date: f.dataset.date,
          gamma_throttle: f.elements.gamma_throttle.value,
          rvol_10day: f.elements.rvol_10day.value,
          spx_flip_line: f.elements.spx_flip_line.value
        })
      });
      var j = await r.json().catch(function () { return {}; });
      if (!r.ok) throw new Error(j.detail || ('HTTP ' + r.status));
      msg.textContent = j.risk_dial === 'ok' ? 'saved' : 'saved (Risk Dial refresh ' + j.risk_dial + ')';
      load();
    } catch (err) {
      msg.textContent = 'failed: ' + err.message;
    }
  });

  function etfChangesHtml(etf) {
    if (!etf || !etf.changes || !etf.changes.length) return '';
    var adds = etf.changes.filter(function (c) { return c.action === 'add'; });
    var removes = etf.changes.filter(function (c) { return c.action === 'remove'; });
    var line = function (label, arr, color) {
      if (!arr.length) return '';
      return '<div style="font-size:10px; line-height:1.7;">' +
        '<span style="font-weight:700; color:' + color + '; font-size:9px;">' + label + '</span> ' +
        arr.map(function (c) {
          var sc = c.side === 'long' ? '#1d9e75' : '#e5484d';
          var titleHtml = etf.date
            ? esc(etf.date) + ' &middot; etf_changes &middot; ' + esc(c.sym)
            : esc(c.sym);
          var t = c.desc ? ' data-hetip="' + _richTip(_popBox(titleHtml, c.desc)) + '"' : '';
          return '<span' + t + ' style="color:' + sc + ';">' + symLink(c.sym) + '</span>';
        }).join(' ') + '</div>';
    };
    return line('ADD', adds, '#1d9e75') + line('REM', removes, '#c0392b');
  }

  function iiChangesHtml(ii) {
    if (!ii || !ii.changes || !ii.changes.length) return '';
    var adds = ii.changes.filter(function (c) { return c.action === 'add'; });
    var removes = ii.changes.filter(function (c) { return c.action === 'remove'; });
    var line = function (label, arr, color) {
      if (!arr.length) return '';
      return '<div style="font-size:10px; line-height:1.7;">' +
        '<span style="font-weight:700; color:' + color + '; font-size:9px;">' + label + '</span> ' +
        arr.map(function (c) {
          var sc = c.side === 'long' ? '#1d9e75' : '#e5484d';
          return '<span style="color:' + sc + ';">' + symLink(c.sym) + '</span>';
        }).join(' ') + '</div>';
    };
    return line('ADD', adds, '#1d9e75') + line('REM', removes, '#c0392b');
  }

  // 2026-08-10 -- width:100%/height:auto (was max-height:96px/width:auto)
  // so the image fills the right-rail column's full width, same fix
  // msrCardHtml() got for Mkt Situation's column -- height follows
  // proportionally at the image's own aspect ratio, no separate height
  // logic needed. User: "adjust the graph size to width of the whole
  // column and thus height of the graph (with current ratio)." Sole
  // caller is #heInflPanel (see render()); the old Actionable INFL slot
  // was replaced by Risk Range.
  function inflationNowcastHtml(infl) {
    if (!infl || !infl.image_url) return '';
    return '<img src="' + esc(infl.image_url) + '" ' +
      'style="width:100%; height:auto; border-radius:3px; display:block; cursor:zoom-in;" ' +
      'onclick="window._heShowImagePopup(\'' + esc(infl.image_url) + '\')" ' +
      'onerror="this.style.display=\'none\'">';
  }

  function sssChangesHtml(sss) {
    if (!sss || !sss.changes || !sss.changes.length) return '';
    var adds = sss.changes.filter(function (c) { return c.action === 'add'; });
    var removes = sss.changes.filter(function (c) { return c.action === 'remove'; });
    var line = function (label, arr, color) {
      if (!arr.length) return '';
      return '<div style="font-size:10px; line-height:1.7;">' +
        '<span style="font-weight:700; color:' + color + '; font-size:9px;">' + label + '</span> ' +
        arr.map(function (c) { return symLink(c.sym); }).join(' ') + '</div>';
    };
    return line('ADD', adds, '#1d9e75') + line('REM', removes, '#c0392b');
  }

  function positionsHtml(pos) {
    if (!pos || (!pos.longs.length && !pos.shorts.length)) return '';
    var symHtml = function (p, color) {
      var s = symLink(p.sym);
      var body = p.commentary || p.modifier || '';
      var titleHtml = pos.date
        ? esc(pos.date) + ' &middot; the_call_commentary &middot; ' + esc(p.sym)
        : esc(p.sym);
      var t = body ? ' data-hetip="' + _richTip(_popBox(titleHtml, body)) + '"' : '';
      return p.best
        ? '<strong' + t + ' style="color:' + color + ';">' + s + '*</strong>'
        : '<span' + t + ' style="color:' + color + ';">' + s + '</span>';
    };
    var line = function (label, arr, color) {
      if (!arr.length) return '';
      return '<div style="font-size:10px; line-height:1.7;">' +
        '<span style="font-weight:700; color:' + color + '; font-size:9px;">' +
        label + '(' + (arr.length < 10 ? '0' : '') + arr.length + ')</span> ' +
        arr.map(function (p) { return symHtml(p, color); }).join(' ') + '</div>';
    };
    var n = (pos.neutral || []);
    var neutralLine = n.length
      ? '<div style="font-size:10px; line-height:1.5; color:#999; margin-top:1px;">N ' +
        n.map(function (p) { return symHtml(p, '#999'); }).join(' ') + '</div>'
      : '';
    return line('L', pos.longs, '#1d9e75') +
           line('S', pos.shorts, '#e5484d') +
           neutralLine;
  }

  function stanceHtml(stance, stanceDate) {
    stance = stance || {};
    var bull = (stance.bullish || []);
    var bear = (stance.bearish || []);
    if (!bull.length && !bear.length) return '';
    var line = function (label, arr, color) {
      if (!arr.length) return '';
      var shown = arr.slice(0, 12);
      return '<div style="font-size:10px; line-height:1.7;">' +
        '<span style="font-weight:700; color:' + color + '; font-size:9px;">' +
        label + '(' + (arr.length < 10 ? '0' : '') + arr.length + ')</span> ' +
        shown.map(function (p) {
          var titleHtml = stanceDate
            ? esc(stanceDate) + ' &middot; macro_show &middot; ' + esc(p.sym || '')
            : esc(p.sym || '');
          var t = p.label ? ' data-hetip="' + _richTip(_popBox(titleHtml, p.label)) + '"' : '';
          return '<span' + t + '>' + esc(p.sym || '') + '</span>';
        }).join(' ') + (arr.length > 12 ? ' …' : '') + '</div>';
    };
    return line('L', bull, '#1d9e75') + line('S', bear, '#e5484d');
  }

  function render(data, loadedAt) {
    // 2026-08-10 -- four independent targets from one shared fetch:
    // #hedgeyePanel (Actionable, unchanged element), #heMktSituationPanel
    // (Dashboard left column, below Risk Dial), #heInflPanel (Dashboard
    // right rail, above the Indicator grid), #hedgeyeDashPanel (Dashboard
    // center column -- Early Look/Macro Commentary/Top 3 Things only, Mkt
    // Situation and INFL split out of it). Any subset may be present in the
    // DOM depending on which page loaded this script. User: "move the mkt
    // situation panel to just below risk dial panel and INFL to 3rd column
    // above Indicator grid."
    var actEl = document.getElementById('hedgeyePanel');
    // 2026-10-20, user-directed: the Actionable screen's Hedgeye tiles (Top-5 / Macro Show / RTA / ETF / II / SSS / Call / Risk Range /
    // Movers / Watching) also render on the Dashboard, just below the Early Look panel (#hedgeyeActDashPanel in index.html).
    var actDashEl = document.getElementById('hedgeyeActDashPanel');
    var actDashBodyEl = document.getElementById('hedgeyeActDashPanelBody');
    var dashEl = document.getElementById('hedgeyeDashPanel');
    // 2026-08-10 -- innerHTML now targets this inner wrapper, not dashEl
    // itself -- dashEl's own display:block/none (data-presence) and the
    // Hedgeye collapse toggle's display on this inner div (user-collapse)
    // would otherwise fight over the same style.display. See
    // web/hedgeye_collapse.js.
    var dashBodyEl = document.getElementById('hedgeyeDashPanelBody');
    var mktPanelEl = document.getElementById('heMktSituationPanel');
    var mktBodyEl = document.getElementById('heMktSituationBody');
    var inflPanelEl = document.getElementById('heInflPanel');
    var inflBodyEl = document.getElementById('heInflBody');
    if (!actEl && !actDashEl && !dashEl && !mktPanelEl && !inflPanelEl) return;
    _tipHtml = [];  // reset so data-hetip indices match this render's DOM

    var hasMktAny = !!data.msr;
    var hasInflAny = !!(data.inflation_nowcast && data.inflation_nowcast.image_url);
    var hasDashAny = !!(
      (data.early_look && data.early_look.takeaways) ||
      (data.call_macro && data.call_macro.note_text) ||
      (data.top3_things && data.top3_things.note_text));
    var hasActAny = !!((data.top5 && data.top5.length) ||
      (data.alerts && data.alerts.length) ||
      (data.trend_flips && data.trend_flips.length) ||
      (data.stance && ((data.stance.bullish || []).length || (data.stance.bearish || []).length)) ||
      (data.positions && (data.positions.longs.length || data.positions.shorts.length)) ||
      (data.etf_changes && data.etf_changes.changes && data.etf_changes.changes.length) ||
      (data.ii_changes && data.ii_changes.changes && data.ii_changes.changes.length) ||
      (data.sss_changes && data.sss_changes.changes && data.sss_changes.changes.length) ||
      (data.movers && ((data.movers.gainers || []).length || (data.movers.losers || []).length)) ||
      (data.watching && data.watching.length));

    if (dashEl && !hasDashAny) dashEl.style.display = 'none';
    if (actEl && !hasActAny) actEl.style.display = 'none';
    if (actDashEl && !hasActAny) actDashEl.style.display = 'none';
    if (mktPanelEl && !hasMktAny) mktPanelEl.style.display = 'none';
    if (inflPanelEl && !hasInflAny) inflPanelEl.style.display = 'none';
    if (!hasDashAny && !hasActAny && !hasMktAny && !hasInflAny) return;

    var collapsed = localStorage.getItem('hePanel_collapsed') === '1';
    var etfTitle = 'ETF CHG';
    var iiTitle = 'II CHG';
    var sssTitle = 'SSS CHG';

    // Show email received time (mm/dd H:MM AM/PM) when available, else date only (mm/dd).
    var td = function (receivedAt, dateIso) {
      var label = receivedAt ? fmtRecv(receivedAt) : (dateIso ? fmtMD(dateIso) : '');
      return label ? ' <span style="font-size:7px; color:#000; font-weight:400;">' + esc(label) + '</span>' : '';
    };

    // Card chrome shared by every row via _card(). Sizing (width) now comes
    // entirely from each row's CSS-grid grid-template-columns — cards never
    // set their own width/flex-basis, so a narrower window or an added card
    // just changes the grid track math, nothing hand-tuned per card.
    var CARD_BASE = 'background:#fff; border:1px solid #e0daf5; border-radius:5px; ' +
      'padding:7px 10px; min-width:0; box-shadow:0 1px 4px rgba(83,74,183,0.07); ' +
      'display:flex; flex-direction:column;';
    var CARD_HDR = 'font-weight:700; font-size:8.5px; text-transform:uppercase; ' +
      'letter-spacing:0.55px; color:#534ab7; padding-bottom:4px; margin-bottom:4px; ' +
      'border-bottom:1px solid #edeafb; flex-shrink:0;';
    var CARD_BODY = 'overflow-y:auto; flex:1; min-height:0;';

    // Cards size to content, capped at maxH (default 125, rowMacroTop3 uses
    // 105) with internal scroll past that — never a fixed row height, so a
    // row with only short content doesn't force every sibling to stretch to
    // an arbitrary pixel number.
    // Outside market hours the Gainers / Losers tiles rank by the extended-hours move: title gets (pre) / (post).
    var _mvSfx = function (m) { return m && m.session ? (m.session === 'PRE' ? ' (pre)' : ' (post)') : ''; };
    var _card = function (title, body, dateHtml, opts) {
      opts = opts || {};
      var maxH = opts.maxH || 126;
      var extra = opts.extra || '';
      return '<div style="' + CARD_BASE + 'max-height:' + maxH + 'px;' + extra + '">' +
        '<div style="' + CARD_HDR + (opts.hdrExtra || '') + '">' + title + (dateHtml || '') + '</div>' +
        '<div style="' + CARD_BODY + (opts.bodyExtra || '') + '">' +
        (body || '<span style="color:#bbb; font-size:10px;">none</span>') +
        '</div></div>';
    };
    // 2026-11-11, user: no scrollbars in Gainers / Losers -- 7 rows always fit, so let the card grow and never scroll.
    var NO_SCROLL = { maxH: 400, bodyExtra: 'overflow:visible; padding:0 6px;', hdrExtra: 'white-space:nowrap; letter-spacing:0.2px;' };

    // Variant of _card (2026-07-04, Early Look / Top 3 Things): no separate
    // header bar -- title, date, and body all share one flowing block
    // instead of the header's row going mostly empty above a body that
    // starts fresh below it. Date sits right after the title (its original
    // position in the old header bar), then a fixed gap, then the body text
    // begins on the same line, reclaiming the space that would otherwise
    // sit empty next to a short title+date.
    var _inlineHdrCard = function (title, body, dateHtml, opts) {
      opts = opts || {};
      var maxH = opts.maxH || 125;
      var extra = opts.extra || '';
      var titleStyle = 'font-weight:700; font-size:8.5px; text-transform:uppercase; ' +
        'letter-spacing:0.55px; color:#534ab7;';
      // Same CARD_BASE as every other card, but padding trimmed to match --
      // no separate header row/divider here means less vertical space is
      // needed before content starts than the other cards use. Top padding
      // cut further than bottom/sides since there's no header row above the
      // text to justify the same top gap the other cards have.
      return '<div style="' + CARD_BASE + 'max-height:' + maxH + 'px; padding:2px 8px 5px 8px;' + extra + '">' +
        '<div style="' + CARD_BODY + (opts.clamp ? 'display:-webkit-box; -webkit-line-clamp:' + opts.clamp + '; -webkit-box-orient:vertical; overflow:hidden;' : '') + '"' + (opts.tip ? ' title="' + esc(opts.tip) + '"' : '') + '>' +
        '<span style="' + titleStyle + '">' + title + '</span>' +
        (dateHtml || '') +
        '<span style="display:inline-block; width:6px;"></span>' +
        (body || '<span style="color:#bbb; font-size:10px;">none</span>') +
        '</div></div>';
    };

    var _inflValueHtml = '';
    var _inflMonth = '';
    if (data.inflation_nowcast) {
      var _infl = data.inflation_nowcast;
      if (_infl.date) {
        var _monAbbr = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        var _inflD = new Date(_infl.date + 'T00:00:00');
        if (!isNaN(_inflD.getTime())) _inflMonth = _monAbbr[_inflD.getMonth()];
      }
      if (_infl.value != null) {
        var _valParts = esc(_infl.value.toFixed(2)) + '%' +
          '<span style="font-size:8px; font-weight:400;"> y/y</span>';
        if (_infl.seq_bp != null) {
          _valParts += ' <span style="font-size:8px; font-weight:400;">' +
            esc(_infl.seq_bp.toFixed(1)) + ' bp</span>';
        }
        _inflValueHtml = ' <strong style="color:#534ab7;">' + _valParts + '</strong>';
      }
    }
    var _inflDateHtml = data.inflation_nowcast
      ? td(data.inflation_nowcast.received_at, data.inflation_nowcast.date) : '';
    var _inflRight = (_inflMonth ? '<span style="text-transform:none; color:#888;">' + esc(_inflMonth) + '</span>' : '') +
      _inflValueHtml;
    var _inflTitle = '<span style="display:flex; justify-content:space-between; align-items:baseline; width:100%;">' +
      '<span>' + linked('INFL', 'inflation_nowcast') + _inflDateHtml + '</span>' +
      '<span>' + _inflRight + '</span>' +
      '</span>';

    // ---- Mkt Situation panel (index.html #heMktSituationPanel, left column
    // just below Risk Dial) -- 2026-08-10, per user: "move the mkt situation
    // panel to just below risk dial panel." Plain .cockpit-band section (see
    // index.html) supplies the card chrome; msrCardHtml() just fills it --
    // see its own comment for the width/height fix.
    if (mktPanelEl) {
      if (hasMktAny) {
        if (mktBodyEl) mktBodyEl.innerHTML = msrCardHtml(data.msr, loadedAt);
        mktPanelEl.style.display = 'block';
      } else {
        mktPanelEl.style.display = 'none';
      }
    }

    // ---- INFL panel (index.html #heInflPanel, right rail above the
    // Indicator grid) -- 2026-08-10, per user: "INFL to 3rd column above
    // Indicator grid." Same plain-section treatment as Mkt Situation above.
    if (inflPanelEl) {
      if (hasInflAny) {
        if (inflBodyEl) {
          inflBodyEl.innerHTML =
            '<div style="font-weight:700; font-size:9px; text-transform:uppercase; ' +
            'letter-spacing:0.6px; color:#534ab7; margin-bottom:6px;">' + _inflTitle + '</div>' +
            inflationNowcastHtml(data.inflation_nowcast);
        }
        inflPanelEl.style.display = 'block';
      } else {
        inflPanelEl.style.display = 'none';
      }
    }

    // ---- Dashboard center panel (index.html #hedgeyeDashPanel) -- Early
    // Look / Macro Commentary / Hedgeye's Top 3 Things stacked full-width.
    // Mkt Situation and INFL split out into their own panels above
    // (2026-08-10) -- this container now holds only the three prose/list
    // cards that don't have a more specific home elsewhere on the
    // dashboard. User: "move HE earylook, macro commentory, hedgeye top 3
    // things ... from actionable screen to Dashboard screen."
    if (dashEl) {
      if (hasDashAny) {
        var dashRowEarly =
          _inlineHdrCard(linked('Early Look', 'early_look'),
                data.early_look ? earlyLookHtml(data.early_look) : '',
                td(data.early_look && data.early_look.received_at, data.early_look && data.early_look.date),
                { maxH: 150 });
        var dashRowMacro = '<div style="margin-top:3px;">' +
          _inlineHdrCard(linked('Macro Commentary', 'call_macro'),
                data.call_macro ? '<span style="font-size:11px; line-height:1.5;">' + boldTickers(data.call_macro.note_text) + '</span>' : '',
                td(data.call_macro && data.call_macro.received_at, data.call_macro && data.call_macro.date),
                { maxH: 150 }) +
          '</div>';
        var dashRowTop3 = '<div style="margin-top:3px;">' +
          _inlineHdrCard(linked("Hedgeye's Top 3 Things", 'macro_show'), top3Html(data.top3_things),
                td(data.top3_things && data.top3_things.received_at, data.top3_things && data.top3_things.date),
                { maxH: 150, clamp: 2, tip: data.top3_things && data.top3_things.note_text ? data.top3_things.note_text : '' }) +
          '</div>';

        if (dashBodyEl) dashBodyEl.innerHTML =
          '<div style="padding:2px 4px; background:#f0eefb; border:1px solid #d5d0f0; ' +
          'border-radius:6px;">' + dashRowEarly + dashRowMacro + dashRowTop3 + '</div>';
        dashEl.style.display = 'block';
      } else {
        dashEl.style.display = 'none';
      }
    }

    // ---- Actionable panel (#hedgeyePanel): Top-5 | Macro Show | RTA | ETF
    // | II | SSS | Call | Risk Range | Movers. Risk Range moved into INFL's
    // old last column 2026-08-10 (INFL itself moved to the Dashboard panel
    // above) -- same track width (minmax(150px,210px)) INFL used to occupy,
    // per user: "move the risk range in actionable screen to where INFL
    // panel was there currently." Movers tile added 2026-08-11 (portfolio
    // top-3/bottom-3 by today's % price change); to make room, per user
    // request Top-5 narrowed 20%, RTA 15%, Risk Range 25% from their prior
    // track widths (120/15ch, 220/35ch, 150/210 respectively). Top-5 then
    // widened back 5% (2026-08-11, user: "Increase Top 5 tile width by 5%").
    // Further narrowed 2026-08-11 -- Macro Show 10%, II 10%, Risk Range 5%,
    // Movers (then labeled "% Chg in Price", renamed back to "Movers") 25%.
    // Then again 2026-08-11 -- RTA's TRADE/TREND/TAIL chips shrunk to their
    // smallest legible size (see chip()), so RTA's own track narrowed 20%
    // (187/30ch -> 150/24ch) and that freed width (~37px) was handed to
    // Call's min per user: "Use the space gained to CALL tile." Also: Macro
    // Show -10%, II -5%, Risk Range -5%, Movers -30% from their prior widths.
    // Then again 2026-08-11 -- Macro Show min narrowed a further 20%
    // (162px -> 130px), but that had NO visible effect: Macro Show's max
    // was still '1fr', and a non-flex track's *max* (not its min) is what
    // actually governs its rendered width whenever the row has any slack --
    // here Call is also 1fr, so leftover width just kept splitting 50/50
    // between them regardless of Macro Show's min floor. Fixed 2026-08-11:
    // Macro Show's max is now a real fixed value (previous 130px min * 0.8,
    // the same 20% cut, made to actually stick) instead of '1fr', and the
    // freed 26px went into RTA's *max* (calc(24ch + 20px) -> +46px) since
    // that's the bound that actually sets RTA's rendered width -- bumping
    // RTA's min alone last round was the same no-op mistake in reverse.
    // User: "Reduce the macro show width by 20% and use it for RTA" / "That
    // didn't work." Then 2026-08-11 -- Macro Show grown 200% (104px -> 3x =
    // 312px, fixed track, same reasoning as above: fixed width so the
    // change is real). Call is the row's only remaining flexible (1fr)
    // track, so growing a fixed sibling by 208px already takes exactly
    // that much away from Call's rendered size automatically (Call absorbs
    // whatever's left in the row) -- Call's min floor is lowered by the
    // same 208px (237px -> 29px) purely so it CAN shrink that far without
    // the row overflowing, not because its own max changed. User: "Increase
    // Macro size by 200% and reduce that much for CALL."
    // Then 2026-08-12 -- Risk Range widened 10% (102/143px -> 112/157px,
    // both min and max scaled per the usual convention), taken directly from
    // Macro Show's fixed width (312px -> 298px, same 14px Risk Range's max
    // grew by -- max is what actually governs a non-flex track's rendered
    // width). User: "increase Risk Range tile width by 10%, take it from
    // Macro Show tile."
    // Then 2026-08-19 -- Top-5 widened 10% (101/12.6ch -> 111/13.9ch, both
    // min and max scaled per the usual convention), taken directly from
    // Macro Show's fixed width again (298px -> 288px, same ~10px Top-5's
    // max grew by). User: "increase TOP5 panel width by 10% and take the
    // space from Macroshow."
    // Then 2026-09-02 -- new 10th tile, "Watching" (the old toolbar
    // Watching-panel button's content, moved here -- user: "move
    // watchlist from filter bar to the panels above... make [it] the
    // 1.25 size of Movers tile and display next to it"). Track 10, right
    // after Movers: min/max both Movers' own (74px / calc(9.5ch+20px))
    // scaled by 1.25 -> minmax(93px, calc(11.9ch+25px)). Budget per user:
    // "take the space from MACRO (make it same size as RTA) and the rest
    // from CALL" -- Macro Show's track (was a fixed 288px) now copies
    // RTA's exact minmax(182px, calc(24ch+46px)) verbatim; Call (track 7)
    // is the row's only flexible (1fr) track, so it automatically absorbs
    // whatever's left after that -- same "rest goes to Call" mechanic
    // every prior resize above relied on, not something hand-tuned here.
    if (actEl || actDashEl) {
      if (hasActAny) {
        var GRID_ROW2 = 'display:grid; grid-template-columns: ' +
          'minmax(111px, calc(13.9ch + 20px)) minmax(182px, calc(24ch + 46px)) minmax(182px, calc(24ch + 46px)) ' +
          'minmax(120px, calc(15ch + 20px)) minmax(103px, calc(12.8ch + 20px)) minmax(120px, calc(15ch + 20px)) ' +
          'minmax(29px, 1fr) minmax(103px, 144px) minmax(85px, calc(11ch + 23px)) minmax(85px, calc(11ch + 23px)) minmax(83px, calc(10.6ch + 22px)); ' +
          'gap:3px; align-items:stretch;';
        var _tiles = function (gridCss, cls, top5DateOnly) { return '<div' + (cls ? ' class="' + cls + '"' : '') + ' style="' + gridCss + '">' +
          _card(linked('Top-5', 'top5'),                 top5Html(data.top5),              td(top5DateOnly ? null : data.top5_received_at, data.top5_date), NO_SCROLL) +
          _card(linked('Macro Show', 'macro_show'),      stanceHtml(data.stance, data.stance_date), td(data.stance_received_at, data.stance_date)) +
          _card(linked('RTA', 'alerts'),                 alertsHtml(data.alerts),          td(data.rta_received_at, data.rta_date)) +
          _card(linked(etfTitle, 'etf_pro'),             etfChangesHtml(data.etf_changes), td(data.etf_changes && data.etf_changes.received_at, data.etf_changes && data.etf_changes.date)) +
          _card(linked(iiTitle, 'investing_ideas'),      iiChangesHtml(data.ii_changes),   td(data.ii_changes && data.ii_changes.received_at, data.ii_changes && data.ii_changes.date)) +
          _card(linked(sssTitle, 'sss'),                 sssChangesHtml(data.sss_changes), td(data.sss_changes && data.sss_changes.received_at, data.sss_changes && data.sss_changes.date)) +
          _card(linked('Call', 'call'),                  positionsHtml(data.positions),    td(data.positions && data.positions.received_at, data.positions && data.positions.date)) +
          _card(linked('RR', 'trend_change'),    flipsHtml(data.trend_flips),      td(data.trend_flips_received_at, data.trend_flips_date)) +
          _card('Gainers' + _mvSfx(data.movers),                               moversHtml(data.movers, 'gainers'), td(null, data.movers_date), NO_SCROLL) +
          _card('Losers' + _mvSfx(data.movers),                                moversHtml(data.movers, 'losers'),  td(null, data.movers_date), NO_SCROLL) +
          _card('Watching',                              watchingHtml(data.watching),      '') +
          '</div>'; };
        var row2 = _tiles(GRID_ROW2);

        // 2026-09-15, user: "make tiles panel collapsible, don't take any
        // extra space" -- collapse used to only hide the inner grid
        // (#hePanelBody), leaving its purple padded/bordered wrapper
        // (#hePanelWrap below) and this element's own margin-bottom:6px
        // still reserving a thin strip. Collapsed now hides/zeroes BOTH, so
        // the panel truly takes 0px -- #hePanelToggle lives in the toolbar
        // below (not inside this element), so it stays reachable either way.
        if (actEl) {
        actEl.innerHTML =
          '<div id="hePanelWrap" style="display:' + (collapsed ? 'none' : 'block') + '; ' +
          'padding:2px 4px; background:#f0eefb; border:1px solid #d5d0f0; ' +
          'border-radius:6px;">' + row2 + '</div>';
        actEl.style.display = 'block';
        actEl.style.marginBottom = collapsed ? '0' : '6px';

        // U15: sync the toggle button's chevron to the persisted collapsed
        // state on every render (covers page reload — clicking already syncs
        // this via _hePanelToggle below, but that only runs on click).
        var toggleBtn = document.getElementById('hePanelToggle');
        if (toggleBtn) {
          toggleBtn.classList.toggle('icon-on', !collapsed);
          toggleBtn.classList.toggle('icon-off', collapsed);
        }
        }
        // Dashboard copy: same tiles, but the column is much narrower than the Actionable toolbar row, so the 10 tiles wrap
        // into as many rows as fit (flex-wrap; widths in styles.css .he-act-tiles) instead of one long scrolling row. Its own collapse toggle: hedgeye_collapse.js.
        if (actDashEl) {
          if (actDashBodyEl) actDashBodyEl.innerHTML =
            '<div style="padding:2px 4px; background:#f0eefb; border:1px solid #d5d0f0; border-radius:6px;">' +
            _tiles('display:flex; flex-wrap:wrap; gap:3px; align-items:stretch;', 'he-act-tiles', true) + '</div>';
          actDashEl.style.display = 'block';
        }
      } else {
        if (actEl) actEl.style.display = 'none';
        if (actDashEl) actDashEl.style.display = 'none';
      }
    }

    window._hePanelToggle = function () {
      var wrap = document.getElementById('hePanelWrap');
      var panel = document.getElementById('hedgeyePanel');
      var btn = document.getElementById('hePanelToggle');
      if (!wrap) return;
      var nowHidden = wrap.style.display === 'none';
      wrap.style.display = nowHidden ? 'block' : 'none';
      if (panel) panel.style.marginBottom = nowHidden ? '6px' : '0';
      if (btn) btn.classList.toggle('icon-on', nowHidden);
      if (btn) btn.classList.toggle('icon-off', !nowHidden);
      localStorage.setItem('hePanel_collapsed', nowHidden ? '0' : '1');
    };
  }

  var _links = {};

  function linked(text, key) {
    var l = _links[key];
    if (!l || !l.url) return text;
    return '<a href="' + esc(l.url) + '" target="_blank" rel="noopener" ' +
      'style="color:inherit; text-decoration:none;" title="' + esc(l.label) + '">' +
      text + ' <span style="font-size:7px; opacity:0.55; font-weight:400;">&#8599;</span></a>';
  }

  // 2026-08-14 -- standalone icon-only link (no wrapped text), for a SECOND
  // link next to a panel title that already has its own linked() text --
  // Mkt Situation now has two: the title text links to ext_links['mkt_
  // situation'] (Yahoo Finance), this renders a second ↗ for ext_links[
  // 'mkt_situation_cnbc'] (CNBC) right next to it. User: "add one more link
  // next to it in the header for cnbc.com."
  function linkIcon(key) {
    var l = _links[key];
    if (!l || !l.url) return '';
    return ' <a href="' + esc(l.url) + '" target="_blank" rel="noopener" ' +
      'style="color:inherit; text-decoration:none;" title="' + esc(l.label) + '">' +
      '<span style="font-size:7px; opacity:0.55; font-weight:400;">&#8599;</span></a>';
  }

  function currentDate() {
    var dp = document.getElementById('datePicker');
    return (dp && dp.value) ? dp.value : '';
  }

  function fmtLoadedAt() {
    var now = new Date();
    var mo = now.getMonth() + 1;
    var dd = String(now.getDate()).padStart(2, '0');
    var hh = now.getHours(), mn = String(now.getMinutes()).padStart(2, '0');
    var ap = hh >= 12 ? 'PM' : 'AM';
    if (hh > 12) hh -= 12; else if (hh === 0) hh = 12;
    return mo + '/' + dd + ' ' + hh + ':' + mn + ' ' + ap;
  }

  async function load() {
    try {
      var d = currentDate();
      var [data, links, watching] = await Promise.all([
        fetchJson('/api/actionable/hedgeye' + (d ? '?date=' + encodeURIComponent(d) : '')),
        fetchJson('/api/ext-links').catch(function () { return {}; }),
        // Own fetch, ignores `d` on purpose -- a watch is a same-day/"now"
        // concept, not tied to whatever date is picked elsewhere on the
        // page (unlike every other feed this panel reads).
        fetchJson('/api/actionable/watch?status=ACTIVE').catch(function () { return []; }),
      ]);
      _links = links || {};
      data.watching = watching;
      render(data, fmtLoadedAt());
    } catch (e) {
      ['hedgeyePanel', 'hedgeyeActDashPanel', 'hedgeyeDashPanel', 'heMktSituationPanel', 'heInflPanel'].forEach(function (id) {
        var el = document.getElementById(id);
        if (el) el.style.display = 'none';
      });
    }
  }

  // Poll /api/hedgeye/fetch-status for new emails and auto-refresh the panel
  // when one lands, instead of waiting for a manual Refresh click.
  var _lastEmailSignal = null;

  function _emailSignal(status) {
    var latest = '';
    (status.today_by_type || []).forEach(function (t) {
      if (t.latest && t.latest > latest) latest = t.latest;
    });
    return status.today_total + '|' + latest;
  }

  async function checkForNewEmail() {
    try {
      var status = await fetchJson('/api/hedgeye/fetch-status');
      var sig = _emailSignal(status);
      if (_lastEmailSignal !== null && sig !== _lastEmailSignal) load();
      _lastEmailSignal = sig;
    } catch (e) { /* non-critical, ignore */ }
  }

  // Rich tooltips: delegated hover on the panel, reusing actionable.js's
  // #sourcePop/_showDataPop/hideSourcePop globals (see _richTip/_popBox
  // above). Only actionable.html loads actionable.js, so on the Dashboard
  // (#hedgeyeDashPanel only, no _showDataPop global) this is a no-op --
  // guarded per-panel rather than bailing out entirely if only one target
  // exists.
  function _wireRichTips() {
    if (typeof _showDataPop !== 'function') return;
    ['hedgeyePanel', 'hedgeyeActDashPanel', 'hedgeyeDashPanel', 'heMktSituationPanel', 'heInflPanel'].forEach(function (id) {
      var panel = document.getElementById(id);
      if (!panel) return;
      panel.addEventListener('mouseover', function (e) {
        var el = e.target.closest('[data-hetip]');
        if (el) _showDataPop(el, _tipHtml[+el.getAttribute('data-hetip')] || '');
      });
      panel.addEventListener('mouseout', function (e) {
        if (e.relatedTarget && e.relatedTarget.closest('[data-hetip]')) return;
        if (typeof hideSourcePop === 'function') hideSourcePop();
      });
    });
  }

  function init() {
    var dp = document.getElementById('datePicker');
    if (dp) dp.addEventListener('change', load);
    var rb = document.getElementById('refreshBtn');
    if (rb) rb.addEventListener('click', function () { setTimeout(load, 300); });
    setTimeout(load, 600);
    setTimeout(checkForNewEmail, 1000);
    setInterval(checkForNewEmail, 30000);
    _wireRichTips();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
  // The SPX realized-vol chart loads on its own timer; when it lands, fill the "vol funds selling" pill beside the flip pill.
  window.addEventListener('spxrv:loaded', function () {
    var slot = document.getElementById('msrVolFundsSlot');
    if (slot && window.spxRvSellPillHtml) slot.innerHTML = window.spxRvSellPillHtml();
  });
})();
