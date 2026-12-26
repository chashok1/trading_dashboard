/* positives.js -- Positives panel under the Risk Dial (#positivesBody). Reads GET /api/cockpit/positives.
 * Styled with the Risk Dial's own classes (rd-gauge-row / rd-quiet-toggle / rd-quiet-list): active signs show as rows,
 * inactive ones hide behind the toggle. Display only: never changes the Risk Dial score or any action. */
(function () {
  'use strict';
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  window.loadPositives = async function (date) {
    var body = document.getElementById('positivesBody');
    if (!body) return;
    try {
      var r = await fetch('/api/cockpit/positives' + (date ? '?date=' + encodeURIComponent(date) : ''));
      var j = await r.json();
      // 2026-12-26, user: most points first (equal points keep their usual order)
      var items = (j.items || []).slice().sort(function (a, b) { return (b.points || 0) - (a.points || 0); });
      var on = items.filter(function (it) { return it.on; });
      var off = items.filter(function (it) { return !it.on; });
      var tip = function (it) {
        var p = it.points ? it.points + (it.points > 1 ? ' points' : ' point') : 'No points (information only)';
        return [it.text, it.history, p].filter(Boolean).join('\n');
      };
      var rows = on.map(function (it) {
        // 2026-11-25, user: "oversold" rows are a warning (stocks often fall further first), never the green tick.
        var warn = /oversold$/.test(it.key);
        return '<div class="rd-gauge-row ' + (warn ? 'sev-warn' : 'sev-pos') + '" title="' + esc(tip(it)) + '">' +
          '<span class="rd-rail"></span><span class="rd-wt"' + (it.points ? '' : ' style="background:transparent; color:var(--ok); border:1px dashed var(--ok);"') + '>' + it.points + '</span>' +
          '<span class="rd-gauge-text"><strong>' + (warn ? '&#9888; ' : '') + esc(it.title) + '</strong> — <span class="rd-desc">' + esc(it.text) + '</span></span></div>';
      }).join('');
      var quiet = off.map(function (it) {
        return '<span class="rd-q-item" title="' + esc(tip(it)) + '">' + '<strong>' + esc(it.title) + ':</strong> ' + esc(it.text) + '</span>';
      }).join('');
      var head = '<div style="font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:0.6px; color:var(--ok); margin-bottom:4px; padding-right:16px;" ' +
        'title="Points of the signs that are on. 0 none, 1-2 weak, 3-4 fair, 5 or more strong. A rough guide, not a forecast. It does not change the Risk Dial.">' +
        'Good signs &middot; ' + j.points + ' ' + (j.points === 1 ? 'point' : 'points') + ' (' + esc(j.level) + ')</div>';
      // the short form shown under the Risk Dial's CLEAR/CAUTION word
      var word = String(j.level || '').replace(/^./, function (c) { return c.toUpperCase(); });
      window.positivesSummary = { text: 'Positive Signs: ' + word, title: 'Good signs: ' + j.points + (j.points === 1 ? ' point' : ' points') };
      var note = document.getElementById('rdPosNote');
      if (note) { note.textContent = window.positivesSummary.text; note.title = window.positivesSummary.title; }
      body.innerHTML = head +
        '<div class="rd-gauge-list">' + rows + '</div>' +
        '<div class="rd-bottom-row"><span class="rd-quiet-toggle" onclick="document.getElementById(\'posQuietList\').classList.toggle(\'open\')">' +
        'Positives not active (' + off.length + ')</span></div>' +
        '<div class="rd-quiet-list" id="posQuietList">' + quiet + '</div>';
    } catch (e) {
      console.error('positives failed:', e);
      body.innerHTML = '<div class="ev-fail">&#9888; Positives unavailable.</div>';
    }
  };
})();
