/* Trading Dashboard - frontend logic.
   Six-band daily risk cockpit (TASK_133): Risk Dial, What changed, Regime,
   Factor scorecard, Shortlist, Housekeeping. The old ticker-grid landing
   screen (SECTIONS/renderTickerGrid/loadTickers/etc.) was retired here --
   see docs/dashboard_cockpit_design.md. */

const state = {
  date: null,
  anchorDate: null,
  housekeepingOk: true,
  txnFeedGapCount: 0,
  // 2026-08-09 -- Cockpit Accounts filter (Sector/Asset Class/Style grids,
  // the "second column"). Empty array = all accounts (default, matches
  // today's behavior exactly -- reads the pre-computed nightly table).
  // Non-empty = live per-account recompute via GET /api/cockpit/factor-
  // scorecard's `accounts` param. account_number values (ref_accounts.
  // account_number), not short_name -- that's what the backend filter
  // matches on.
  catAccounts: [],
  // 2026-10-16, user-directed: SECOND account selection (#sideAccountFilter, top of the right column). Drives the P&L / Asset
  // Allocation / Macro Stance / Sector / Concentration graphs and the Accounts rail; catAccounts now drives only the 3 grids.
  sideAccounts: [],
  // account_number -> account_tag (short_name) map, populated by
  // loadCatAccountFilter() -- lets loadCumPnlSnapshot() match state.
  // catAccounts (account_number values) against /api/portfolio/summary's
  // by_account entries, which only carry account_tag/account (a composed
  // display string for Fidelity, not account_number), not account_number
  // itself.
  accountTagByNumber: {},
  // 2026-08-09 -- Market View Source filter. null = default (Hedgeye quad
  // outlook, ref_quad_outlook); one of RR/CALL/ETF/II/SSS/PS = that
  // source's own per-symbol calls instead (drv_source_standing). User:
  // "add a filter above those graphs for filtering by source."
  marketViewSource: null,
};
// 2026-08-09 BUGFIX -- `state` is declared with top-level `const` in this
// classic (non-module) script, which does NOT attach it to `window` (only
// `var`/function declarations do -- a `let`/`const` top-level binding
// lives in the script's lexical scope, reachable by bare name `state`
// within this file, but window.state is a DIFFERENT, unrelated lookup).
// risk_gauge_modal.js (and any other later-loaded script) reads
// window.state.date/window.state.catAccounts to filter its own fetches --
// window.state has been `undefined` this whole time, so those reads
// silently short-circuited to falsy and the date/accounts params were
// silently omitted, not applied. Never surfaced as visibly wrong because
// omitting `date` defaults to the anchor anyway, usually the date being
// viewed regardless. User: "popups on the my accounts not considering the
// filters (ex: one account)" surfaced it.
window.state = state;

// ---------- helpers ----------

const $ = (id) => document.getElementById(id);

// 2026-09-23 -- generic collapse/expand wiring for a header-bar button
// (.msr-sort-btn) + the body div it controls -- localStorage-persisted, own
// key per caller. Same behavior as web/market_read.js's _wireSectionToggle,
// duplicated here rather than shared across files (small, self-contained,
// no cross-file dependency needed for 2 call sites).
function _wireCollapseToggle(btnId, bodyId, storageKey, title) {
  const btn = $(btnId), body = $(bodyId);
  if (!btn || !body) return;
  const apply = (collapsed) => {
    body.style.display = collapsed ? 'none' : '';
    btn.innerHTML = collapsed ? '&#9652;' : '&#9662;';
    btn.setAttribute('aria-label', (collapsed ? 'Expand' : 'Collapse') + ' ' + title + ' panel');
  };
  apply(localStorage.getItem(storageKey) === '1');
  btn.addEventListener('click', () => {
    const collapsed = body.style.display !== 'none';
    localStorage.setItem(storageKey, collapsed ? '1' : '0');
    apply(collapsed);
  });
}

function _wireMixToggle() {
  const btn = $('sideMixToggle'), body = $('dashPortfolioMixSection');
  if (!btn || !body) return;
  const apply = (c) => { body.classList.toggle('mix-off', c); btn.innerHTML = c ? '&#9652;' : '&#9662;'; };
  apply(localStorage.getItem('sideMix_collapsed') === '1');
  btn.addEventListener('click', () => {
    const c = !body.classList.contains('mix-off');
    localStorage.setItem('sideMix_collapsed', c ? '1' : '0');
    apply(c);
    if (!c) loadDashPortfolioMix();   // redraw: legends are measured while visible
  });
}

function fmtNum(v, digits = 2) {
  if (v === null || v === undefined || v === '') return '';
  const n = Number(v);
  if (!Number.isFinite(n)) return '';
  return n.toLocaleString(undefined, {
    minimumFractionDigits: digits, maximumFractionDigits: digits,
  });
}

function fmtInt(v) {
  if (v === null || v === undefined || v === '') return '';
  const n = Number(v);
  if (!Number.isFinite(n)) return '';
  return Math.round(n).toLocaleString();
}

function fmtPct(v, digits = 2) {
  if (v === null || v === undefined || v === '') return '';
  const n = Number(v);
  if (!Number.isFinite(n)) return '';
  return n.toFixed(digits) + '%';
}

