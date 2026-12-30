// Fired watches on the Actionable screen (replaced the yellow banner, 2026-12-24, user): they sit on the stock's row in the
// LIVE column, count in "Act (N)", and show as a "Your watch" line in the Action popup and the Done / Focus card.
// Plain reminders (no condition) are left out. Display only: never changes the Final Call or the watch itself.
(function (root) {
  'use strict';
  var POLL_MS = 60000;
  var fired = {};          // symbol -> fired watches
  var seen = '';

  function conditional(w) {
    return !!(w.down_day || w.trigger_lrr || w.trigger_trr || w.trigger_trade || w.trigger_trend ||
      w.trigger_pct != null || w.trigger_price != null || w.trigger_call);
  }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; });
  }
  // "Down day -0.4% -> Buy" -> { act: 'Buy', why: 'down day -0.4%' }
  function parts(w) {
    var p = String(w.triggered_reason || 'watch fired').split(/\s*(?:->|\u2192)\s*/);
    var why = p[0].charAt(0).toLowerCase() + p[0].slice(1);
    return { act: p.slice(1).join(' ') || '', why: why };
  }
  function set(list) {
    var next = {};
    (list || []).forEach(function (w) {
      if (w.triggered_at && conditional(w)) (next[w.tos_symbol] = next[w.tos_symbol] || []).push(w);
    });
    var key = JSON.stringify(Object.keys(next).sort().map(function (s) {
      return next[s].map(function (w) { return [w.id, w.triggered_at, w.triggered_reason, !!w.reviewed_at]; });
    }));
    var changed = key !== seen;
    fired = next; seen = key;
    return changed;
  }
  // Not yet reviewed: what the LIVE column and Act (N) carry.
  function open(sym) { return (fired[sym] || []).filter(function (w) { return !w.reviewed_at; }); }
  // Accounts named by a fired, not yet reviewed Buy watch: the grid lists the stock under them too.
  function buyAccounts(sym) {
    return open(sym).filter(function (w) { return w.account && /^buy/i.test(parts(w).act); }).map(function (w) { return w.account; })
      .filter(function (a, i, all) { return all.indexOf(a) === i; });
  }
  function openSymbols() { return Object.keys(fired).filter(function (s) { return open(s).length; }); }

  function badge(sym) {
    var list = open(sym);
    if (!list.length) return '';
    var act = parts(list[0]).act;
    var cls = /^sell/i.test(act) ? 'act-sell-tint' : /^buy/i.test(act) ? 'act-buy-tint' : 'act-neutral-tint';
    var label = /^sell/i.test(act) ? 'SELL' : /^buy/i.test(act) ? 'BUY' : 'ALERT';
    return '<span class="act-badge ' + cls + '" data-livepop="' + esc(sym) + '" style="font-size:10px;padding:1px 5px;cursor:help;">'
      + label + ' \uD83D\uDD14</span>';
  }
  // Hover lines for the LIVE cell: "Do today: Buy (your watch: down day -0.4%)"
  function bullets(sym) {
    return open(sym).map(function (w) {
      var p = parts(w);
      return '<b>Do today: ' + esc(p.act || 'look at it') + '</b> (your watch: ' + esc(p.why) + ')'
        + (w.account ? ' &middot; ' + esc(w.account) : '') + (w.note ? ' &middot; Note: ' + esc(w.note) : '');
    });
  }
  // The grid's own bell (actionable.js _WATCH_BELL): lit until reviewed, then pale.
  function bell(lit) {
    if (!root.watchBellSvg) return '\uD83D\uDD14';
    return '<span class="watch-scope-btn ' + (lit ? 'watch-scope-lit' : 'watch-scope-triggered') + '" style="cursor:default;flex:none;">'
      + root.watchBellSvg + '</span>';
  }
  function box(lit, html) {
    return '<div class="watch-line" style="display:flex;align-items:center;gap:8px;background:#fef3c7;color:#78350f;border-radius:6px;'
      + 'padding:5px 9px;margin:6px 0;font-size:12px;text-align:left;">' + bell(lit) + '<span><b>Your watch:</b> ' + html + '</span></div>';
  }
  // A fired plain reminder (no condition): not in LIVE / Act, but its bell is lit in the grid, so the card shows it too.
  function reminder(row) {
    if (!row.watch_triggered || row.watch_reviewed || row.watch_down_day || (fired[row.tos_symbol] || []).length) return '';
    return box(true, 'reminder' + (row.watch_note ? ' &middot; ' + esc(row.watch_note) : ''));
  }
  // The "Your watch" line in the popups: shown while the watch is fired, reviewed or not.
  function line(sym) {
    return (fired[sym] || []).map(function (w) {
      var p = parts(w);
      var at = new Date(w.triggered_at);
      var time = isNaN(at) ? '' : ' (' + at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) + ')';
      return box(!w.reviewed_at, esc((p.act ? p.act + ', ' : '') + p.why + time)
        + (w.account ? ' &middot; ' + esc(w.account) : '') + (w.note ? ' &middot; Note: ' + esc(w.note) : ''));
    }).join('');
  }

  function start(onChange) {
    function poll() {
      return fetch('/api/actionable/watch?status=ACTIVE')
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (list) { if (list && set(list)) onChange(); })
        .catch(function () {});
    }
    poll();
    setInterval(poll, POLL_MS);
  }

  root.WatchAlerts = { set: set, open: open, openSymbols: openSymbols, buyAccounts: buyAccounts, badge: badge, bullets: bullets, line: line, reminder: reminder, start: start };
  if (typeof module !== 'undefined') module.exports = root.WatchAlerts;
})(typeof window !== 'undefined' ? window : globalThis);
