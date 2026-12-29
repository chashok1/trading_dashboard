/* 2026-12-28, user: one list of the stocks that no longer trade, so they can be removed from the TOS watchlists.
 * Data: GET /api/dashboard/not-trading?date=D (etl/not_trading.py). Button #notTradingBtn beside "Missing from TOS". Dashboard only. */
(function () {
  'use strict';
  var data = null;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function rows() { return (data && data.symbols) || []; }
  async function load() {
    var dp = document.getElementById('datePicker');
    try {
      var r = await fetch('/api/dashboard/not-trading' + (dp && dp.value ? '?date=' + encodeURIComponent(dp.value) : ''));
      if (!r.ok) throw new Error('HTTP ' + r.status);
      data = await r.json();
    } catch (e) { data = null; }
    var b = document.getElementById('notTradingCount');
    if (b) b.textContent = data ? '(' + data.count + ')' : '';
  }
  function closeModal() { var m = document.getElementById('notTradingModal'); if (m) m.remove(); }
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeModal(); });

  function copyText(text, btn) {
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); } catch (e) { /* nothing more to do */ }
      ta.remove();
    }
    function done() { var t = btn.textContent; btn.textContent = 'Copied ✓'; setTimeout(function () { btn.textContent = t; }, 1500); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { fallback(); done(); });
    } else { fallback(); done(); }
  }
  async function open() {
    await load();
    closeModal();
    var body = rows().length
      ? '<table class="pm-pop-table"><thead><tr><th>Symbol</th><th>Why</th></tr></thead><tbody>' + rows().map(function (x) {
          return '<tr><td><b>' + esc(x.symbol) + '</b>' + (x.held ? ' <span style="color:#b91c1c;font-weight:700;">you own it</span>' : '') +
            '</td><td>' + esc(x.why) + '</td></tr>';
        }).join('') + '</tbody></table>'
      : '<div class="empty-note">' + (data ? 'Nothing found.' : 'The list could not be loaded.') + '</div>';
    var m = document.createElement('div');
    m.id = 'notTradingModal';
    m.className = 'modal-overlay active';
    m.innerHTML = '<div class="modal-content" style="max-width:520px;"><div class="modal-header"><div><h2 style="margin:0;">Not trading</h2>' +
      '<p style="margin:0;">' + rows().length + ' symbols &middot; look bought out, delisted or halted &middot; check before removing</p></div>' +
      '<button class="close-btn" type="button" aria-label="Close">&times;</button></div>' +
      '<div class="modal-body"><button type="button" id="ntCopy" class="rd-detail-link" style="cursor:pointer;margin-bottom:8px;">Copy symbols</button>' +
      '<div style="max-height:55vh;overflow-y:auto;">' + body + '</div></div></div>';
    document.body.appendChild(m);
    m.addEventListener('click', function (ev) { if (ev.target === m || ev.target.closest('.close-btn')) closeModal(); });
    m.querySelector('#ntCopy').addEventListener('click', function () {
      copyText(rows().map(function (x) { return x.symbol; }).join(', '), this);
    });
  }
  function init() {
    var btn = document.getElementById('notTradingBtn');
    if (!btn) return;
    btn.addEventListener('click', open);
    setTimeout(load, 1500);
    var dp = document.getElementById('datePicker');
    if (dp) dp.addEventListener('change', load);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