function fmtDate(d) {
  // Concise MM/DD. Tolerates 'YYYY-MM-DD', ISO datetimes, or Date objects.
  if (!d) return '';
  const s = String(d).slice(0, 10);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[2]}/${m[3]}`;
  // Fallback: try Date parse
  const dt = new Date(d);
  if (!isNaN(dt)) {
    const mm = String(dt.getMonth() + 1).padStart(2, '0');
    const dd = String(dt.getDate()).padStart(2, '0');
    return `${mm}/${dd}`;
  }
  return s;
}

function signClass(v) {
  if (v === null || v === undefined || v === '') return '';
  const n = Number(v);
  if (!Number.isFinite(n)) return '';
  if (n > 0) return 'pos';
  if (n < 0) return 'neg';
  return '';
}

// Normalize an outlook value (BULLISH / BEARISH / NEUTRAL / 0 / Bullish / etc.)
// Returns { cls, label } where cls is the CSS class suffix and label is what to display.
function normOutlook(v) {
  if (v === null || v === undefined || v === '') return { cls: '', label: '' };
  const raw = String(v).trim();
  const upper = raw.toUpperCase();
  // Map common alternate forms
  if (upper === '0' || upper === 'N' || upper === 'NEUTRAL' || upper === 'NEU') {
    return { cls: 'NEUTRAL', label: 'NEUTRAL' };
  }
  if (upper.startsWith('BULL') || upper === '+' || upper === 'POS' || upper === 'POSITIVE' || upper === 'UP') {
    return { cls: 'BULLISH', label: 'BULLISH' };
  }
  if (upper.startsWith('BEAR') || upper === '-' || upper === 'NEG' || upper === 'NEGATIVE' || upper === 'DN' || upper === 'DOWN') {
    return { cls: 'BEARISH', label: 'BEARISH' };
  }
  // Unknown — fall through with whatever we got, stripped to alnum for safe class name
  return { cls: upper.replace(/[^A-Z0-9]/g, ''), label: raw };
}

function outlookCell(td, value) {
  const { cls, label } = normOutlook(value);
  td.className = 'text';
  td.innerHTML = label ? `<span class="signal-${cls}">${label}</span>` : '';
}

// fetchJson is provided by _common.js (window.fetchJson).

// ---------- date picker ----------

async function loadDates() {
  const dates = await fetchJson('/api/dates');
  const sel = $('datePicker');
  sel.innerHTML = '';
  for (const d of dates) {
    const opt = document.createElement('option');
    // value stays as full ISO so the API gets YYYY-MM-DD; label is concise.
    opt.value = d; opt.textContent = fmtDate(d);
    sel.appendChild(opt);
  }
  state.date = dates[0] || null;
  if (state.date) sel.value = state.date;
  { const _fd = $('footDate'); if (_fd) _fd.textContent = state.date ? fmtDate(state.date) : '—'; }
}

// ---------- economic indicators ----------
// 2026-08-10 -- loadEarnings()/#eventBand removed: it was a strict subset
// of this same endpoint's own data (both ultimately read ref_calendar_event;
// this query already includes every market-structure row -- Fed Meeting,
// FOMC Minutes, expiration, etc -- unfiltered, on top of the econ releases),
// so every one of those rows was rendering in both grids. limit bumped
// 20 -> 40 to cover what the merged-away Event grid used to show on its
// own. User: "Are the entries in panels (INDICATOR and EVENT grids)
// duplicated? Can we merge those two?" -> "Merge into one grid."

// 2026-08-14 -- Actual column: click a cell (or its "+" placeholder when
// empty) to enter/edit a user-supplied reading for that indicator+date,
// saved via PUT /api/dashboard/econ-indicators/actual (ref_indicator_actual
// -- generic by indicator+date, not ISM-specific). Delegated on the tbody
// (bound once, like other click-to-edit patterns in this codebase) so it
// survives every re-render. User: "i need a way to enter this data from
// EVENT panel both in dashboard and actionable screens. I don't want to go
// /ref screen."
function _econActualCellHtml(r) {
  const ind = escapeHtml(r.indicator || '');
  const dt = r.indicator_date || '';
  const val = r.actual != null ? escapeHtml(String(r.actual)) : '';
  const display = r.actual != null ? escapeHtml(String(r.actual)) : '<span class="econ-actual-add">+</span>';
  return `<td class="num econ-actual-cell" data-ind="${ind}" data-date="${dt}" data-val="${val}" title="Click to enter the actual reading">${display}</td>`;
}
function _wireEconActualEdit(tbody) {
  if (tbody._econActualWired) return;
  tbody._econActualWired = true;
  tbody.addEventListener('click', e => {
    const cell = e.target.closest('.econ-actual-cell');
    if (!cell || cell.querySelector('input')) return;
    const cur = cell.getAttribute('data-val') || '';
    cell.innerHTML = `<input type="text" inputmode="decimal" class="econ-actual-input" value="${escapeHtml(cur)}">`;
    const input = cell.querySelector('input');
    input.focus();
    input.select();
    const save = async () => {
      const raw = input.value.trim();
      const actual = raw === '' ? null : Number(raw);
      if (raw !== '' && Number.isNaN(actual)) { input.focus(); return; }
      try {
        await fetchJson('/api/dashboard/econ-indicators/actual', {
          method: 'PUT',
          body: JSON.stringify({ indicator: cell.getAttribute('data-ind'), indicator_date: cell.getAttribute('data-date'), actual }),
        });
      } catch (err) { console.error('save actual failed:', err); }
      loadEconIndicators();
    };
    input.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') { ev.preventDefault(); save(); }
      else if (ev.key === 'Escape') { loadEconIndicators(); }
    });
    input.addEventListener('blur', save);
  });
}
// 2026-08-27 -- rows highlight (.indicator-soon) using the SAME event-type
// selection and <=5d threshold the left panel's CPI/Events line already
// uses (_eventsLineHtml/_calTypesCache) -- one shared preference, not a
// second picker; the gear icon here (see index.html) opens the same
// #calTypesPop via the same _toggleCalTypesPop(). User: "Can we implement
// Economic indicator functionality of the left side panel ... in
// INDICATOR panel on the right side. 1. Highlight and allow choosing the
// specific event to be highlighed when the time comes?"
async function loadEconIndicators() {
  const tbody = $('econBody');
  const empty = $('econEmpty');
  tbody.innerHTML = '';
  _wireEconActualEdit(tbody);
  try {
    const url = state.date
      ? `/api/dashboard/econ-indicators?date=${encodeURIComponent(state.date)}&limit=40`
      : '/api/dashboard/econ-indicators?limit=40';
    // Fetched here too (not just relying on loadRegimeBand() having
    // already populated _calTypesCache) so this table's highlighting works
    // correctly regardless of which loader runs first.
    const [rows, calTypes] = await Promise.all([
      fetchJson(url),
      fetchJson('/api/dashboard/calendar-types').catch(() => _calTypesCache || { all: [], selected: [] }),
    ]);
    _calTypesCache = calTypes;
    const selected = new Set(calTypes.selected || []);
    if (!rows || rows.length === 0) {
      empty.hidden = false;
      return;
    }
    empty.hidden = true;
    for (const r of rows) {
      const tr = document.createElement('tr');
      const highlight = selected.has(r.indicator) && r.days != null && r.days <= 5;
      if (highlight) tr.className = 'indicator-soon';
      // 2026-08-08 -- Signal column removed per user request ("remove the
      // SIGNAL column from INDICATOR grid"); normOutlook(r.signal) is no
      // longer read here.
      tr.innerHTML = `
        <td class="text">${r.indicator || ''}</td>
        <td class="num">${r.days != null ? r.days : ''}</td>
        <td>${fmtDate(r.indicator_date)}</td>
        ${_econActualCellHtml(r)}
      `;
      tbody.appendChild(tr);
    }
  } catch (e) {
    console.error('Failed to load econ indicators:', e);
    empty.hidden = false;
    empty.textContent = 'Failed to load.';
  }
}

// ---------- health ----------

async function loadHealth() {
  try {
    const h = await fetchJson('/health');
    const el = $('health');
    if (h.status === 'ok') {
      el.className = 'badge badge-ok';
      el.title = `API ok · ${h.pg_database}`;
    } else {
      el.className = 'badge badge-warn';
      el.title = `API ${h.status} · ${h.db}`;
    }
  } catch {
    const el = $('health');
    el.className = 'badge badge-error';
    el.title = 'API unreachable';
  }
}

// ---------- bootstrap ----------

async function loadBriefing() {
  const card = $('briefingCard');
  if (!card) return;
  if (!state.date) { card.hidden = true; return; }
  try {
    const data = await fetchJson(`/api/briefing?date=${encodeURIComponent(state.date)}`);
    const total = (data.outlook_flips && data.outlook_flips.total) || 0;
    const held  = (data.outlook_flips && data.outlook_flips.held)  || 0;
    const nFail    = (data.load_failures   || []).length;
    const nActions = (data.yesterday_actions || []).length;

    if (total === 0 && nFail === 0 && nActions === 0) {
      card.hidden = true;
      return;
    }
    card.hidden = false;

    const blocks = [];
    if (nActions > 0) {
      const recent = (data.yesterday_actions || []).slice(0, 3)
        .map(a => `${a.tos_symbol}: ${a.action_code}${a.fwd_5d_pct != null ? ` (${a.fwd_5d_pct.toFixed(1)}%)` : ''}`)
        .join('  ·  ');
      blocks.push(`<div class="briefing-block">
        <div class="label">Recent actions</div>
        <div class="value">${nActions}</div>
        <div class="sub">${recent}</div>
      </div>`);
    }
    if (total > 0) {
      const tops = (data.outlook_flips.top_held || [])
        .map(t => `${t.tos_symbol} (${t.dominant_action})`).join(', ');
      blocks.push(`<div class="briefing-block">
        <div class="label">Outlook flips today</div>
        <div class="value">${total}${held > 0 ? ` <span style="font-size:12px;color:#7c2d12;">(${held} held)</span>` : ''}</div>
        <div class="sub">${tops || 'none in your held set'}</div>
      </div>`);
    }
    if (nFail > 0) {
      const first = data.load_failures[0];
      blocks.push(`<div class="briefing-block warn">
        <div class="label">Load failures (36h)</div>
        <div class="value">${nFail}</div>
        <div class="sub">${first.file_type || ''} — ${first.error_msg ? first.error_msg.slice(0, 60) : ''}</div>
      </div>`);
    }
    card.innerHTML = `
      <h3>Morning briefing — ${data.as_of_date}</h3>
      <div class="briefing-grid">${blocks.join('')}</div>
      ${data.warnings && data.warnings.length ? `<div style="margin-top:6px;color:#7c2d12;font-size:11px;">${data.warnings.join(' · ')}</div>` : ''}
    `;
  } catch (e) {
    console.error('briefing failed:', e);
    card.hidden = true;
  }
}

// ---------- Band 1: Risk Dial ----------

function _dateQS() { return state.date ? `?date=${encodeURIComponent(state.date)}` : ''; }

// TASK_134 A.5 -- risk_label -> meter-fill/number band class, tokens only
// (styles.css owns the actual colors; this just names the band).
function _riskBandClass(label) {
  switch (label) {
    case 'CLEAR': return 'b-clear';
    case 'CAUTION': return 'b-caution';
    case 'DEFENSIVE': return 'b-defensive';
    case 'NOT INVESTABLE': return 'b-notinv';
    default: return '';
  }
}

// Hover help for Risk Dial gauges: the rank chip on fired rows and each line of the quiet list carry data-rdkey; one delegated
// handler shows a bulleted tip (first line = what it means, then "Fires when" / "Why it matters" bullets from ref_risk_gauge.help,
// plus what the gauge's weight does to the 0-100 number: budget = 100 x (1 - fired weight / evaluable weight)).
let _rdHelp = { evaluable: 0, gauges: {} };
function _rdHelpHtml(g) {
  const lines = String(g.help || '').split(/\r?\n/).filter(Boolean);
  const intro = lines.filter(l => !l.startsWith('- '));
  const bullets = lines.filter(l => l.startsWith('- ')).map(l => l.slice(2));
  const w = g.weight || 0;
  const pts = _rdHelp.evaluable ? (w / _rdHelp.evaluable * 100) : null;
  if (pts != null) bullets.push(`Weight ${Math.round(w)}: if it fires, it takes about ${pts.toFixed(1)} points off the Risk Dial number.`);
  // 2026-11-21, user-directed: every gauge's hover carries the whole text (today's reading, the elevated note, how it helps), fired or not.
  if (g.how_helps) bullets.unshift(`How it helps you: ${g.how_helps}`);
  if (g.amber) bullets.unshift(`Elevated: ${g.amber}`);
  if (g.detail) bullets.unshift(`Today: ${g.detail}`);
  return `<div class="rd-help-h">${escapeHtml(g.label || g.key)}</div>` +
    (intro.length ? `<div>${intro.map(escapeHtml).join('<br>')}</div>` : '<div>No description yet.</div>') +
    (bullets.length ? `<ul>${bullets.map(b => `<li>${escapeHtml(b)}</li>`).join('')}</ul>` : '');
}
// 2026-11-09, user-directed: the plain "How it helps you" line sits under every gauge on the Risk Dial card.
function _rdHowHtml(g) {
  return g && g.how_helps ? `<span class="rd-how">${escapeHtml(g.how_helps)}</span>` : '';
}
// 2026-11-09, user-directed: a fired/amber row reads "Label — how it helps you" and the live numbers follow after it in
// muted text; the row is at most two lines (CSS .rd-gauge-text: 2-line clamp + ellipsis), so the numbers show only if there is room and are cut
// off otherwise. The "(fires at ...)" wording is stripped. Full text stays in the popup ("Today:") and the row's tooltip.
// 2026-11-21: the row's native hover as a short bulleted list (name, how it helps, the full reading), never one flat line.
function _rdRowTitle(g, live) {
  return [(g.label || g.key)].concat(g.how_helps ? ['• ' + g.how_helps] : [], live ? ['• Today: ' + live] : []).join(String.fromCharCode(10));
}
function _rdRowText(g, live) {
  const how = g && g.how_helps ? `<span class="rd-desc">${escapeHtml(g.how_helps)}</span>` : '';
  const num = String(live || '').replace(/\s*\(fires? (?:at|when)[^)]*\)/gi, '').trim();
  if (!how) return escapeHtml(num);
  return how + (num ? ` <span class="rd-live">· ${escapeHtml(num)}</span>` : '');
}
function _rdHelpMove(e, tip) {
  const pad = 12, w = tip.offsetWidth, h = tip.offsetHeight;
  let x = e.clientX + 16, y = e.clientY + 18;
  if (x + w > window.innerWidth - pad) x = Math.max(pad, e.clientX - w - 16);
  if (y + h > window.innerHeight - pad) y = Math.max(pad, e.clientY - h - 12);
  tip.style.left = x + 'px'; tip.style.top = y + 'px';
}
document.addEventListener('mouseover', e => {
  const el = e.target.closest && e.target.closest('[data-rdkey]');
  if (!el) return;
  const g = _rdHelp.gauges[el.dataset.rdkey];
  if (!g) return;
  let tip = document.getElementById('rdHelpTip');
  if (!tip) { tip = document.createElement('div'); tip.id = 'rdHelpTip'; tip.className = 'rd-help-tip'; document.body.appendChild(tip); }
  tip.innerHTML = _rdHelpHtml(g);
  tip.style.display = 'block';
  _rdHelpMove(e, tip);
});
document.addEventListener('mousemove', e => {
  const tip = document.getElementById('rdHelpTip');
  if (tip && tip.style.display === 'block') _rdHelpMove(e, tip);
});
document.addEventListener('mouseout', e => {
  const el = e.target.closest && e.target.closest('[data-rdkey]');
  if (!el || (e.relatedTarget && el.contains(e.relatedTarget))) return;
  const tip = document.getElementById('rdHelpTip');
  if (tip) tip.style.display = 'none';
});

async function loadRiskDial() {
  const body = $('riskDialBody');
  if (!body) return;
  try {
    const r = await fetchJson(`/api/cockpit/risk-dial${_dateQS()}`);
    const labelClass = (r.risk_label || '').replace(/\s+/g, '');
    const bandClass = _riskBandClass(r.risk_label);
    const budget = r.risk_budget != null ? Math.max(0, Math.min(100, r.risk_budget)) : 0;
    // Band 6 -> Band 1 warning: a risk dial computed on stale/failed
    // housekeeping is worse than no risk dial (spec 7.2 Band 6).
    const staleWarning = !state.housekeepingOk
      ? `<div class="rd-stale-warning" title="${escapeHtml(state.housekeepingMsg || '')}">Stale data: ${escapeHtml(state.housekeepingMsg || 'the data-freshness check could not run.')} This read may be based on incomplete inputs.</div>`
      : '';
    // TASK_134 A.4 -- severity encoded as a coloured left rail + weight chip,
    // never colour alone. loadRiskDial's caller (drv_market_stat.gauges_fired)
    // already sorts `fired` by weight descending -- kept as-is.
    // 2026-10-20, user-directed: hover on the rank chip (and on each quiet-gauge line) shows plain-English help for that gauge
    // (ref_risk_gauge.help via the API) -- see _rdHelpShow below.
    _rdHelp = { evaluable: r.evaluable_weight || 0, gauges: {} };
    (r.fired || []).concat(r.amber || [], r.quiet || []).forEach(g => { _rdHelp.gauges[g.key] = g; });
    // 2026-12-05, user-directed: the holds (no points) show once, as the top row of the list, marked "!".
    const capKeys = r.cap_keys || [];
    const capKey = escapeHtml(capKeys[0] || '');
    const capHtml = r.cap_note ? `<div class="rd-gauge-row sev-3" tabindex="0" role="button"
        onclick="openGaugeExposureModal('${capKey}')" onkeydown="if(event.key==='Enter')openGaugeExposureModal('${capKey}')">
        <span class="rd-rail"></span>
        <span class="rd-wt" data-rdkey="${capKey}">!</span>
        <span class="rd-gauge-text" title="${escapeHtml([r.cap_title, '• ' + r.cap_note].join(String.fromCharCode(10)))}"><strong>${escapeHtml(r.cap_title)}</strong> — ${escapeHtml(r.cap_note)}</span>
        <span class="rd-chev">&#8250;</span>
      </div>` : '';
    // 2026-12-30, user: most (not all) sectors down -- a milder amber line, no hold and no points.
    const sw = r.sector_warn;
    const warnHtml = sw ? `<div class="rd-gauge-row sev-2" style="cursor:default;">
        <span class="rd-rail"></span>
        <span class="rd-wt">!</span>
        <span class="rd-gauge-text" title="${escapeHtml([sw.title, '• ' + sw.text].join(String.fromCharCode(10)))}"><strong>${escapeHtml(sw.title)}</strong> — ${escapeHtml(sw.text)}</span>
        <span></span>
      </div>` : '';
    const scored = (r.fired || []).filter(g => !capKeys.includes(g.key));
    const firedHtml = scored.map(g => {
      const wt = Math.round(g.weight || 0);
      const sev = wt >= 3 ? 3 : wt <= 1 ? 1 : 2;
      // TASK_138 -- fired rows open the exposure-detail modal (the card only
      // ever shows the $/% total; the modal has the full position list).
      return `<div class="rd-gauge-row sev-${sev}" tabindex="0" role="button"
                   onclick="openGaugeExposureModal('${escapeHtml(g.key)}')"
                   onkeydown="if(event.key==='Enter')openGaugeExposureModal('${escapeHtml(g.key)}')">
        <span class="rd-rail"></span>
        <span class="rd-wt" data-rdkey="${escapeHtml(g.key)}">${wt === 0 ? 'i' : wt}</span>
        <span class="rd-gauge-text" title="${escapeHtml(_rdRowTitle(g, g.detail))}"><strong>${escapeHtml(g.label || g.key)}</strong> — ${_rdRowText(g, g.detail)}</span>
        <span class="rd-chev">&#8250;</span>
      </div>`;
    }).join('') || '<div class="ev-quiet">No gauges fired.</div>';
    // 2026-10-28 -- amber "elevated, not worsening" rows (display only, not in the risk budget); sit under the fired rows.
    // 2026-11-09, user-directed: every gauge (fired, amber, quiet) opens the popup, which shows Fired / Not fired.
    const amberHtml = (r.amber || []).map(g => `<div class="rd-gauge-row sev-amber" tabindex="0" role="button"
        onclick="openGaugeExposureModal('${escapeHtml(g.key)}')"
        onkeydown="if(event.key==='Enter')openGaugeExposureModal('${escapeHtml(g.key)}')">
        <span class="rd-rail"></span>
        <span class="rd-wt" data-rdkey="${escapeHtml(g.key)}">~</span>
        <span class="rd-gauge-text" title="${escapeHtml(_rdRowTitle(g, g.amber))}"><strong>${escapeHtml(g.label || g.key)}</strong> — ${_rdRowText(g, g.amber)}</span>
      </div>`).join('');
    const quietHtml = (r.quiet || [])
      .map(g => `<span class="rd-q-item" data-rdkey="${escapeHtml(g.key)}" role="button" tabindex="0"
        onclick="openGaugeExposureModal('${escapeHtml(g.key)}')"
        onkeydown="if(event.key==='Enter')openGaugeExposureModal('${escapeHtml(g.key)}')"><strong>${escapeHtml(g.label || g.key)}:</strong> ${escapeHtml(g.detail || '')}${_rdHowHtml(g)}</span>`).join('');
    // 2026-08-14 -- SPX vertical range indicator, ALWAYS shown (not just
    // when spx_top_range actually fires, which only happens at >=85% of its
    // risk range -- see etl/derive_risk_dial.py). The API returns this
    // gauge's own value (0..1 position within LRR/TRR) in fired OR quiet
    // regardless of firing state, so the bar can render every day. Replaced
    // the earlier always-visible text line per user: "I don't need text.
    // May be bar indicator on the right side of the risk dial bar... vertical
    // bar and indicator where the current price is and color that indicates
    // is good or bad. Only fire the gauge if above 85%." -- the gauge itself
    // fires only at >=85% (single tier, no separate warning gauge); this bar
    // is a pure visual read of the same value. Tiers per follow-up: "warning
    // yellow >75% and red >85%" -- top-of-range only (mirrors the gauge's
    // own 85% firing threshold); below 75% reads as good regardless of how
    // low SPX sits in the range.
    const spxGauge = (r.fired || []).concat(r.quiet || []).find(g => g.key === 'spx_top_range');
    let spxVbarHtml = '';
    // 2026-08-23 -- small "% TRR" / "% LRR" labels, right-justified, sitting
    // above/below .rd-meter (not the vertical bar) -- per user: "without
    // changing any controls and their sizes". Implemented as absolutely-
    // positioned overlays anchored to a thin .rd-meter-pctwrap so .rd-meter
    // itself (and every other control on the row) keeps its exact rendered
    // size; only a non-sizing position:relative wrapper was added around it.
    let meterLabelTop = '', meterLabelBottom = '';
    if (spxGauge && spxGauge.value != null) {
      const v = Math.max(0, Math.min(1, spxGauge.value));
      const tier = v > 0.85 ? 'bad' : v > 0.75 ? 'caution' : 'good';
      spxVbarHtml = `<div class="rd-spx-vbar" title="${escapeHtml(spxGauge.detail || '')}">
        <div class="rd-spx-vbar-fill tier-${tier}" style="height:${(v * 100).toFixed(0)}%;"></div>
      </div>`;
      // Parsed from the gauge's own detail string (frontend only -- no
      // backend field added): "SPX 6395 — 91% of range (LRR 6180 / TRR
      // 6435) · +2.3% to TRR / -4.1% to LRR". upM[1]/dnM[1] already carry
      // their own sign from that source string -- do NOT prepend another
      // "+"/"-" or it doubles up ("++2.3%"). Either match can legitimately
      // be absent (detail omits the clause when last/lrr/trr aren't all
      // available).
      const detail = spxGauge.detail || '';
      const upM = /([+-]?\d+\.?\d*)% to TRR/.exec(detail);
      const dnM = /([+-]?\d+\.?\d*)% to LRR/.exec(detail);
      // 2026-08-23 -- TRR label only (not LRR -- this gauge is deliberately
      // single-sided, top-of-range risk only, per the earlier "Only fire the
      // gauge if above 85%" instruction; LRR proximity is a different,
      // out-of-scope question) turns red when the remaining distance to TRR
      // is less than SPX's own trailing-10-day average |daily % change| --
      // i.e. TRR could be tagged within about one average day at the recent
      // pace -- green otherwise. avgDaily comes from the new
      // spx_avg_daily_pct_10d API field (api/routers/cockpit.py, read-only/
      // ad-hoc -- doesn't touch derive_risk_dial.py or drv_market_stat).
      const avgDaily = r.spx_avg_daily_pct_10d;
      let trrTitle = detail;
      let trrCls = '';
      let lrrCls = '';
      if (upM && avgDaily != null) trrTitle = `${detail} · 10d avg daily move ±${avgDaily.toFixed(2)}%`;
      // 2026-11-13, user: TRR label is green when the room up to TRR is bigger than the room down to LRR; LRR label is red when the room
      // down to LRR is bigger. Any label that is not green/red stays black.
      if (upM && dnM) {
        const upVal = Math.abs(parseFloat(upM[1])), dnVal = Math.abs(parseFloat(dnM[1]));
        trrCls = upVal > dnVal ? ' rd-meter-pct-green' : '';
        lrrCls = dnVal > upVal ? ' rd-meter-pct-red' : '';
      }
      if (upM) meterLabelTop = `<span class="rd-meter-pct rd-meter-pct-top${trrCls}" title="${escapeHtml(trrTitle)}">${upM[1]}% TRR</span>`;
      if (dnM) meterLabelBottom = `<span class="rd-meter-pct rd-meter-pct-bottom${lrrCls}" title="${escapeHtml(detail)}">${dnM[1]}% LRR</span>`;
    }
    // TASK_140 follow-up 5/6/7 -- "Risk Dial" header removed from
    // index.html (this card is self-explanatory: the number +
    // CLEAR/CAUTION/etc. label already say what it is). Meter bar moved
    // onto the same row as the budget number/label instead of its own row
    // underneath. rd-bottom-row now holds just the Quiet-gauges toggle and
    // the Risk detail link (pushed to the far right via margin-left:auto),
    // with the housekeeping stale-data warning on its own line below that
    // row instead of sharing it -- rdQuietList is still toggled by id (not
    // this.nextElementSibling) since staleWarning can sit between the
    // toggle and the list.
    // 2026-09-30, user-directed: the headline line ("Full size. HYG 13% of range;
    // ...", a repeat of the gauge list below) is gone; just its size phrase
    // shows, tiny, under the CLEAR/CAUTION pill ("Full Size").
    const sizeMatch = /^\s*([^.]+)\./.exec(r.headline || '');
    // 2026-12-26, user: the size phrase moved to the CLEAR/CAUTION word's hover; its old spot shows the good signs
    // strength ("Positive Signs: Fair"), filled by web/positives.js (whichever of the two loads last).
    const sizeTitle = sizeMatch
      ? ` title="${escapeHtml(sizeMatch[1].trim().replace(/\b([a-z])/g, c => c.toUpperCase()))}"`
      : '';
    const pos = window.positivesSummary;
    const posNoteHtml = `<span class="rd-size-note" id="rdPosNote" style="color:var(--ok);"${pos ? ` title="${escapeHtml(pos.title)}"` : ''}>${pos ? escapeHtml(pos.text) : ''}</span>`;
    body.innerHTML = `
      <div class="rd-top-row">
        <span class="rd-budget ${bandClass}">${r.risk_budget != null ? r.risk_budget : '—'}</span>
        <span class="rd-label-col">
          <span class="rd-label ${labelClass}"${sizeTitle}>${escapeHtml(r.risk_label || '')}${r.stale_as_of ? ` <span class="rd-stale-suffix">&middot; CAUTION &middot; edge data as of ${escapeHtml(r.stale_as_of)}</span>` : ''}</span>
          ${posNoteHtml}
        </span>
        <div class="rd-meter-pctwrap">
          ${meterLabelTop}
          <div class="rd-meter"><div class="rd-meter-fill ${bandClass}" style="width:${budget}%;"></div></div>
          ${meterLabelBottom}
        </div>
        ${spxVbarHtml}
      </div>
      ${(r.data_gaps || []).map(g => `<div class="mw-warn mw-gap">${escapeHtml(g)}</div>`).join('')}
      ${r.trend_note ? `<div class="rd-trend-note" title="For information only: it does not change the Risk Dial number.">${escapeHtml(r.trend_note)}</div>` : ''}
      <div class="rd-gauge-list">${capHtml}${warnHtml}${firedHtml}${amberHtml}</div>
      <div class="rd-bottom-row">
        <span class="rd-quiet-toggle" onclick="document.getElementById('rdQuietList').classList.toggle('open')">Quiet gauges (${(r.quiet || []).length})</span>
        <a class="rd-detail-link" href="/risk-detail">&#8594; Risk detail</a>
      </div>
      ${staleWarning}
      <div class="rd-quiet-list" id="rdQuietList">${quietHtml}</div>
    `;
  } catch (e) {
    console.error('risk-dial failed:', e);
    body.innerHTML = '<div class="ev-fail">&#9888; Risk dial unavailable.</div>';
  }
}

// ---------- Band 2: What changed ---------- (removed 2026-09-30, user-directed)

// ---------- Band 3: Regime ----------
// No new computation (spec 7.2 Band 3) -- reads the same /api/quad-window +
// /api/quad/band-factors already powering web/actionable.js's regime band.
// TASK_140 follow-up 11 -- the hover previously used a plain-text `title`
// attribute built from f.ticker/f.category, but /api/quad/band-factors'
// bull/bear items only ever carry a `factor` field (confirmed live) -- both
// were always undefined, so the tooltip showed the "Bull factors:"/"Bear
// factors:" labels with nothing after them. Fixed to read f.factor, and
// upgraded from the native title tooltip to the shared #tip popover
// (already used by the composition charts) with colored Bull/Bear
// sections, closer to actionable.js's richer popover without duplicating
// its full click-positioned table (still a documented simplification,
// see DEV_HANDOFF.md -- actionable.js itself stays untouched).

// Duplicated from web/actionable.js::_quadColor (same hex values) rather than
// shared -- actionable.js is off-limits to touch for unrelated work and there
// is no shared module between the two pages. Keep in sync by eye if the
// palette there ever changes.
function _quadColor(q) {
  if (!q) return '#9ca3af';
  if (/1/.test(q)) return 'var(--quad1)'; // Q1 = bullish/growth
  if (/2/.test(q)) return 'var(--quad2)'; // Q2 = neutral/up
  if (/3/.test(q)) return 'var(--quad3)'; // Q3 = slowing
  if (/4/.test(q)) return 'var(--quad4)'; // Q4 = risk-off
  return '#9ca3af';
}
function _qdLbl(q) { return q ? q.replace('Quad ', 'Qd') : '—'; }
// Return the displayed quad name from a period object, using distribution
// argmax when available, falling back to the declared `.quad` field.
function _effectiveQuad(p) {
  if (!p) return null;
  const pcts = { 'Quad 1': p.quad1_pct || 0, 'Quad 2': p.quad2_pct || 0,
                 'Quad 3': p.quad3_pct || 0, 'Quad 4': p.quad4_pct || 0 };
  const total = Object.values(pcts).reduce((a, b) => a + b, 0);
  if (total > 0) return Object.entries(pcts).sort((a, b) => b[1] - a[1])[0][0];
  return p.quad || null;
}

// "Quads" side panel -- MOVED here from web/actionable.js (2026-09-01, user
// request: "Move the quads side panel from actionable to dashboard side
// panel") -- Dashboard-only now, not a shared cross-page panel. Reads
// GET /api/dashboard/quads (current+next US quarter, current+next Global
// quarter -- ref_quad_periods period_type='global', a separate non-US
// macro-regime read the user added directly via /ref -- and the forward
// monthly distributions). #quadOutlookSection lives in web/index.html's
// .right-rail.
async function loadQuadOutlook() {
  try {
    // Quad regime is a calendar-based forward outlook, not tied to the trading
    // anchor -- omit `date` when viewing live so the backend's own real-today
    // default applies (current month/quarter don't wait on TOSD to load).
    // Viewing an explicit historical date still passes it through (no look-ahead).
    const viewingLive = !state.date || state.date === state.anchorDate;
    const dateParam = viewingLive ? '' : `?date=${encodeURIComponent(state.date)}`;
    const data = await fetchJson(`/api/dashboard/quads${dateParam}`);
    state.quadData = data;
    _renderQuadOutlookPanel(data);
  } catch(e) { console.error('Quad outlook:', e); }
}

// 2026-09-30, user-directed: hovering the Qx text (only) in the right-side Quads panel
// shows the SAME popover as the quads on the left regime line
// (_showQuadPop: "<period> - Quad N" with Bull/Bear factors for that quad).
// Factors come from /api/quad/band-factors, stored by loadRegimeBand() in
// state.quadBandFactors; read lazily at hover time since the two loads race.
function _qoQuadNum(quad) {
  const m = /(\d)/.exec(quad || '');
  return m ? m[1] : '';
}
function _wireQuadPanelPops(el) {
  el.querySelectorAll('.qo-quad[data-qo-quad]').forEach(tr => {
    const n = tr.dataset.qoQuad;
    if (!n) return;
    tr.addEventListener('mouseover', () => {
      const { bull, bear } = _bullBearForQuadNum(state.quadBandFactors || [], n);
      _showQuadPop(tr, `${tr.dataset.qoLabel || 'Quad'} — Quad ${n}`, bull, bear);
    });
    tr.addEventListener('mouseout', () => _hideQuadPop());
  });
}

function _renderQuadOutlookPanel(data) {
  const el = $('quadOutlookBody');
  if (!el) return;
  const months = data.months || [];
  const cq = data.current_quarter, nq = data.next_quarter;
  const gq = data.global_quarter, gnq = data.global_next_quarter;

  const _segBar = (p, width) => {
    if (!p) return '';
    const segs = [
      {q:'Quad 1',pct:p.quad1_pct||0},{q:'Quad 2',pct:p.quad2_pct||0},
      {q:'Quad 3',pct:p.quad3_pct||0},{q:'Quad 4',pct:p.quad4_pct||0},
    ].filter(s => s.pct > 0);
    if (!segs.length) return '';
    const bars = segs.map(s => {
      const lbl = s.pct >= 15
        ? `<span style="font-size:8px;color:#fff;font-weight:600;pointer-events:none;">Q${s.q.slice(-1)} ${Math.round(s.pct)}</span>`
        : '';
      return `<div style="width:${s.pct}%;background:${_quadColor(s.q)};height:100%;display:flex;align-items:center;justify-content:center;overflow:hidden;" title="${escapeHtml(s.q)} ${s.pct}%">${lbl}</div>`;
    }).join('');
    return `<div style="display:flex;width:${width}px;height:14px;border-radius:3px;overflow:hidden;border:1px solid #e2e8f0;">${bars}</div>`;
  };

  // ── Header ────────────────────────────────────────────────────────────────
  const hdrEl = $('quadOutlookHdr');
  if (hdrEl) hdrEl.textContent = 'Quads';

  let h = '<table style="width:100%;border-collapse:collapse;font-size:10px;">';

  // ── Quarterly ────────────────────────────────────────────────────────────
  h += `<tr><td colspan="2" class="qo-hdr" style="padding:4px 6px 2px;font-size:9px;font-weight:600;color:#64748b;text-transform:uppercase;letter-spacing:.5px;">Quarterly</td></tr>`;
  for (const qp of [cq, nq].filter(Boolean)) {
    const quad = qp.quad || '';
    const qcol = _quadColor(quad);
    const lbl = qp.label || '—';
    h += `<tr>`
       + `<td style="padding:2px 6px;white-space:nowrap;vertical-align:middle;">`
       + `<span style="display:inline-block;width:48px;color:#94a3b8;font-size:9px;">${escapeHtml(lbl)}</span>`
       + `<span class="qo-quad" data-qo-quad="${_qoQuadNum(quad)}" data-qo-label="${escapeHtml(`${lbl}`)}" style="font-weight:600;color:${qcol};cursor:help;">${escapeHtml(_qdLbl(quad))}</span>`
       + `</td>`
       + `<td style="padding:2px 6px 2px 0;vertical-align:middle;">`
       + `<div style="display:flex;align-items:center;justify-content:center;width:140px;height:14px;border-radius:3px;overflow:hidden;background:${qcol};border:1px solid #e2e8f0;" title="${escapeHtml(quad)} 100%">`
       + `<span style="font-size:8px;color:#fff;font-weight:600;pointer-events:none;">${escapeHtml(_qdLbl(quad))} 100</span>`
       + `</div>`
       + `</td>`
       + `</tr>`;
  }

  // ── Global ────────────────────────────────────────────────────────────────
  // Same single-quad-per-period shape as Quarterly above (no quad1..4_pct
  // distribution) -- a separate, non-US macro-regime read. Section only
  // appears once at least one global period exists, so this stays a no-op
  // for anyone who hasn't added ref_quad_periods period_type='global' rows.
  const globalPeriods = [gq, gnq].filter(Boolean);
  if (globalPeriods.length) {
    h += `<tr><td colspan="2" class="qo-hdr" style="padding:6px 6px 2px;font-size:9px;font-weight:600;color:#64748b;text-transform:uppercase;letter-spacing:.5px;border-top:1px solid #f1f5f9;">Global</td></tr>`;
    for (const qp of globalPeriods) {
      const quad = qp.quad || '';
      const qcol = _quadColor(quad);
      const lbl = qp.label || '—';
      h += `<tr>`
         + `<td style="padding:2px 6px;white-space:nowrap;vertical-align:middle;">`
         + `<span style="display:inline-block;width:48px;color:#94a3b8;font-size:9px;">${escapeHtml(lbl)}</span>`
         + `<span class="qo-quad" data-qo-quad="${_qoQuadNum(quad)}" data-qo-label="${escapeHtml(`Global ${lbl}`)}" style="font-weight:600;color:${qcol};cursor:help;">${escapeHtml(_qdLbl(quad))}</span>`
         + `</td>`
         + `<td style="padding:2px 6px 2px 0;vertical-align:middle;">`
         + `<div style="display:flex;align-items:center;justify-content:center;width:140px;height:14px;border-radius:3px;overflow:hidden;background:${qcol};border:1px solid #e2e8f0;" title="Global ${escapeHtml(quad)} 100%">`
         + `<span style="font-size:8px;color:#fff;font-weight:600;pointer-events:none;">${escapeHtml(_qdLbl(quad))} 100</span>`
         + `</div>`
         + `</td>`
         + `</tr>`;
    }
  }

  // ── Monthly distributions ────────────────────────────────────────────────
  h += `<tr><td colspan="2" class="qo-hdr" style="padding:6px 6px 2px;font-size:9px;font-weight:600;color:#64748b;text-transform:uppercase;letter-spacing:.5px;border-top:1px solid #f1f5f9;">Monthly</td></tr>`;
  for (const m of months) {
    const lbl = m.label || '—';
    const quad = _effectiveQuad(m) || '';
    const qcol = _quadColor(quad);
    h += `<tr>`
       + `<td style="padding:2px 6px;white-space:nowrap;vertical-align:middle;">`
       + `<span style="display:inline-block;width:38px;color:#94a3b8;font-size:9px;">${escapeHtml(lbl)}</span>`
       + `<span class="qo-quad" data-qo-quad="${_qoQuadNum(quad)}" data-qo-label="${escapeHtml(`${lbl}`)}" style="font-weight:600;color:${qcol};cursor:help;">${escapeHtml(_qdLbl(quad))}</span>`
       + `</td>`
       + `<td style="padding:2px 6px 2px 0;vertical-align:middle;">${_segBar(m, 140)}</td>`
       + `</tr>`;
  }

  h += '</table>';
  el.innerHTML = h;
  _wireQuadPanelPops(el);

  // 2026-09-30, user-directed: smallest possible Quarterly/Global/Monthly
  // header rows (.qo-compact, styles.css), and the panel at HALF its previous
  // height with a scrollbar. Previous height = natural height with the old
  // header padding, measured just before the compact class is applied.
  el.classList.remove('qo-compact');
  el.style.maxHeight = '';
  el.style.overflowY = '';
  const fullH = el.scrollHeight;
  el.classList.add('qo-compact');
  if (fullH > 0) {
    el.style.maxHeight = Math.round(fullH / 2) + 'px';
    el.style.overflowY = 'auto';
  }
}

// 2026-08-08 -- per-quad bull/bear factor lists, filtered from band-factors'
// `factors` array (its quad1..quad4 columns are period-independent raw
// stance per factor -- see api/routers/health.py::get_quad_band_factors'
// own docstring: "lets callers like the regime band's window-mix popover
// look up bull/bear factors for ANY quad number directly, not just the cur/
// next month|qtr periods" -- this was already built for exactly this, just
// never wired up on the frontend until now). User: "they should have bull/
// bear factors tooltip for corresponding quad ... currently is displaying
// only left side tooltip for every quad".
function _bullBearForQuadNum(allFactors, quadNum) {
  const col = 'quad' + quadNum;
  const bull = [], bear = [];
  (allFactors || []).forEach(f => {
    const v = (f[col] || '').trim().toLowerCase();
    if (v === 'bullish') bull.push({ factor: f.factor });
    else if (v === 'bearish') bear.push({ factor: f.factor });
  });
  return { bull, bear };
}

// "2026-08" -> "Aug", for the Regime line's compact month labels.
const _REGIME_MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                             'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function _regimeMonAbbr(ym) {
  const parts = String(ym).split('-');
  if (parts.length !== 2) return ym;
  const idx = parseInt(parts[1], 10) - 1;
  return _REGIME_MONTH_ABBR[idx] || ym;
}

// 2026-08-14 -- Options expiration line, shown above the Regime line (own
// separator) per user: "i need to see options expiration date (mm/dd) 10d
// both montly and quarterly". Went through several rounds settling what
// "quarterly expiration" should mean here:
//   1. Client-computed 3rd-Friday-of-quarter-month (quad-witching) = 09/18
//      -- user said that didn't match what they expected (09/30).
//   2. Switched to ref_calendar_event's own 'Qtly Exp' category, which
//      turned out (per OCC/OIC published calendars, see db/migrate_
//      calendar_expirations_2026_2028.py) to be a DIFFERENT real product --
//      OCC's Quarterly Options (EOQ, last business day of the quarter) =
//      09/30, not quad-witching.
//   3. User: "can you check Quad 09/30... Shouldn't be replaced with
//      quarterly expiration" -> "I need quarterly expiration there. not
//      EOQ" -> "it should be sept 18" -- settled: "quarterly expiration"
//      here means quad-witching after all, same convention as the OPEX
//      part, just restricted to quarter-ending months (Mar/Jun/Sep/Dec).
//      That IS just Monthly Exp filtered to those 4 months -- no need to
//      involve ref_calendar_event's separate 'Qtly Exp' category at all.
function _calRow(calRows, category) {
  return (calRows || []).find(r => r.indicator === category);
}
function _nextQuadWitching(calRows) {
  return (calRows || []).find(r => {
    if (r.indicator !== 'Monthly Exp') return false;
    const month = parseInt(String(r.indicator_date).slice(5, 7), 10);
    return month === 3 || month === 6 || month === 9 || month === 12;
  });
}
// 2026-08-14 -- yellow highlight when an expiration is <=5 days out, per
// user: "Options expirations (OPEX and qtr) if less than or equal to 5d.
// highligh with yellow color."
// 2026-09-30, user-directed: event name larger, its date and days left small.
function _opexItemInner(label, date, days) {
  return `<span class="opex-lbl">${label}</span> <span class="opex-dt">${fmtDate(date)} (${days}d)</span>`;
}
function _opexLineHtml(calRows, calTypes) {
  const part = (label, row) => {
    if (!row) return '';
    const text = _opexItemInner(label, row.indicator_date, row.days);
    return row.days <= 5 ? `<span class="opex-soon">${text}</span>` : text;
  };
  const bits = [part('OPEX', _calRow(calRows, 'Monthly Exp')), part('Qtly Exp', _nextQuadWitching(calRows))];
  // 2026-09-16 -- also surface any E.IND panel row currently highlighted
  // there (same selected-type + <=5d rule as loadEconIndicators'
  // .indicator-soon rows), so a near-term Fed Meeting/CPI/etc. the user has
  // chosen to watch shows up here too, not just in the right-rail table.
  // Monthly Exp rows are skipped since OPEX/Qtly Exp above already cover them.
  const selected = new Set((calTypes && calTypes.selected) || []);
  (calRows || []).forEach(r => {
    if (r.indicator === 'Monthly Exp') return;
    if (!selected.has(r.indicator) || r.days == null || r.days > 5) return;
    bits.push(`<span class="opex-soon">${_opexItemInner(escapeHtml(r.indicator), r.indicator_date, r.days)}</span>`);
  });
  const filtered = bits.filter(Boolean);
  // Each item is one non-wrapping unit ("JOLTS 09/29 (0d)" stays on a single
  // line); the line itself wraps between items. User: "display date and days
  // in single line".
  return filtered.length
    ? `<div class="opex-line">${filtered.map(b => `<span class="opex-item">${b}</span>`).join('<span class="opex-sep"></span>')}</div>`
    : '';
}

// 2026-08-14 -- configurable Events line, between the OPEX line and the
// Regime line, per user: "Add one more line betwee this and regime and
// provide a way for me to choose event type (ex options expiration, CPI)
// to show up." Reuses the same ref_calendar_event data (already fetched
// once per render, shared with the OPEX line above); selected categories
// persist server-side via GET/PUT /api/dashboard/calendar-types
// (single-user app -- one ref_settings row, no per-session state). Picker
// UI is the gear icon at the line's right edge. Originally no color-coding
// ("no colors at this time"), but the same <=5d yellow highlight added to
// the OPEX line above was extended here too -- user: "same thing with
// events below that line".
// 2026-08-27 -- the left panel's CPI/Events line (_eventsLineHtml, which
// used to render into this) was removed -- user: "Remove econ panel as we
// have on the right side" (the Indicator panel now covers the same ground:
// same selection, same <=5d highlight, see loadEconIndicators()). The
// underlying picker (#calTypesPop) and its cache stay -- Indicator's own
// gear icon still opens the same picker.
let _calTypesCache = null; // {all, selected} -- refreshed each loadRegimeBand(), read by the picker popover
function _toggleCalTypesPop(e) {
  e.stopPropagation();
  const pop = $('calTypesPop');
  if (!pop) return;
  if (pop.style.display === 'block') { pop.style.display = 'none'; return; }
  _renderCalTypesPop(e.currentTarget);
}
function _renderCalTypesPop(anchorEl) {
  const pop = $('calTypesPop');
  if (!pop || !_calTypesCache) return;
  const selSet = new Set(_calTypesCache.selected || []);
  let h = '<div class="sp-title">Event types</div><div class="cal-types-list">';
  (_calTypesCache.all || []).forEach(cat => {
    h += `<label class="cal-type-row"><input type="checkbox" value="${escapeHtml(cat)}"`
      + `${selSet.has(cat) ? ' checked' : ''}> ${escapeHtml(cat)}</label>`;
  });
  h += '</div><button type="button" class="cal-types-save" onclick="_saveCalTypes()">Save</button>';
  pop.innerHTML = h;
  pop.style.display = 'block';
  const rect = anchorEl.getBoundingClientRect();
  let top = rect.bottom + 4;
  if (top + 280 > window.innerHeight - 8) top = Math.max(8, rect.top - 280 - 4);
  let left = rect.left;
  if (left + 220 > window.innerWidth - 8) left = Math.max(8, window.innerWidth - 220 - 8);
  pop.style.top = top + 'px';
  pop.style.left = left + 'px';
}
async function _saveCalTypes() {
  const pop = $('calTypesPop');
  if (!pop) return;
  const selected = Array.from(pop.querySelectorAll('input[type=checkbox]:checked')).map(cb => cb.value);
  try {
    await fetchJson('/api/dashboard/calendar-types', {
      method: 'PUT', body: JSON.stringify({ selected }),
    });
  } catch (e) { console.error('save calendar types failed:', e); }
  pop.style.display = 'none';
  loadRegimeBand();
  loadEconIndicators();   // 2026-11-09: re-highlight the E.IND rows with the new selection (Save used to leave them unchanged)
}
document.addEventListener('click', e => {
  const pop = $('calTypesPop');
  if (pop && pop.style.display === 'block' && !pop.contains(e.target) && !e.target.classList.contains('events-gear')) {
    pop.style.display = 'none';
  }
});

// 2026-08-14 -- Earnings-watch line, below the Events line, same pattern
// (gear-icon picker, persisted server-side, one ref_settings row,
// single-user app) but picking arbitrary SYMBOLS rather than a fixed set of
// ~31 calendar categories.
// Window is a fixed 14 days ("next two weeks"); a symbol simply stops
// coming back from the API once its own earnings_days goes negative --
// "falls off automatically after the date is passed", no client-side
// removal logic needed. <=3d reuses the same .opex-soon yellow highlight
// as the OPEX/Events lines above (5d threshold there; 3d here, per user).
// User: "Similar to Events list in the risk dial where i can choose, i
// need a way to see Symbols (earnings date) that are going be in next two
// weeks and should fall off automatically after the date is passed.
// Should be highlighed when close within 3 days."
// 2026-08-27 -- reversed: was an opt-IN watch list (started empty, .
// user picked symbols to see highlighted, plus a separate compact line for
// everyone else). Now everyone in your ref_my_stocks universe is watched by
// default -- the picker is an opt-OUT exclude checklist instead -- and both
// groups render in ONE combined line so more symbols fit, watched entries
// highlighted when <=3d, excluded entries shown plain. Persisted via
// GET/PUT /api/dashboard/earnings-unwatch (was earnings-watch; the old
// setting held the opposite meaning so it's left as an unused orphan row
// rather than reinterpreted).
// 2026-08-27 follow-up -- watched entries grouped by DATE instead of one
// "(date)" suffix per symbol -- "(8/26) ANF BBWI CRM ... (8/27) ONE TWO
// ..." -- since with everyone shown by default the per-symbol suffix was
// too repetitive to read at a glance. Budgeted 3 lines total: watched
// (grouped by date) gets the first 2, un-watched (plain "SYMBOL(days)",
// space-separated, smaller font) is pushed to a 3rd line of its own -- both
// clamped independently in CSS (.earnings-groups/.earnings-unwatched,
// -webkit-line-clamp) rather than truncating the row list here, so each
// degrades to "as many as fit" instead of an arbitrary count.
// User: "combine watched and not watched lines so we get to display more
// symbols and only highlight when needed and watched." + "reverse the
// logic -> watch all symbols by default but allow me not to watch." +
// "move the un-watched one to 3rd line in this format NVDA(0). use first
// two lines for watched ones. Add () around 8/26 and space after )" +
// "display not watched at the end in small font NVDA(0) ABC(1)"
let _earningsUnwatchedSymbols = []; // refreshed each loadRegimeBand(), read by the picker popover
// 2026-08-27 -- persisted collapse state for the watched-earnings block.
// Default (not collapsed) shows 4 lines, up from the original 2 -- user:
// "display two more lines of data" -> "make sure it is collapsable" so the
// panel can still be shrunk back down when the extra height isn't wanted.
// localStorage, same lightweight per-viewer-preference pattern other
// dashboard toggles use (no server round-trip needed for a display-only
// preference).
const _EARNINGS_COLLAPSE_KEY = 'dashEarningsLinesCollapsed';
function _earningsLinesCollapsed() {
  try { return localStorage.getItem(_EARNINGS_COLLAPSE_KEY) === '1'; } catch (e) { return false; }
}
function _toggleEarningsLinesCollapse(e) {
  if (e) e.stopPropagation();
  try { localStorage.setItem(_EARNINGS_COLLAPSE_KEY, _earningsLinesCollapsed() ? '0' : '1'); } catch (e2) { /* ignore */ }
  loadRegimeBand();
}
function _earningsLineHtml(rows) {
  // 2026-11-05, user: earnings dated before today (browser calendar day, display only) are removed if you don't own the stock
  // (owned in the last 30 days); owned ones stay, shown normally.
  const _td = new Date();
  const _todayIso = _td.getFullYear() + '-' + String(_td.getMonth() + 1).padStart(2, '0') + '-' + String(_td.getDate()).padStart(2, '0');
  rows = (rows || []).filter(r => r.held || !r.event_date || r.event_date >= _todayIso);
  const gear = `<span class="events-gear" title="Choose watched symbols" onclick="_toggleEarningsWatchPop(event)">&#9881;</span>`;
  if (!rows || !rows.length) {
    return `<div class="events-line earnings-line"><span class="events-empty">No upcoming earnings</span>${gear}</div>`;
  }
  // 2026-11-05, user: no per-box collapse icon (the panel's own collapse controls it) and the gear moves onto the first line,
  // before the first date.
  const gearInline = gear.replace('class="events-gear"', 'class="events-gear" style="margin-right:4px;"');
  const unwatchedSet = new Set(_earningsUnwatchedSymbols);
  const watchedRows = rows.filter(r => !unwatchedSet.has(r.symbol));
  const unwatchedRows = rows.filter(r => unwatchedSet.has(r.symbol));
  // Rows arrive ordered by earnings_days ASC (the API's own ORDER BY), so
  // event_date is already non-decreasing -- a plain Map (insertion-order
  // iteration) groups same-date rows together without a separate sort.
  // 2026-11-05, user: stocks you own first, then the rest -- each part grouped by date, with a thin divider between the two parts.
  const _groupByDate = (list0, dim) => {
    const groups = new Map();
    for (const r of list0) {
      if (!groups.has(r.event_date)) groups.set(r.event_date, []);
      groups.get(r.event_date).push(r);
    }
    return [...groups.entries()].map(([date, list]) => {
      const symsHtml = list.map(r => {
        const sym = typeof symbolLink === 'function' ? symbolLink(escapeHtml(r.symbol), r.symbol) : escapeHtml(r.symbol);
        // 2026-11-05, user: earnings dated before today show as regular text -- no highlight box.
        return (r.days_until <= 3 && date >= _todayIso) ? `<span class="opex-soon">${sym}</span>` : sym;
      }).join(' ');
      const piece = `(${fmtDate(date)}) ${symsHtml}`;
      return dim ? `<span class="earn-other">${piece}</span>` : piece;
    });
  };
  const heldGroups = _groupByDate(watchedRows.filter(r => r.held));
  const otherGroups = _groupByDate(watchedRows.filter(r => !r.held), true);   // not owned in the last 30 days: blue-grey
  const groupsHtml = heldGroups.length && otherGroups.length
    ? heldGroups.concat(['<span class="opex-sep" title="Before: stocks you owned in the last 30 days. After: the rest."></span>'], otherGroups)
    : heldGroups.concat(otherGroups);
  // 2026-08-27 -- watched (date-grouped) and un-watched pieces now flow
  // into ONE clamped block instead of two independently-clamped ones
  // stacked on top of each other -- previously un-watched always started
  // on its own fixed line even when the watched block only used 1-2 of
  // its 4, wasting the rest. A single flow lets un-watched entries wrap up
  // into whatever room the watched block DIDN'T use, same as ordinary
  // text reflow -- each un-watched entry keeps its own smaller font via an
  // inline span (was the separate .earnings-unwatched block's font-size)
  // since there's no longer a separate block to carry that style. User:
  // "display unwatched starting from 4th line if there is a space."
  const unwatchedHtml = unwatchedRows.map(r => {
    const sym = typeof symbolLink === 'function' ? symbolLink(escapeHtml(r.symbol), r.symbol) : escapeHtml(r.symbol);
    return `<span class="earnings-unwatched-item">${sym}(${r.days_until})</span>`;
  });
  const allPieces = groupsHtml.concat(unwatchedHtml);
  const content = allPieces.length ? `<span class="earnings-groups">${gearInline}${allPieces.join(' ')}</span>` : '';
  return `<div class="events-line earnings-line"><span class="earnings-content">${content}</span></div>`;
}
// 2026-08-14 follow-up -- "i need the symbols list with date that are
// upcoming so i can choose." The picker leads with a checkable list of
// symbols that actually HAVE upcoming earnings (your ref_my_stocks
// watchlist, same source/scope as the unfiltered /api/dashboard/symbol-
// earnings call actionable.js already uses -- 45d lookahead so there's
// enough to browse), each row showing its date.
// 2026-08-27 -- checked now means WATCHED (the default -- everyone starts
// checked); unchecking excludes. The free-text "add a symbol outside your
// list" row was dropped in the same change -- there's no more concept of
// adding an extra watched symbol once everyone is watched by default. User
// confirmed dropping it over repurposing it.
// _earningsCandidates is fetched once per popover open (not on every
// Dashboard render -- this list is only needed while the picker is open).
let _earningsCandidates = [];
function _toggleEarningsWatchPop(e) {
  e.stopPropagation();
  const pop = $('earningsWatchPop');
  if (!pop) return;
  if (pop.style.display === 'block') { pop.style.display = 'none'; return; }
  _renderEarningsWatchPop(e.currentTarget);
}
function _positionEarningsPop(anchorEl) {
  const pop = $('earningsWatchPop');
  if (!pop) return;
  const rect = anchorEl.getBoundingClientRect();
  let top = rect.bottom + 4;
  if (top + pop.offsetHeight > window.innerHeight - 8) top = Math.max(8, rect.top - pop.offsetHeight - 4);
  let left = rect.left;
  if (left + pop.offsetWidth > window.innerWidth - 8) left = Math.max(8, window.innerWidth - pop.offsetWidth - 8);
  pop.style.top = top + 'px';
  pop.style.left = left + 'px';
}
async function _renderEarningsWatchPop(anchorEl) {
  const pop = $('earningsWatchPop');
  if (!pop) return;
  pop.style.width = '260px';
  pop.innerHTML = '<div class="sp-title">Watched symbols (uncheck to exclude)</div><span class="events-empty">Loading upcoming earnings&hellip;</span>';
  pop.style.display = 'block';
  _positionEarningsPop(anchorEl);
  // universe=signals -- same default-watched pool as the merged line itself
  // (held positions UNION Call Bullish-or-Neutral UNION SSS membership), so the
  // checklist only offers what's actually shown by default. User: "Select
  // the only ones that are my holdings, call bullish, SSS by default not
  // all."
  const url = state.date
    ? `/api/dashboard/symbol-earnings?date=${encodeURIComponent(state.date)}&days_ahead=45&limit=100&universe=signals`
    : '/api/dashboard/symbol-earnings?days_ahead=45&limit=100&universe=signals';
  _earningsCandidates = await fetchJson(url).catch(() => []);
  _earningsRerenderPopBody(anchorEl);
}
function _earningsRerenderPopBody(anchorEl) {
  const pop = $('earningsWatchPop');
  if (!pop) return;
  const unwatchedSet = new Set(_earningsUnwatchedSymbols);
  let h = '<div class="sp-title">Watched symbols (uncheck to exclude)</div>';
  h += '<div class="cal-types-list" id="earningsCandidateList">';
  h += _earningsCandidates.length
    ? _earningsCandidates.map(r => `<label class="cal-type-row"><input type="checkbox" value="${escapeHtml(r.symbol)}"`
        + `${unwatchedSet.has(r.symbol) ? '' : ' checked'} onchange="_toggleEarningsCandidate('${escapeHtml(r.symbol)}', this.checked)">`
        + ` ${escapeHtml(r.symbol)} &mdash; ${fmtDate(r.event_date)} (${r.days_until}d)</label>`).join('')
    : '<span class="events-empty">No upcoming earnings found in your tracked watchlist (ref_my_stocks)</span>';
  h += '</div>';
  h += '<button type="button" class="cal-types-save" onclick="_saveEarningsUnwatch()">Save</button>';
  pop.innerHTML = h;
  if (anchorEl) _positionEarningsPop(anchorEl);
}
function _toggleEarningsCandidate(sym, checked) {
  if (checked) {
    // checked = watched (the default) -> no longer excluded
    _earningsUnwatchedSymbols = _earningsUnwatchedSymbols.filter(s => s !== sym);
  } else {
    if (!_earningsUnwatchedSymbols.includes(sym)) _earningsUnwatchedSymbols.push(sym);
  }
}
async function _saveEarningsUnwatch() {
  const pop = $('earningsWatchPop');
  if (!pop) return;
  try {
    await fetchJson('/api/dashboard/earnings-unwatch', {
      method: 'PUT', body: JSON.stringify({ symbols: _earningsUnwatchedSymbols }),
    });
  } catch (e) { console.error('save earnings unwatch list failed:', e); }
  pop.style.display = 'none';
  loadRegimeBand();
}
document.addEventListener('click', e => {
  const pop = $('earningsWatchPop');
  if (pop && pop.style.display === 'block' && !pop.contains(e.target) && !e.target.classList.contains('events-gear')) {
    pop.style.display = 'none';
  }
});

