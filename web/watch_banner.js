// Banner for fired watches (Dashboard + Actionable). Stays until closed; closing hides it for that day only and
// changes nothing on the watch itself. Plain reminders (no condition) are left out.
(function () {
  'use strict';
  var POLL_MS = 60000;
  var KEY = 'watchBannerClosed';
  var box = null;

  function closed() {
    try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { return {}; }
  }
  function tag(w) { return w.id + ':' + String(w.triggered_at).slice(0, 10); }
  function conditional(w) {
    return w.down_day || w.trigger_lrr || w.trigger_trr || w.trigger_trade || w.trigger_trend ||
      w.trigger_pct != null || w.trigger_price != null || !!w.trigger_call;
  }

  function line(w) {
    var row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:12px;';
    var text = document.createElement('span');
    text.textContent = '\uD83D\uDD14 ' + w.tos_symbol + (w.account ? ' (' + w.account + ')' : '') + ': ' +
      (w.triggered_reason || 'watch fired') + (w.note ? ' \u2014 ' + w.note : '');
    var x = document.createElement('button');
    x.type = 'button';
    x.textContent = '\u00D7';
    x.title = 'Close';
    x.style.cssText = 'margin-left:auto;border:0;background:transparent;color:inherit;font-size:20px;line-height:1;cursor:pointer;';
    x.addEventListener('click', function (e) {
      e.stopPropagation();
      var c = closed();
      c[tag(w)] = 1;
      localStorage.setItem(KEY, JSON.stringify(c));
      row.remove();
      if (!box.children.length) box.style.display = 'none';
    });
    row.appendChild(text);
    row.appendChild(x);
    return row;
  }

  function render(list) {
    var c = closed();
    var show = list.filter(function (w) { return w.triggered_at && !w.reviewed_at && conditional(w) && !c[tag(w)]; });
    if (!box) {
      if (!show.length) return;
      box = document.createElement('div');
      box.id = 'watchBanner';
      box.setAttribute('role', 'alert');
      box.style.cssText = 'position:fixed;top:70px;left:50%;transform:translateX(-50%);z-index:99000;min-width:420px;' +
        'max-width:90vw;max-height:40vh;overflow:auto;background:#fef3c7;color:#78350f;border:2px solid #f59e0b;' +
        'border-radius:8px;padding:10px 14px;font-size:15px;font-weight:600;box-shadow:0 8px 24px rgba(0,0,0,.25);';
      document.body.appendChild(box);
    }
    box.textContent = '';
    show.forEach(function (w) { box.appendChild(line(w)); });
    box.style.display = show.length ? 'block' : 'none';
  }

  function poll() {
    fetch('/api/actionable/watch?status=ACTIVE')
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (list) { if (list) render(list); })
      .catch(function () {});
  }

  poll();
  setInterval(poll, POLL_MS);
})();
