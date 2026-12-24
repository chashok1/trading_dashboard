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
  // The "Your watch" line in the popups: shown while the watch is fired, reviewed or not.
  function line(sym) {
    return (fired[sym] || []).map(function (w) {
      var p = parts(w);
      var at = new Date(w.triggered_at);
      var time = isNaN(at) ? '' : ' (' + at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) + ')';
      return '<div class="watch-line" style="background:#fef3c7;color:#78350f;border-radius:6px;padding:5px 9px;margin:6px 0;'
        + 'font-size:12px;text-align:left;">\uD83D\uDD14 <b>Your watch:</b> ' + esc((p.act ? p.act + ', ' : '') + p.why + time)
        + (w.account ? ' &middot; ' + esc(w.account) : '') + (w.note ? ' &middot; Note: ' + esc(w.note) : '') + '</div>';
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

  root.WatchAlerts = { set: set, open: open, openSymbols: openSymbols, badge: badge, bullets: bullets, line: line, start: start };
  if (typeof module !== 'undefined') module.exports = root.WatchAlerts;
})(typeof window !== 'undefined' ? window : globalThis);