// 2026-08-27 -- Opex/CPI-Events/Earnings/Regime split from one combined
// #regimeStrip innerHTML= into 4 independent panel containers (see
// web/index.html's own comment on #regimeOpexBand and siblings) -- this
// function now writes each panel's body separately instead of one strip.
// User: "Separate Opex, CPI, earnings, Regime into their own panels." ->
// "Remove econ panel as we have on the right side" (CPI panel/#regimeCpi*
// dropped; calRows/calTypes are still fetched below since _opexLineHtml
// and _calTypesCache both still need them).
async function loadRegimeBand() {
  // 2026-11-21, user-directed: the OPEX/events box (#regimeOpexBody) is gone -- those are Risk Dial gauges now (etl/derive_risk_dial.py).
  const earningsBody = $('regimeEarningsBody');
  const regimeLineBody = $('regimeLineBody');
  if (!earningsBody || !regimeLineBody) return;
  const failHtml = '<div class="ev-fail">&#9888; Regime data unavailable.</div>';
  try {
    const viewingLive = !state.date || state.date === state.anchorDate;
    const qs = viewingLive ? '' : _dateQS();
    const calUrl = state.date
      ? `/api/dashboard/econ-indicators?date=${encodeURIComponent(state.date)}&limit=60`
      : '/api/dashboard/econ-indicators?limit=60';
    const earningsDateQS = state.date ? `date=${encodeURIComponent(state.date)}&` : '';
    const [windowData, factors, calRows, calTypes, earningsUnwatch, earningsRows] = await Promise.all([
      fetchJson(`/api/quad-window${qs}`).catch(() => null),
      fetchJson(`/api/quad/band-factors${qs}`).catch(() => ({ bull: [], bear: [], factors: [] })),
      fetchJson(calUrl).catch(() => []),
      fetchJson('/api/dashboard/calendar-types').catch(() => ({ all: [], selected: [] })),
      fetchJson('/api/dashboard/earnings-unwatch').catch(() => ({ symbols: [] })),
      // 2026-08-27 -- universe=signals (held positions UNION Call
      // Bullish-or-Neutral UNION SSS membership -- narrower than the full
      // ref_my_stocks watchlist), "today onwards" (days_until >= 0, the API's own floor)
      // -- feeds the single combined earnings line (_earningsLineHtml());
      // everyone in this list is watched unless excluded via
      // _earningsUnwatchedSymbols. User: "Select the only ones that are my
      // holdings, call bullish, SSS by default not all."
      fetchJson(`/api/dashboard/symbol-earnings?${earningsDateQS}days_ahead=30&limit=200&universe=signals`).catch(() => []),
    ]);
    _calTypesCache = calTypes;
    _earningsUnwatchedSymbols = earningsUnwatch.symbols || [];
    if (!windowData) {
      earningsBody.innerHTML = regimeLineBody.innerHTML = failHtml;
      return;
    }
    const dominant = windowData.dominant_quad != null ? `Quad ${windowData.dominant_quad}` : '—';
    const allFactors = factors.factors || [];
    state.quadBandFactors = allFactors;   // also read by the right-side Quads panel popovers
    // 2026-08-08 -- compact format per user request: "60d Win(Q1). Aug(Q3)
    // 40% . Sep(Q1)50% . Oct(Q2)10%   Qtr(Q2)" -- replaces the old
    // "Window (60d): Quad 1 — 08 (Q3) 40% · 09 (Q1) 50% ..." wording.
    // 2026-08-08 -- single space before every "(" (Win (Q1), Aug (Q3),
    // Qtr (Q2)); % text shrunk to 9px (was inheriting the line's 13px) --
    // both per user request.
    // 2026-08-14 -- space between the quad span and the % restored (was
    // "(Q3)40%", now "(Q3) 40%" again) -- user: "add space between ) and
    // percentage". Month separator changed from " . " to a plain " " (dot
    // dropped) -- user: "remove '. ' (dot and space)".
    // 2026-10-17 -- the line is now a row of small quad boxes (same look as the
    // big US Quarterly/Monthly/Global cards above it, see .sq in styles.css).
    const sqBox = (cls, quad, lbl, val, title) =>
      `<div class="sq${quad != null ? ' q' + quad : ''} ${cls}" data-pop-title="${title}" data-pop-quad="${quad ?? ''}">`
      + `<span class="sq-lbl">${lbl}</span><span class="sq-val">${val}</span></div>`;
    const months = (windowData.months || [])
      .map(m => sqBox('sq-mon', m.quad, _regimeMonAbbr(m.m),
        `Qd${m.quad ?? "?"} <small>${Math.round((m.w || 0) * 100)}%</small>`,
        `${String(m.m).slice(5)} — Quad ${m.quad}`))
      .join('');
    // Qtr/Next-Qtr entry -- right-justified to the card's own right edge
    // (not just trailing inline after the months) via .regime-line's flex
    // layout below. User request: "right justify quarter quad to the grid".
    // 2026-08-09 -- Next Qtr added, same format as Qtr, right after it.
    // User: "Regime text -> display next quarter and quad in existing
    // fashion".
    // 2026-08-14 -- "Next" shortened to "N"; both pieces built as ONE
    // combined <span class="qtr-entry"> (rather than two separate flex
    // children) so the separator between them is exactly what's in the
    // string, not also padded by .regime-line's own gap:10px. Separator
    // changed from a bare "." to a single space -- user: "replace . with
    // space between the quarters" -- final shape "Qtr (Q4) N (Q2)".
    const qtrPart = windowData.qtr_quad != null
      ? sqBox('sq-qtr', windowData.qtr_quad, 'Qtr', `Qd${windowData.qtr_quad}`, `${windowData.qtr_label || 'Qtr'} — Quad ${windowData.qtr_quad}`)
      : '';
    const nextQtrPart = windowData.next_qtr_quad != null
      ? sqBox('sq-qtr', windowData.next_qtr_quad, 'Next', `Qd${windowData.next_qtr_quad}`, `${windowData.next_qtr_label || 'Next'} — Quad ${windowData.next_qtr_quad}`)
      : '';
    const qtrEntry = qtrPart + nextQtrPart;
    // 2026-08-08 -- split into 3 flex zones per user request: "remove the .
    // after 60d Win(Q1) and left align that text to the grid. monthly
    // quads -> align to center". Win-label pinned left (flex:0 0 auto),
    // months centered in the remaining middle space (flex:1, text-align:
    // center), Qtr pinned right (unchanged) -- was previously one big
    // left-flowing blob with the months embedded right after the label.
    // 2026-08-09 -- "Win" text dropped per user: "remove the text 'Win'".
    const winLabel = sqBox('sq-win', windowData.dominant_quad, `${windowData.h ?? 60}d`, `Qd${windowData.dominant_quad ?? "?"}`, dominant);
    earningsBody.innerHTML = _earningsLineHtml(earningsRows);
    regimeLineBody.innerHTML = `<div class="regime-line" data-quadbandpop="1">
      ${winLabel}${months}${qtrEntry}
    </div>`;
    if (window.markRegimeChips) window.markRegimeChips();
    const line = regimeLineBody.querySelector('.regime-line');
    if (line) {
      // Each box shows Bull/Bear factors for ITS OWN quad.
      line.querySelectorAll('.sq').forEach(el => {
        const q = Number(el.dataset.popQuad);
        if (!q) return;
        const { bull, bear } = _bullBearForQuadNum(allFactors, q);
        el.addEventListener('mouseover', () => _showQuadPop(el, el.dataset.popTitle, bull, bear));
        el.addEventListener('mouseout', () => _hideQuadPop());
      });
    }
  } catch (e) {
    console.error('regime band failed:', e);
    earningsBody.innerHTML = regimeLineBody.innerHTML = failHtml;
  }
}

