/* 2026-12-05, user-directed -- "How careful today" box under the Risk Dial (#marketWindowBand).
 * Data: GET /api/cockpit/market-window?date= ; "Check results" -> /api/cockpit/market-window/review.
 * Display only; the only link to the dial is server-side (Very careful holds it at Caution). */
(function () {
  'use strict';
  var seq = 0, dlg = null;
  var DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function day(s) { var p = s.split('-'), d = new Date(+p[0], +p[1] - 1, +p[2]); return DOW[d.getDay()] + ', ' + MON[d.getMonth()] + ' ' + d.getDate(); }
  function dateQS() { var v = (document.getElementById('datePicker') || {}).value; return v ? '?date=' + encodeURIComponent(v) : ''; }
  function num(v, n) { return v == null ? 'n/a' : Number(v).toFixed(n == null ? 1 : n); }

  function why(r) {
    var l = ['Why this level (points are untested starting values):'];
    r.points.forEach(function (p) { l.push('• ' + p[0] + ': ' + (p[1] > 0 ? '+' : '') + p[1]); });
    if (!r.points.length) l.push('• Nothing adds points');
    l.push('• Total ' + r.score + ' (Careful from 30, Very careful from 61)');
    if (r.forced.length) l.push('• Always Very careful: ' + r.forced.join(', '));
    return l.join('\n');
  }
  function jumpyTip(r) {
    return ['Jumpy = S&P movement ranks at or above ' + num(r.jumpy_cut, 0) + '% of the past year:',
      '• S&P 10-day movement ' + num(r.rv10) + '% a year, rank ' + num(r.rv_rank, 0) + '%',
      '• VIX is scored separately, by its bucket',
      '• Uses closes before this day'].join('\n');
  }
  function line(label, text, tip) {
    return '<div class="mw-line"' + (tip ? ' title="' + esc(tip) + '"' : '') + '><span>' + label + '</span><b>' + esc(text) + '</b></div>';
  }
  function html(r) {
    var h = '<div class="mw-hdr"><span>How careful · ' + esc(day(r.date)) + '</span>' +
      '<button type="button" class="cal-btn" data-mw="review" title="What really happened on days like these">Check results</button></div>';
    h += '<div class="mw-level mw-' + r.level.toLowerCase() + '" title="' + esc(why(r)) + '">' + esc(r.level_label) + '<small>' + r.score + ' pts</small></div>';
    if (r.major || r.tags.length) h += '<div class="mw-events">' + (r.major ? '<b class="mw-major">' + esc(r.major) + '</b>' : '') +
      r.tags.map(function (t) { return '<span>' + esc(t.label) + '</span>'; }).join('') + '</div>';
    if (r.waiting) h += '<div class="mw-warn">' + esc(r.waiting) + '</div>';
    h += line('Gamma + funds', r.reading, 'Dealer gamma and the report rating for fund flows, read together. No points. Negative + Bearish holds the Risk Dial at Defensive.');
    if (r.sectors_today) h += r.sectors_all_down ? '<div class="mw-warn" title="All 11 sector ETFs down today, defensives included. Live, market hours only. Holds the Risk Dial at Caution.">' + esc(r.sectors_today) + '</div>'
      : line('Sectors today', r.sectors_today, 'Live sector ETF moves against the prior close, market hours only. Warns when all 11 are down.');
    if (r.vix_today) h += line('VIX today', r.vix_today, 'Live price against the prior close. No points. Refresh the page for the latest loaded price.');
    h += line('Swings', r.swing, r.report_date ? 'From the market report dated ' + r.report_date : '');
    h += line('Jumpy lately', r.jumpy == null ? 'Unknown' : r.jumpy ? 'Yes' : 'No', jumpyTip(r));
    h += line('Follow-through', r.follow, r.flow ? 'Report rating for fund flows: ' + r.flow : '');
    var f = r.vol_funds || {};
    h += line('Vol funds', f.funds || 'Unknown', f.funds_tip);
    if (f.cross) h += line('Next shift', f.cross, 'An estimate. A big day pushes it out or pulls it in.');
    if (f.vix_line) h += line('VIX bucket', f.vix_line, 'Closes before this day. Buckets: Investable, Chop, F bucket (levels in ref_vol_threshold).');
    h += line('Lean', r.lean);
    r.notes.forEach(function (n) {
      h += '<div class="mw-note" title="' + esc('How reliable: ' + (n.reliability || 'not rated')) + '"><b>' + esc(n.title) + '</b><ul>' +
        n.lines.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul></div>';
    });
    r.warnings.forEach(function (w) { h += '<div class="mw-warn">' + esc(w) + '</div>'; });
    if (r.flags.length) h += line('This year', r.flags.map(function (f) { return f.text; }).join(' · '));
    if (r.next_major) h += line('Next major', day(r.next_major.date) + ': ' + r.next_major.name);
    r.gaps.forEach(function (g) { h += '<div class="mw-warn mw-gap">' + esc(g) + '</div>'; });
    return h;
  }

  function table(rows, title) {
    if (!rows.length) return '<h4>' + title + '</h4><div class="mw-foot">Nothing recorded yet.</div>';
    return '<h4>' + title + '</h4><table class="mw-tbl"><tr><th>Days like this</th><th>Count</th><th>Market rose</th><th>Average change</th>' +
      '<th>Average move size</th><th>Fell 1%+</th><th>High to low</th></tr>' + rows.map(function (x) {
        return '<tr' + (x.days < 20 ? ' class="mw-few" title="Too few days to trust"' : '') + '><td>' + esc(x.label) + '</td><td>' + x.days + '</td><td>' +
          num(x.up_pct, 0) + '%</td><td>' + (x.avg_chg > 0 ? '+' : '') + num(x.avg_chg, 2) + '%</td><td>' + num(x.avg_size, 2) + '%</td><td>' +
          num(x.big_fall_pct, 0) + '%</td><td>' + (x.avg_range == null ? '–' : num(x.avg_range, 2) + '%') + '</td></tr>';
      }).join('') + '</table>';
  }
  async function review(since) {
    if (!dlg) {
      dlg = document.createElement('dialog'); dlg.className = 'mw-dlg';
      document.body.appendChild(dlg);
      dlg.addEventListener('click', function (e) {
        var b = e.target.closest('[data-since]');
        if (b) review(+b.getAttribute('data-since'));
        else if (e.target === dlg || e.target.closest('[data-x]')) dlg.close();
      });
    }
    dlg.innerHTML = '<div class="mw-body">Checking…</div>';
    if (!dlg.open) dlg.showModal();
    try {
      var res = await fetch('/api/cockpit/market-window/review?since=' + since);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var j = await res.json(), rec = j.record;
      dlg.innerHTML = '<div class="mw-body"><button type="button" class="cal-btn mw-x" data-x="1">&times;</button><h3>Did these days behave as described?</h3>' +
        '<button type="button" class="cal-btn' + (since === 1990 ? ' on' : '') + '" data-since="1990">Since 1990</button> ' +
        '<button type="button" class="cal-btn' + (since === 2010 ? ' on' : '') + '" data-since="2010">Since 2010</button>' +
        table(j.history.rows, 'Calendar windows on S&amp;P history (to ' + esc(j.history.to || '') + ')') +
        table(rec.by_level, 'What the box said' + (rec.from ? ' (' + rec.from + ' to ' + rec.to + ')' : '')) +
        table(rec.by_tag, 'By window, negative gamma or not') +
        '<div class="mw-foot">Grey rows have under 20 days. News days are only in the record, which starts mid-2026.</div></div>';
    } catch (e) {
      dlg.innerHTML = '<div class="mw-body"><button type="button" class="cal-btn mw-x" data-x="1">&times;</button>Results unavailable.</div>';
    }
  }

  async function load() {
    var host = document.getElementById('marketWindowBody');
    if (!host) return;
    var my = ++seq;
    try {
      var res = await fetch('/api/cockpit/market-window' + dateQS());
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var j = await res.json();
      if (my === seq) host.innerHTML = html(j);
    } catch (e) {
      if (my === seq) host.innerHTML = '<div class="msr-loading">"How careful" box unavailable.</div>';
    }
  }

  function init() {
    var band = document.getElementById('marketWindowBand');
    if (!band) return;
    band.addEventListener('click', function (e) { if (e.target.closest('[data-mw="review"]')) review(1990); });
    var dp = document.getElementById('datePicker');
    if (dp) dp.addEventListener('change', load);
    var rb = document.getElementById('refreshBtn');
    if (rb) rb.addEventListener('click', function () { setTimeout(load, 300); });
    setTimeout(load, 700);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
