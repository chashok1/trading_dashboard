/* Groups turning (Dashboard, right part of the middle column). Display only -- docs/group_turns_logic.md.
 * Shows group + direction; the rest is on hover. Click a group for each stock's path. */
(function () {
  'use strict';
  var host, weeks = Number(localStorage.getItem('groupTurns_weeks')) || 4;
  var showMixed = false, data = null, open = {}, seq = 0;
  var NL = '&#10;';

  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; });
  }
  // which of its lines each price is above
  var LINES = { both: 'Trade & Trend', trade: 'Trade only', trend: 'Trend only', none: 'below both' };
  function lineTag(m) { return LINES[m.lines] || 'no price data'; }

  // a heading plus one hover line per stock, so every count can be checked from the list
  function section(title, list) {
    if (!list.length) return [];
    return ['', title + ' (' + list.length + ')'].concat(list.map(function (m) {
      return esc('• ' + m.symbol + (m.held ? ' (held)' : '') + ': ' + (m.path ? m.path + ' · ' : '') + lineTag(m));
    }));
  }

  function prices(g) {
    var all = g.up.concat(g.down, g.same), n = { both: 0, trade: 0, trend: 0, none: 0 };
    all.forEach(function (m) { if (m.lines) n[m.lines]++; });
    var parts = Object.keys(n).filter(function (k) { return n[k]; }).map(function (k) {
      return n[k] + ' ' + (k === 'none' ? '' : 'above ') + LINES[k];
    });
    if (g.priced < all.length) parts.push((all.length - g.priced) + ' no price data');
    var out = ['Prices: ' + esc(parts.join(', '))];
    if (g.priced) out.push('    (' + (n.both + n.trade) + ' of ' + g.priced + ' above Trade)');
    if (g.unconfirmed) out.push('    Warning: prices do not agree with Hedgeye yet');
    return out;
  }

  function tip(g) {
    var word = { up: 'Turning up', down: 'Turning down', mixed: 'Mixed' }[g.read];
    return [esc(g.name) + ': ' + word + ' (last ' + data.weeks + ' weeks)', '',
      'Hedgeye: ' + g.up.length + ' up, ' + g.down.length + ' down, ' + g.same.length + ' no change']
      .concat(prices(g), section('Moved up', g.up), section('Moved down', g.down), section('No change', g.same),
        ['', 'You hold: ' + (g.held.length ? esc(g.held.join(', ')) : 'none')]).join(NL);
  }

  function row(g) {
    var up = g.up.length / g.stocks * 100, dn = g.down.length / g.stocks * 100;
    var cls = 'gt-row gt-' + g.read + (g.unconfirmed ? ' gt-unconf' : '');
    var html = '<div class="' + cls + '" data-g="' + esc(g.name) + '" title="' + tip(g) + '">' +
      '<span class="gt-name">' + esc(g.name) + (g.held.length ? '<i class="gt-held"></i>' : '') + '</span>' +
      '<span class="gt-bar"><b class="gt-u" style="width:' + up + '%"></b><b class="gt-d" style="width:' + dn + '%"></b></span>' +
      '<span class="gt-n"><b class="up">▲' + g.up.length + '</b> <b class="dn">▼' + g.down.length + '</b> of ' + g.stocks + '</span></div>';
    if (!open[g.name]) return html;
    var lines = g.up.concat(g.down).map(function (m, i) {
      return '<div class="gt-stock"><b class="' + (i < g.up.length ? 'up' : 'dn') + '">' + (i < g.up.length ? '▲ ' : '▼ ') +
        esc(m.symbol) + '</b>' + (m.held ? '<i class="gt-held" title="You hold it"></i>' : '') + ' <span>' + esc(m.path + ' · ' + lineTag(m)) + '</span></div>';
    }).join('');
    return html + '<div class="gt-detail">' + lines + '</div>';
  }

  function block(read, title) {
    var list = data.groups.filter(function (g) { return g.read === read; });
    if (!list.length) return '';
    return '<div class="gt-block"><div class="gt-title gt-' + read + '">' + title + '</div>' + list.map(row).join('') + '</div>';
  }

  function render() {
    if (!data) return;
    var mixed = data.groups.filter(function (g) { return g.read === 'mixed'; }).length;
    var body = block('up', 'Turning up') + block('down', 'Turning down');
    if (showMixed) body += block('mixed', 'Mixed');
    host.innerHTML = (body || '<div class="msr-loading">No group is clearly turning.</div>') +
      '<div class="gt-foot">' + (mixed ? '<button type="button" id="gtMixed">' + (showMixed ? 'hide' : 'show') + ' mixed (' + mixed + ')</button>' : '') +
      '<span title="Stocks with no industry saved; not counted in any group">' + data.unclassified + ' unclassified</span></div>';
  }

  async function load() {
    var my = ++seq, dp = document.getElementById('datePicker');
    try {
      var res = await fetch('/api/cockpit/group-turns?weeks=' + weeks + (dp && dp.value ? '&date=' + encodeURIComponent(dp.value) : ''));
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var j = await res.json();
      if (my !== seq) return;
      data = j;
      render();
    } catch (e) {
      if (window.console) console.error('Groups turning:', e);
      if (my === seq) host.innerHTML = '<div class="msr-loading">Groups turning unavailable.</div>';
    }
  }

  function init() {
    host = document.getElementById('groupTurnsBody');
    if (!host) return;
    document.querySelectorAll('input[name="gtWeeks"]').forEach(function (r) {
      r.checked = Number(r.value) === weeks;
      r.addEventListener('change', function () {
        weeks = Number(r.value);
        localStorage.setItem('groupTurns_weeks', weeks);
        load();
      });
    });
    host.addEventListener('click', function (ev) {
      if (ev.target.id === 'gtMixed') { showMixed = !showMixed; render(); return; }
      var el = ev.target.closest('.gt-row');
      if (el) { open[el.dataset.g] = !open[el.dataset.g]; render(); }
    });
    var btn = document.getElementById('groupTurnsToggle'), key = 'groupTurns_collapsed';
    function apply(c) { host.style.display = c ? 'none' : ''; btn.innerHTML = c ? '&#9652;' : '&#9662;'; }
    apply(localStorage.getItem(key) === '1');
    btn.addEventListener('click', function () {
      var c = host.style.display !== 'none';
      localStorage.setItem(key, c ? '1' : '0');
      apply(c);
    });
    var dp = document.getElementById('datePicker'), rb = document.getElementById('refreshBtn');
    if (dp) dp.addEventListener('change', load);
    if (rb) rb.addEventListener('click', function () { setTimeout(load, 300); });
    // the date list fills after load: wait for it so the first draw uses the dashboard's date
    setTimeout(load, 800);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