// TASK_140 follow-up 18 -- replicates actionable.js's #sourcePop quad-band
// popover exactly (same _buildQuadBandPopHtml table shape: sp-title + per-
// factor rows under "↑ Bull Factors"/"↓ Bear Factors" section headers, same
// element-anchored positioning with viewport clamping as its _showDataPop),
// targeting the dashboard's own #quadPop element/.source-pop CSS (added to
// styles.css) since actionable.js/.html stay untouched -- see that file's
// _showDataPop/hideSourcePop/_buildQuadBandPopHtml for the original.
// Shared element-anchored positioning for #quadPop (viewport-clamped: flips
// above if it'd overflow the bottom, clamps left if it'd overflow the
// right) -- used by both the regime-line popover and the per-category
// quad-stance popover below.
function _positionQuadPop(el, pop) {
  const rect = el.getBoundingClientRect();
  let top = rect.bottom + 4;
  if (top + pop.offsetHeight > window.innerHeight - 8) top = Math.max(8, rect.top - pop.offsetHeight - 4);
  let left = rect.left;
  if (left + pop.offsetWidth > window.innerWidth - 8) left = Math.max(8, window.innerWidth - pop.offsetWidth - 8);
  pop.style.top = top + 'px';
  pop.style.left = left + 'px';
}
function _showQuadPop(el, quadLabel, bullFactors, bearFactors) {
  const pop = $('quadPop');
  if (!pop) return;
  let h = `<div class="sp-title" style="color:${_quadColor(quadLabel)}">${escapeHtml(quadLabel)}</div>`;
  h += '<table>';
  if (bullFactors.length) {
    h += `<tr><td class="sp-sec" colspan="2" style="color:#1c6c30;">&#8593; Bull Factors</td></tr>`;
    for (const f of bullFactors) {
      h += `<tr><td class="k">${escapeHtml(f.factor)}</td><td class="v" style="color:#1c6c30;font-weight:600;font-size:10px;">Bullish</td></tr>`;
    }
  }
  if (bearFactors.length) {
    h += `<tr><td class="sp-sec" colspan="2" style="color:#8c1d1d;">&#8595; Bear Factors</td></tr>`;
    for (const f of bearFactors) {
      h += `<tr><td class="k">${escapeHtml(f.factor)}</td><td class="v" style="color:#8c1d1d;font-weight:600;font-size:10px;">Bearish</td></tr>`;
    }
  }
  if (!bullFactors.length && !bearFactors.length) {
    h += `<tr><td class="k" colspan="2" style="color:#9ca3af;">No factor data</td></tr>`;
  }
  h += '</table>';
  pop.innerHTML = h;
  pop.style.display = 'block';
  _positionQuadPop(el, pop);
}
function _hideQuadPop() {
  const pop = $('quadPop');
  if (pop) pop.style.display = 'none';
}

// 2026-08-14 -- generic rich-tooltip shim for hedgeye_panel.js's MSR panel
// (Gamma Throttle/Realized Vol tooltips) on the Dashboard. hedgeye_panel.js
// reuses actionable.js's #sourcePop/_showDataPop/hideSourcePop globals, but
// actionable.js is only loaded on actionable.html -- its own _wireRichTips
// guards on `typeof _showDataPop !== 'function'` and no-ops here otherwise,
// which is why the tooltips silently never appeared on the Dashboard. Fills
// that gap with the same generic (el, html) signature, reusing the
// Dashboard's own #quadPop element + _positionQuadPop's identical
// viewport-clamped math -- safe to share with the regime-line popover since
// the two are never hovered at the same time.
function _showDataPop(el, html) {
  const pop = $('quadPop');
  if (!pop) return;
  pop.innerHTML = html;
  pop.style.display = 'block';
  _positionQuadPop(el, pop);
}
function hideSourcePop() {
  _hideQuadPop();
}

// 2026-08-07 -- per-category quad-stance popover for the Sector/Asset-class/
// Style scorecard cards ("which factor is going to do well based on the
// quads"). stanceRow comes from GET /api/quad/factor-stance -- carries this
// category's OWN per-window-period stance (stanceRow.months, matching the
// carets rendered inline) plus the blended score and raw quad1-4 outlook.
// windowData is that same response's top-level fields (h, etc).
function _showCategoryQuadPop(el, stanceRow, windowData) {
  const pop = $('quadPop');
  if (!pop || !stanceRow) return;
  const v = Number(stanceRow.score) || 0;
  const col = v > 0 ? '#1c6c30' : v < 0 ? '#8c1d1d' : '#6b7280';
  let h = `<div class="sp-title" style="color:${col}">${escapeHtml(stanceRow.category)} — ${escapeHtml(stanceRow.stance)}</div>`;
  h += '<table>';
  // 2026-08-07 -- main row = the blended 60D score (the bold caret shown
  // inline, same number driving the Verdict column), then one row per
  // window period (the smaller carets after the gap) -- this category's OWN
  // stance per period, not the generic market-wide window mix. Matches
  // "i need to see carets for all of these periods... that [60D] is the
  // main one, leave a gap between this and others".
  h += `<tr><td class="k" style="font-weight:700;">60D window (blended)</td><td class="v" style="color:${col};font-weight:700;font-size:10px;">${escapeHtml(stanceRow.stance)}</td></tr>`;
  h += `<tr><td class="sp-sec" colspan="2">By period</td></tr>`;
  (stanceRow.months || []).forEach(mo => {
    const mv = Number(mo.stance) || 0;
    const c = mv > 0 ? '#1c6c30' : mv < 0 ? '#8c1d1d' : '#6b7280';
    const lbl = `${escapeHtml(String(mo.m).slice(5))} (Q${mo.quad ?? '?'}) ${Math.round((mo.w || 0) * 100)}%`;
    const label = mv > 0 ? 'Bullish' : mv < 0 ? 'Bearish' : 'Neutral';
    h += `<tr><td class="k">${lbl}</td><td class="v" style="color:${c};font-weight:600;font-size:10px;">${label}</td></tr>`;
  });
  if (!stanceRow.months || !stanceRow.months.length) {
    h += `<tr><td class="k" colspan="2" style="color:#9ca3af;">No window data</td></tr>`;
  }
  // 2026-08-08 -- Quarter row (the small 5%-weighted one-hot anchor blended
  // into macronet, matching the new Quarter caret shown inline) -- user
  // request: "Popups don't have quarter quad info".
  h += `<tr><td class="sp-sec" colspan="2">Quarter (min wt)</td></tr>`;
  if (stanceRow.qtr && stanceRow.qtr.stance != null) {
    const qv = Number(stanceRow.qtr.stance) || 0;
    const qc = qv > 0 ? '#1c6c30' : qv < 0 ? '#8c1d1d' : '#6b7280';
    const qLbl = qv > 0 ? 'Bullish' : qv < 0 ? 'Bearish' : 'Neutral';
    h += `<tr><td class="k">${escapeHtml(stanceRow.qtr.quad || '—')}</td><td class="v" style="color:${qc};font-weight:600;font-size:10px;">${qLbl}</td></tr>`;
  } else {
    h += `<tr><td class="k" colspan="2" style="color:#9ca3af;">No quarterly data</td></tr>`;
  }
  h += `<tr><td class="sp-sec" colspan="2">By Quad (raw outlook)</td></tr>`;
  [1, 2, 3, 4].forEach(n => {
    const val = stanceRow[`quad${n}`];
    const c = /BULL/i.test(val || '') ? '#1c6c30' : /BEAR/i.test(val || '') ? '#8c1d1d' : '#6b7280';
    h += `<tr><td class="k">Quad ${n}</td><td class="v" style="color:${c};font-weight:600;font-size:10px;">${escapeHtml(val || '—')}</td></tr>`;
  });
  h += '</table>';
  pop.innerHTML = h;
  pop.style.display = 'block';
  _positionQuadPop(el, pop);
}

// ---------- Band 4: Factor scorecard ----------

function _fsColorCell(v) {
  if (v == null) return '';
  const n = Number(v) * 100;
  if (!Number.isFinite(n)) return '';
  const cls = n > 0 ? 'pos' : n < 0 ? 'neg' : '';
  return `<span class="${cls}">${n.toFixed(1)}%</span>`;
}

// TASK_134 A.6 -- verdict badges through the app's action-color vocabulary.
// Not a call to window.actionDisplay(): drv_category_perf's verdict codes
// (ADD/PRESS/HOLD/TRIM/TRIM_HARD/ROTATE) are category-allocation verdicts,
// a different vocabulary from actionDisplay's per-symbol BuySell codes (its
// own 'ADD' key means "buy to minimum lot", not this table's "add to this
// category") -- reusing the lookup by string would mislabel the badge.
// Spec asks for the *class-name convention* (act-buy*/act-sell*/act-neutral/
// act-mixed), which this mirrors directly against the token set.
const _VERDICT_CLS = {
  ADD: 'act-buy-weak', PRESS: 'act-buy',
  HOLD: 'act-neutral',
  TRIM: 'act-sell', TRIM_HARD: 'act-sell-strong',
  ROTATE: 'act-mixed',
};
// TASK_140 follow-up 17 -- popover text per verdict, matching the
// (band x quad) matrix + overrides in etl/derive_category_perf.py::_verdict
// exactly (under/at/over target-allocation x bullish/neutral/bearish quad
// stance, plus the ROTATE and risk_budget<55-caps-to-HOLD overrides).
const _VERDICT_DESC = {
  ADD: 'Under-allocated here and the quad regime is bullish for it — add exposure.',
  WATCH: 'Under-allocated here but the regime is neutral — worth watching, not a clear add yet.',
  AVOID: 'Under-allocated here and the regime is bearish — the gap is deliberate, don’t add.',
  HOLD: 'At target allocation (or ADD/PRESS capped here because the Risk Dial budget is below 55) — no allocation-based action.',
  PRESS: 'At target and bullish, with a positive 1-month trailing return — lean in rather than just hold.',
  TRIM: 'At or over target and the regime has turned bearish (or neutral while over) — trim back.',
  HOLD_NO_ADD: 'Over-allocated but the regime is still bullish — hold what you have, don’t add more.',
  TRIM_HARD: 'Over-allocated and the regime is bearish — trim aggressively.',
  ROTATE: 'Would otherwise be ADD, but trailing the benchmark in most windows — rotate into something else instead.',
};
function _verdictBadge(verdict) {
  if (!verdict) return '';
  const cls = _VERDICT_CLS[verdict] || 'act-neutral';
  const desc = _VERDICT_DESC[verdict] || '';
  return `<span class="fs-verdict ${cls}-tint" title="${escapeHtml(desc)}">${escapeHtml(verdict)}</span>`;
}

// TASK_140 follow-up 2 -- inline composition chart beside each scorecard
// table (replaces the earlier Composition popup entirely -- no click
// needed, and no second fetch: reuses the same rows loadFactorScorecard()
// already pulled). Sector/Asset class render a pie (weight%, part of a
// whole); Style renders a bar list instead of a pie since its tags overlap
// and don't sum to 100% (a stock can carry several style tags at once).
const _CAT_VARS = ['--cat1', '--cat2', '--cat3', '--cat4', '--cat5', '--cat6', '--cat7', '--cat8', '--cat9'];

function _svgns(tag) { return document.createElementNS('http://www.w3.org/2000/svg', tag); }

// Shared #tip tooltip (same element/pattern as risk_detail.js / risk_gauge_modal.js).
function _chartShowTip(evt, rows) {
  const tip = $('tip');
  if (!tip) return;
  tip.innerHTML = rows.map(r => `<div class="row"><span class="k">${r.k}</span><b>${r.v}</b></div>`).join('');
  tip.classList.add('show');
  tip.style.left = evt.clientX + 'px';
  tip.style.top = (evt.clientY - 10) + 'px';
}
function _chartHideTip() { const tip = $('tip'); if (tip) tip.classList.remove('show'); }
document.addEventListener('mousemove', e => {
  const tip = $('tip');
  if (tip && tip.classList.contains('show')) { tip.style.left = e.clientX + 'px'; tip.style.top = (e.clientY - 10) + 'px'; }
});

// TASK_140 follow-up 3 -- one color per category, assigned once and shared
// by the table's row swatch (category column) AND the chart slice/bar, so
// they're always the same color for the same category -- this replaces the
// separate legend-chip list under the pie (redundant with the table, which
// already carries category + weight% and now the color too). 'Unmapped'
// never gets one of these nine -- it's always --cat-unmapped, everywhere.
function _catColorMap(rows) {
  const map = new Map();
  let i = 0;
  (rows || []).forEach(r => {
    if (r.category === 'Unmapped' || map.has(r.category)) return;
    map.set(r.category, `var(${_CAT_VARS[i % _CAT_VARS.length]})`);
    i++;
  });
  return map;
}
function _catColor(colorMap, category) {
  if (category === 'Unmapped') return 'var(--cat-unmapped)';
  return colorMap.get(category) || 'var(--text-3)';
}

// 2026-08-10 -- last param generalized from `axis` (implicitly always
// openFactorExposureModal, the $/holdings popup) to `onClick(category)` so
// Market View's chart slices/bars can wire to openMarketViewDetailModal
// instead -- same "pie/bar chart clicks should match the table row clicks"
// behavior, just a different popup per caller. Pass null/undefined for no
// click-through (unchanged default). User: "graph clicks for bottom 3
// graphs are not working" -- Market View passed a hardcoded `null` here
// (from when its charts pointed at the $ modal, which didn't apply), which
// disabled clicks entirely instead of pointing at the new modal.
// 2026-08-14 -- briefly gained a `fillGap` param (a gray "Cash" gap-filler
// slice for Sector, whose rows don't sum to 100 since cash isn't
// sector-classified) so this pie's % matched the factor-scorecard table's
// WT% column (which divides by the whole portfolio, cash included) --
// reverted same day. User, after seeing it live: "top sector included the
// cash, which it should not." This pie's % is deliberately "% of the
// visible categories shown here", not "% of whole portfolio" -- won't
// equal the table's WT% number, by design (same reasoning as the
// Portfolio Mix panel's own Sector pie, web/portfolio_mix.js).
function _renderCatPie(svgId, rows, unmapped, colorMap, onClick) {
  const svg = $(svgId);
  if (!svg) return;
  svg.innerHTML = '';
  const items = (rows || []).filter(r => r.weight_pct != null && Number(r.weight_pct) > 0)
    .map(r => ({ category: r.category, weight_pct: r.weight_pct }));
  if (unmapped && unmapped.weight_pct != null) items.push({ category: unmapped.category, weight_pct: unmapped.weight_pct });
  if (!items.length) return;
  const total = items.reduce((s, r) => s + Number(r.weight_pct), 0);
  const cx = 95, cy = 90, r = 78;
  svg.setAttribute('viewBox', '0 0 190 190');
  let a0 = -Math.PI / 2;
  items.forEach(d => {
    const frac = Number(d.weight_pct) / total;
    const a1 = a0 + frac * Math.PI * 2;
    const color = _catColor(colorMap, d.category);
    const x0 = cx + r * Math.cos(a0), y0 = cy + r * Math.sin(a0);
    const x1 = cx + r * Math.cos(a1), y1 = cy + r * Math.sin(a1);
    const large = (a1 - a0) > Math.PI ? 1 : 0;
    const path = _svgns('path');
    path.setAttribute('d', `M${cx},${cy} L${x0},${y0} A${r},${r} 0 ${large} 1 ${x1},${y1} Z`);
    path.setAttribute('fill', color);
    path.setAttribute('stroke', 'var(--card-bg)'); path.setAttribute('stroke-width', '2');
    svg.appendChild(path);
    if (frac > 0.08) {
      const am = (a0 + a1) / 2, lx = cx + r * 0.65 * Math.cos(am), ly = cy + r * 0.65 * Math.sin(am);
      const lbl = _svgns('text');
      lbl.setAttribute('x', lx); lbl.setAttribute('y', ly + 3); lbl.setAttribute('class', 'slice-label');
      lbl.textContent = (frac * 100 >= 10 ? Math.round(frac * 100) : (frac * 100).toFixed(1)) + '%';
      svg.appendChild(lbl);
    }
    const hit = _svgns('path');
    hit.setAttribute('d', path.getAttribute('d')); hit.setAttribute('class', 'chart-hit');
    hit.addEventListener('mousemove', e => _chartShowTip(e, [{ k: d.category, v: (frac * 100).toFixed(1) + '%' }]));
    hit.addEventListener('mouseleave', _chartHideTip);
    // Same popup as clicking the matching table row (TASK_139 -- user
    // request: "pie chart clicks should display the same popups for
    // corresponding pies").
    if (onClick) {
      hit.style.cursor = 'pointer';
      hit.addEventListener('click', () => onClick(d.category));
    }
    svg.appendChild(hit);
    a0 = a1;
  });
}

// 2026-08-10 -- mine-vs-market Returns column, one per row in each of the 3
// column-2 grids' own table -- user: "remove the newly added bar charts and
// add them as a column to the grid as they corresponds to each row anyways
// (ex: 'Financials')." Was a separate SVG chart beside the table (2026-08-10
// earlier pass); moved into the table itself as the LAST <td> per row since
// each bar IS that row's own mine-vs-market return, no separate chart
// needed to cross-reference against the row. Two diverging (zero-centered,
// sign-colored) mini-bars per cell -- mine at full opacity, market at 0.55
// (same "secondary/deemphasized" convention as .gm-row-closed elsewhere) --
// via _fsReturnsBarCell(), called from loadFactorScorecard()'s own row-
// building loop below. Selecting a different period (#catReturnsPeriod,
// now on the Accounts filter bar -- "add radio buttons on to the filter
// bar") just re-runs reloadFactorScorecards() so this column's numbers
// (already fetched in every row, twr_*/bench_*) reflect it -- no separate
// cache/re-render path needed the way the old standalone chart required.
function _selectedCatReturnsPeriod() {
  const el = document.querySelector('#catReturnsPeriod input[name="catReturnsPeriod"]:checked');
  return el ? el.value : 'mtd';
}

