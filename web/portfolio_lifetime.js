/* Portfolio -> "Lifetime P/L" tab (2026-12-01, user-directed).
   One row per stock: did I make or lose money on it over time = realized (sales) + unrealized (still held) + dividends.
   Data: GET /api/portfolio/lifetime (api/routers/dash.py). Detail panel reuses /api/portfolio/realized and /dividends (group_by=none).
   Display only. Unrealized is a today-only number, so it is counted only when Period = All time. */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); };
  var UP = '#1c6c30', DN = '#b21f1f', ACC = '#2f6fed', UNR = '#9fb4d8', DIV = '#8a5cf6', MUTE = '#6b7280', GRID = '#e5e7eb';
  var state = { data: null, sel: null, sortKey: 'total', sortDir: -1, loaded: false, accountsLoaded: false };

  function usd(v, d) {
    if (v == null || !isFinite(v)) return '–';
    var a = Math.abs(v), s = a.toLocaleString(undefined, { minimumFractionDigits: d == null ? 0 : d, maximumFractionDigits: d == null ? 0 : d });
    return (v < 0 ? '−$' : '$') + s;
  }
  function sg(v, d) { return v == null || !isFinite(v) ? '–' : (v > 0 ? '+' : '') + usd(v, d); }
  function compact(v) {
    var a = Math.abs(v), s = a >= 1e6 ? (a / 1e6).toFixed(1) + 'M' : a >= 1e3 ? (a / 1e3).toFixed(a >= 1e4 ? 0 : 1) + 'K' : a.toFixed(0);
    return (v < 0 ? '−$' : v > 0 ? '+$' : '$') + s;
  }
  function cls(v) { return v == null || !isFinite(v) || Math.abs(v) < 0.005 ? 'gain-zero' : v > 0 ? 'gain-pos' : 'gain-neg'; }
  function ymd(d) { return d.toISOString().slice(0, 10); }

  function range() {
    var p = $('ltPreset').value, t = new Date(), end = ymd(t);
    $('ltCustomWrap').style.display = p === 'custom' ? 'inline-flex' : 'none';
    if (p === 'all') return { from: null, to: null };
    if (p === 'ytd') return { from: t.getFullYear() + '-01-01', to: end };
    if (p === 'mtd') return { from: t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-01', to: end };
    if (p.indexOf('last') === 0) { var d = new Date(t); d.setDate(d.getDate() - Number(p.slice(4))); return { from: ymd(d), to: end }; }
    return { from: $('ltFrom').value || null, to: $('ltTo').value || null };
  }
  function params() {
    var q = new URLSearchParams(), r = range();
    if ($('ltSrc').value) q.set('source', $('ltSrc').value);
    if ($('ltAccount').value) q.set('account', $('ltAccount').value);
    var s = $('ltSym').value.trim().toUpperCase(); if (s) q.set('symbol', s);
    if (r.from) q.set('from', r.from);
    if (r.to) q.set('to', r.to);
    return q;
  }

  async function loadAccounts() {
    if (state.accountsLoaded) return;
    try {
      var rows = await fetchJson('/api/portfolio/accounts?has_realized=true');
      $('ltAccount').innerHTML = '<option value="">All accounts</option>' + (rows || []).map(function (r) {
        return '<option value="' + esc(r.account) + '">' + esc((r.source ? '[' + r.source + '] ' : '') + (r.label || r.account)) + '</option>';
      }).join('');
      state.accountsLoaded = true;
    } catch (e) { console.warn('lifetime accounts', e); }
  }

  function visible() {
    var show = $('ltShow').value, rows = (state.data && state.data.stocks) || [];
    return rows.filter(function (r) {
      return show === 'all' ? true : show === 'held' ? r.status === 'Held' : show === 'sold' ? r.status === 'Sold out' : show === 'win' ? r.total > 0 : r.total < 0;
    });
  }
  function sorted(rows) {
    var k = state.sortKey, dir = state.sortDir;
    return rows.slice().sort(function (a, b) {
      var x = a[k], y = b[k];
      if (typeof x === 'string' || typeof y === 'string') return dir * String(x || '').localeCompare(String(y || ''));
      x = x == null ? -Infinity : x; y = y == null ? -Infinity : y;
      return dir * (x - y);
    });
  }

  async function load() {
    $('ltBody').innerHTML = '<tr><td colspan="7" style="padding:20px;text-align:center;color:#888;">Loading…</td></tr>';
    try { state.data = await fetchJson('/api/portfolio/lifetime?' + params().toString()); }
    catch (e) { $('ltBody').innerHTML = '<tr><td colspan="7" style="padding:20px;text-align:center;color:#b21f1f;">Error: ' + esc(e.message) + '</td></tr>'; return; }
    state.loaded = true;
    render();
  }

  function render() {
    var d = state.data; if (!d) return;
    var rows = visible(), list = sorted(rows);
    var sum = function (k) { return rows.reduce(function (a, r) { return a + (r[k] || 0); }, 0); };
    var tot = sum('total'), win = rows.filter(function (r) { return r.total > 0; }).length, los = rows.filter(function (r) { return r.total < 0; }).length;
    var byTot = rows.slice().sort(function (a, b) { return b.total - a.total; });
    var kp = function (l, v, c, sub) { return '<div class="kpi-card"><div class="kpi-label">' + l + '</div><div class="kpi-value ' + (c || '') + '">' + v + '</div><div class="kpi-sub">' + (sub || '') + '</div></div>'; };
    $('ltKpis').innerHTML =
      kp('Total P/L', sg(tot), cls(tot), 'all matching stocks') +
      kp('Realized', sg(sum('realized')), cls(sum('realized')), 'from sales') +
      kp('Unrealized', d.unrealized_included ? sg(sum('unrealized')) : '–', d.unrealized_included ? cls(sum('unrealized')) : '', d.unrealized_included ? 'still held' : 'needs Period = All time') +
      kp('Dividends', sg(sum('dividends')), cls(sum('dividends')), 'cash + reinvested') +
      kp('Winners / losers', win + ' / ' + los, '', 'stocks') +
      kp('Best / worst', byTot.length ? esc(byTot[0].symbol) + ' / ' + esc(byTot[byTot.length - 1].symbol) : '–', '', 'by total P/L');
    var um = rows.reduce(function (a, r) { return a + (r.unmatched_sold || 0); }, 0);
    $('ltRowCount').textContent = rows.length + ' stocks' + (d.history_start ? ' · history from ' + d.history_start : '');
    $('ltNote').innerHTML =
      (d.unrealized_included ? '' : 'Unrealized is only known as of today, so it is left out for this period. ') +
      (um > 0 ? usd(um) + ' of sales have no purchase on record (bought before the files start) and are left out of the P/L. ' : '') +
      'Money-market funds are not counted.';
    lineChart(rows.length === d.stocks.length);
    barCharts(byTot);
    table(list);
    if (state.sel) detail(state.sel); else showModal(false);
  }

  /* ---------- charts (inline SVG) ---------- */
  function axisSvg(w, h, pl, pr, pt, pb, mn, mx) {
    var Y = function (v) { return pt + (mx - v) / (mx - mn || 1) * (h - pt - pb); }, g = '';
    for (var i = 0; i <= 4; i++) { var v = mn + (mx - mn) * i / 4; g += '<line x1="' + pl + '" x2="' + (w - pr) + '" y1="' + Y(v) + '" y2="' + Y(v) + '" stroke="' + GRID + '"/><text x="' + (pl - 4) + '" y="' + (Y(v) + 3) + '" text-anchor="end" fill="' + MUTE + '" font-size="10">' + compact(v).replace('+', '') + '</text>'; }
    return { Y: Y, g: g + '<line x1="' + pl + '" x2="' + (w - pr) + '" y1="' + Y(0) + '" y2="' + Y(0) + '" stroke="' + MUTE + '" stroke-dasharray="3 3"/>' };
  }
  function stepLine(el, pts, color, note, w, h) {
    // pts: [{t: ms, v: cumulative}] sorted by time
    if (!pts.length) { el.innerHTML = '<div style="padding:30px;text-align:center;color:#888;">No sales or dividends in this period.</div>'; return; }
    var pl = 46, pr = 10, pt = 8, pb = 18, t0 = pts[0].t, t1 = pts[pts.length - 1].t || t0 + 1;
    var vals = pts.map(function (p) { return p.v; }), mn = Math.min(0, Math.min.apply(0, vals)), mx = Math.max(0, Math.max.apply(0, vals));
    if (mx === mn) mx = mn + 1;
    var ax = axisSvg(w, h, pl, pr, pt, pb, mn, mx), X = function (t) { return pl + (t - t0) / ((t1 - t0) || 1) * (w - pl - pr); };
    var path = '', prev = null;
    pts.forEach(function (p, i) { if (i === 0) path = 'M' + X(p.t).toFixed(1) + ',' + ax.Y(p.v).toFixed(1); else { path += ' L' + X(p.t).toFixed(1) + ',' + ax.Y(prev.v).toFixed(1) + ' L' + X(p.t).toFixed(1) + ',' + ax.Y(p.v).toFixed(1); } prev = p; });
    var last = pts[pts.length - 1], fmt = function (t) { return new Date(t).toISOString().slice(0, 7); };
    el.innerHTML = '<svg viewBox="0 0 ' + w + ' ' + h + '" style="width:100%;max-width:' + w + 'px;height:auto;display:block;margin:0 auto">' + ax.g +
      '<text x="' + pl + '" y="' + (h - 3) + '" fill="' + MUTE + '" font-size="10">' + fmt(t0) + '</text><text x="' + (w - pr) + '" y="' + (h - 3) + '" text-anchor="end" fill="' + MUTE + '" font-size="10">' + fmt(t1) + '</text>' +
      '<path d="' + path + '" fill="none" stroke="' + color + '" stroke-width="2"/><circle cx="' + X(last.t) + '" cy="' + ax.Y(last.v) + '" r="3.5" fill="' + color + '"/>' +
      '<text x="' + (X(last.t) - 6) + '" y="' + (ax.Y(last.v) - 7) + '" text-anchor="end" font-size="11" font-weight="600" fill="' + (last.v >= 0 ? UP : DN) + '">' + compact(last.v) + '</text></svg>' +
      (note ? '<div style="font-size:11px;color:' + MUTE + ';margin-top:2px;">' + note + '</div>' : '');
  }
  function lineChart(allShown) {
    var d = state.data, cum = 0, pts = [];
    d.series.forEach(function (s) { cum += s.realized + s.dividends; pts.push({ t: Date.parse(s.date), v: cum }); });
    var note = 'Steps on each sale and dividend date.';
    if (d.unrealized_included && d.unrealized_now != null && pts.length && allShown) {
      pts.push({ t: Date.now(), v: cum + d.unrealized_now });
      note += ' The last point adds today\'s unrealized gain on shares still held.';
    } else if (!allShown) note += ' Shows every stock matching the top filters, not just the "Show" choice.';
    $('ltLineSub').textContent = $('ltSym').value.trim() ? 'Realized + dividends for ' + $('ltSym').value.trim().toUpperCase() : 'Realized + dividends, all stocks matching the filters.';
    stepLine($('ltLine'), pts, ACC, note, 520, 150);
  }
  function barCharts(byTot) {
    var N = 8, top = byTot.filter(function (r) { return r.total > 0; }).slice(0, N), bot = byTot.filter(function (r) { return r.total < 0; }).slice(-N);
    var set = top.concat(bot.filter(function (r) { return top.indexOf(r) < 0; }));
    if (!set.length) { $('ltBars').innerHTML = '<div style="padding:30px;text-align:center;color:#888;">Nothing to show.</div>'; $('ltStack').innerHTML = ''; return; }
    var LAB = 44, w = 520, rh = 14, h = set.length * rh + 10, pl = LAB + 54, pr = 56;   // symbols right-aligned at LAB; the 54px between them and the bars holds a loser's value label
    var mx = Math.max.apply(0, set.map(function (r) { return r.total; }).concat([0])), mn = Math.min.apply(0, set.map(function (r) { return r.total; }).concat([0]));
    var sc = (w - pl - pr) / ((mx - mn) || 1), z = pl - mn * sc, o = '';
    set.forEach(function (r, i) {
      var y = 4 + i * rh, len = Math.abs(r.total) * sc, x = r.total >= 0 ? z : z - len;
      o += '<g data-sym="' + esc(r.symbol) + '" style="cursor:pointer"><rect x="0" y="' + y + '" width="' + w + '" height="' + rh + '" fill="transparent"/><text x="' + LAB + '" y="' + (y + 10) + '" text-anchor="end" font-size="10" fill="#111827">' + esc(r.symbol) + '</text><rect x="' + x + '" y="' + (y + 2) + '" width="' + Math.max(len, 1) + '" height="9" rx="2" fill="' + (r.total >= 0 ? UP : DN) + '"/><text x="' + (r.total >= 0 ? x + len + 4 : x - 4) + '" y="' + (y + 10) + '" text-anchor="' + (r.total >= 0 ? 'start' : 'end') + '" font-size="9" fill="' + MUTE + '">' + compact(r.total) + '</text><title>' + esc(r.symbol) + ' ' + sg(r.total) + '</title></g>';
    });
    $('ltBars').innerHTML = '<svg viewBox="0 0 ' + w + ' ' + h + '" style="width:100%;max-width:' + w + 'px;height:auto;display:block;margin:0 auto">' + o + '<line x1="' + z + '" x2="' + z + '" y1="2" y2="' + (h - 4) + '" stroke="' + MUTE + '"/></svg>' +
      '<div style="font-size:11px;color:' + MUTE + ';text-align:center">Top ' + N + ' winners and top ' + N + ' losers. Click a bar for details.</div>';

    // stacked split
    var rhs = 14, hs = set.length * rhs + 10, ws = 480, hi = 0, lo = 0, pl2 = LAB + 14;
    set.forEach(function (r) {
      var u = r.unrealized || 0;
      hi = Math.max(hi, Math.max(0, r.realized) + Math.max(0, u) + Math.max(0, r.dividends));
      lo = Math.min(lo, Math.min(0, r.realized) + Math.min(0, u));
    });
    var sc2 = (ws - pl2 - pr) / ((hi - lo) || 1), z2 = pl2 - lo * sc2, o2 = '';
    set.forEach(function (r, i) {
      var y = 4 + i * rhs, p = z2, n = z2;
      o2 += '<g data-sym="' + esc(r.symbol) + '" style="cursor:pointer"><rect x="0" y="' + y + '" width="' + ws + '" height="' + rhs + '" fill="transparent"/><text x="' + LAB + '" y="' + (y + 10) + '" text-anchor="end" font-size="10" fill="#111827">' + esc(r.symbol) + '</text>';
      [['realized', ACC], ['unrealized', UNR], ['dividends', DIV]].forEach(function (s) {
        var v = r[s[0]]; if (!v) return; var len = Math.abs(v) * sc2;
        if (v >= 0) { o2 += '<rect x="' + p + '" y="' + (y + 2) + '" width="' + len + '" height="9" fill="' + s[1] + '"/>'; p += len; }
        else { n -= len; o2 += '<rect x="' + n + '" y="' + (y + 2) + '" width="' + len + '" height="9" fill="' + s[1] + '"/>'; }
      });
      o2 += '<text x="' + (Math.max(p, z2) + 4) + '" y="' + (y + 10) + '" font-size="9" fill="' + MUTE + '">' + compact(r.total) + '</text></g>';
    });
    $('ltStack').innerHTML = '<svg viewBox="0 0 ' + ws + ' ' + hs + '" style="width:100%;max-width:' + ws + 'px;height:auto;display:block;margin:0 auto">' + o2 + '<line x1="' + z2 + '" x2="' + z2 + '" y1="2" y2="' + (hs - 4) + '" stroke="' + MUTE + '"/></svg>' +
      '<div style="display:flex;gap:12px;font-size:11px;color:' + MUTE + ';margin-top:2px;flex-wrap:wrap;justify-content:center"><span><i style="display:inline-block;width:9px;height:9px;background:' + ACC + ';margin-right:4px"></i>Realized</span><span><i style="display:inline-block;width:9px;height:9px;background:' + UNR + ';margin-right:4px"></i>Unrealized</span><span><i style="display:inline-block;width:9px;height:9px;background:' + DIV + ';margin-right:4px"></i>Dividends</span></div>';
  }

  /* ---------- table ---------- */
  // Fewer columns than a single wide table, because two halves sit side by side (Status, Bought, Sold for, Held now, First activity dropped; hover a row).
  var COLS = [['symbol', 'Stock', 0], ['realized', 'Realized', 1], ['unrealized', 'Unrealized', 1], ['dividends', 'Dividends', 1], ['total', 'Total P/L', 1], ['return_pct', 'Return', 1]];
  function headHtml() {
    return '<tr><th class="num" style="width:28px">#</th>' + COLS.map(function (c) {
      var a = state.sortKey === c[0] ? (state.sortDir < 0 ? ' ▾' : ' ▴') : '';
      return '<th class="' + (c[2] ? 'num' : '') + '" data-k="' + c[0] + '" style="cursor:pointer">' + c[1] + a + '</th>';
    }).join('') + '</tr>';
  }
  var esc2 = esc;
  function rowHtml(r, n) {
    var tip = esc2(r.status) + ' · Bought ' + usd(r.bought) + ' · Sold for ' + usd(r.sold) + ' · Held now ' + usd(r.held_now) + (r.first_date ? ' · first activity ' + r.first_date : '');
    return '<tr data-sym="' + esc(r.symbol) + '" title="' + esc(tip) + '" style="cursor:pointer' + (state.sel === r.symbol ? ';background:#eef4ff' : '') + '"><td class="num" style="color:#9ca3af">' + n + '</td><td><strong>' + esc(r.symbol) + '</strong>' + (r.status === 'Sold out' ? ' <span style="color:#9ca3af;font-size:10px">sold</span>' : '') + (r.unmatched_sold ? ' <span title="' + usd(r.unmatched_sold) + ' of sales have no purchase on record and are not counted" style="color:#b45309;cursor:help">⚠</span>' : '') +
      '</td><td class="num ' + cls(r.realized) + '">' + (r.realized ? sg(r.realized) : '–') + '</td><td class="num ' + cls(r.unrealized) + '">' + (r.unrealized ? sg(r.unrealized) : '–') +
      '</td><td class="num ' + cls(r.dividends) + '">' + (r.dividends ? sg(r.dividends) : '–') + '</td><td class="num ' + cls(r.total) + '"><strong>' + sg(r.total) +
      '</strong></td><td class="num ' + cls(r.return_pct) + '">' + (r.return_pct == null ? '–' : (r.return_pct > 0 ? '+' : '') + r.return_pct.toFixed(1) + '%') + '</td></tr>';
  }
  var PARTS = ['', '2', '3', '4', '5'];
  function table(list) {
    list = list.slice(0, 600);
    if (!list.length) { PARTS.forEach(function (k) { $('ltBody' + k).innerHTML = ''; $('ltHead' + k).innerHTML = ''; }); $('ltEmpty').style.display = 'block'; return; }
    $('ltEmpty').style.display = 'none';
    var per = Math.ceil(list.length / PARTS.length);
    PARTS.forEach(function (k, j) {
      var chunk = list.slice(j * per, (j + 1) * per);
      $('ltHead' + k).innerHTML = chunk.length ? headHtml() : '';
      $('ltBody' + k).innerHTML = chunk.map(function (r, i) { return rowHtml(r, j * per + i + 1); }).join('');
    });
  }

  /* ---------- detail panel ---------- */
  function showModal(on) { $('ltModal').style.display = on ? 'flex' : 'none'; }
  function closeDetail() { state.sel = null; showModal(false); table(sorted(visible())); }
  async function detail(sym) {
    var st = (state.data.stocks || []).filter(function (r) { return r.symbol === sym; })[0];
    var box = $('ltDetail');
    if (!st) { showModal(false); return; }
    showModal(true);
    box.innerHTML = '<div style="color:#888">Loading ' + esc(sym) + '…</div>';
    var q = params(); q.set('symbol', sym); q.set('group_by', 'none');
    var rr, dd;
    try {
      var res = await Promise.all([fetchJson('/api/portfolio/realized?' + q.toString()), fetchJson('/api/portfolio/dividends?' + q.toString())]);
      rr = res[0] || []; dd = res[1] || [];
    } catch (e) { box.innerHTML = '<div style="color:#b21f1f">Error: ' + esc(e.message) + '</div>'; return; }
    var ev = [];
    rr.forEach(function (r) {
      if (r.is_estimate) return;
      var nomatch = Number(r.cost_basis || 0) <= 0 && Number(r.sell_proceeds || 0) > 0;
      ev.push({ d: r.sell_date, what: 'Sold ' + Number(r.shares_sold || 0).toLocaleString(undefined, { maximumFractionDigits: 2 }) + ' sh for ' + usd(r.sell_proceeds) + (nomatch ? ' (no purchase on record, not counted)' : ''), acct: r.account, v: nomatch ? null : Number(r.realized_gain || 0) });
    });
    dd.forEach(function (r) { ev.push({ d: r.pay_date, what: 'Dividend' + (r.is_reinvested ? ' (reinvested)' : ''), acct: r.account, v: Number(r.amount || 0) }); });
    ev.sort(function (a, b) { return String(a.d) < String(b.d) ? -1 : 1; });
    var cum = 0, pts = [];
    ev.forEach(function (e) { if (e.v != null) { cum += e.v; pts.push({ t: Date.parse(e.d), v: cum }); } });
    if (st.unrealized != null && st.held_now > 0) pts.push({ t: Date.now(), v: cum + st.unrealized });
    var accts = (st.accounts || []).map(function (a) {
      var t = a.realized + (a.unrealized || 0) + a.dividends;
      return '<tr><td>' + esc(a.account) + '</td><td class="num ' + cls(a.realized) + '">' + (a.realized ? sg(a.realized) : '–') + '</td><td class="num ' + cls(a.unrealized) + '">' + (a.unrealized ? sg(a.unrealized) : '–') + '</td><td class="num ' + cls(a.dividends) + '">' + (a.dividends ? sg(a.dividends) : '–') + '</td><td class="num ' + cls(t) + '"><strong>' + sg(t) + '</strong></td></tr>';
    }).join('');
    box.innerHTML = '<div style="display:flex;gap:10px;align-items:baseline;flex-wrap:wrap"><h3 style="margin:0">' + esc(sym) + '</h3><span>' + esc(st.status) + '</span><span class="' + cls(st.total) + '" style="font-weight:600">' + sg(st.total) + ' total' + (st.return_pct == null ? '' : ' (' + (st.return_pct > 0 ? '+' : '') + st.return_pct.toFixed(1) + '%)') + '</span><button id="ltClose" style="margin-left:auto;border:1px solid #d1d5db;background:#fff;border-radius:5px;padding:2px 10px;cursor:pointer">Close ✕</button></div>' +
      '<div style="display:grid;grid-template-columns:minmax(0,1.3fr) minmax(0,1fr);gap:16px;margin-top:8px"><div><div id="ltDLine"></div></div><div>' +
      '<table class="pf-grid"><thead><tr><th>Account</th><th class="num">Realized</th><th class="num">Unrealized</th><th class="num">Dividends</th><th class="num">Total</th></tr></thead><tbody>' + accts + '</tbody></table></div></div>' +
      '<div style="margin-top:8px;max-height:260px;overflow:auto;border:1px solid #ececec;border-radius:6px"><table class="pf-grid"><thead><tr><th>Date</th><th>What happened</th><th>Account</th><th class="num">P/L</th></tr></thead><tbody>' +
      (ev.slice().reverse().map(function (e) { return '<tr><td>' + esc(e.d) + '</td><td>' + esc(e.what) + '</td><td>' + esc(e.acct) + '</td><td class="num ' + cls(e.v) + '">' + (e.v == null ? '–' : sg(e.v, 2)) + '</td></tr>'; }).join('') || '<tr><td colspan="4" style="color:#888;padding:10px">No sales or dividends in this period.</td></tr>') + '</tbody></table></div>';
    stepLine($('ltDLine'), pts, st.total >= 0 ? UP : DN, 'This stock only. Steps on each sale and dividend' + (st.unrealized != null && st.held_now > 0 ? '; the last point adds today\'s unrealized gain.' : '.'), 460, 130);
    $('ltClose').onclick = closeDetail;
  }

  function pick(sym) { state.sel = sym; table(sorted(visible())); detail(sym); }

  function wire() {
    ['ltSrc', 'ltAccount', 'ltPreset', 'ltFrom', 'ltTo'].forEach(function (id) { $(id).addEventListener('change', load); });
    $('ltSym').addEventListener('change', load);
    var t = null; $('ltSym').addEventListener('input', function () { clearTimeout(t); t = setTimeout(load, 350); });
    $('ltShow').addEventListener('change', render);
    $('ltSort').addEventListener('change', function () { state.sortKey = $('ltSort').value; state.sortDir = state.sortKey === 'symbol' ? 1 : -1; render(); });
    var headClick = function (ev) {
      var th = ev.target.closest('th[data-k]'); if (!th) return;
      var k = th.getAttribute('data-k');
      if (state.sortKey === k) state.sortDir = -state.sortDir; else { state.sortKey = k; state.sortDir = (k === 'symbol' || k === 'status') ? 1 : -1; }
      if ($('ltSort').querySelector('option[value="' + k + '"]')) $('ltSort').value = k;
      table(sorted(visible()));
    };
    PARTS.forEach(function (k) { $('ltHead' + k).addEventListener('click', headClick); });
    $('ltModal').addEventListener('click', function (ev) { if (ev.target === $('ltModal')) closeDetail(); });
    document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape' && state.sel) closeDetail(); });
    var click = function (ev) { var g = ev.target.closest('[data-sym]'); if (g) pick(g.getAttribute('data-sym')); };
    PARTS.forEach(function (k) { $('ltBody' + k).addEventListener('click', click); }); $('ltBars').addEventListener('click', click); $('ltStack').addEventListener('click', click);
  }

  var wired = false;
  window.loadLifetime = async function () {
    if (!wired) { wired = true; wire(); }
    await loadAccounts();
    if (!state.loaded) await load();
  };
})();
