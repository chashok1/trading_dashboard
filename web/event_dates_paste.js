// 2026-12-05 -- paste-in event dates on the /ref screen (table ref_calendar_event): Fed meeting, CPI, jobs report ...
// Preview first, then Apply. Only adds dates; never deletes.
(function () {
  const TABLE = 'ref_calendar_event';
  const CATS = [['Fed Meeting', 'Fed meeting'], ['CPI MoM', 'Inflation report (CPI)'], ['NFP', 'Jobs report'], ['FMOC Minutes', 'Fed minutes'],
    ['PCE', 'PCE'], ['GDP', 'GDP'], ['PPI', 'PPI'], ['Retail Sales', 'Retail sales']];
  const btn = document.createElement('button');
  btn.id = 'eventDatesBtn';
  btn.textContent = 'Paste event dates';
  btn.style.display = 'none';
  const host = document.getElementById('reloadBtn');
  host.parentNode.insertBefore(btn, host);

  const dlg = document.createElement('dialog');
  dlg.style.cssText = 'width:min(560px,95vw);border:1px solid var(--border);border-radius:8px;padding:16px;background:var(--card-bg);color:var(--text-1)';
  dlg.innerHTML =
    '<h3 style="margin:0 0 6px">Add event dates</h3>' +
    '<div style="color:var(--text-2);font-size:13px;margin-bottom:8px">Pick the event, then paste one date per line, e.g. <code>2028-01-26</code>, <code>1/26/2028</code> or <code>Jan 26, 2028</code>. For a two-day Fed meeting use the decision day.</div>' +
    '<select id="edCat">' + CATS.map(c => '<option value="' + c[0] + '">' + c[1] + '</option>').join('') + '</select>' +
    '<textarea id="edText" rows="9" style="width:100%;font-family:monospace;box-sizing:border-box;margin-top:8px"></textarea>' +
    '<div id="edOut" style="margin:8px 0;font-size:13px;max-height:240px;overflow:auto"></div>' +
    '<div style="display:flex;gap:8px;justify-content:flex-end"><button id="edPreview">Preview</button><button id="edApply" disabled>Apply</button><button id="edClose">Close</button></div>';
  document.body.appendChild(dlg);
  const $ = id => dlg.querySelector('#' + id);
  const esc = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;');

  async function send(apply) {
    const r = await fetch('/api/ref/event-dates/import', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ category: $('edCat').value, text: $('edText').value, apply }) });
    const res = await r.json();
    if (!res.ok) {
      $('edOut').innerHTML = '<div style="color:#dc2626">' + res.errors.map(e => '<div>' + esc(e) + '</div>').join('') + '</div>';
      $('edApply').disabled = true; return;
    }
    const n = res.rows.filter(x => x.new).length;
    $('edOut').innerHTML = '<b>' + (res.applied ? 'Saved: ' : 'Will add: ') + n + ' new, ' + (res.rows.length - n) + ' already saved</b><ul style="margin:4px 0">' +
      res.rows.map(x => '<li' + (x.new ? '' : ' style="color:var(--text-3)"') + '>' + x.day + ' ' + x.date + (x.new ? '' : ' (already saved)') + '</li>').join('') + '</ul>';
    $('edApply').disabled = !!res.applied || n === 0;
    if (res.applied && typeof loadTable === 'function' && state.currentTable === TABLE) loadTable(TABLE);
  }

  btn.onclick = () => dlg.showModal();
  $('edClose').onclick = () => dlg.close();
  $('edPreview').onclick = () => send(false);
  $('edApply').onclick = () => send(true);
  $('edText').oninput = $('edCat').onchange = () => { $('edApply').disabled = true; };
  window.eventDatesSync = name => { btn.style.display = name === TABLE ? '' : 'none'; };
})();