async function _initCatReturnsPeriod() {
  const wrap = $('catReturnsPeriod');
  if (!wrap) return;
  wrap.querySelectorAll('input[name="catReturnsPeriod"]').forEach(r => {
    // 2026-08-10 -- also reloads Market View's own 3 grids (bottom three)
    // now that they carry a Returns column too -- user: "add the Returns
    // columns to bottom three grids also."
    r.addEventListener('change', () => { reloadFactorScorecards(); reloadMarketView(); });
  });
  // 2026-08-23 -- default hardcoded to 'today' (was server-decided
  // today-vs-yesterday via /api/dashboard/returns-period-default,
  // depending on whether an intraday TOSL/YFiles refresh had landed --
  // that distinction existed because twr_today used to be pure live-tick
  // mark-to-market and was meaningless/stale without one). Now that
  // twr_today falls back to the broker's own settled EOD figure once the
  // anchor date's snapshot lands (etl/derive_category_perf.py::
  // _eod_actual_change), "Today" is always the most useful default,
  // intraday refresh or not. User: "default to Today."
  const def = 'today';
  const radio = wrap.querySelector(`input[name="catReturnsPeriod"][value="${def}"]`);
  if (radio) radio.checked = true;
}

// 2026-08-10 -- $ amount (mine) added above the bars -- user: "add
// $amount (mine) to Returns columns. be creative so i can see the
// numbers." Not a fetched field (the API only has %twr per period, no
// $-per-period) -- approximated as market_value * (mine% / 100), the same
// "translate a % into its $ size" approximation _renderCatReturnsBars'
// predecessor and the rest of this app already lean on elsewhere (e.g.
// _catReturnsCache's old total-gain math). Compact K/M so it fits the
// column at a glance without hover; the exact-to-the-cent Cumulative $
// figure already lives in the Wt% cell for anyone who needs it. Market
// View passes null (no holdings, nothing to show in $).
function _fsCompactUsd(v) {
  if (v == null) return null;
  const abs = Math.abs(v);
  const sign = v >= 0 ? '+' : '-';
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
  return `${sign}$${Math.round(abs)}`;
}

// 2026-08-23 -- always-K formatter for the Cumulative P&L widget's account-
// balance badge -- unlike _fsCompactUsd this never switches to M above $1M
// and never signs (a balance, not a gain/loss) -- user explicitly asked for
// "total current account $ in K".
function _fmtKUsd(v) {
  if (v == null) return null;
  return '$' + Math.round(v / 1000).toLocaleString('en-US') + 'K';
}

// max: the shared per-table scale (max |mine|/|market| across every row for
// this period) so bar lengths are comparable row-to-row, computed once by
// the caller before building rows. mineDollar: mine's approximate $ impact
// at this period (see _fsCompactUsd above) -- null on Market View (no
// holdings).
function _fsReturnsBarCell(mine, mkt, max, mineDollar) {
  const bar = (v, cls) => {
    if (v == null) return '';
    const pct = Math.min(45, Math.abs(v) / max * 45).toFixed(1);
    const side = v >= 0 ? `left:50%;` : `right:50%;`;
    const sign = v >= 0 ? 'pos' : 'neg';
    return `<div class="fs-ret-bar ${cls} ${sign}" style="${side}width:${pct}%;"></div>`;
  };
  // 2026-08-11 bugfix -- v is a raw FRACTION (twr_*/bench_*), same unit
  // issue as rowMineDollar above -- needs *100 to read as a percentage,
  // matching _fsColorCell's own `Number(v) * 100`. Bar widths (above) were
  // unaffected -- v and max are both unscaled consistently, so their ratio
  // was always right; only this tooltip text was showing ~100x-too-small
  // numbers.
  const fmt = v => v != null ? `${v >= 0 ? '+' : ''}${(v * 100).toFixed(2)}%` : '—';
  const dollarText = _fsCompactUsd(mineDollar);
  // 2026-08-10 follow-up -- $ label moved BESIDE the bars (flex row) instead
  // of stacked above them -- stacking added a 2nd text line inside the
  // cell, and table rows size to their tallest cell, so it was silently
  // growing every row's height table-wide. User: "why the height of the
  // row increased?" Beside it, the cell's total height is unchanged (still
  // just .fs-ret-plot's 16px) -- the widened Returns column (18% -> 24%,
  // same pass) is exactly what makes room for it here instead.
  const dollarHtml = dollarText
    ? `<div class="fs-ret-dollar ${mineDollar >= 0 ? 'pos' : 'neg'}">${dollarText}</div>` : '';
  return `<td class="fs-returns-cell" title="Mine: ${fmt(mine)}${mineDollar != null ? ' (' + dollarText + ' approx.)' : ''} / Market: ${fmt(mkt)}">
    <div class="fs-ret-wrap">
      <div class="fs-ret-plot">
        <div class="fs-ret-mid"></div>
        ${bar(mine, 'fs-ret-mine')}
        ${bar(mkt, 'fs-ret-mkt')}
      </div>
      ${dollarHtml}
    </div>
  </td>`;
}

function _renderCatBars(svgId, rows, unmapped, colorMap, onClick) {
  const svg = $(svgId);
  if (!svg) return;
  svg.innerHTML = '';
  const items = (rows || []).filter(r => r.weight_pct != null && Number(r.weight_pct) > 0)
    .map(r => ({ category: r.category, weight_pct: r.weight_pct }));
  if (unmapped && unmapped.weight_pct != null) items.push({ category: unmapped.category, weight_pct: unmapped.weight_pct });
  items.sort((a, b) => Number(b.weight_pct) - Number(a.weight_pct));
  if (!items.length) return;
  const W = 190, H = items.length * 22;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const max = Math.max(...items.map(r => Number(r.weight_pct)));
  const rowH = H / items.length, barH = 15, labelW = 74, plotW = W - labelW - 6;
  items.forEach((d, i) => {
    const y = i * rowH + (rowH - barH) / 2;
    const color = _catColor(colorMap, d.category);
    const name = _svgns('text');
    name.setAttribute('x', labelW - 6); name.setAttribute('y', y + barH * 0.75);
    name.setAttribute('text-anchor', 'end'); name.setAttribute('class', 'bar-name');
    name.setAttribute('style', 'font-size:9px;');
    name.textContent = d.category.length > 11 ? d.category.slice(0, 10) + '…' : d.category;
    svg.appendChild(name);
    const w = (Number(d.weight_pct) / max) * plotW;
    const rect = _svgns('rect');
    rect.setAttribute('x', labelW); rect.setAttribute('y', y); rect.setAttribute('width', Math.max(w, 2));
    rect.setAttribute('height', barH); rect.setAttribute('rx', 3); rect.setAttribute('fill', color);
    svg.appendChild(rect);
    const hit = _svgns('rect');
    hit.setAttribute('x', 0); hit.setAttribute('y', y - 2); hit.setAttribute('width', W); hit.setAttribute('height', barH + 4);
    hit.setAttribute('class', 'chart-hit');
    hit.addEventListener('mousemove', e => _chartShowTip(e, [{ k: d.category, v: Number(d.weight_pct).toFixed(1) + '%' }]));
    hit.addEventListener('mouseleave', _chartHideTip);
    // Same popup as clicking the matching table row.
    if (onClick) {
      hit.style.cursor = 'pointer';
      hit.addEventListener('click', () => onClick(d.category));
    }
    svg.appendChild(hit);
  });
}

// TASK_140 -- one scorecard per axis, all three rendered simultaneously
// (relayout replaced the tab switcher -- see index.html/styles.css). Flows
// column dropped per user request (the "Returns degraded" banner it backed
// was also removed -- this user doesn't load transaction history often by
// design, so 'suspect' rows are expected, not actionable noise). Today/
// Yesterday are new single-day vs-Mkt columns (TASK_140,
// etl/derive_category_perf.py's EXTRA_WINDOWS), same delta convention as
// the existing 1w-3m columns.
// 2026-08-08 -- swapped the 1w/3w/1m/2m/3m fixed-trading-day columns for
// MTD/QTD/YTD calendar-boundary columns (etl/derive_category_perf.py::
// _window_days_since) per user request. twr_1w..twr_3m are still computed
// server-side (drv_category_perf keeps them, _verdict()'s PRESS/ROTATE
// logic still reads twr_1m/WINDOWS) -- only the display list changed.
const _FS_WINDOWS = [
  { key: 'today', label: 'Today', full: 'today (1 day)' },
  { key: 'yesterday', label: 'Yesterday', full: 'yesterday (the single prior trading day, not a 2-day window)' },
  { key: 'mtd', label: 'MTD', full: 'month-to-date (first trading day of this month through today)' },
  { key: 'qtd', label: 'QTD', full: 'quarter-to-date (first trading day of this quarter through today)' },
  { key: 'ytd', label: 'YTD', full: 'year-to-date (first trading day of this year through today)' },
];

// 2026-08-09 -- fixed width reserved for the category cell's caret cluster
// (main + up to 3 period carets + qtr + next-qtr, each a fixed-width glyph
// span per the neutral-alignment fix), so the category TEXT always starts
// at the same x regardless of row content, AND the Unmapped note's own
// "Unmapped" label (rendered outside the table, see loadFactorScorecard's
// `unmapped` var) can line up with it exactly by using the same number.
// Kept in sync BY HAND -- there's no single shared DOM element both read
// from, since the note lives in a sibling div, not a table cell. Recompute
// if the caret cluster's own glyph count/widths change:
//   main(11) + gap(6) + periods(3x: 9+1+9+1+9=29) + gap(6) + qtr(11) +
//   next-qtr(9) = 72, + .cat-quad-stance's own margin-right(5) = 77 --
// left at 81 (4px of harmless slack; a reservation only needs to be >=
// the actual content, not exact) after two 2026-08-10 size trims: periods
// went 31->29 ("make first month caret same size as other months" -- the
// current-month caret no longer matches the main caret's larger/bold
// size), then next-qtr went 11->9 ("make next quarter smaller" -- now
// matches the period carets' smaller size instead of the current-quarter
// caret's larger one).
// User: "alignment should skip two more carets" -- the qtr/next-qtr carets
// were added after the original 56px reservation was sized, and the
// wrapper span's old `min-width` (not `width`) let it silently grow past
// that reservation instead of erroring, so misalignment crept in unnoticed.
const _CARET_CLUSTER_PX = 81;

// 2026-08-10 -- quad-stance caret CLUSTER (main 60D-blend + one caret per
// window period + current-quarter + next-quarter), extracted out of
// loadFactorScorecard so the Market View cards (loadMarketView) can render
// the identical cluster instead of the single flat caret they used to fall
// back to -- user: "bottom three graph should look like the top except
// dollar as accounts/holdings are not applicable." stanceRow is a row from
// GET /api/quad/factor-stance (category/score/stance/months/qtr/next_qtr);
// months/qtr/next_qtr are simply absent for the Market View Source filter's
// point-in-time sources (SSS/PS/etc -- see _quad_factor_stance_by_source),
// so this degrades gracefully to just the main caret in that case.
function _quadCaretCluster(stanceRow, curQtrOp, nextQtrOp) {
  if (!stanceRow) return '';
  const mv = Number(stanceRow.score) || 0;
  const mCol = mv > 0 ? '#16a34a' : mv < 0 ? '#dc2626' : '#9ca3af';
  const mGlyph = mv > 0 ? '&#9650;' : mv < 0 ? '&#9660;' : '&#8211;';
  // every glyph span below (main/period/qtr/next-qtr) gets a fixed inline-
  // block width + text-align:center -- the neutral glyph (&#8211; en-dash)
  // is much narrower than the bullish/bearish triangles (&#9650;/&#9660;)
  // at the same font-size, so an un-fixed-width span shifted everything
  // after it left whenever a row's carets included a neutral read.
  const mainCaret = `<span style="color:${mCol};font-size:11px;font-weight:700;display:inline-block;width:11px;text-align:center;">${mGlyph}</span>`;
  // 2026-08-10 -- all period carets (current month + later-in-window ones)
  // same size now -- the current-month caret used to match the main 60D
  // caret's larger bold size to stand out; user: "everywhere make first
  // month caret same size as other months" (applies globally -- this is
  // the one shared function both the top 3 $ grids and Market View render
  // from).
  const periodCarets = (stanceRow.months || []).map(mo => {
    const v = Number(mo.stance) || 0;
    const sCol = v > 0 ? '#16a34a' : v < 0 ? '#dc2626' : '#9ca3af';
    const glyph = v > 0 ? '&#9650;' : v < 0 ? '&#9660;' : '&#8211;';
    return `<span style="color:${sCol};width:9px;display:inline-block;text-align:center;">${glyph}</span>`;
  }).join('<span style="display:inline-block;width:1px;"></span>');
  const gap = `<span style="display:inline-block;width:6px;"></span>`;
  const qtrCaret = (stanceRow.qtr && stanceRow.qtr.stance != null) ? (() => {
    const qv = Number(stanceRow.qtr.stance) || 0;
    const qCol = qv > 0 ? '#16a34a' : qv < 0 ? '#dc2626' : '#9ca3af';
    const qGlyph = qv > 0 ? '&#9650;' : qv < 0 ? '&#9660;' : '&#8211;';
    return `<span style="color:${qCol};opacity:${curQtrOp};font-size:11px;font-weight:700;display:inline-block;width:11px;text-align:center;" title="${escapeHtml(stanceRow.qtr.quad || '')} (current quarter)">${qGlyph}</span>`;
  })() : '';
  // 2026-08-10 -- smaller than the current-quarter caret (9px, not bold --
  // same size as the period carets) so current vs. next quarter reads as
  // primary vs. secondary, matching the main-caret/period-caret size
  // convention already used elsewhere in this cluster. User: "make next
  // quarter smaller."
  const nextQtrCaret = (stanceRow.next_qtr && stanceRow.next_qtr.stance != null) ? (() => {
    const nv = Number(stanceRow.next_qtr.stance) || 0;
    const nCol = nv > 0 ? '#16a34a' : nv < 0 ? '#dc2626' : '#9ca3af';
    const nGlyph = nv > 0 ? '&#9650;' : nv < 0 ? '&#9660;' : '&#8211;';
    return `<span style="color:${nCol};opacity:${nextQtrOp};width:9px;display:inline-block;text-align:center;" title="${escapeHtml(stanceRow.next_qtr.quad || '')} (next quarter)">${nGlyph}</span>`;
  })() : '';
  // title="" breaks inheritance from the row's own title tooltip -- without
  // it, hovering a caret showed both the native browser tooltip and the
  // custom #quadPop popover at once, overlapping.
  return `<span class="cat-quad-stance" title="" style="cursor:help;margin-right:5px;font-size:9px;letter-spacing:1px;">${mainCaret}${gap}${periodCarets}${gap}${qtrCaret}${nextQtrCaret}</span>`;
}

// Current/next-quarter caret cross-fade opacities (extracted alongside
// _quadCaretCluster for the same reuse reason). Outside the last 15 days of
// the current quarter, the current-quarter caret is full color and the
// next-quarter caret sits at a fixed light/faded baseline; INSIDE that
// window they linearly cross-fade toward the opposite state as
// days_to_qtr_end counts down to 0.
function _qtrFadeOpacities(daysToQtrEnd) {
  const QTR_FADE_DAYS = 15, QTR_LIGHT_OP = 0.35;
  const qtrFadeT = (daysToQtrEnd != null && daysToQtrEnd <= QTR_FADE_DAYS)
    ? Math.max(0, Math.min(1, (QTR_FADE_DAYS - daysToQtrEnd) / QTR_FADE_DAYS)) : 0;
  return [1 - qtrFadeT * (1 - QTR_LIGHT_OP), QTR_LIGHT_OP + qtrFadeT * (1 - QTR_LIGHT_OP)];
}

