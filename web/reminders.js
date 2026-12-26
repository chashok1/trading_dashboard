/* On-screen reminders (docs/reminders_logic.md). Loaded on every page by warning_badge.js:
 * a thin bar under the top bar while something is due, and a bell button that opens the list to add / edit / turn off. */
(function () {
  'use strict';
  const API = '/api/reminders';
  const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const PAGES = [['', '(none)'], ['/', 'Dashboard'], ['/actionable', 'Actionable'], ['/portfolio', 'Portfolio'],
    ['/builder', 'Builder'], ['/ref', 'Ref Data'], ['/jobs', 'Jobs'], ['/file-monitor', 'File Monitor']];
  let data = { items: [], tables: [] }, editing = null, bar, bell, dlg;
  const $ = id => dlg.querySelector('#' + id);
  const esc = t => String(t == null ? '' : t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const day = s => { if (!s) return ''; const p = String(s).split('-'); return new Date(p[0], p[1] - 1, p[2]).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }); };

  async function call(url, method, body) {
    const r = await fetch(url, { method: method || 'GET', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(typeof j.detail === 'string' ? j.detail : 'Could not save. Check the fields.');
    return j;
  }
  async function load() {
    try { data = await call(API); } catch (e) { return; }
    drawBar();
    if (dlg.open) drawList();
  }
  async function act(url, method) {
    try { await call(url, method || 'POST'); } catch (e) { $('rmMsg').textContent = e.message; }
    load();
  }

  function ago(r) {
    if (r.days_since_done == null) return '';
    return ' (last done ' + (r.days_since_done === 0 ? 'today' : r.days_since_done === 1 ? 'yesterday' : r.days_since_done + ' days ago') + ')';
  }
  const snooze = id => '<select data-snooze="' + id + '" title="Hide it for a while"><option value="">Snooze</option><option value="1">Until tomorrow</option><option value="3">3 days</option><option value="7">1 week</option></select>';

  function drawBar() {
    const due = data.items.filter(r => r.due);
    bar.hidden = !due.length;
    bell.innerHTML = '&#128276;' + (due.length ? ' ' + due.length : '');
    bell.classList.toggle('rm-has', !!due.length);
    bar.innerHTML = due.map(r => '<span class="rm-item"><span>&#128276; <b>' + esc(r.message) + '</b>' + esc(ago(r)) + '</span>' +
      (r.link_page && r.link_page !== location.pathname ? '<a href="' + esc(r.link_page) + '">Open</a>' : '') +
      '<button data-done="' + r.id + '">Done</button>' + snooze(r.id) + '</span>').join('');
  }

  function every(r) {
    const n = r.every || 1, days = (r.weekdays || '').split(',').filter(Boolean).map(i => DAYS[+i]).join(', ');
    const unit = u => n === 1 ? 'every ' + u : 'every ' + n + ' ' + u + 's';
    if (r.period === 'once') return 'once on ' + day(r.start_date);
    if (r.period === 'after_done') return n + ' days after last done';
    if (r.period === 'daily') return unit('day') + (r.shift === 'skip' ? ' (market days)' : '');
    if (r.period === 'weekly') return unit('week') + (days ? ' on ' + days : '');
    if (r.period === 'yearly') return unit('year') + ' from ' + day(r.start_date);
    const which = r.nth ? ({ '-1': 'last', 1: 'first', 2: 'second', 3: 'third', 4: 'fourth' })[r.nth] + ' ' + (days || 'Mon')
      : r.month_day === -1 ? 'last day' : 'day ' + (r.month_day || +String(r.start_date).slice(8));
    return unit('month') + ', ' + which;
  }

  function drawList() {
    $('rmList').innerHTML = data.items.length ? '<table>' + data.items.map(r =>
      '<tr class="' + (r.active ? '' : 'rm-off') + '"><td><b>' + esc(r.message) + '</b><div class="rm-sub">' + esc(every(r)) +
      (r.check_table ? ' &middot; clears when ' + esc(r.check_table) + ' is updated' : '') + '</div></td><td>' +
      (!r.active ? 'Off' : r.due ? '<b class="rm-due">Due now</b>' : r.snooze_until && r.snooze_until > data.today ? 'Snoozed to ' + esc(day(r.snooze_until))
        : r.next_due ? 'Next: ' + esc(day(r.next_due)) : 'Done') +
      '</td><td class="rm-acts">' + (r.active ? '<button data-done="' + r.id + '">Done</button>' : '') +
      '<button data-edit="' + r.id + '">Edit</button><button data-on="' + r.id + '" data-to="' + (r.active ? 'false' : 'true') + '">' + (r.active ? 'Turn off' : 'Turn on') +
      '</button><button data-del="' + r.id + '">Delete</button></td></tr>').join('') + '</table>'
      : '<p class="rm-sub">No reminders yet.</p>';
  }

  const opts = list => list.map(o => '<option value="' + o[0] + '">' + esc(o[1]) + '</option>').join('');
  function showFields() {
    const p = $('rmPeriod').value, how = $('rmHow').value;
    const show = (id, on) => { $(id).hidden = !on; };
    show('fEvery', p !== 'once');
    show('fHow', p === 'monthly');
    show('fDays', p === 'weekly' || (p === 'monthly' && how === 'nth'));
    show('fNth', p === 'monthly' && how === 'nth');
    show('fMonthDay', p === 'monthly' && how === 'day');
    show('fStart', p !== 'after_done');
    show('fShift', p !== 'after_done');
    $('rmStartLbl').textContent = p === 'once' ? 'Date' : p === 'yearly' ? 'Date each year' : 'Starting';
    $('rmUnit').textContent = { daily: 'day(s)', weekly: 'week(s)', monthly: 'month(s) (3 = quarterly)', yearly: 'year(s)', after_done: 'days' }[p] || '';
  }

  function fill(r) {
    editing = r ? r.id : null;
    $('rmFormTitle').textContent = r ? 'Edit reminder' : 'New reminder';
    $('rmSave').textContent = r ? 'Save' : 'Add';
    $('rmCancel').hidden = !r;
    $('rmMsg').textContent = '';
    r = r || { message: '', period: 'weekly', every: 1, shift: 'same', start_date: data.today };
    $('rmText').value = r.message; $('rmPeriod').value = r.period; $('rmEvery').value = r.every || 1;
    $('rmHow').value = r.nth ? 'nth' : 'day'; $('rmNth').value = r.nth || 1; $('rmMonthDay').value = r.month_day || 1;
    $('rmStart').value = r.start_date || data.today; $('rmShift').value = r.shift;
    $('rmPage').innerHTML = opts(PAGES); $('rmPage').value = r.link_page || '';
    $('rmTable').innerHTML = opts([['', '(none: I click Done)']].concat((data.tables || []).map(t => [t, t])));
    $('rmTable').value = r.check_table || '';
    const on = (r.weekdays || '0').split(',');
    dlg.querySelectorAll('[name=rmDay]').forEach(c => { c.checked = on.includes(c.value); });
    showFields();
  }

  async function save() {
    const p = $('rmPeriod').value, how = $('rmHow').value;
    const days = [...dlg.querySelectorAll('[name=rmDay]:checked')].map(c => c.value).join(',');
    if (!$('rmText').value.trim()) { $('rmMsg').textContent = 'Type what to remind you about.'; return; }
    const prev = data.items.find(r => r.id === editing);
    const body = {
      message: $('rmText').value.trim(), period: p, every: +$('rmEvery').value || 1,
      weekdays: (p === 'weekly' || (p === 'monthly' && how === 'nth')) && days ? days : null,
      month_day: p === 'monthly' && how === 'day' ? +$('rmMonthDay').value || 1 : null,
      nth: p === 'monthly' && how === 'nth' ? +$('rmNth').value : null,
      start_date: $('rmStart').value || null, shift: p === 'after_done' ? 'same' : $('rmShift').value,
      link_page: $('rmPage').value || null, check_table: $('rmTable').value || null, active: prev ? prev.active : true,
    };
    try { await call(editing ? API + '/' + editing : API, editing ? 'PUT' : 'POST', body); } catch (e) { $('rmMsg').textContent = e.message; return; }
    await load(); fill(null);
  }

  function mount() {
    const top = document.querySelector('header.topbar'), controls = document.querySelector('.controls');
    if (!top || !controls) return;
    const css = document.createElement('style');
    css.textContent = '#rmBar{display:flex;flex-wrap:wrap;gap:6px 24px;padding:4px 12px;background:#fef3c7;border-bottom:1px solid #f0d97a;color:#5b4900;font-size:12px}' +
      '#rmBar[hidden]{display:none}.rm-item{display:inline-flex;align-items:center;gap:8px}.rm-item button,.rm-item select{font-size:11px;padding:0 6px;height:20px}' +
      '#rmBell{height:20px;padding:0 6px;font-size:11px;border:1px solid #ccc;border-radius:4px;background:#f5f5f7;cursor:pointer}#rmBell.rm-has{background:#fef3c7;border-color:#f0d97a}' +
      '#rmDlg{width:min(760px,95vw);border:1px solid var(--border,#ddd);border-radius:8px;padding:16px;background:var(--card-bg,#fff);color:var(--text-1,#111);font-size:13px}' +
      '#rmDlg table{width:100%;border-collapse:collapse}#rmDlg td{padding:5px 6px;border-bottom:1px solid var(--border,#eee);vertical-align:top}' +
      '.rm-sub{color:var(--text-3,#777);font-size:11px}.rm-off{opacity:.55}.rm-due{color:#b45309}.rm-acts{white-space:nowrap;text-align:right}.rm-acts button{font-size:11px;margin-left:4px}' +
      '.rm-f{display:flex;align-items:center;gap:8px;margin:6px 0;flex-wrap:wrap}.rm-f[hidden]{display:none!important}.rm-f>span:first-child{width:130px;color:var(--text-2,#555)}';
    document.head.appendChild(css);
    bar = document.createElement('div'); bar.id = 'rmBar'; bar.hidden = true;
    top.insertAdjacentElement('afterend', bar);
    bell = document.createElement('button'); bell.id = 'rmBell'; bell.type = 'button'; bell.title = 'Reminders'; bell.innerHTML = '&#128276;';
    controls.insertBefore(bell, controls.querySelector('#health'));
    dlg = document.createElement('dialog'); dlg.id = 'rmDlg';
    const row = (id, label, inner) => '<div class="rm-f" id="' + id + '"><span>' + label + '</span>' + inner + '</div>';
    dlg.innerHTML = '<div style="display:flex;justify-content:space-between;align-items:center"><h3 style="margin:0">Reminders</h3><button id="rmClose">Close</button></div>' +
      '<div id="rmList" style="margin:10px 0 16px"></div><b id="rmFormTitle">New reminder</b>' +
      row('fText', 'Remind me to', '<input id="rmText" maxlength="200" style="flex:1;min-width:240px">') +
      row('fPeriod', 'How often', '<select id="rmPeriod">' + opts([['once', 'Once'], ['daily', 'Daily'], ['weekly', 'Weekly'], ['monthly', 'Monthly / quarterly'], ['yearly', 'Yearly'], ['after_done', 'Some days after last done']]) + '</select>') +
      row('fEvery', 'Every', '<input id="rmEvery" type="number" min="1" max="999" style="width:70px"><span id="rmUnit"></span>') +
      row('fHow', 'On', '<select id="rmHow">' + opts([['day', 'a day of the month'], ['nth', 'a weekday of the month']]) + '</select>') +
      row('fNth', 'Which one', '<select id="rmNth">' + opts([[1, 'First'], [2, 'Second'], [3, 'Third'], [4, 'Fourth'], [-1, 'Last']]) + '</select>') +
      row('fDays', 'Weekday', DAYS.map((d, i) => '<label><input type="checkbox" name="rmDay" value="' + i + '"> ' + d + '</label>').join('')) +
      row('fMonthDay', 'Day of month', '<select id="rmMonthDay">' + opts(Array.from({ length: 31 }, (_, i) => [i + 1, i + 1]).concat([[-1, 'Last day']])) + '</select>') +
      '<div class="rm-f" id="fStart"><span id="rmStartLbl">Starting</span><input id="rmStart" type="date"></div>' +
      row('fShift', 'On a closed day', '<select id="rmShift">' + opts([['same', 'show it that day'], ['before', 'market day before'], ['after', 'market day after'], ['skip', 'skip it']]) + '</select>') +
      row('fPage', 'Open page (optional)', '<select id="rmPage"></select>') +
      row('fTable', 'Clears itself (optional)', '<select id="rmTable"></select><span class="rm-sub">when this table is updated</span>') +
      '<div class="rm-f"><span></span><button id="rmSave">Add</button><button id="rmCancel" hidden>Cancel</button><span id="rmMsg" style="color:#dc2626"></span></div>';
    document.body.appendChild(dlg);

    bell.onclick = () => { dlg.showModal(); fill(null); load(); };
    $('rmClose').onclick = () => dlg.close();
    $('rmSave').onclick = save;
    $('rmCancel').onclick = () => fill(null);
    $('rmPeriod').onchange = showFields;
    $('rmHow').onchange = showFields;
    [bar, dlg].forEach(el => {
      el.addEventListener('click', e => {
        const d = e.target.dataset;
        if (d.done) act(API + '/' + d.done + '/done');
        else if (d.on) act(API + '/' + d.on + '/active?on=' + d.to);
        else if (d.edit) fill(data.items.find(r => r.id === +d.edit));
        else if (d.del && confirm('Delete this reminder?')) act(API + '/' + d.del, 'DELETE');
      });
      el.addEventListener('change', e => {
        const d = e.target.dataset;
        if (d.snooze && e.target.value) act(API + '/' + d.snooze + '/snooze?days=' + e.target.value);
      });
    });
    load();
    setInterval(() => { if (!document.hidden) load(); }, 5 * 60 * 1000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
})();
