// Full page refresh with a 5-second countdown when new data has been processed
// (Yahoo prices, file load, re-derive). Loaded by the Dashboard and Actionable
// pages. Signal: GET /api/data-status -> {last_at, busy}.
(function () {
  'use strict';
  var POLL_MS = 10000;      // how often to ask the server
  var QUIET_MS = 20000;     // the signal must stop changing this long before the countdown
  var COUNT_SEC = 5;
  var TYPING_MS = 60000;    // a focused text box counts as "typing" this long after the last key

  // Anything here that is on screen holds the countdown.
  var OPEN_WINDOWS = [
    '.modal-backdrop.open', '.focus-backdrop.open', '.modal-overlay.active',
    '.gauge-modal-backdrop.open', '#hbModalBackdrop.open', '.sym-chart-modal', '#heImgModal',
    '#sourcePop', '.source-pop', '#colMenuPop', '#colFilterPop', '#legendPop', '#multiSymPop',
    '#ltBulkPop', '#convictionPop', '#watchPop', '#myPop', '#ocPop', '#calTypesPop',
    '#earningsWatchPop'
  ].join(',');

  var seen = null;        // signal this page already reflects
  var latest = null;      // newest signal from the server
  var changedAt = 0;
  var busy = false;
  var left = COUNT_SEC;
  var box = null, msg = null;
  var lastKeyAt = 0;
  var mine = '';          // the user's own price refresh: 'running' or 'done' (no countdown for it)

  window.autoReload = {
    start: function () { mine = 'running'; hide(); },
    done: function (ok) { mine = ok ? 'done' : ''; }
  };

  function onScreen(el) {
    var st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function holdReason() {
    var open = document.querySelectorAll(OPEN_WINDOWS);
    for (var i = 0; i < open.length; i++) {
      if (onScreen(open[i])) return 'Refreshes when you close the open window.';
    }
    var a = document.activeElement;
    if (a && (a.tagName === 'TEXTAREA' || a.isContentEditable)) return 'Refreshes when you finish typing.';
    if (a && a.tagName === 'INPUT' && Date.now() - lastKeyAt < TYPING_MS) return 'Refreshes when you finish typing.';
    return '';
  }

  function hide() {
    if (box) box.style.display = 'none';
    left = COUNT_SEC;
  }

  function show(text) {
    if (!box) {
      box = document.createElement('div');
      box.id = 'autoReloadBox';
      box.setAttribute('role', 'status');
      box.style.cssText = 'position:fixed;top:70px;left:50%;transform:translateX(-50%);z-index:100000;' +
        'background:#1e293b;color:#fff;border-radius:8px;padding:12px 16px;display:none;' +
        'align-items:center;gap:12px;font-size:14px;box-shadow:0 8px 24px rgba(0,0,0,.35);';
      msg = document.createElement('span');
      box.appendChild(msg);
      box.appendChild(button('Refresh now', '#2563eb', function () { window.location.reload(); }));
      box.appendChild(button('Not now', 'transparent', function () { seen = latest; mine = ''; hide(); }));
      // Keep clicks on the box from closing a popup that is open behind it.
      ['mousedown', 'click'].forEach(function (t) {
        box.addEventListener(t, function (e) { e.stopPropagation(); });
      });
      document.body.appendChild(box);
    }
    msg.textContent = text;
    box.style.display = 'flex';
  }

  function button(label, bg, onClick) {
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.style.cssText = 'cursor:pointer;color:#fff;border:1px solid #64748b;border-radius:5px;' +
      'padding:4px 10px;font-size:13px;background:' + bg + ';';
    b.addEventListener('click', onClick);
    return b;
  }

  function tick() {
    if (mine === 'running') return;
    if (mine === 'done') {
      var held = holdReason();
      if (held) { show('Prices updated. ' + held); return; }
      mine = '';
      window.location.reload();
      return;
    }
    if (seen === null || latest === seen) return;
    if (busy || Date.now() - changedAt < QUIET_MS) { hide(); return; }
    var why = holdReason();
    // a tab in the background refreshes on its own, with no countdown (nobody is watching it)
    if (document.hidden) { if (!why) { seen = latest; window.location.reload(); } return; }
    if (why) { left = COUNT_SEC; show('New data is ready. ' + why); return; }
    if (left <= 0) { seen = latest; window.location.reload(); return; }
    show('New data is ready. Refreshing in ' + left + '…');
    left -= 1;
  }

  function poll() {
    fetch('/api/data-status', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (s) {
        if (!s) return;
        var sig = s.last_at || '';
        busy = !!s.busy;
        if (seen === null) { seen = latest = sig; return; }
        if (sig !== latest) { latest = sig; changedAt = Date.now(); }
      })
      .catch(function () { /* server restarting: try again next time */ });
  }

  document.addEventListener('keydown', function () { lastKeyAt = Date.now(); }, true);
  poll();
  setInterval(poll, POLL_MS);
  setInterval(tick, 1000);
})();
