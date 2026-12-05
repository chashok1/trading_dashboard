/* 2026-12-01, user-directed -- Calendar panel, directly below the Themes grid (center column, #calendarBand).
 * Two weeks by default, a Month button for the full month. Mon-Fri only. Click a day for its list under the grid.
 * Data: GET /api/cockpit/calendar?start=&end=&date= (economic releases, expirations, holidays, earnings, month-end window).
 * Which economic types show as labelled chips = the ones picked in the E.IND picker; the rest show as grey dots. Display only. */
(function () {
  'use strict';
  var K_MODE = 'calMode', K_COL = 'calCollapsed';
  var KIND = {
    econ: ['Economic', '#2f6fd0'], fed: ['Fed', '#7b3fc4'], exp: ['Expiration', '#c77a00'],
    own: ['Earnings you own', '#1f8a4c'], earn: ['Other earnings', '#c2418a'], cal: ['Month end', '#0d8a8a'], win: ['Special dates', '#4f46e5'], hol: ['Holiday', '#b23b3b'], note: ['My notes', '#8a6d00']
  };
  // 2026-12-05, user: special dates are coloured by risk -- red = more risk, orange = noisy, green = often supportive.
  var WIN = { WINDOW_OF_WEAKNESS: '#b91c1c', TRIPLE_WITCHING: '#b45309', PRE_EXPIRY_SUPPORT: '#15803d', SANTA_RALLY: '#15803d', NEW_YEAR_MONEY: '#15803d' };
  function winColor(w) { return WIN[w.tag] || KIND.win[1]; }
  var WIN_KEY = 'Special dates: red = more risk, orange = noisy, green = often supportive';
  var ORDER = ['fed', 'econ', 'exp', 'own', 'earn', 'cal'];
  var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], DOW5 = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
  // Collapse state is remembered for the day only: every new day starts expanded (like the Hedgeye panel), then your own choice sticks.
  function todayStr() { return iso(new Date()); }
  function savedCollapsed() { var v = lsGet(K_COL) || '', i = v.indexOf(':'); return i > 0 && v.slice(0, i) === todayStr() && v.slice(i + 1) === '1'; }
  // First open of each day = Month; a choice made that day is remembered ('YYYY-MM-DD:mode'), the next day starts on Month again.
  function savedMode() { var v = lsGet(K_MODE) || '', i = v.indexOf(':'); return i > 0 && v.slice(0, i) === todayStr() && v.slice(i + 1) === '2w' ? '2w' : 'month'; }
  var mode = savedMode(), collapsed = savedCollapsed();
  var anchor = null, data = null, sel = null, seq = 0, focusNew = false;
  // Legend items are filters: a kind clicked off is hidden from the grid and the day list (remembered). Extra keys: dot = grey dots, heavy = MAJOR EVENT badge.
  var hidden = (function () { try { return JSON.parse(lsGet('calHidden') || '{}') || {}; } catch (e) { return {}; } })();
  function vis(k) { return !hidden[k]; }

  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function iso(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function parse(s) { var p = s.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]); }
  function addDays(d, n) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n); }
  function monday(d) { var w = d.getDay(); return addDays(d, w === 0 ? 1 : w === 6 ? 2 : 1 - w); }   // a weekend date shows the coming week
  function isWeekday(d) { return d.getDay() >= 1 && d.getDay() <= 5; }
  // 2 weeks (2026-12-03, user): starts on the weekday before the day shown (yesterday; Friday on a Monday or a weekend), 10 weekdays.
  function twoWeeks(base) {
    var s = addDays(base, -1);
    while (!isWeekday(s)) s = addDays(s, -1);
    var e = s;
    for (var n = 1; n < 10;) { e = addDays(e, 1); if (isWeekday(e)) n++; }
    return { start: s, end: e };
  }
  // "Today" = the real calendar day when the dashboard sits on its latest data (a weekend or a morning before the next load: up to 4 days
  // later), otherwise the date picked. Display only, same idea as the Earnings box.
  function pickDate() {
    var dp = document.getElementById('datePicker'), now = iso(new Date());
    if (!dp || !dp.value) return now;
    var gap = Math.round((parse(now) - parse(dp.value)) / 86400000);
    return gap >= 0 && gap <= 4 ? now : dp.value;
  }

  function range() {
    var base = parse(anchor);
    if (mode === '2w') return twoWeeks(base);
    var first = new Date(base.getFullYear(), base.getMonth(), 1), last = new Date(base.getFullYear(), base.getMonth() + 1, 0);
    var w = last.getDay(), e2 = addDays(last, w === 6 ? -1 : w === 0 ? -2 : 5 - w);   // the Friday of the last week
    return { start: monday(first), end: e2 };
  }
  function weekdays(r) {
    var out = [];
    for (var d = r.start; d <= r.end; d = addDays(d, 1)) if (d.getDay() >= 1 && d.getDay() <= 5) out.push(d);
    return out;
  }
  function title(r) {
    if (mode === 'month') { var b = parse(anchor); return MON[b.getMonth()] + ' ' + b.getFullYear(); }
    return MON[r.start.getMonth()] + ' ' + r.start.getDate() + ' – ' + MON[r.end.getMonth()] + ' ' + r.end.getDate();
  }

  function nameTip(e) { return e.label + (e.alias && e.alias.toLowerCase() !== e.label.toLowerCase() ? ' (' + e.alias + ')' : '') + (e.detail ? ': ' + e.detail.join(', ') : ''); }
  function chip(kind, text, title2) {
    return '<div class="cal-ev" style="--c:' + KIND[kind][1] + '" title="' + esc(title2 || text) + '">' + esc(text) + '</div>';
  }
  function dayTip(k, v) {
    var l = [k];
    if (v.holiday) l.push(v.holiday);
    if (v.early) l.push(v.early);
    (v.window || []).forEach(function (w) { l.push('• ' + w.label + (w.note ? ': ' + w.note : '')); });
    (v.events || []).forEach(function (e) { l.push('• ' + nameTip(e)); });
    (v.notes || []).forEach(function (n) { l.push('- Note: ' + n.text); });
    return l.join('\n');
  }
  // Earnings are plain text, not chips, so the economic releases stand out: stocks you own first (bold green), then the rest (pink).
  function earnHtml(evs) {
    var own = [], oth = [];
    evs.forEach(function (e) { if (e.kind === 'own') own.push(e.symbol || e.label.replace(' earnings', '')); else (e.detail || []).forEach(function (x) { oth.push(x); }); });
    var all = own.length + oth.length, cap = mode === 'month' ? 6 : 10, n = 0, parts = [];
    if (!all) return '';
    own.forEach(function (x) { if (n++ < cap) parts.push('<span class="cal-eo">' + esc(x) + '</span>'); });
    oth.forEach(function (x) { if (n++ < cap) parts.push('<span class="cal-ex">' + esc(x) + '</span>'); });
    if (all > cap) parts.push('<span class="cal-more">+' + (all - cap) + '</span>');
    return '<div class="cal-earn" title="' + esc('Earnings: ' + own.concat(oth).join(', ')) + '">' + parts.join(' ') + '</div>';
  }
  function cellHtml(d, r, today, inMonth) {
    var k = iso(d), v = (data && data.days && data.days[k]) || { events: [] };
    var cls = 'cal-day' + (k === today ? ' cal-today' : '') + (k < today ? ' cal-past' : '') + (!inMonth ? ' cal-out' : '') +
      (v.holiday ? ' cal-hol' : '') + (k === sel ? ' cal-sel' : '');
    var cap = mode === 'month' ? 3 : 5;
    var evs = (v.events || []).filter(function (e) { return vis(e.kind); });
    var picked = evs.filter(function (e) { return e.picked && e.kind !== 'own' && e.kind !== 'earn'; }).sort(function (a, b) { return ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind); });
    var earnH = earnHtml(evs.filter(function (e) { return e.kind === 'own' || e.kind === 'earn'; }));
    var dots = vis('dot') ? evs.filter(function (e) { return !e.picked; }) : [];   // releases not shown as chips: one dot each, its name on hover
    var chips = picked.slice(0, cap).map(function (e) { return chip(e.kind, e.label, nameTip(e)); }).join('');
    if (vis('hol')) { if (v.holiday) chips = chip('hol', v.holiday) + chips; else if (v.early) chips = chip('hol', v.early) + chips; }
    if (vis('note')) chips = (v.notes || []).map(function (n) { return chip('note', n.text, 'Note: ' + n.text); }).join('') + chips;   // 2026-12-02: your own notes first
    var win = vis('win') && v.window ? '<div class="cal-win">' + v.window.map(function (w) { return '<span style="color:' + winColor(w) + '">' + esc(w.label) + '</span>'; }).join(' · ') + '</div>' : '';
    var more = picked.length > cap ? '<div class="cal-more">+' + (picked.length - cap) + ' more</div>' : '';
    var dotsHtml = dots.length ? '<div class="cal-dots">' + dots.slice(0, 9).map(function (e) { return '<span title="' + esc(nameTip(e)) + '"></span>'; }).join('') + '</div>' : '';
    var label = mode === '2w' ? DOW[d.getDay()] + ', ' + MON[d.getMonth()] + ' ' + d.getDate() : ((d.getDate() === 1 || (k === iso(r.start)) ? MON[d.getMonth()] + ' ' : '') + d.getDate());
    return '<div class="' + cls + '" data-d="' + k + '" title="' + esc(dayTip(k, v)) + '"><div class="cal-dn"><span class="cal-dl">' + label + dotsHtml + '</span>' +
      (v.heavy && vis('heavy') ? '<span class="cal-heavy">MAJOR EVENT</span>' : (k === today ? '<small>today</small>' : '')) + '<span class="cal-plus" data-plus="1" title="Add a note or event">+</span></div>' + win + chips + more + earnH + '</div>';
  }

  // 2026-12-02, user: a day's full list + your notes open in a pop-up beside the day (no panel under the grid). The "+" in a day box opens it
  // with the cursor in the new-note field.
  function placePop() {
    var el = document.getElementById('calPop');
    if (!el || !sel) return;
    var cell = document.querySelector('#calendarBody .cal-day[data-d="' + sel + '"]');
    if (!cell) return;
    var r = cell.getBoundingClientRect(), w = el.offsetWidth, h = el.offsetHeight;
    var left = Math.min(Math.max(8, r.left), window.innerWidth - w - 8), top = r.bottom + 4;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 4);
    el.style.left = left + 'px'; el.style.top = top + 'px';
  }
  function renderPop(today) {
    var el = document.getElementById('calPop');
    var cell = sel ? document.querySelector('#calendarBody .cal-day[data-d="' + sel + '"]') : null;
    if (!cell) { if (el) el.remove(); return; }
    var keep = (el && el.getAttribute('data-d') === sel && document.getElementById('calNewNote')) ? document.getElementById('calNewNote').value : '';
    if (!el) {
      el = document.createElement('div'); el.id = 'calPop'; el.className = 'cal-pop';
      el.addEventListener('click', onClick); el.addEventListener('keydown', onNoteKey); el.addEventListener('change', onNoteChange);
      document.body.appendChild(el);
    }
    el.setAttribute('data-d', sel);
    el.innerHTML = '<button type="button" class="cal-btn cal-pop-x" data-pclose="1" title="Close (Esc)">&times;</button>' + detailHtml(today);
    var nn = document.getElementById('calNewNote');
    if (nn && keep) nn.value = keep;
    placePop();
    if (focusNew) { focusNew = false; if (nn) nn.focus(); }
  }

  function detailHtml(today) {
    if (!sel) return '';
    var v = (data && data.days && data.days[sel]) || { events: [] }, d = parse(sel);
    var diff = Math.round((d - parse(today)) / 86400000);
    var rel = diff === 0 ? 'today' : diff > 0 ? 'in ' + diff + ' day' + (diff === 1 ? '' : 's') : Math.abs(diff) + ' day' + (diff === -1 ? '' : 's') + ' ago';
    var h = '<div class="cal-dtl"><div class="cal-dtl-h"><b>' + DOW[d.getDay()] + ', ' + MON[d.getMonth()] + ' ' + d.getDate() + '</b><span>' + rel + '</span></div>';
    if (v.heavy && vis('heavy')) h += '<div class="cal-warn"><b>Major event day.</b> Big releases or a Fed meeting land together. Prices can move more than usual.</div>';
    if (v.holiday && vis('hol')) h += '<div class="cal-row"><i style="--c:' + KIND.hol[1] + '"></i>' + esc(v.holiday) + '</div>';
    if (v.early && vis('hol')) h += '<div class="cal-row"><i style="--c:' + KIND.hol[1] + '"></i>' + esc(v.early) + '</div>';
    if (vis('win')) (v.window || []).forEach(function (w) {
      h += '<div class="cal-row"><i style="--c:' + winColor(w) + '"></i><b style="color:' + winColor(w) + '">' + esc(w.label) + '</b>' + (w.note ? ' <span class="cal-r">' + esc(w.note) + '</span>' : '') + '</div>';
    });
    ORDER.forEach(function (kind) {
      (v.events || []).filter(function (e) { return e.kind === kind && vis(kind); }).forEach(function (e) {
        var det = (e.detail || (e.alias && e.alias.toLowerCase() !== e.label.toLowerCase())) ? ' <span class="cal-r">' + esc(e.detail ? e.detail.join(', ') : e.alias) + '</span>' : '';
        h += '<div class="cal-row' + (e.picked ? '' : ' cal-dim') + '"><i style="--c:' + KIND[kind][1] + '"></i>' + esc(e.label) + det +
          (e.picked ? '' : ' <span class="cal-r">not in your picks</span>') + '</div>';
      });
    });
    if (vis('note')) (v.notes || []).forEach(function (n) {
      h += '<div class="cal-row"><i style="--c:' + KIND.note[1] + '"></i><input class="cal-ninp" type="text" maxlength="300" data-nid="' + n.id + '" value="' + esc(n.text) + '" title="Edit the note, then press Enter or click away">' +
        '<button type="button" class="cal-btn" data-ndel="' + n.id + '" title="Delete this note">Delete</button></div>';
    });
    h += '<div class="cal-row"><i style="--c:' + KIND.note[1] + '"></i><input class="cal-ninp" id="calNewNote" type="text" maxlength="300" placeholder="+ Add a note or event for this day">' +
      '<button type="button" class="cal-btn" data-nadd="1">Add</button></div>';
    if (!(v.events || []).filter(function (e) { return vis(e.kind); }).length && !(v.notes || []).length && !v.holiday && !v.early && !v.window) h += '<div class="cal-row cal-dim">Nothing scheduled.</div>';
    return h + '</div>';
  }

  // 2026-12-04, user: while the panel is collapsed its header bar shows today's first two events (hover = the full day; click = open the panel).
  var hdrDay = null;   // {d, v} of "today", kept so browsing to another month doesn't blank the header
  function renderHdr() {
    var el = document.getElementById('calendarHdrToday');
    if (!el) return;
    var today = pickDate();
    if (data && data.start <= today && today <= data.end) hdrDay = { d: today, v: (data.days && data.days[today]) || { events: [] } };
    if (!collapsed || !hdrDay || hdrDay.d !== today) { el.innerHTML = ''; el.removeAttribute('title'); return; }
    var v = hdrDay.v, d = parse(today), items = [];
    if (vis('hol') && (v.holiday || v.early)) items.push(['hol', v.holiday || v.early]);
    if (vis('note')) (v.notes || []).forEach(function (n) { items.push(['note', n.text]); });
    // order: releases you picked, then earnings of stocks you own, then the other releases; other companies' earnings are left to the hover
    var rank = function (e) { return e.kind === 'own' ? 1 : e.picked ? 0 : 2; };
    (v.events || []).filter(function (e) { return e.kind !== 'earn' && vis(e.kind) && (e.picked || e.kind === 'own' || vis('dot')); })
      .sort(function (a, b) { return rank(a) - rank(b) || ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind); })
      .forEach(function (e) { items.push([e.kind, e.label]); });
    var h = '<b>' + (today === iso(new Date()) ? 'Today' : MON[d.getMonth()] + ' ' + d.getDate()) + ':</b>';
    h += items.slice(0, 2).map(function (x) { return '<span class="cal-hev" style="--c:' + KIND[x[0]][1] + '">' + esc(x[1]) + '</span>'; }).join('');
    if (!items.length) h += '<span class="cal-hnone">nothing scheduled</span>';
    if (items.length > 2) h += '<span class="cal-hnone">+' + (items.length - 2) + '</span>';
    if (v.heavy && vis('heavy')) h += '<span class="cal-heavy">MAJOR EVENT</span>';
    el.innerHTML = h;
    el.title = dayTip(today, v);
  }

  function render() {
    renderHdr();
    var host = document.getElementById('calendarBody');
    if (!host) return;
    var r = range(), today = pickDate(), base = parse(anchor);
    var ctl = document.getElementById('calendarCtl');
    if (ctl) ctl.innerHTML = '<button type="button" class="cal-btn" data-nav="-1" title="Earlier">&lsaquo;</button>' +
      '<span class="cal-title">' + esc(title(r)) + '</span>' +
      '<button type="button" class="cal-btn" data-nav="1" title="Later">&rsaquo;</button>' +
      '<button type="button" class="cal-btn" data-nav="0">Today</button>' +
      '<button type="button" class="cal-btn' + (mode === '2w' ? ' on' : '') + '" data-mode="2w">2 weeks</button>' +
      '<button type="button" class="cal-btn' + (mode === 'month' ? ' on' : '') + '" data-mode="month">Month</button>';
    // 2 weeks = one strip of 10 weekdays, each headed 'Mon, Nov 30' (no Mon-Fri header row); Month keeps the 5-column grid + header row.
    var grid = mode === '2w' ? '' : DOW5.map(function (x) { return '<div class="cal-dow">' + x + '</div>'; }).join('');
    weekdays(r).forEach(function (d) { grid += cellHtml(d, r, today, mode === '2w' || d.getMonth() === base.getMonth()); });
    var lg = document.getElementById('calendarLegend');
    var LT = ' title="Click to hide or show"';
    if (lg) lg.innerHTML = ['econ', 'fed', 'exp', 'win', 'own', 'earn', 'cal', 'hol', 'note'].map(function (k) {
      if (k === 'win') return '<span class="cal-lg' + (vis(k) ? '' : ' off') + '" data-kind="win" title="' + WIN_KEY + '. Click to hide or show"><i style="--c:#b91c1c"></i><i style="--c:#b45309"></i><i style="--c:#15803d"></i>' + KIND[k][0] + '</span>';
      return '<span class="cal-lg' + (vis(k) ? '' : ' off') + '" data-kind="' + k + '"' + LT + '><i style="--c:' + KIND[k][1] + '"></i>' + KIND[k][0] + '</span>';
    }).join('') + '<span class="cal-lg' + (vis('dot') ? '' : ' off') + '" data-kind="dot"' + LT + '><i class="cal-dt"></i>Other releases (hover)</span>' +
      '<span class="cal-lg' + (vis('heavy') ? '' : ' off') + '" data-kind="heavy"' + LT + '><b class="cal-heavy">MAJOR EVENT</b></span>' +
      (Object.keys(hidden).length ? '<span class="cal-clear" data-clear="1" title="Show everything again">Clear</span>' : '');
    host.innerHTML = '<div class="cal-grid' + (mode === '2w' ? ' cal-strip' : '') + '">' + grid + '</div>';
    renderPop(today);
  }

  async function load() {
    var host = document.getElementById('calendarBody');
    if (!host) return;
    var my = ++seq;
    if (!anchor) anchor = pickDate();
    var r = range();
    try {
      var res = await fetch('/api/cockpit/calendar?start=' + iso(r.start) + '&end=' + iso(r.end) + ((document.getElementById('datePicker') || {}).value ? '&date=' + encodeURIComponent(document.getElementById('datePicker').value) : ''));
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var j = await res.json();
      if (my !== seq) return;
      data = j;
      render();
    } catch (e) {
      if (my === seq) host.innerHTML = '<div class="msr-loading">Calendar unavailable.</div>';
    }
  }

  // 2026-12-02, user: your own notes / events on any day (stored in user_calendar_note, kept until you delete them)
  function noteCall(url, method, body) {
    return fetch(url, { method: method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); });
  }
  function addNote() {
    var inp = document.getElementById('calNewNote');
    var txt = inp ? inp.value.trim() : '';
    if (!sel || !txt) return;
    noteCall('/api/cockpit/calendar/notes', 'POST', { date: sel, text: txt }).then(load).catch(function () { if (inp) inp.style.borderColor = '#dc2626'; });
  }
  function onNoteKey(ev) {
    if (ev.key !== 'Enter' || !ev.target.classList || !ev.target.classList.contains('cal-ninp')) return;
    ev.preventDefault();
    if (ev.target.id === 'calNewNote') addNote(); else ev.target.blur();
  }
  function onNoteChange(ev) {
    var i = ev.target;
    if (!i.classList || !i.classList.contains('cal-ninp') || !i.getAttribute('data-nid')) return;
    var txt = i.value.trim();
    if (!txt) { load(); return; }
    noteCall('/api/cockpit/calendar/notes/' + i.getAttribute('data-nid'), 'PATCH', { text: txt }).then(load).catch(function () { i.style.borderColor = '#dc2626'; });
  }

  function onClick(ev) {
    var t = ev.target;
    if (t.closest('[data-pclose]')) { sel = null; render(); return; }
    var pl = t.closest('[data-plus]');
    if (pl) { var pc = pl.closest('.cal-day'); if (pc) { sel = pc.getAttribute('data-d'); focusNew = true; render(); } return; }
    var nd = t.closest('[data-ndel]');
    if (nd) { noteCall('/api/cockpit/calendar/notes/' + nd.getAttribute('data-ndel'), 'DELETE').then(load); return; }
    if (t.closest('[data-nadd]')) { addNote(); return; }
    if (t.closest('[data-clear]')) { hidden = {}; lsSet('calHidden', '{}'); render(); return; }
    var lk = t.closest('[data-kind]');
    if (lk) { var kk = lk.getAttribute('data-kind'); hidden[kk] = !hidden[kk]; if (!hidden[kk]) delete hidden[kk]; lsSet('calHidden', JSON.stringify(hidden)); render(); return; }
    var nav = t.closest('[data-nav]');
    if (nav) {
      var n = +nav.getAttribute('data-nav'), b = parse(anchor);
      if (n === 0) anchor = pickDate();
      else if (mode === '2w') anchor = iso(addDays(b, 7 * n));
      else anchor = iso(new Date(b.getFullYear(), b.getMonth() + n, 1));
      sel = null; data = null; render(); load(); return;
    }
    var m = t.closest('[data-mode]');
    if (m) { mode = m.getAttribute('data-mode'); lsSet(K_MODE, todayStr() + ':' + mode); sel = null; anchor = pickDate(); data = null; render(); load(); return; }
    var c = t.closest('.cal-day');
    if (c) { var k = c.getAttribute('data-d'); sel = sel === k ? null : k; render(); }
  }

  function init() {
    var host = document.getElementById('calendarBody');
    if (!host) return;
    var band = document.getElementById('calendarBand') || host;
    band.addEventListener('click', onClick);
    band.addEventListener('keydown', onNoteKey);
    document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape' && sel) { sel = null; render(); } });
    document.addEventListener('click', function (ev) {      // a click anywhere outside the pop-up and the day boxes closes it
      // the grid / pop-up may already have been redrawn by their own click handler, so judge by the click's original path, not ev.target
      var inside = (ev.composedPath ? ev.composedPath() : []).some(function (n) { return n && (n.id === 'calPop' || n.id === 'calendarBand'); });
      if (sel && !inside) { sel = null; render(); }
    });
    window.addEventListener('scroll', placePop, true);
    window.addEventListener('resize', placePop);
    band.addEventListener('change', onNoteChange);
    var tg = document.getElementById('calendarToggle');
    function applyCollapse() {
      host.style.display = collapsed ? 'none' : '';
      band.classList.toggle('cal-collapsed', collapsed);
      renderHdr();
      if (tg){ tg.innerHTML = collapsed ? '&#9652;' : '&#9662;'; tg.setAttribute('aria-label', (collapsed ? 'Expand' : 'Collapse') + ' Calendar panel'); }
    }
    function toggle() { collapsed = !collapsed; lsSet(K_COL, todayStr() + ':' + (collapsed ? '1' : '0')); applyCollapse(); }
    if (tg) tg.addEventListener('click', toggle);
    var ht = document.getElementById('calendarHdrToday');
    if (ht) ht.addEventListener('click', function () { if (collapsed) toggle(); });
    applyCollapse();
    var dp = document.getElementById('datePicker');
    if (dp) dp.addEventListener('change', function () { anchor = pickDate(); sel = null; load(); });
    var rb = document.getElementById('refreshBtn');
    if (rb) rb.addEventListener('click', function () { setTimeout(load, 300); });
    setTimeout(function () { anchor = pickDate(); load(); }, 900);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