async function loadFactorScorecard(axis, bodyId, chartId) {
  const body = $(bodyId);
  if (!body) return;
  try {
    const params = new URLSearchParams({ axis });
    if (state.date) params.set('date', state.date);
    // 2026-08-09 -- Accounts filter param goes on the $/Wt%/TWR endpoint
    // only -- /api/quad/factor-stance's quad stance is a per-symbol market
    // read (which quad favors which sector), the same regardless of which
    // account holds a position, so it never needs an accounts filter.
    const scoreParams = new URLSearchParams(params);
    if (state.catAccounts.length) scoreParams.set('accounts', state.catAccounts.join(','));
    const [r, stanceData] = await Promise.all([
      fetchJson(`/api/cockpit/factor-scorecard?${scoreParams.toString()}`),
      fetchJson(`/api/quad/factor-stance?${params.toString()}`).catch(() => null),
    ]);
    // 2026-08-11 -- Unmapped folded into the same row list as every other
    // category (Financials/Equities/etc) instead of the special note-
    // styled line that used to render below the table -- user: "add
    // unmapped as a row just like Equities etc." Re-sorted by weight_pct
    // (same DESC NULLS LAST convention the backend's own ORDER BY uses for
    // r.rows) so it takes its natural place by size rather than always
    // trailing last. The dedicated chart renderers (_renderCatBars/
    // _renderCatPie below) still take r.rows/r.unmapped separately -- this
    // only changes the TABLE.
    const allRows = (r.rows || []).slice();
    if (r.unmapped) allRows.push(r.unmapped);
    allRows.sort((a, b) => {
      const aw = a.weight_pct, bw = b.weight_pct;
      if (aw == null && bw == null) return 0;
      if (aw == null) return 1;
      if (bw == null) return -1;
      return Number(bw) - Number(aw);
    });
    // 2026-08-10 -- "Overlapping tags -- not an allocation" note removed
    // for Style (both here and in Market View below) per user request.
    // TASK_140 follow-up 3 -- same color, category column swatch + chart
    // slice/bar. Computed once here from the same row order the table
    // below gets, so table and chart never disagree. ('Unmapped' is
    // skipped for color assignment either way, see _catColorMap.)
    const colorMap = _catColorMap(allRows);
    // 2026-08-07 -- category name -> quad-stance row, matched case/trim-
    // insensitively since ref_quad_outlook's own casing can differ from
    // drv_category_perf's (e.g. "Health care" vs "Health Care", same gotcha
    // as the earlier Sector exposure case-sensitivity fix).
    const stanceMap = new Map();
    (stanceData?.rows || []).forEach(sr => stanceMap.set(String(sr.category).trim().toLowerCase(), sr));
    // 2026-08-09 -- current/next-quarter caret cross-fade: outside the last
    // 15 days of the current quarter, the current-quarter caret is full
    // color and the next-quarter caret sits at a fixed light/faded
    // baseline; INSIDE that window, they linearly cross-fade toward the
    // opposite state as days_to_qtr_end counts down to 0, so the next
    // quarter's caret is at full color exactly at quarter-end. User:
    // "end of current quarter (15 days to end): fade the color to light
    // and the next quarter color: use the full color, until then fade the
    // next quad caret color."
    const [curQtrOp, nextQtrOp] = _qtrFadeOpacities(stanceData?.days_to_qtr_end);
    // 2026-08-10 -- Returns column (last <td> per row) -- period comes from
    // the shared #catReturnsPeriod radio group; retMax is the shared scale
    // across every row's mine/market value at that period, computed once
    // here so bar lengths are comparable row-to-row (a single row can't
    // sensibly self-scale). See _fsReturnsBarCell.
    const _retPeriod = _selectedCatReturnsPeriod();
    const _retMax = Math.max(1, ...allRows.flatMap(rr =>
      [rr[`twr_${_retPeriod}`], rr[`bench_${_retPeriod}`]].filter(v => v != null).map(Math.abs)));
    // 2026-08-10 -- Total row (bottom of table) -- user: "i need the totals
    // somewhere based on the period selected (overall gain or loss for
    // that period)." Accumulated alongside each row's own mineDollar (same
    // market_value * twr% approximation, summed here rather than
    // recomputed). Unmapped now participates like any other row (2026-08-
    // 11) -- its API row carries the same twr_*/bench_* fields as every
    // category (they were just being split out into r.unmapped by
    // api/routers/cockpit.py, not actually missing).
    let _retTotalDollar = 0, _retTotalMv = 0;
    const rows = allRows.map(row => {
      // 2026-08-09 -- row hover replaced with $ amounts instead of the
      // per-window you/mkt performance breakdown -- category $ value, the
      // equity-sleeve $ total it's a share of (same denominator behind
      // weight_pct_equities), and the whole-portfolio $ total (same
      // denominator behind weight_pct). Both totals are backed out from
      // market_value/weight_pct rather than fetched separately -- every
      // row already carries its own weight_pct(_equities) against the
      // same shared denominator, so this is exact, not an approximation.
      // User: "hover/popover/tooltip for category column -> instead of
      // displaying market and mine percentages, display amounts $ amount,
      // $ account total and $ total portfolio."
      // 2026-08-09 follow-up -- each line also shows the % it represents
      // ("next to them indicate % of total etc"): Amount gets both %s
      // that were removed (of equities / of portfolio, same weight_pct(_
      // equities) fields as the Wt% column); Equities total gets its own
      // % of the whole portfolio (how much of your book is equities at
      // all); Portfolio total is trivially 100%, shown for symmetry.
      const fmtTipUsd = (v) => v != null ? '$' + Math.round(v).toLocaleString() : '—';
      const fmtTipPct = (v) => v != null ? `${Number(v).toFixed(1)}%` : '—';
      const mv = row.market_value != null ? Number(row.market_value) : null;
      const totalEquityDollar = (mv != null && row.weight_pct_equities) ? mv / (Number(row.weight_pct_equities) / 100) : null;
      const totalPortfolioDollar = (mv != null && row.weight_pct) ? mv / (Number(row.weight_pct) / 100) : null;
      const equityOfPortfolioPct = (totalEquityDollar != null && totalPortfolioDollar)
        ? totalEquityDollar / totalPortfolioDollar * 100 : null;
      const amountPct = row.weight_pct_equities != null
        ? `${fmtTipPct(row.weight_pct_equities)} of equities / ${fmtTipPct(row.weight_pct)} of portfolio`
        : `${fmtTipPct(row.weight_pct)} of portfolio`;
      const titleParts = [
        `Amount: ${fmtTipUsd(mv)} (${amountPct})`,
        totalEquityDollar != null
          ? `Equities total: ${fmtTipUsd(totalEquityDollar)} (${fmtTipPct(equityOfPortfolioPct)} of portfolio)` : null,
        `Portfolio total: ${fmtTipUsd(totalPortfolioDollar)} (100%)`,
      ].filter(Boolean).join('\n');
      // 2026-08-08 -- show BOTH "mine" (twr) and "not mine" (bench/mkt)
      // per user request, instead of just the twr-bench delta -- the delta
      // alone was misreadable when twr is 0 (currently the case here from
      // the stale-transaction-feed gap-guard, see loadTxnFeedGaps): a
      // genuinely-positive benchmark could still show as a negative red
      // delta with no visibility into WHY. Primary = your return (bold);
      // secondary = market/benchmark return (smaller, own sign color).
      const cells = _FS_WINDOWS.map(w => {
        const twr = row[`twr_${w.key}`], bench = row[`bench_${w.key}`];
        const you = _fsColorCell(twr) || '<span class="fs-dash">—</span>';
        const mkt = bench != null ? `<span class="fs-bench-cell">/ ${_fsColorCell(bench)}</span>` : '';
        return `<td>${you}${mkt}</td>`;
      }).join('');
      const weightPct = row.weight_pct != null ? Number(row.weight_pct) : null;
      // 2026-08-07 -- quad-stance carets: the MAIN caret is the blended 60D
      // window score (the same number driving the Verdict column), then a
      // gap, then one caret per window period so each period's own read is
      // also visible -- e.g. "▲  ▲ ▲ ▲" for 60D-blend / 08(Q3) / 09(Q1) /
      // 10(Q2). Matches the per-period breakdown already shown in the
      // Regime Band's "Window (60d): 08 (Q3) 42% · 09 (Q1) 50% · 10 (Q2) 8%"
      // line. See _showCategoryQuadPop for the full table on hover.
      const catKey = String(row.category).trim().toLowerCase();
      const stanceRow = stanceMap.get(catKey);
      const stanceIcon = _quadCaretCluster(stanceRow, curQtrOp, nextQtrOp);
      // TASK_139 -- row click opens the same exposure-detail modal as the
      // Risk Dial's fired gauges (Screen D of the design doc), keyed by
      // (axis, category) instead of gauge_key.
      return `<tr title="${escapeHtml(titleParts)}" class="fs-clickable" data-cat="${escapeHtml(catKey)}"
                   onclick="openFactorExposureModal('${escapeHtml(axis)}', '${escapeHtml(row.category).replace(/'/g, "\\'")}')">
        <td><span style="display:inline-block;width:${_CARET_CLUSTER_PX}px;">${stanceIcon}</span>${escapeHtml(row.category)}</td>
        <td class="fs-weight-cell" title="${escapeHtml(
            row.weight_pct_equities != null
              ? 'Weight — % of your EQUITIES only (bold) / % of your TOTAL portfolio incl. cash+bonds+etc (small)'
              : 'Weight — % of your total portfolio'
          )}">
          ${(() => {
            // 2026-08-08 -- equity% is primary (bar + bold figure) for
            // sector/style, since that's how sector/style allocation is
            // normally read; total-portfolio% (the old primary) drops to a
            // muted secondary line. asset_class has no weight_pct_equities
            // (not applicable -- that axis IS the total-portfolio view) so
            // it keeps total% as primary, unchanged. The <td>'s own title
            // (above) breaks inheritance from the <tr>'s twr/bench tooltip,
            // which was otherwise leaking through here -- same
            // title-inheritance issue as the caret-cluster overlap fix.
            const primary = row.weight_pct_equities != null ? Number(row.weight_pct_equities) : weightPct;
            const bar = primary != null ? `<span class="fs-weight-bar" style="width:${Math.max(0, Math.min(100, primary))}%"></span>` : '';
            const text = primary != null ? `<span class="fs-weight-text">${primary.toFixed(1)}%</span>` : '';
            const secondary = (row.weight_pct_equities != null && weightPct != null)
              ? `<span class="fs-weight-eq">/ ${weightPct.toFixed(1)}%</span>` : '';
            // 2026-08-10 -- $ amount now shown inline (was hover-tooltip
            // only, see the tooltip block above this row) -- user: "display
            // amounts where ever is applicable in the dashboard grids."
            const dollar = mv != null ? `<span class="fs-weight-eq">(${fmtTipUsd(mv)})</span>` : '';
            return bar + text + secondary + dollar;
          })()}
        </td>
        ${cells}
        ${(() => {
          const rowMine = row[`twr_${_retPeriod}`];
          // 2026-08-11 bugfix -- twr_* is stored as a raw FRACTION (e.g.
          // -0.0042 = -0.42%), not a percentage number -- confirmed against
          // _fsColorCell's own `Number(v) * 100` when formatting the %
          // TEXT. This $ approximation used to divide by 100 too (as if
          // twr were already a percentage), making every $ figure in this
          // column ~100x too small ever since it was added. User: "isn't
          // totals in all grids should be matched? ... check the numbers,
          // they are not correct."
          const rowMineDollar = (mv != null && rowMine != null) ? mv * rowMine : null;
          if (rowMineDollar != null) { _retTotalDollar += rowMineDollar; _retTotalMv += mv; }
          return _fsReturnsBarCell(rowMine, row[`bench_${_retPeriod}`], _retMax, rowMineDollar);
        })()}
      </tr>`;
    }).join('');
    // 2026-08-10 -- Total row -- see _retTotalDollar/_retTotalMv comment
    // above. Weighted-avg % approximated the same way each row's own %
    // already is (dollar / market-value-base), not a true dollar-weighted
    // TWR -- consistent with the rest of this column, not a new precision
    // claim.
    const retTotalPct = _retTotalMv ? (_retTotalDollar / _retTotalMv * 100) : null;
    const retTotalText = _fsCompactUsd(_retTotalDollar) || '$0';
    const retTotalRow = `<tr class="fs-total-row">
      <td>Total</td>
      <td class="fs-weight-cell"></td>
      ${_FS_WINDOWS.map(() => '<td class="fs-dash">—</td>').join('')}
      <td class="fs-returns-cell">
        <div class="fs-ret-total ${_retTotalDollar >= 0 ? 'pos' : 'neg'}">
          ${retTotalText}${retTotalPct != null ? ` (${retTotalPct >= 0 ? '+' : ''}${retTotalPct.toFixed(2)}%)` : ''}
        </div>
      </td>
    </tr>`;
    // 2026-08-11 -- the old special note-styled Unmapped line (below the
    // table, own alignment math to fake lining up with the Category/Wt%
    // columns) is gone -- Unmapped now renders as a genuine <tr> inside
    // `rows` above, via `allRows`, with the exact same cells/click-through/
    // tooltip every other category gets. User: "add unmapped as a row just
    // like Equities etc."
    const headCells = _FS_WINDOWS
      .map(w => `<th title="Top: your time-weighted return, ${w.full}. Bottom (smaller): its benchmark ETF's return over the same period.">${w.label}</th>`)
      .join('');
    // 2026-08-10 -- Returns column header -- period-labeled so it's clear
    // which of the 5 periods (radio group on the Accounts filter bar) the
    // bars below reflect. See _fsReturnsBarCell.
    const retLabel = (_FS_WINDOWS.find(w => w.key === _retPeriod) || {}).label || _retPeriod;
    // TASK_136 A.3 -- wrapped in overflow-x:auto so the table degrades (its
    // own scrollbar) at narrow widths instead of forcing the grid track
    // wider than its share.
    body.innerHTML = `
      <div style="overflow-x:auto">
        <table class="fs-table">
          <thead><tr><th title="Category, sector/asset-class/style">Category</th>
            <th title="Weight — % of your total portfolio">Wt%</th>
            ${headCells}
            <th title="Mine (solid) vs Market (faded), ${retLabel}">Returns (${retLabel})</th></tr></thead>
          <tbody>${rows ? rows + retTotalRow : `<tr><td colspan="${3 + _FS_WINDOWS.length}">No rows.</td></tr>`}</tbody>
        </table>
      </div>
    `;
    if (stanceData) {
      body.querySelectorAll('tr[data-cat]').forEach(tr => {
        const icon = tr.querySelector('.cat-quad-stance');
        const stanceRow = icon ? stanceMap.get(tr.dataset.cat) : null;
        if (!icon || !stanceRow) return;
        icon.addEventListener('click', e => e.stopPropagation());
        icon.addEventListener('mouseover', () => _showCategoryQuadPop(icon, stanceRow, stanceData));
        icon.addEventListener('mouseout', e => {
          if (e.relatedTarget && e.relatedTarget.closest('.cat-quad-stance')) return;
          _hideQuadPop();
        });
      });
    }
    if (chartId) {
      const onSliceClick = cat => openFactorExposureModal(axis, cat);
      if (axis === 'style') {
        _renderCatBars(chartId, r.rows, r.unmapped, colorMap, onSliceClick);
      } else {
        _renderCatPie(chartId, r.rows, r.unmapped, colorMap, onSliceClick);
        // TASK_140 follow-up 16 -- the chart is a fixed 190px square
        // (.cat-chart's flex-basis); when the table is shorter than that
        // (e.g. Asset class's 7 rows), .cat-body's flex-start row height
        // was still set by the taller chart, leaving empty space below the
        // shorter table column. Measures the table's REAL rendered height
        // (offsetHeight forces a synchronous reflow -- no CSS-estimate
        // guessing this time) and caps the chart down to match whenever
        // it's the taller one, so both columns end the row at the same
        // point.
        // 2026-08-08 BUGFIX -- this was setting chartBox.style.flexBasis,
        // but .cat-body is `display:flex` with NO flex-direction override
        // (row, the default), so flex-basis controls WIDTH, not height.
        // Setting it from a HEIGHT measurement silently squeezed .cat-chart
        // narrower whenever a table was short (Asset class's 8 rows vs
        // Sector's 11), which is exactly why Asset class's chart measured
        // 204px wide against Sector's 218px and the whole table column
        // after it started at a different x -- confirmed via user
        // screenshot + devtools measurement. Fixed to set the SVG's own
        // height instead, leaving .cat-chart's width (and therefore every
        // .cat-table-col's left edge) untouched and identical across axes.
        const svg = $(chartId);
        if (svg) {
          const tableH = body.offsetHeight;
          svg.style.height = (tableH > 0 && tableH < 190) ? `${tableH}px` : '';
        }
      }
    }
  } catch (e) {
    console.error(`factor scorecard (${axis}) failed:`, e);
    body.innerHTML = '<div class="ev-fail">&#9888; Factor scorecard unavailable.</div>';
  }
}

// ---------- Band 6: Housekeeping ----------

async function loadHousekeeping() {
  const line = $('housekeepingLine');
  try {
    const anchor = await fetchJson('/api/anchor-status').catch(() => null);
    state.anchorDate = anchor ? anchor.anchor_date : null;
    const ok = !anchor || !anchor.is_stale;
    state.housekeepingOk = ok;
    state.housekeepingMsg = ok ? '' : (anchor.message || 'Data is behind the expected market close.');
    if (line) {
      line.innerHTML = `<span class="hk-dot ${ok ? 'ok' : 'bad'}"></span>`
        + (ok ? 'Data current.' : escapeHtml(anchor.message || 'Data behind expected market close.'));
    }
  } catch (e) {
    console.error('housekeeping (anchor-status) failed:', e);
    state.housekeepingOk = false;
    state.housekeepingMsg = 'The data-freshness check itself failed (could not reach /api/anchor-status).';
    if (line) line.innerHTML = '<span class="hk-dot bad"></span>Housekeeping check failed.';
  }
  await loadTxnFeedGaps();
  await loadEconIndicators();   // 2026-10-20: SYMBOL (near-term earnings) panel removed; the Earnings box covers 30 days
}

// TASK_134 C.1 -- per-account transaction-feed staleness (Schwab hist_cst /
// Fidelity hist_ft falling behind their own hist_cs/hist_f positions).
async function loadTxnFeedGaps() {
  const box = $('housekeepingGaps');
  try {
    const r = await fetchJson('/api/cockpit/housekeeping').catch(() => null);
    const gaps = (r && r.txn_feed_gaps) || [];
    state.txnFeedGapCount = gaps.length;
    if (!box) return;
    box.innerHTML = gaps.map(g => {
      const gapTxt = g.transactions_last
        ? `${g.gap_trading_days} trading days behind (last transaction ${g.transactions_last})`
        : 'no transactions ever loaded';
      return `<div class="hk-line hk-gap-line">
        <span class="hk-dot bad"></span>${escapeHtml(g.broker)} ${escapeHtml(g.account)} — ${gapTxt}
      </div>`;
    }).join('');
  } catch (e) {
    console.error('txn feed gaps failed:', e);
    state.txnFeedGapCount = 0;
    if (box) box.innerHTML = '';
  }
}

// 2026-08-09 -- re-runs just the 3 stacked grids (Sector/Asset Class/
// Style), not the whole dashboard -- used by both refreshAll() and the
// Accounts filter's change handler (loadCatAccountFilter), which only
// needs to refresh these 3, not re-fetch Risk Dial/Regime/Events/etc.
function reloadFactorScorecards() {
  return Promise.all([
    loadFactorScorecard('sector', 'sectorScorecardBody', 'sectorChart'),
    loadFactorScorecard('asset_class', 'assetClassScorecardBody', 'assetChart'),
    loadFactorScorecard('style', 'styleScorecardBody', 'styleChart'),
  ]);
}

// 2026-08-12 -- the 3 Today-snapshot widgets (Asset Class/Sector/Style,
// _tsRow()/loadTodaySnapshot()) were removed entirely -- their numbers came
// from drv_category_perf.twr_today, a mark-to-market APPROXIMATION (freeze
// yesterday's shares, re-price at today's live quote) that can diverge
// sharply from the broker's own actual today's-gain figure whenever you've
// traded that day (a sold position still counts as held at yesterday's
// qty, a bought one isn't counted until tomorrow) -- confirmed diverging by
// ~$2400 on a live check (-$2159 approx. vs +$273.54 actual). User: "why
// the values are not correct?" -> chose "Remove those graphs" over
// rebuilding a proper broker-based per-category breakdown. The Cumulative
// P&L widget below is unaffected -- it already uses the accurate broker
// figure (day_chng_dollar/today_gl_dollar via /api/portfolio/trends +
// /api/portfolio/summary), not twr_today.

// 2026-08-11 -- Cumulative P&L mini chart -- same chart (Day Change bars +
// Cumulative P&L line) as the Portfolio screen's Trends panel (web/portfolio.js::
// renderTrendCharts/#chTrendCum), same /api/portfolio/trends endpoint,
// just trimmed to the last 10 data points client-side (no "10d" period
// exists server-side -- period only accepts mtd/ytd/1y/5y/30d/90d/180d,
// see api/routers/dash.py::get_portfolio_trends -- 30d is fetched and
// sliced rather than adding one). Whole-portfolio, unfiltered: that
// endpoint takes a single `account`, not a list, so it has no equivalent
// of the Dashboard's multi-select Accounts filter (state.catAccounts).
// User: "add same graph that you portfolio screen (cumulative p&L) but
// show last 10 days -> add it in the same line as today's graph row in
// the front."
// Day Change bar color for a still-pending CST/FT estimate (etl/mark_sales.py
// -> drv_realized_gain_estimate) -- matches web/portfolio.js's same constant
// and .pill-est -- deliberately not green/red-by-sign so a provisional
// figure reads as visually distinct at a glance, not a confirmed gain/loss.
const ESTIMATE_BAR_COLOR = 'rgba(90,62,168,0.85)';

let _cumPnlChart = null;
// Cached for the expand-to-modal view (openDashTrendModal) -- the FULL
// (unsliced) trends response + the same override figures used for the
// mini widget's last bar, so the modal can show the whole selected period
// at full resolution instead of just the last-10-days the mini chart shows.
let _lastDashTrendData = null;
// Bulleted breakdown of Today's change (account value change) -- shared by the
// Today pill, the bar hover and the expanded chart. c = summaryChg object.
function _dashChgTipLines(c) {
  if (!c) return null;
  const sg = (v) => (v >= 0 ? '+' : '-') + '$' + Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const L = ["Today's change = account value now − previous snapshot: " + sg(c.val),
    ...(Math.abs(c.deposit || 0) >= 0.5 ? ['• Deposits / withdrawals left out: ' + sg(c.deposit)] : []),
    '• Day gain on shares still held: ' + sg(c.held),
    '• Gain/loss on shares sold today: ' + sg(c.sold) + (c.est !== 0 ? ' (estimate)' : ''),
    '• Dividends / interest: ' + sg(c.div)];
  if (c.txnLoaded) {
    L.push('• Not explained (fees, price gaps, deposits not yet recorded): ' + sg(c.diff));
  } else {
    L.push('• Trades and cash flow not separated yet: ' + sg(c.diff));
    L.push('Transactions are loaded only through ' + (c.txnThrough || '?') + '.');
  }
  L.push('Earlier bars show profit only (no deposits/trades).');
  return L;
}
let _lastDashSummaryToday = null;     // { today, todayEst, period }
async function loadCumPnlSnapshot() {
  const canvas = $('tsCumPnlChart');
  const totalEl = $('tsCumPnlTotal');
  const todayEl = $('tsCumPnlToday');
  const acctTotalEl = $('tsCumPnlAcctTotal');
  if (!canvas || typeof Chart === 'undefined') return;
  try {
    // 2026-08-11 -- period now comes from #tsCumPnlPeriod (same dropdown/
    // options/default as portfolio.html's #trendsPeriod), not a hardcoded
    // '30d' -- user: "remove the header text 10 D and replace it with same
    // drop down as portfolio screen."
    const periodEl = $('tsCumPnlPeriod');
    const period = (periodEl && periodEl.value) || '30d';
    const trendsParams = new URLSearchParams({ period });
    // 2026-08-11 -- Accounts filter (state.sideAccounts) now applies here
    // too, via the new accounts= param on /api/portfolio/trends (mirrors
    // /api/cockpit/factor-scorecard's own accounts= the other 3 widgets
    // already used) -- user: "Move the filter bar to the top and apply
    // the filter to four graphs."
    const filtered = state.sideAccounts.length > 0;
    if (filtered) trendsParams.set('accounts', state.sideAccounts.join(','));
    // 2026-08-22 -- /api/portfolio/summary has no accounts= param of its
    // own, but it always returns the full by_account breakdown (each entry
    // already carries the same complete today_gain_dollar the unfiltered
    // override below uses) -- so fetch it unconditionally and, when
    // filtered, sum the matching accounts' today_gain_dollar ourselves
    // instead of skipping the override. Previously skipping it while
    // filtered silently fell back to the plainer trends day_change figure
    // (misses the sold-today intraday move + dividends/interest) -- user:
    // "Today number, when i select IRA checkbox, Today's number is showing
    // as +1.6K instead of 3.xK."
    // 2026-08-22 -- latest_prices=true asks the backend to overlay a live
    // intraday delta from drv_quote on top of the last-loaded CS/F snapshot
    // (see api/routers/dash.py::get_portfolio_summary) -- user: "How does
    // it work during intraday?" It's a no-op (pricing='eod') once the
    // market's closed or before today's file has loaded, so this is safe to
    // always request. summary.pricing drives the Live/EOD badge below.
    const summaryParams = new URLSearchParams({ latest_prices: 'true' });
    if (state.date) summaryParams.set('date', state.date);
    const [r, summary] = await Promise.all([
      fetchJson('/api/portfolio/trends?' + trendsParams.toString()),
      fetchJson('/api/portfolio/summary?' + summaryParams.toString())
        .catch(() => null),
    ]);
    const N = 10;
    const dates = (r.dates || []).slice(-N);
    const dayArr = (r.day_change || []).slice(-N);
    // 2026-08-11 -- last bar overridden with /api/portfolio/summary's
    // today_gain_dollar (the same figure the Portfolio screen's "Today's
    // Gain" KPI tile shows, kpiToday in portfolio.js) instead of the plain
    // trends-endpoint day_change for that date. The two are NOT the same
    // computation even on the Portfolio screen itself: trends' day_change
    // is just broker day_chng_dollar/today_gl_dollar, while summary's
    // today_gain_dollar additionally adds the intraday move on shares SOLD
    // today and today's dividends/interest (see api/routers/dash.py::
    // get_portfolio_summary's cs_sold_move/cs_div_int) -- summary is the
    // more complete, authoritative number, so this widget now matches it.
    // User: "I need to see the same numbers (today's gain) and cum gain."
    //
    // 2026-08-11 -- Cum now taken DIRECTLY from r.cumulative_pl (same
    // running sum the Portfolio screen's own Trends chart computes from
    // this same endpoint at the SAME period, now that #tsCumPnlPeriod
    // mirrors #trendsPeriod's options/default), just sliced to the last 10
    // points for display -- NOT reset to 0 at day 1 of the window. A prior
    // version recomputed a fresh from-zero 10-day sum instead, which is a
    // different, smaller number by design (it drops everything before the
    // visible window) -- that's why it didn't match. User: "Cum number is
    // not matching with portfolio screen. I want to see same numbers."
    // Only the LAST point is nudged
    // by the same delta the today_gain_dollar override introduces below,
    // so the line's endpoint stays consistent with the (now more accurate)
    // last bar instead of silently disagreeing with it.
    const cumRaw = (r.cumulative_pl || []).slice(-N);
    const cum = cumRaw.slice();
    // Filtered: sum today_gain_dollar across just the selected accounts --
    // unfiltered: use the whole-portfolio total directly, as before.
    // by_account entries carry account_tag (short_name), not account_number
    // (their 'account' field is a composed display string for Fidelity, not
    // the raw number) -- so match via state.accountTagByNumber, the same
    // account_number -> short_name map the checkbox list itself is built
    // from, rather than state.sideAccounts directly.
    let summaryToday = null;
    // 2026-08-23 -- total CURRENT account $ (market value + cash, i.e. the
    // account balance right now -- not a gain/loss figure) shown in K
    // alongside Today/Cum -- user: "cumulative P&L graph -> bar chart ->
    // display total $ somewhere" -> "total current account $ in K". Same
    // filtered/unfiltered split as summaryToday below: filtered sums
    // market_value+cash_value across the selected accounts' by_account
    // rows, unfiltered uses summary's own top-level totals directly.
    let acctTotal = null;
    // Provisional portion of summaryToday (etl/mark_sales.py estimate,
    // zero once the real CST/FT-derived number lands) -- same filtered/
    // unfiltered split, flagged on the Today pill below rather than
    // blended in unmarked.
    let summaryTodayEst = 0;
    // 2026-10-10, user-directed: the "Today" pill shows the account VALUE
    // change (same as the Portfolio screen's Today's Change), with the
    // leftover vs the profit-style figure as a small delta + tooltip
    // breakdown. The bars/cum line below stay profit-only (summaryToday), so
    // deposits/trades can't distort the P&L chart. Null -> fall back.
    let summaryChg = null;
    const _chgFrom = (rows) => {
      if (!rows.length || rows.some(a => a.value_change_dollar == null)) return null;
      const sum = (k) => rows.reduce((t, a) => t + Number(a[k] || 0), 0);
      const thr = rows.map(a => a.txn_through).filter(Boolean).sort()[0] || null;
      return { val: sum('value_change_dollar'), diff: sum('flow_diff_dollar'), held: sum('held_gain_dollar'),
               deposit: sum('deposit_dollar'),
               sold: sum('sold_move_dollar'), div: sum('div_int_dollar'), est: sum('today_gain_estimate_dollar'),
               txnLoaded: rows.every(a => a.txn_loaded), txnThrough: thr };
    };
    if (summary) {
      if (filtered) {
        const selectedTags = new Set(state.sideAccounts.map(num => state.accountTagByNumber[num]));
        const matched = (summary.by_account || []).filter(a => selectedTags.has(a.account_tag));
        if (matched.length) {
          summaryToday = matched.reduce((sum, a) => sum + Number(a.today_gain_dollar || 0), 0);
          acctTotal = matched.reduce((sum, a) => sum + Number(a.market_value || 0) + Number(a.cash_value || 0), 0);
          summaryTodayEst = matched.reduce((sum, a) => sum + Number(a.today_gain_estimate_dollar || 0), 0);
          summaryChg = _chgFrom(matched);
        }
      } else if (summary.today_gain_dollar != null) {
        summaryToday = Number(summary.today_gain_dollar);
        acctTotal = Number(summary.market_value || 0) + Number(summary.cash_value || 0);
        summaryTodayEst = Number(summary.today_gain_estimate_dollar || 0);
        summaryChg = _chgFrom(summary.by_account || []);
        // whole-portfolio totals come straight from the summary when present
        if (summaryChg && summary.value_change_dollar != null) {
          summaryChg.val = Number(summary.value_change_dollar);
          summaryChg.diff = Number(summary.flow_diff_dollar || 0);
        }
      }
    }
    let estBarIdx = -1;   // index of the rightmost bar when it's a pending CST/FT estimate
    // 2026-10-19, user-directed: with live prices on and quotes newer than the last CS/F snapshot, the live day is its
    // OWN provisional bar (dated the quote day); the snapshot day's bar stays as it is. Replaced by the real day once CS/F load.
    const liveDate = (summary && summary.pricing === 'live' && summary.live_date) ? summary.live_date : null;
    let liveBarIdx = -1;
    if (liveDate && summaryToday != null && dayArr.length && cumRaw.length) {
      const liveDay = summaryChg ? summaryChg.val : summaryToday;
      dates.push(liveDate); dayArr.push(liveDay);
      cum.push(Math.round((cum[cum.length - 1] + liveDay) * 100) / 100);
      if (dates.length > N) { dates.shift(); dayArr.shift(); cum.shift(); }
      liveBarIdx = estBarIdx = dayArr.length - 1;
    } else if (summaryToday != null && dayArr.length && cumRaw.length) {
      const origLastDay = Number(dayArr[dayArr.length - 1] || 0);
      // 2026-10-10: last bar = Today's CHANGE (account value change) when the
      // summary carries it; earlier bars stay profit-only.
      const newLastDay = summaryChg ? summaryChg.val : summaryToday;
      const delta = newLastDay - origLastDay;
      dayArr[dayArr.length - 1] = newLastDay;
      cum[cum.length - 1] = Math.round((cumRaw[cumRaw.length - 1] + delta) * 100) / 100;
      if (summaryTodayEst !== 0) estBarIdx = dayArr.length - 1;
    }
    // Cache for openDashTrendModal() -- full (unsliced) response + the same
    // override figures, so the expand view can show the whole selected
    // period with the identical last-bar treatment instead of just 10 days.
    _lastDashTrendData = r;
    _lastDashSummaryToday = { today: summaryChg ? summaryChg.val : summaryToday, todayEst: summaryTodayEst, period, chg: summaryChg, liveDate };
    if (_cumPnlChart) { _cumPnlChart.destroy(); _cumPnlChart = null; }
    if (!dates.length) {
      if (totalEl) totalEl.textContent = '';
      if (todayEl) todayEl.textContent = '';
      return;
    }
    const colorPos = '#1c6c30', colorNeg = '#b21f1f';
    const lastCum = cum.length ? cum[cum.length - 1] : 0;
    const cumColor = lastCum >= 0 ? colorPos : colorNeg;
    const yTick = v => Math.abs(v) >= 1000 ? '$' + (Math.round(v / 100) / 10).toFixed(1) + 'k' : '$' + Math.round(v);
    // 2026-10-24, user-directed: each Day Change bar is labelled with its value rounded to whole $K (9k, -3k, 0k).
    const barKLabels = {
      id: 'barKLabels',
      afterDatasetsDraw(chart) {
        const ctx = chart.ctx;
        const meta = chart.getDatasetMeta(0);
        ctx.save();
        ctx.font = '9px sans-serif'; ctx.textAlign = 'center';
        meta.data.forEach((bar, i) => {
          const v = Number(dayArr[i]);
          if (!isFinite(v)) return;
          const k = Math.round(v / 1000);
          ctx.fillStyle = v >= 0 ? colorPos : colorNeg;
          ctx.textBaseline = v >= 0 ? 'bottom' : 'top';
          ctx.fillText((k === 0 ? '0' : k) + 'k', bar.x, v >= 0 ? bar.y - 2 : bar.y + 2);
        });
        ctx.restore();
      },
    };
    _cumPnlChart = new Chart(canvas, {
      type: 'bar',
      plugins: [barKLabels],
      data: { labels: dates, datasets: [
        { type: 'bar', label: 'Day Change', data: dayArr,
          backgroundColor: dayArr.map((v, i) => i === estBarIdx
              ? ESTIMATE_BAR_COLOR
              : (v >= 0 ? 'rgba(28,108,48,0.85)' : 'rgba(178,31,31,0.85)')),
          borderWidth: 0, barPercentage: 0.5, categoryPercentage: 0.7,
          yAxisID: 'y1', order: 0 },
        { type: 'line', label: '', data: cum,
          borderColor: cumColor,
          backgroundColor: lastCum >= 0 ? 'rgba(28,108,48,0.10)' : 'rgba(178,31,31,0.10)',
          fill: false, borderWidth: 2, tension: 0.25,
          yAxisID: 'y', order: 1 },
      ] },
      options: {
        responsive: true, maintainAspectRatio: false,
        layout: { padding: { top: 12, bottom: 12 } },
        plugins: { legend: { display: false }, tooltip: { enabled: true, mode: 'index', intersect: false,
            callbacks: (estBarIdx >= 0 || summaryChg) ? { label(ctx) {
                const y = ctx.parsed.y;
                const v = _fsCompactUsd(y) || ('$' + Number(y).toFixed(2));
                const isEst = ctx.dataIndex === estBarIdx && ctx.dataset.label === 'Day Change';
                return (ctx.dataset.label || 'Cumulative P&L') + ': ' + v + (isEst ? (liveBarIdx >= 0 ? ' (live, provisional)' : ' (pending CST/FT estimate)') : '');
            },
            afterBody(items) {
                const i = items && items[0] ? items[0].dataIndex : -1;
                const L = _dashChgTipLines(summaryChg);
                return (L && i === dayArr.length - 1) ? [''].concat(L) : [];
            } } : undefined } },
        scales: {
          x:  { display: true, ticks: { font: { size: 8 }, color: '#888', maxRotation: 0, autoSkip: true, maxTicksLimit: 3 }, grid: { display: false } },
          y:  { type: 'linear', position: 'right', display: true, ticks: { font: { size: 8 }, color: '#888', callback: yTick }, grid: { color: 'rgba(0,0,0,0.06)' } },
          y1: { type: 'linear', position: 'left', display: false },
        },
        elements: { point: { radius: 0 } },
      },
    });
    // 2026-08-11 -- both numbers shown in the title bar, not just Cum --
    // user: "Display today's gain and cum in 10 chart." Today = the same
    // (possibly summary-overridden) figure as the chart's own last bar;
    // Cum = the last point of the recomputed 10-day running line.
    const lastProfit = dayArr.length ? Number(dayArr[dayArr.length - 1]) : null;
    const lastToday = (summaryChg && lastProfit != null) ? summaryChg.val : lastProfit;
    if (todayEl) {
      todayEl.className = 'ts-total' + (lastToday >= 0 ? ' pos' : ' neg');
      // 2026-08-22 -- Live/EOD indicator -- user: "add some indicator to
      // indicate intraday or clean day." 'live' = drv_quote has a genuine
      // intraday tick for the held symbols and the figure includes it;
      // 'eod' = market's closed (or today's file hasn't loaded yet) and
      // this is the settled broker snapshot number, nothing live layered on.
      const isLive = summary && summary.pricing === 'live';
      const badge = isLive ? ' 🔴' : '';
      let title = 'Today\'s Gain';
      if (isLive) {
        const asOf = summary.pricing_as_of ? new Date(summary.pricing_as_of).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : null;
        title = 'Live intraday price' + (asOf ? ` as of ${asOf}` : '');
      } else if (summary && summary.pricing === 'eod') {
        title = 'End-of-day — from the last loaded broker file, not live';
      }
      // Provisional-estimate flag (etl/mark_sales.py -> drv_realized_gain_estimate):
      // part of this figure is a pending sale not yet confirmed by a CST/FT
      // upload. Disappears once the real transaction data lands.
      const estBadge = summaryTodayEst !== 0 ? ' *' : '';
      if (summaryTodayEst !== 0) {
        title += ` (includes ${_fsCompactUsd(summaryTodayEst) || ('$' + summaryTodayEst.toFixed(2))} pending CST/FT estimate)`;
      }
      if (summaryChg && lastProfit != null) {
        title += '\n\n' + _dashChgTipLines(summaryChg).join('\n');
      }
      todayEl.title = title;
      // 2026-10-19, user-directed: the "(Δ ...)" leftover is no longer shown on the pill; it stays in the tooltip breakdown.
      // 2026-11-20, user: Today's % = Today $ / the account value at the previous close (simple)
      let todayPctTxt = '';
      const avs = (r.account_value || []).map(Number), prevVal = liveBarIdx >= 0 ? avs[avs.length - 1] : avs[avs.length - 2];
      if (lastToday != null && isFinite(prevVal) && prevVal > 0) { const pt = lastToday / prevVal * 100; todayPctTxt = ' · ' + (pt >= 0 ? '+' : '') + pt.toFixed(1) + '%'; }
      todayEl.textContent = lastToday != null ? 'Today ' + (_fsCompactUsd(lastToday) || '') + todayPctTxt + badge + estBadge : '';
    }
    if (totalEl) {
      totalEl.className = 'ts-total' + (lastCum >= 0 ? ' pos' : ' neg');
      // 2026-11-20, user: the cumulative % next to the $K = Cum $ / the account value on the first day of the period (simple, no time-weighting)
      let cumPctTxt = '';
      const startVal = Number((r.account_value || [])[0]);
      if (isFinite(startVal) && startVal > 0) { const pc = lastCum / startVal * 100; cumPctTxt = ' · ' + (pc >= 0 ? '+' : '') + pc.toFixed(1) + '%'; }
      totalEl.textContent = 'Cum ' + (_fsCompactUsd(lastCum) || '') + cumPctTxt;  // _fsCompactUsd already signs its own output
    }
    if (acctTotalEl) {
      acctTotalEl.textContent = acctTotal != null ? (_fmtKUsd(acctTotal) || '') : '';
    }
  } catch (e) {
    console.error('cum P&L snapshot failed:', e);
    if (totalEl) totalEl.textContent = '';
    if (todayEl) todayEl.textContent = '';
    if (acctTotalEl) acctTotalEl.textContent = '';
  }
}

let _dashTrendModalChart = null;

// Expanded view of the Cumulative P&L widget (⤢ button) -- the FULL selected
// period at full resolution (the mini widget only shows the last 10 points),
// same real+estimate override and purple pending-estimate bar treatment.
// Uses _lastDashTrendData/_lastDashSummaryToday cached by the most recent
// loadCumPnlSnapshot() call -- refresh the mini widget (change the period
// dropdown, wait for a reload) before expanding if those are stale/empty.
function openDashTrendModal() {
  if (typeof Chart === 'undefined' || !_lastDashTrendData) return;
  const r = _lastDashTrendData;
  const labels = (r.dates || []).slice();
  const dayArr = (r.day_change || []).slice();
  const cum = (r.cumulative_pl || []).slice();
  let estBarIdx = -1;
  const ov = _lastDashSummaryToday;
  if (ov && ov.liveDate && ov.today != null && dayArr.length && cum.length) {
    labels.push(ov.liveDate); dayArr.push(ov.today);   // live day = its own provisional bar (snapshot day untouched)
    cum.push(Math.round((cum[cum.length - 1] + ov.today) * 100) / 100);
    estBarIdx = dayArr.length - 1;
  } else if (ov && ov.today != null && dayArr.length && cum.length) {
    const lastIdx = dayArr.length - 1;
    const origLastDay = Number(dayArr[lastIdx] || 0);
    const delta = ov.today - origLastDay;
    dayArr[lastIdx] = ov.today;
    cum[lastIdx] = Math.round((cum[lastIdx] + delta) * 100) / 100;
    if (ov.todayEst) estBarIdx = lastIdx;
  }
  const periodLabelMap = { '30d': '30 days', '90d': '90 days', mtd: 'MTD', '180d': '180 days',
                            ytd: 'YTD', '1y': '1 year', '5y': '5 years' };
  const subEl = $('dashTrendModalSub');
  if (subEl) {
    const range = (r.dates && r.dates.length) ? `${r.dates[0]} → ${r.dates[r.dates.length - 1]}` : '';
    const periodLabel = (ov && periodLabelMap[ov.period]) || '';
    subEl.textContent = [periodLabel, range].filter(Boolean).join('  •  ')
      + (estBarIdx >= 0 ? '  •  purple bar = pending CST/FT estimate, not yet confirmed' : '');
  }
  $('dashTrendModal').classList.add('active');

  if (_dashTrendModalChart) { _dashTrendModalChart.destroy(); _dashTrendModalChart = null; }
  const colorPos = '#1c6c30', colorNeg = '#b21f1f';
  const lastCum = cum.length ? cum[cum.length - 1] : 0;
  const cumColor = lastCum >= 0 ? colorPos : colorNeg;
  const yTick = v => Math.abs(v) >= 1000 ? '$' + (Math.round(v / 100) / 10).toFixed(1) + 'k' : '$' + Math.round(v);
  _dashTrendModalChart = new Chart($('dashTrendModalCanvas'), {
    type: 'bar',
    plugins: [{
      // Day Change bars labelled in whole $K (same as the mini chart); wider chart allows more bars.
      id: 'barKLabels',
      afterDatasetsDraw(chart) {
        const bars = chart.getDatasetMeta(0).data;
        if (bars.length > 60) return;
        const ctx = chart.ctx;
        ctx.save();
        ctx.font = '10px sans-serif'; ctx.textAlign = 'center';
        bars.forEach((bar, i) => {
          const v = Number(dayArr[i]);
          if (!isFinite(v)) return;
          const k = Math.round(v / 1000);
          ctx.fillStyle = v >= 0 ? colorPos : colorNeg;
          ctx.textBaseline = v >= 0 ? 'bottom' : 'top';
          ctx.fillText((k === 0 ? '0' : k) + 'k', bar.x, v >= 0 ? bar.y - 2 : bar.y + 2);
        });
        ctx.restore();
      },
    }],
    data: { labels, datasets: [
      { type: 'bar', label: 'Day Change', data: dayArr,
        backgroundColor: dayArr.map((v, i) => i === estBarIdx
            ? ESTIMATE_BAR_COLOR
            : (v >= 0 ? 'rgba(28,108,48,0.85)' : 'rgba(178,31,31,0.85)')),
        borderWidth: 0, barPercentage: 0.6, categoryPercentage: 0.75,
        yAxisID: 'y1', order: 0 },
      { type: 'line', label: 'Cumulative P&L', data: cum,
        borderColor: cumColor,
        backgroundColor: lastCum >= 0 ? 'rgba(28,108,48,0.10)' : 'rgba(178,31,31,0.10)',
        fill: false, borderWidth: 2, tension: 0.25, pointRadius: 0,
        yAxisID: 'y', order: 1 },
    ] },
    options: {
      responsive: true, maintainAspectRatio: false,
      layout: { padding: { top: 14, bottom: 14 } },
      plugins: {
        legend: { display: false },
        tooltip: { enabled: true, mode: 'index', intersect: false,
          callbacks: (estBarIdx >= 0 || (ov && ov.chg)) ? { label(ctx) {
            const y = ctx.parsed.y;
            const v = _fsCompactUsd(y) || ('$' + Number(y).toFixed(2));
            const isEst = ctx.dataIndex === estBarIdx && ctx.dataset.label === 'Day Change';
            return ctx.dataset.label + ': ' + v + (isEst ? ' (pending CST/FT estimate)' : '');
          },
          afterBody(items) {
            const i = items && items[0] ? items[0].dataIndex : -1;
            const L = ov ? _dashChgTipLines(ov.chg) : null;
            return (L && i === dayArr.length - 1) ? [''].concat(L) : [];
          } } : undefined },
      },
      scales: {
        x:  { display: true, ticks: { font: { size: 10 }, color: '#666', maxRotation: 0, autoSkip: true, maxTicksLimit: 14 }, grid: { display: false } },
        y:  { type: 'linear', position: 'right', display: true, ticks: { font: { size: 10 }, color: '#666', callback: yTick }, grid: { color: 'rgba(0,0,0,0.06)' } },
        y1: { type: 'linear', position: 'left', display: true, ticks: { font: { size: 10 }, color: '#888', callback: yTick }, grid: { drawOnChartArea: false } },
      },
      elements: { point: { radius: 0 } },
    },
  });
}

function closeDashTrendModal() {
  if (_dashTrendModalChart) { _dashTrendModalChart.destroy(); _dashTrendModalChart = null; }
  const el = $('dashTrendModal');
  if (el) el.classList.remove('active');
}

// 2026-08-13 -- Portfolio Mix card: same Asset Allocation/Beta/Sector/
// Concentration pies as the Actionable screen's sidebar Portfolio Mix panel
// (web/actionable.js::renderPortfolioMix/_pmHeldRows/_pmCashTotal), reusing
// the shared web/portfolio_mix.js draw engine (pmRenderCoreMix) instead of
// re-implementing it.
// 2026-09-01 -- Macro Stance ADDED (was skipped -- it needs actionDisplay()'s
// buy/sell/neutral vocabulary, which wasn't loaded here at the time; actions.js
// is loaded on this page too, so that's no longer a blocker). Not part of
// pmRenderCoreMix (still Actionable-only logic, per that function's own
// comment) -- drawn separately by _renderDashMacroStance() below, in the
// Beta card's slot (Beta itself demoted to a legend-only row underneath --
// see that card's own HTML comment in index.html). Whole side panel MOVED
// here from Actionable entirely (2026-09-01, user request: "Move the quads
// side panel..." / "remove the side panel from actionable screen altogether"
// -- Dashboard now has every panel Actionable's side panel had).
// Whole-portfolio unless the Accounts filter (state.catAccounts) has a
// selection, same scoping as the Cumulative P&L widget and the 3
// factor-scorecard grids in this column. User: "display graphs from
// actionable screen, side bar -> portfolio mix -> asset allocation, Beta,
// sector, concentration ... on dashboard screen -> line below cumulative P&L."
//
// 2026-08-14 -- position source switched from /api/actionable (drv_
// actionable's held_today/current_position_dollar) to the raw /api/portfolio
// feed (hist_cs/hist_f, same as the Sector/Asset class factor-scorecard
// tables) -- drv_actionable only carries symbols with a resolved tos_symbol
// in the tracked technicals universe, silently dropping any held position
// without one (found live: QTUM/IVOL/SOFI/WRBY/INTU, ~$44k/5.75% of one
// portfolio, missing from every pie, not just misclassified). No
// /api/actionable fetch needed anymore -- this card has no macro_value
// dependency (that's Actionable-only, see above), so the raw broker
// position feed is now the ONLY position source here. /api/portfolio's own
// tos_symbol column is unreliable (NULL on most rows, even tracked ones --
// confirmed live), so the raw broker `symbol` string is used as both the
// display label and the join key into assetClassMap/sectorMap (built the
// same way, keyed by tos_symbol OR ref_sector.ticker -- see /api/portfolio/
// asset-class-map's docstring). User: "sector is not matching" -> traced to
// the drv_actionable gap -> "switch all 4 pies to source from
// /api/portfolio entirely".
async function loadDashPortfolioMix() {
  if (!$('dashPortfolioMixSection') || typeof Chart === 'undefined') return;
  try {
    const dateParam = state.date ? `?date=${encodeURIComponent(state.date)}` : '';
    const [portfolioRows, betaMap, assetClassMap, sectorMap, macroMap] = await Promise.all([
      fetchJson('/api/portfolio' + dateParam),
      fetchJson('/api/portfolio/beta-map' + dateParam).catch(() => ({})),
      fetchJson('/api/portfolio/asset-class-map' + dateParam).catch(() => ({})),
      fetchJson('/api/portfolio/sector-map' + dateParam).catch(() => ({})),
      // 2026-09-01 -- Macro Stance pie, moved here from Actionable's own
      // Portfolio Mix panel (see this card's own HTML comment above the
      // dpmBetaCard/dpmMacroCanvas markup). tos_symbol -> macro_action
      // (SA/STM/HOLD/BS/BM), same vocabulary/colors (_PM_SIDE_COLORS,
      // actionDisplay()) Actionable's copy already used -- both actions.js
      // and portfolio_mix.js are loaded on this page too.
      fetchJson('/api/portfolio/macro-map' + dateParam).catch(() => ({})),
    ]);
    const allPositions = Array.isArray(portfolioRows) ? portfolioRows : [];
    const accounts = state.sideAccounts || [];
    const bySymbol = {};
    for (const p of allPositions) {
      if (p.is_cash || !p.symbol) continue;
      if (accounts.length && !accounts.includes(p.account_id)) continue;
      const row = bySymbol[p.symbol] || (bySymbol[p.symbol] = {
        tos_symbol: p.symbol,
        current_position_dollar: 0,
        _pmAssetClass: (assetClassMap && assetClassMap[p.symbol]) || 'Unmapped',
        _pmSector: (sectorMap && sectorMap[p.symbol]) || 'Unmapped',
        macro_value: (macroMap && macroMap[p.symbol]) || null,
      });
      row.current_position_dollar += Number(p.market_value) || 0;
    }
    const held = Object.values(bySymbol).filter(r => r.current_position_dollar > 0);
    const cashTotal = allPositions
      .filter(r => r.is_cash && (!accounts.length || accounts.includes(r.account_id)))
      .reduce((s, r) => s + (Number(r.market_value) || 0), 0);
    pmRenderCoreMix('dpm', held, cashTotal, (betaMap && typeof betaMap === 'object') ? betaMap : {});
    _renderDashMacroStance(held);
    _alignPmHeaderText();
  } catch (e) {
    console.error('dashboard portfolio mix failed:', e);
  }
}

// Macro stance mix -- reuses the same buy/sell/neutral colors
// (_PM_SIDE_COLORS, portfolio_mix.js) and actionDisplay() vocabulary
// Actionable's own copy of this pie already used. Moved here from
// web/actionable.js::renderPortfolioMix() (2026-09-01, user request) --
// same logic, `held` rows now carry macro_value from /api/portfolio/
// macro-map instead of state.allRows (Dashboard has no equivalent
// already-loaded grid dataset to pull it from).
function _renderDashMacroStance(held) {
  if (!held.length) {
    _pmDrawPie('dpmMacro', 'dpmMacroCanvas', 'dpmMacroLegend', [], [], [], [], 'No held positions match the current filters.');
    return;
  }
  const macroTotals = {}, macroTickerMap = {};
  for (const r of held) {
    const mv = r.macro_value || 'No signal';
    macroTotals[mv] = (macroTotals[mv] || 0) + (Number(r.current_position_dollar) || 0);
    (macroTickerMap[mv] = macroTickerMap[mv] || []).push(r.tos_symbol);
  }
  const macroLabels = Object.keys(macroTotals);
  const macroColorOf = (k) => k === 'No signal' ? _PM_SIDE_COLORS.neutral : (_PM_SIDE_COLORS[actionDisplay(k).side] || _PM_SIDE_COLORS.neutral);
  _pmDrawPie('dpmMacro', 'dpmMacroCanvas', 'dpmMacroLegend',
    macroLabels, macroLabels.map(k => macroTotals[k]), macroLabels.map(macroColorOf),
    macroLabels.map(k => macroTickerMap[k]), 'No macro signal for held positions.', undefined, undefined, 'Macro Stance');
}

// 2026-08-14 -- moves ONLY the pie header text up to Cumulative P&L's
// title line, via CSS transform (translateY) -- purely visual, does not
// participate in layout flow, so the canvas+legend row directly below
// each title is completely unaffected (stays exactly where align-items:
// center on the row already puts it; no box heights/positions change).
// Earlier attempts (align-items:flex-start on the row, min-height
// matching) moved the CARDS -- reverted. User: "Do not move the pie
// charts but align the header texts with CUMULATIVE P/L header text. Pie
// charts should be in the same poisition only header texts (asset
// allocation/Beta/sector/Concentration) should be moved."
function _alignPmHeaderText() {
  const ref = document.querySelector('#dashPortfolioMixSection .ts-title');
  if (!ref) return;
  const refTop = ref.getBoundingClientRect().top;
  ['dpmAssetTitle', 'dpmMacroTitle', 'dpmSectorTitle', 'dpmConcTitle'].forEach(id => {
    const el = $(id);
    if (!el) return;
    el.style.transform = 'none'; // reset first so re-renders re-measure from the untransformed position
    const delta = el.getBoundingClientRect().top - refTop;
    el.style.transform = delta ? `translateY(${-delta}px)` : 'none';
  });
}

// 2026-08-09 -- Accounts filter bar above the 3 stacked grids ("second
// column -> sector grid / asset class grid / style grid (stacked)").
// Checkbox per active account (from the same /api/actionable/accounts
// endpoint the Actionable screen's own account filter uses); empty
// selection = all accounts (default). Only re-fetches the 3 grids on
// change, not the whole dashboard. User: "Can we add a filter bar for
// second column -> accounts filter."
async function loadCatAccountFilter() {
  const el = $('catAccountFilter');
  if (!el) return;
  try {
    const qs = state.date ? `?date=${encodeURIComponent(state.date)}` : '';
    const accounts = await fetchJson(`/api/actionable/accounts${qs}`);
    // Drop any selected accounts that no longer exist for this date (e.g.
    // after navigating to a date before an account had any activity) --
    // keeps state.catAccounts from silently filtering to nothing.
    const validNums = new Set(accounts.map(a => a.account_number));
    state.catAccounts = state.catAccounts.filter(a => validNums.has(a));
    state.accountTagByNumber = Object.fromEntries(accounts.map(a => [a.account_number, a.short_name]));
    el.innerHTML = accounts.map(a => `
      <label class="cat-acct-chip">
        <input type="checkbox" value="${escapeHtml(a.account_number)}"
               ${state.catAccounts.includes(a.account_number) ? 'checked' : ''}>
        ${escapeHtml(a.display_name)}
      </label>
    `).join('');
    el.querySelectorAll('input[type="checkbox"]').forEach(cb => {
      cb.addEventListener('change', () => {
        state.catAccounts = Array.from(el.querySelectorAll('input:checked')).map(c => c.value);
        reloadFactorScorecards();   // this bar now filters only the 3 grids (2026-10-16)
      });
    });
    // Second copy at the top of the right column: filters the graphs there and the Accounts rail.
    const sideEl = $('sideAccountFilter');
    if (sideEl) {
      state.sideAccounts = state.sideAccounts.filter(a => validNums.has(a));
      // 2026-12-01, user-directed: F-A, F-M, IRA, I first (then the rest), each with its day's P/L (web/macro_areas.js).
      const order = ['F-A', 'F-M', 'IRA', 'I'];
      const rank = a => { const i = order.indexOf(a.short_name); return i < 0 ? order.length : i; };
      sideEl.innerHTML = [...accounts].sort((a, b) => rank(a) - rank(b)).map(a => `
        <label class="cat-acct-chip">
          <input type="checkbox" value="${escapeHtml(a.account_number)}"
                 ${state.sideAccounts.includes(a.account_number) ? 'checked' : ''}>
          ${escapeHtml(a.display_name)}
          <span data-acct-pl="${escapeHtml(a.short_name || '')}"></span>
        </label>
      `).join('');
      if (window.paintSideAcctPl) window.paintSideAcctPl();
      sideEl.querySelectorAll('input[type="checkbox"]').forEach(cb => {
        cb.addEventListener('change', () => {
          state.sideAccounts = Array.from(sideEl.querySelectorAll('input:checked')).map(c => c.value);
          loadCumPnlSnapshot();
          loadDashPortfolioMix();
          document.dispatchEvent(new Event('side-accounts-changed'));   // web/macro_areas.js re-filters the Accounts rail
        });
      });
    }
  } catch (e) {
    console.error('cat account filter failed:', e);
    el.innerHTML = '';
  }
}


// 2026-08-09 -- Market View: SAME chart+table format as the $ grids above
// (pie/bar chart + fs-table-style table with a caret), deliberately kept
// as separate cards -- pure market/quad-outlook read, zero dependency on
// what you hold. Count replaces $ weight (chart slices/bars sized by # of
// stocks, table's count column is "N / total universe" instead of a Wt%);
// benchmark ETF return (bench_mtd/etc, already computed independent of
// holdings) replaces your TWR in the window cells -- reused from the same
// /api/cockpit/factor-scorecard response the $ grids already fetch, keyed
// by category name, so no new backend work was needed for that part.
// Optional Source filter (state.marketViewSource) switches the count/
// stance data from the default Hedgeye quad outlook to one of the RR/
// CALL/ETF/II/SSS/PS per-symbol outlook sources -- see api/routers/
// dash.py::_quad_factor_stance_by_source. User: "how can i see same
// graphs for sources, only market data no money is involved" -> "i was
// envisioning the same graphs as above with no money from my holdings
// involved" -> "instead of $ percentages they will be # of stocks out of
// total stocks for a given source or all" -> "add a filter above those
// graphs for filtering by source."
async function loadMarketView(axis, bodyId, chartId) {
  const body = $(bodyId);
  if (!body) return;
  try {
    const params = new URLSearchParams({ axis });
    if (state.date) params.set('date', state.date);
    if (state.marketViewSource) params.set('source', state.marketViewSource);
    const benchParams = new URLSearchParams({ axis });
    if (state.date) benchParams.set('date', state.date);
    // 2026-08-10 -- when a Source filter is active, ALSO fetch the plain
    // quad-regime read (no source param) so the caret cluster's trailing
    // triangles (this month/qtr/next-qtr) still show -- those come from
    // Hedgeye's own quarterly outlook, a property of the CATEGORY (e.g.
    // Financials), not of which per-symbol source you're filtering the
    // stock list by. User: "when i select SSS, i still see financials so
    // shouldn't i see carets for financials?" -- correct: Financials'
    // quad-regime forecast doesn't depend on the Source filter at all, it
    // was only being dropped because the source-filtered response
    // (_quad_factor_stance_by_source) has no months/qtr/next_qtr fields of
    // its own (RR/SSS/PS/etc are point-in-time signals, not a forecast).
    // Skipped when no source is selected -- `d` already IS that same data.
    const quadParams = state.marketViewSource ? new URLSearchParams({ axis }) : null;
    if (quadParams && state.date) quadParams.set('date', state.date);
    const [d, benchData, quadData] = await Promise.all([
      fetchJson(`/api/quad/factor-stance?${params.toString()}`),
      fetchJson(`/api/cockpit/factor-scorecard?${benchParams.toString()}`).catch(() => null),
      quadParams ? fetchJson(`/api/quad/factor-stance?${quadParams.toString()}`).catch(() => null) : Promise.resolve(null),
    ]);
    const benchMap = new Map((benchData?.rows || []).map(r => [String(r.category).trim().toLowerCase(), r]));
    const quadStanceMap = new Map((quadData?.rows || d.rows || []).map(r => [String(r.category).trim().toLowerCase(), r]));
    const rows = (d.rows || []).filter(r => r.count > 0).sort((a, b) => b.count - a.count);
    const total = d.total_count || 0;
    // 2026-08-10 -- Returns column, same as the top 3 $ grids -- user:
    // "add the Returns columns to bottom three grids also (i asked it in
    // my original request)." Market View has no "mine" data by design
    // (zero dependency on what you hold), so _fsReturnsBarCell gets
    // mine=null -- it already renders just the market bar when mine is
    // absent, no changes needed there. Scale (_retMax) computed from
    // bench values only, same shared-per-table-scale reasoning as the $
    // grids.
    const _retPeriod = _selectedCatReturnsPeriod();
    const _retMax = Math.max(1, ...rows.map(rr => {
      const b = benchMap.get(rr.category.trim().toLowerCase());
      return b ? Math.abs(b[`bench_${_retPeriod}`] || 0) : 0;
    }));

    // 2026-08-10 -- chart slice/bar colors now match the top 3 $ grids'
    // scheme exactly: one distinct color per category (_catColorMap,
    // --cat1..9 vars), not the earlier bullish/bearish/neutral stance
    // coloring -- stance is still visible via the caret cluster in the
    // category column, so this isn't losing that signal, just moving chart
    // coloring onto the same categorical palette the top grids use. User:
    // "match the bottom 3 graph colors with top 3 graph colors."
    const colorMap = _catColorMap(rows);
    // days_to_qtr_end is null on the source-filtered response (it has no
    // window concept of its own) -- fall back to the always-fetched
    // quad-regime data's value so the qtr/next-qtr cross-fade still works
    // when a Source filter is active.
    const [curQtrOp, nextQtrOp] = _qtrFadeOpacities(quadData?.days_to_qtr_end ?? d.days_to_qtr_end);
    // 2026-08-10 -- chart slices/bars now open the same popup as the table
    // row (openMarketViewDetailModal), matching the top 3 $ grids' own
    // "click the chart, get the same popup as the row" behavior -- this
    // was hardcoded `null` (no click-through) from when Market View's
    // charts still pointed at the $-holdings popup, which didn't apply
    // here. User: "graph clicks for bottom 3 graphs are not working."
    const onSliceClick = cat => openMarketViewDetailModal(axis, cat, state.marketViewSource || '');
    if (axis === 'style') {
      _renderCatBars(chartId, rows.map(r => ({ category: r.category, weight_pct: r.count })), null, colorMap, onSliceClick);
    } else {
      _renderCatPie(chartId, rows.map(r => ({ category: r.category, weight_pct: r.count })), null, colorMap, onSliceClick);
    }

    const headCells = _FS_WINDOWS
      .map(w => `<th title="${escapeHtml(w.full)} -- benchmark ETF's own return, independent of your holdings">${w.label}</th>`)
      .join('');
    const retLabel = (_FS_WINDOWS.find(w => w.key === _retPeriod) || {}).label || _retPeriod;
    // 2026-08-10 -- category -> caret-cluster row, keyed for the hover
    // popover wiring below (same _showCategoryQuadPop the top 3 $ grids
    // use). User: "fix popovers on carets" -- Market View never wired this
    // at all (top grids only); adding it here, reusing the SAME merged
    // row the caret cluster itself renders from so the popover always
    // matches what's on screen (source's own read up top, quad-regime
    // detail below it).
    const catCaretMap = new Map();
    const bodyRows = rows.map(r => {
      const bench = benchMap.get(r.category.trim().toLowerCase());
      const cells = _FS_WINDOWS.map(w => {
        const v = bench ? bench[`bench_${w.key}`] : null;
        return `<td>${_fsColorCell(v) || '<span class="fs-dash">—</span>'}</td>`;
      }).join('');
      // 2026-08-10 -- main caret = the selected source's own bullish/
      // bearish read (r.score/r.stance); trailing period/qtr/next-qtr
      // carets = always the category's quad-regime forecast (quadRow),
      // regardless of Source filter -- see the quadStanceMap fetch above.
      // No source selected -> quadRow IS r already, unchanged.
      const catKey = r.category.trim().toLowerCase();
      const quadRow = quadStanceMap.get(catKey);
      const caretRow = state.marketViewSource
        ? { category: r.category, score: r.score, stance: r.stance,
            months: quadRow?.months, qtr: quadRow?.qtr, next_qtr: quadRow?.next_qtr,
            quad1: quadRow?.quad1, quad2: quadRow?.quad2, quad3: quadRow?.quad3, quad4: quadRow?.quad4 }
        : r;
      catCaretMap.set(catKey, caretRow);
      const caretHtml = _quadCaretCluster(caretRow, curQtrOp, nextQtrOp);
      // 2026-08-09 -- NOT clickable to the $ exposure popup, unlike the $
      // grids' own rows -- that popup shows YOUR holdings, which
      // contradicts Market View's whole point ("no $, no holdings"), and
      // clicking through to it made the Source filter look broken (row
      // click always showed the same $ positions regardless of which
      // source was selected, since it's a different data source entirely).
      // 2026-08-10 -- row IS clickable again, but only to the NEW
      // market_view_modal.js popup (per-symbol source detail + benchmark
      // ETF charts, no $/holdings) -- and only when a specific Source
      // filter is active. The default (no Source, Hedgeye quad-outlook)
      // view has no single per-symbol "signal value" to list, so it stays
      // non-clickable there. Same "pass primitives, let the modal fetch its
      // own data" convention as openFactorExposureModal above -- no bench
      // object embedded inline. User: "i need to see the stock details in
      // the popups. depending on the source." / confirmed: specific
      // sources only.
      // 2026-08-10 -- also clickable in the default "All" (no Source
      // filter) view now -- the benchmark ETF charts (daily gain/loss,
      // MTD/QTD/YTD) are driven by category+axis, not by source, so they
      // work identically here; only the per-symbol stock TABLE doesn't
      // apply (no single source's signal to list when blending all 4
      // quads) -- market_view_modal.js skips that fetch and shows a note
      // instead when source is ''. User: "you could still have a popup for
      // all and show the graphs only right?"
      const clickAttr = ` class="fs-clickable" data-cat="${escapeHtml(catKey)}" style="cursor:pointer;" onclick="openMarketViewDetailModal('${escapeHtml(axis)}', '${escapeHtml(r.category).replace(/'/g, "\\'")}', '${escapeHtml(state.marketViewSource || '')}')"`;
      const retBench = bench ? bench[`bench_${_retPeriod}`] : null;
      return `<tr${clickAttr}>
        <td><span style="display:inline-block;width:${_CARET_CLUSTER_PX}px;">${caretHtml}</span>${escapeHtml(r.category)}</td>
        <td class="fs-weight-cell"><span class="fs-weight-text">${r.count}</span><span class="fs-weight-eq">/ ${total}</span></td>
        ${cells}
        ${_fsReturnsBarCell(null, retBench, _retMax)}
      </tr>`;
    }).join('');

    // 2026-08-10 -- Style's "Overlapping tags -- not an allocation" note and
    // the count_universe ref_sector/ToS-tracked note both removed per user
    // request (previously explained why counts don't sum to the total).
    body.innerHTML = `
      <div style="overflow-x:auto">
        <table class="fs-table">
          <thead><tr><th title="Category, sector/asset-class/style">Category</th>
            <th title="# of stocks in this category / total universe">Count</th>
            ${headCells}
            <th title="Market return, ${retLabel} (no 'mine' bar -- Market View has no holdings)">Returns (${retLabel})</th></tr></thead>
          <tbody>${bodyRows || `<tr><td colspan="${3 + _FS_WINDOWS.length}">No rows.</td></tr>`}</tbody>
        </table>
      </div>
    `;
    // 2026-08-10 -- hover popover on the caret cluster, same
    // _showCategoryQuadPop the top 3 $ grids use (loadFactorScorecard) --
    // was never wired here at all. click stopPropagation so hovering/
    // clicking the caret itself doesn't also open the row's stock-detail
    // modal. User: "fix popovers on carets."
    body.querySelectorAll('tr[data-cat]').forEach(tr => {
      const icon = tr.querySelector('.cat-quad-stance');
      const stanceRow = icon ? catCaretMap.get(tr.dataset.cat) : null;
      if (!icon || !stanceRow) return;
      icon.addEventListener('click', e => e.stopPropagation());
      icon.addEventListener('mouseover', () => _showCategoryQuadPop(icon, stanceRow));
      icon.addEventListener('mouseout', e => {
        if (e.relatedTarget && e.relatedTarget.closest('.cat-quad-stance')) return;
        _hideQuadPop();
      });
    });
  } catch (e) {
    console.error('market view failed:', axis, e);
    body.innerHTML = '<div class="mv-empty">Failed to load.</div>';
  }
}

function reloadMarketView() {
  return Promise.all([
    loadMarketView('sector', 'marketViewSectorBody', 'marketViewSectorChart'),
    loadMarketView('asset_class', 'marketViewAssetClassBody', 'marketViewAssetClassChart'),
    loadMarketView('style', 'marketViewStyleBody', 'marketViewStyleChart'),
  ]);
}

async function refreshAll() {
  // Band 6 (housekeeping) resolves state.housekeepingOk/state.anchorDate
  // first since Band 1 needs to know whether to show its stale-data warning
  // (spec 7.2 Band 6: "When it is red, Band 1 must show a warning").
  await loadHousekeeping();
  await loadRiskDial();
  if (window.loadPositives) window.loadPositives(state.date);
  // loadCatAccountFilter awaited on its own first -- it can prune stale
  // account selections from state.catAccounts (e.g. after navigating to a
  // date before an account had activity), and reloadFactorScorecards
  // needs to read that settled value, not race it.
  await loadCatAccountFilter();
  await Promise.all([
    loadRegimeBand(),
    (window.loadOutlookChanges ? window.loadOutlookChanges() : null),
    reloadFactorScorecards(),
    loadCumPnlSnapshot(),
    loadDashPortfolioMix(),
    reloadMarketView(),
    loadBriefing(),
    loadQuadOutlook(),
  ]);
  // 2026-08-10 -- Volatility/Major Markets panels (macro_areas.js, loaded on
  // this page now too) wire their own #datePicker "change" listener, but
  // not the Refresh button -- same gap actionable.js's own refresh handler
  // already works around by calling this global directly.
  if (window.reloadMacroAreas) window.reloadMacroAreas();
  { const _fd = $('footDate'); if (_fd) _fd.textContent = state.date ? fmtDate(state.date) : '—'; }
}

document.addEventListener('DOMContentLoaded', async () => {
  loadHealth();
  await loadDates();
  const sel = $('datePicker');
  if (sel) sel.addEventListener('change', () => {
    state.date = sel.value;
    refreshAll();
  });
  const refreshBtn = $('refreshBtn');
  if (refreshBtn) refreshBtn.addEventListener('click', () => refreshAll());
  // 2026-08-09 -- Market View Source filter -- only re-runs the 3 Market
  // View panels, not the whole dashboard. User: "add a filter above those
  // graphs for filtering by source."
  const srcSel = $('marketViewSourceSelect');
  if (srcSel) srcSel.addEventListener('change', () => {
    state.marketViewSource = srcSel.value || null;
    reloadMarketView();
  });
  // 2026-09-23 -- collapsible header for the $ Asset Class/Sector/Style
  // trio, and a collapse arrow on the Market View source filter bar for its
  // own trio below -- same self-contained show/hide-a-body-div pattern as
  // every other collapsible bar in this column (see web/market_read.js).
  _wireCollapseToggle('catScorecardToggle', 'catScorecardBody', 'catScorecard_collapsed', 'Asset Class / Sector / Style');
  _wireCollapseToggle('sideGraphsToggle', 'sidePnlBody', 'sideGraphs_collapsed', 'P&L');
  _wireMixToggle();   // 2026-12-08: the pies collapse separately from the P&L graph
  _wireCollapseToggle('marketViewToggle', 'marketViewBody', 'marketView_collapsed', 'Market View');
  // 2026-08-10 -- Returns chart period selector (Today/Yest/MTD/QTD/YTD),
  // shared across the 3 column-2 grids -- wired once here; each grid's own
  // loadFactorScorecard() populates the rows this reads from.
  // 2026-08-14 -- awaited (was fire-and-forget) since it now picks the
  // initial checked radio via a server fetch (GET /api/dashboard/returns-
  // period-default) -- refreshAll() below reads _selectedCatReturnsPeriod()
  // to build every grid's Returns column, so the default must be settled
  // BEFORE that first load, not racing it.
  await _initCatReturnsPeriod();
  // 2026-08-11 -- Cumulative P&L widget's own period dropdown (mirrors
  // portfolio.html's #trendsPeriod) -- only re-runs that one widget.
  const cumPeriodSel = $('tsCumPnlPeriod');
  if (cumPeriodSel) cumPeriodSel.addEventListener('change', () => loadCumPnlSnapshot());
  // Expand button (⤢) -- opens the full-period, full-resolution version of
  // the same chart. Backdrop click (outside the card) also closes it,
  // mirroring web/portfolio-modal.js's portfolioModal pattern.
  $('tsCumPnlExpandBtn')?.addEventListener('click', openDashTrendModal);
  // 2026-10-17 -- clicking the chart itself opens the same expanded view as the expand button.
  const _cumCv = $('tsCumPnlChart');
  if (_cumCv) { _cumCv.style.cursor = 'zoom-in'; _cumCv.addEventListener('click', openDashTrendModal); }
  $('dashTrendModal')?.addEventListener('click', (ev) => {
    if (ev.target.id === 'dashTrendModal') closeDashTrendModal();
  });
  await refreshAll();
});
