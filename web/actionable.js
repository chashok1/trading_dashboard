/* Actionable Stocks page logic */

// ── Column show/hide manager (TASK_105 U1) ──────────────────────────────────
// Toggleable columns (everything except the non-toggleable core: LT hold,
// bulk checkbox, H, Symbol, ACTION, AMT$). `id` matches each th/td's
// data-col attribute; visibility is applied via a single dynamic <style>
// rule (see applyColumnVisibility()) rather than per-cell DOM edits.
const COL_STORAGE_KEY = 'act_cols_v1';
const TOGGLEABLE_COLS = [
  { id: 'chg',       label: '%CHG' },
  { id: 'apl',       label: 'Room (acct)' },
  { id: 'pln',       label: 'Plan (acct)' },
  { id: 'macro',     label: 'MACRO' },
  { id: 'pvv',       label: 'PVV' },
  { id: 'live',      label: 'LIVE' },
  { id: 'plan',      label: 'Plan' },
  { id: 'rr',        label: 'RR' },
  { id: 'vlm',       label: 'Vlm' },
  { id: 'iv',        label: 'IV' },
  { id: 'macd',      label: 'MACD' },
  { id: 'macdh',     label: 'MACDH' },
  { id: 'rsi',       label: 'RSI' },
  { id: 'sources',   label: 'Sources' },
  { id: 'technical', label: 'Technical' },
];
// Default-hidden: model-diagnostic columns not needed for day-to-day workflow.
const DEFAULT_HIDDEN_COLS = [];
// 2026-12-25, user: the old scoring rules are off ("Rules (edge)" is always empty) and no calibrated model is active (CALC,
// P(up 20d), Agree). Hidden whatever was saved, and not in the Columns menu; to restore one, take it out of this list and add its line back above.
const RETIRED_COLS = ['rules', 'calc', 'bullprob', 'agree'];
function _loadHiddenCols() {
  try {
    const raw = localStorage.getItem(COL_STORAGE_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return new Set(arr.concat(RETIRED_COLS));
    }
  } catch (_) {}
  return new Set(DEFAULT_HIDDEN_COLS.concat(RETIRED_COLS));
}

const state = {
  date: null,
  anchorDate: null,  // latest available date (dates[0]) -- "viewing live" reference
  allRows: [],   // full unfiltered dataset for the date
  baseRows: [],  // passes every filter except the action chip (drives chip counts)
  rows: [],      // filtered subset shown in grid
  sort: { key: '_priority', dir: -1, type: 'num' },  // default: priority DESC
  filters: {
    action: '',          // '' | REMOVE | REDUCE | INCREASE | ADD | HOLD
    source: '',
    account: '',
    chk_sell: true,      // 2026-11-29: Sell / Buy / New / Hold checkboxes -- all ticked by default; unticking hides that part
    chk_buy: true,
    chk_new: true,
    chk_he_low: false, chk_out_tech: false, chk_out_low: false,   // 2026-12-29: the extra sections, hidden by default
    chk_hold: true,
    side: '',            // 2026-10-19: '' | 'long' | 'short' -- the picked Source's own side (see _srcSide)
    show_hidden: false,  // when true, reveals suppressed/$0/no-action/acted/unheld-remove rows
    watch_only: false,   // 2026-09-14: filter to rows with an active ref_watch entry (r.watch_id) --
                         // same set the grid's own 🔔 badge marks (see matchesBaseFilters)
    symbol_search: '',   // symbol search text filter
    conviction: 'any',   // 'any' | 'multi' | 'proven'
    actionable_only: true, // hides HOLD and NONE rows by default
    bull_prob_min: 0,    // TASK_66: minimum bull_prob (0 = no filter)
    agreement_class: '', // TASK_69: '' = all; else exact match on agreement_class
    stopOnly: false,     // TASK_119: STOP chip — filter to stop_breached rows
    pref_only: false,
    my_only: false,      // 2026-10-03: "My" toggle -- narrows to ref_my_stocks symbols on top of whatever
                         // the other buttons show See matchesBaseFilters.
    asset_class: '',     // '' = all; else exact match on r._assetClass (normalized real_asset_class)
    analyst: '',         // 2026-12-09: '' = all; else the Signal Strength analyst (r.sss_analyst)
    symbols_multi: [],   // multi-symbol filter popup — exact-match list, empty = no filter
    etfchg_only: false,  // EC pill — recent ETF Pro Change event (etfchg_date), informational only
    iichg_only: false,   // IC pill — recent II Pro Change event (iichg_date), informational only
    headwind_only: false, // TASK_149 chip — held/buy rows whose area is in Headwind (driver_flags)
    act_only: false,      // TASK_153 "Act (N)" chip — MUST + CONSIDER + BUYIDEA stocks from /api/actionable/live
    plan_only: false,     // 2026-11-14 "My plan (N)" chip — stocks the Builder's ACTIVE plans pick or sell (/api/builder/plan-check)
    rr_min: 0, rr_max: 100, // RR (Risk Range %) dual-thumb slider — 0/100 = no filter
    quads: [],           // Quad favorability filter (multi-select, like symbols_multi) --
                          // '1'..'4', empty = no filter. A row must be net-bullish
                          // (quad{N}_net > 0) for EVERY selected quad (AND, not OR) --
                          // same semantics as the Universe screen's own Quad filter.
                          // See matchesBaseFilters' own check. User: "Actionable screen
                          // -> Add quad radio buttons similiar to the ones in Universe
                          // screen" -- 2026-09-09.
  },
  secOpen: _loadSecOpen(),   // 2026-11-29: section open/closed choices, by group key (kept across page refreshes in this tab)
  unrated: [],               // holdings with no row (e.g. mutual funds), from /api/actionable/unrated
  acctHeader: {},            // per account: cash, plan limits and planned trades, from /api/builder/header
  acctChange: {},            // per account: today's change in $, from /api/portfolio/summary
  doneInline: {},            // account -> true while its actioned rows are shown in the main list
  actionLines: [],           // Sells, buys and New adds as {row, account}, in grid order (Focus mode)
  gridLines: [],             // every grid line in order, so the card can start on any row
  focusStart: null,          // the line whose Done button opened the card
  current: null,
  sourceMethods: {},   // source_code -> base_weight_method (Metric-column sort)
  mySymbols: new Set(), // 2026-09-13: upper-cased tos_symbol set from ref_my_stocks
                        // (active='Y'), loaded once in loadSources() and kept current
                        // by the My-list quick-add popover (openMyPop/_wireMyPop below).
  buysellSeq: {},      // buysell code -> seq from ref_param_lookup (priority sort)
  agreementScorecard: null, // TASK_69: {agreement_class -> avg_fwd_20d} cache
  // quadFactors (was: cached from /api/quad/band-factors for the removed
  // Regime band's own popover) removed 2026-08-10 -- no other reader.
  quadData: null,           // cached from /api/dashboard/quads (period dates for dtb)
  allAccounts: [],          // [{account_number, display_name, short_name, custom_name}] from /api/actionable/accounts
  // Pass 3: bulk select
  // Pass 3: focus mode
  focusIdx: 0,
  undoStack: [],          // 2026-12-15: last Done / Skip / Snooze clicks, newest last (Focus mode Undo)
  // TASK_105: column visibility (set of hidden column ids, incl. 'h' when
  // show_hidden is off — see applyColumnVisibility()).
  hiddenCols: _loadHiddenCols(),
  // 2026-09-19: per-column header filters (Excel-style) -- keyed by the
  // th's data-key. {type:'values', selected:Set<string>} or
  // {type:'range', min:number|null, max:number|null}. Absent key = no
  // filter on that column. See _matchesColumnFilters.
  colFilters: {},
};
// 2026-08-14 -- exposed on window so later-loaded scripts can read it --
// a top-level `const`/`let` binding lives in this file's own lexical
// scope only, NOT on window, even in a classic (non-module) script (only
// `var`/function declarations do). risk_gauge_modal.js's _dateQS() reads
// window.state.date to scope the exposure-detail popup (opened by the
// Portfolio Mix panel's Asset Allocation/Sector pies, see portfolio_mix.js
// ::_pmOpenCategoryModal) to whichever date is being viewed here -- same
// fix already applied in app.js (see that file's own comment on this) for
// the Dashboard screen's equivalent gap. User: "add same click actions on
// the top graphs also."
window.state = state;


// fetchJson is provided by _common.js (window.fetchJson).

// Compact currency: $38k, $1.2m, $500 — for Pos $ column
function fmtCompact(v) {
  if (v === null || v === undefined || v === '') return '';
  const n = Number(v);
  if (!isFinite(n) || n === 0) return '';
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (abs >= 1e6) return sign + '$' + (abs / 1e6).toFixed(1).replace(/\.0$/, '') + 'm';
  if (abs >= 1e3) return sign + '$' + Math.round(abs / 1e3) + 'k';
  return sign + '$' + Math.round(abs);
}
// VROC (Volume Rate of Change, 2026-09-02, user request) -- TOS's own
// 14-day volume trend indicator (today's volume vs ~14 trading days ago,
// as a %), loaded into drv_tw.vlm_rate_change_d/API's volume_rate_change.
// Was already computed and used internally (one input to the Accumulate/
// Watch/Avoid rule) but never shown on its own -- surfaced here, colored
// green/red by sign like every other signed number in the app, in the Vlm
// column below the dot+action pill row.
function _vrocHtml(r) {
  if (r.volume_rate_change == null) return '';
  const v = Number(r.volume_rate_change);
  const sign = v >= 0 ? '+' : '';
  const color = v >= 0 ? '#16a34a' : '#dc2626';
  const title = `VROC (Volume Rate of Change, 14-day): today's volume vs ~14 trading days ago — ${sign}${v.toFixed(1)}%`;
  return `<div style="font-size:8px;line-height:1;margin-top:2px;white-space:nowrap;color:${color};" title="${escapeHtml(title)}">${sign}${v.toFixed(1)}%</div>`;
}

function fmtDateMD(d) {
  if (!d) return '—';
  const s = d.toString().slice(0, 10); // YYYY-MM-DD
  return s.slice(5, 7) + '/' + s.slice(8, 10);
}


  + '-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;';




// One-line summary of an active watch's trigger config for the 🔔 cell's
// hover tooltip, e.g. "↑4% · LRR · TRR · $52.00" or "plain reminder" for
// one with no condition set. trigger_pct is direction-specific (2026-09-02
// user request) -- ↑ for UP, ↓ for DOWN, never a bare "±".
function _watchConfigSummary(r) {
  const parts = [];
  if (r.watch_down_day) parts.push('every down day' + (Number(r.watch_trigger_pct) > 0 ? ' of ' + Number(r.watch_trigger_pct) + '% or more' : ''));
  else if (r.watch_trigger_pct != null) parts.push(`${r.watch_trigger_pct_dir === 'DOWN' ? '↓' : '↑'}${r.watch_trigger_pct}%`);
  if (r.watch_trigger_lrr) parts.push('LRR');
  if (r.watch_trigger_trr) parts.push('TRR');
  if (r.watch_trigger_trade) parts.push('Trade line');
  if (r.watch_trigger_trend) parts.push('Trend line');
  if (r.watch_trigger_price != null) parts.push('$' + Number(r.watch_trigger_price).toFixed(2));
  if (r.watch_trigger_call) parts.push('Final Call turns ' + (r.watch_trigger_call === 'SELL' ? 'Sell' : 'Buy') + (parts.length > 1 ? ' (with the rest)' : ''));
  if (r.watch_start_mode === 'CLOSE') parts.push(r.watch_started_at ? "from the close" : "waiting for today's close");
  if (r.watch_expires_on) parts.push('until ' + String(r.watch_expires_on).slice(0, 10));
  if (r.watch_action) parts.push('then ' + (r.watch_action === 'SELL' ? 'Sell' : 'Buy') + (r.watch_action_amount ? ' $' + Number(r.watch_action_amount).toLocaleString() : ''));
  return parts.length ? parts.join(' · ') : 'plain reminder (no condition)';
}

// ---------- Side panel helpers + MACRO band (TASK_74) ----------

// ── MACRO column cell renderer (TASK_74) ────────────────────────────────────
// Renders a single cell for the MACRO column using the existing actionDisplay()
// colors/vocabulary. The turn arrow (↗/↘ + next quad/%) is appended when present.
// Confidence cue: faded badge at < 60% confidence. 2026-08-12: confidence is
// now technical-direction agreement % across the window (see macro_conf
// comment in api/routers/dash.py), not "how near-term the window is".
// On hover, a tooltip shows the full MacroNet breakdown from macro_detail.
// Data-completeness flag: no ref_sector row for this symbol means
// _resolve_memberships() (api/routers/dash.py) couldn't add a Sector
// membership, so the MACRO score here rests on Asset Class + style factors
// only — same signal the quad-data-gaps audit checks. See /api/admin/quad-data-gaps.
function _macroGapMark(r) {
  if (r.sector) return '';
  return `<span style="color:#f59e0b;font-size:8px;font-weight:700;vertical-align:super;margin-left:1px;" title="No sector classification (ref_sector) for this symbol — MACRO score is based on Asset Class + style factors only. Hover the badge for detail.">!</span>`;
}

function _stanceColor(v) {
  return v > 0 ? '#16a34a' : v < 0 ? '#dc2626' : '#9ca3af';
}

function _macroConflictMark(r) {
  if (r.macro_conflict !== true) return '';
  return _conflictBoltHtml('CONFLICT: MacroNet score disagrees with technical direction (price vs 50-day average). Hover the badge for detail.');
}
// Fixed-width slot for the conflict bolt (2026-09-01, user: "align the
// action buttons like BS with others when there is no conflict and there
// is conflict") -- macroCellHtml's badge/label row centers its children as
// a group (badge + bolt), so a conflict row's badge sat visibly left of
// where the same badge sits on a no-conflict row (badge alone). Reserving
// the bolt's ~13px footprint (11px icon + 2px margin) even when it's not
// shown keeps every row's centered group the same total width, so the
// badge itself lands in the same spot column-to-column either way.
function _macroConflictSlotHtml(r) {
  const mark = _macroConflictMark(r);
  return mark || '<span style="display:inline-block;width:13px;visibility:hidden;" aria-hidden="true"></span>';
}


// Sector/asset-class/style dots (2026-08-01) — one small bar per membership
// dimension of the quad engine's live regime read, same color/height
// convention as the monthly sparkline bars. Styles are NOT averaged into one
// number: a symbol can carry several independent style tags (Momentum,
// Cyclical, Value, …) that can disagree with each other, so each gets its
// own bar — an average would hide a real split by canceling it to ~0/grey.
function _macroMemberBarsHtml(r) {
  const bars = [];
  if (r.sector_stance != null) {
    bars.push({ label: `Sector: ${r.sector || '?'}`, v: Number(r.sector_stance) });
  }
  if (r.asset_class_stance != null) {
    bars.push({ label: `Asset class: ${r.real_asset_class || '?'}`, v: Number(r.asset_class_stance) });
  }
  let styles = r.style_stances;
  if (typeof styles === 'string') { try { styles = JSON.parse(styles); } catch (_) { styles = []; } }
  if (Array.isArray(styles)) {
    for (const s of styles) {
      if (s && s.stance != null) bars.push({ label: `Style: ${s.label}`, v: Number(s.stance) });
    }
  }
  if (!bars.length) return '';
  const maxAbs = Math.max(...bars.map(b => Math.abs(b.v)), 0.001);
  const spans = bars.map(b => {
    const bh = Math.max(2, Math.round(Math.abs(b.v) / maxAbs * 6));
    const col = _stanceColor(b.v);
    const ti = `${b.label}: ${b.v >= 0 ? '+' : ''}${b.v.toFixed(2)} (live quad regime)`;
    return `<span title="${escapeHtml(ti)}" style="display:inline-block;width:2px;height:${bh}px;background:${col};vertical-align:bottom;"></span>`;
  }).join('<span style="display:inline-block;width:1px;"></span>');
  return `<div style="display:flex;justify-content:center;align-items:flex-end;gap:1px;height:7px;margin-top:1px;cursor:help;" `
       + `title="Sector / Asset class / Style — live quad-regime bullish(green)/bearish(red) read per dimension">${spans}</div>`;
}

function macroCellHtml(r) {
  const mv = r.macro_value;
  // macro_turn (ramp-proximity alert) is retired (TASK_126) — the sliding
  // window is continuous by construction, so there's no discrete "turn"
  // event to flag anymore.
  const conf = r.macro_conf != null ? r.macro_conf : null;
  const opacity = conf != null && conf < 0.6 ? Math.max(0.45, conf / 0.6) : 1.0;
  const sym = r.tos_symbol || '';
  // TASK_126: the old cur-month/next-month/cur-quarter 3-dot ramp indicator
  // is retired (month_now_net/month_next_net are no longer populated —
  // superseded by the sliding window shown in the hover tooltip/popover).
  const dotsLine = '';
  // Sparkline: one bar per available month, height ∝ |score|, color = direction
  const _sparksRaw = r.monthly_scores_json;
  const _sparks = Array.isArray(_sparksRaw) ? _sparksRaw
    : (typeof _sparksRaw === 'string'
        ? (() => { try { return JSON.parse(_sparksRaw); } catch(_e) { return null; } })()
        : null);
  let sparkLine = '';
  const _curIdx = _sparks ? _sparks.findIndex(s => s.is_current) : -1;
  const _sparksVis = _sparks && _curIdx >= 0 ? _sparks.slice(_curIdx) : _sparks;
  if (_sparksVis && _sparksVis.length >= 2) {
    const maxAbs = Math.max(..._sparksVis.map(s => Math.abs(s.score || 0)), 0.001);
    const bars = _sparksVis.map(s => {
      const sc  = s.score || 0;
      const bh  = Math.max(2, Math.round(Math.abs(sc) / maxAbs * 8));
      const col = sc > 0 ? '#16a34a' : sc < 0 ? '#dc2626' : '#9ca3af';
      // 2026-08-12 -- current-month bar previously got a border/outline to
      // mark it as "current". Both approaches put a second color directly
      // adjacent to (or, with border, cutting into) the bar's own fill on
      // all 4 sides -- at these 2-8px sizes that reads as a different color
      // entirely, not "red with a highlight". Dropped the ring styling
      // altogether: the ONLY difference from other bars now is 1px more
      // width, so its background color renders through exactly the same
      // `background:${col}` as every other bar. (Reported 3x: "first bar
      // red not visible" / "shows up entirely different from other bars".)
      const bw  = s.is_current ? '3' : '2';
      const ti  = `${s.label || ''} (${s.quad || ''}) ${sc >= 0 ? '+' : ''}${sc.toFixed(2)}${s.is_current ? ' — current month' : ''}`;
      return `<span title="${escapeHtml(ti)}" style="display:inline-block;width:${bw}px;height:${bh}px;background:${col};vertical-align:bottom;"></span>`;
    }).join('<span style="display:inline-block;width:1px;"></span>');
    sparkLine = `<div data-scorespop="${escapeHtml(sym)}" style="display:flex;justify-content:center;align-items:flex-end;gap:1px;height:9px;margin-top:1px;cursor:help;">${bars}</div>`;
  }
  const memberBars = _macroMemberBarsHtml(r);
  // MacroNet score (drv_macro_score.macronet) -- small muted number under the
  // badge/HOLD label so the raw signed score is visible at a glance without
  // needing to open the tooltip/popover. Same colour convention as the other
  // stance bars (green>0 / red<0 / grey=0). Confidence % (window weight
  // agreeing with technical direction, see macro_conf comment in
  // api/routers/dash.py) appended as "score - conf%" next to the score,
  // 2026-08-12. white-space:nowrap keeps it on one line at the wider size.
  const netVal = r.macronet != null ? Number(r.macronet) : null;
  const confPctTxt = conf != null ? ` - ${Math.round(conf * 100)}%` : '';
  const netHtml = netVal != null
    ? `<div style="font-size:9px;line-height:1;white-space:nowrap;color:${_stanceColor(netVal)};margin-top:1px;" title="MacroNet score: ${netVal >= 0 ? '+' : ''}${netVal.toFixed(4)}${conf != null ? ` — confidence ${Math.round(conf * 100)}%` : ''}">${netVal >= 0 ? '+' : ''}${netVal.toFixed(2)}<span style="color:#94a3b8;">${confPctTxt}</span></div>`
    : '';
  // Confidence-driven opacity used to sit on the ONE outer wrapper div that
  // held everything, including the conflict icon -- nested opacity can't be
  // un-dimmed by a child (CSS composites the whole dimmed subtree as a
  // group), so a low-confidence conflict row faded the ⚡ right along with
  // the badge, making the one thing you most need to see the hardest to
  // see. Fix: opacity now sits on its own inner wrapper(s) around the stuff
  // that SHOULD dim (badge/label, gap mark, net score, sparkline, member
  // bars); the conflict icon is a sibling of that wrapper, not a
  // descendant, so it stays at full opacity regardless.
  if (!mv || mv === 'HOLD') {
    const holdCls = mv ? 'color:#9ca3af' : 'color:#cbd5e1';
    const lbl = mv ? 'HOLD' : '—';
    return `<div style="cursor:help;text-align:center;" data-macropop="${escapeHtml(sym)}">`
      + `<div style="display:flex;align-items:center;justify-content:center;">`
      + `<span style="${holdCls};font-size:10px;opacity:${opacity.toFixed(2)};">${escapeHtml(lbl)}${_macroGapMark(r)}</span>`
      + _macroConflictSlotHtml(r)
      + `</div>`
      + `<div style="opacity:${opacity.toFixed(2)};">${netHtml}${dotsLine}${sparkLine}${memberBars}</div>`
      + `</div>`;
  }
  const d = actionDisplay(mv);
  const cls = d.colorCls || 'act-neutral';
  return `<div style="text-align:center;cursor:help;" data-macropop="${escapeHtml(sym)}">`
       + `<div style="display:flex;align-items:center;justify-content:center;">`
       + `<span style="opacity:${opacity.toFixed(2)};"><span class="act-badge ${cls}-tint" style="font-size:10px;padding:1px 5px;">${escapeHtml(d.code || mv)}</span>${_macroGapMark(r)}</span>`
       + _macroConflictSlotHtml(r)
       + `</div>`
       + `<div style="opacity:${opacity.toFixed(2)};">${netHtml}${dotsLine}${sparkLine}${memberBars}</div>`
       + `</div>`;
}

// Build tooltip text for a MACRO cell from macro_detail + macro_howto.
// TASK_126: Month/Quarter ramp sections replaced by the sliding look-ahead
// window mix (effective blend line + per-month table + tracking tag).
// Layout: Conflict warning (if any) → How to act → Window mix + per-month
//         table → Category drivers → Quarter (now/next-quarter blend during
//         the quarter's last month, 2026-08-12) → MacroNet
function _macroTooltip(r) {
  let det = r.macro_detail;
  if (typeof det === 'string') { try { det = JSON.parse(det); } catch (_) { det = null; } }
  if (!det) return r.macro_value ? `MacroNet → ${r.macro_value}` : '';
  const lines = [];

  // ── Tracking-vs-score conflict (2026-08-12) ────────────────────────────────
  // det.tracking_conflict = true when the FINAL macronet sign disagrees with
  // the technical direction (price vs 50 DMA) — a stronger, single-number
  // check than "does any window month agree" (that's what confidence now
  // measures, see macro_conf comment in api/routers/dash.py).
  if (det.tracking_conflict === true) {
    lines.push('⚠ CONFLICT: MacroNet direction disagrees with technical direction (price vs 50 DMA)');
    lines.push('');
  }

  // ── How to act ────────────────────────────────────────────────────────────
  if (r.macro_howto) {
    lines.push('HOW TO ACT');
    lines.push(r.macro_howto);
    lines.push('');
  }

  // ── Window mix ─────────────────────────────────────────────────────────────
  const win = det.window || {};
  const months = win.months || [];
  if (months.length) {
    lines.push(`WINDOW (${win.h ?? '?'}d look-ahead, coverage ${win.coverage_pct ?? '?'}%${win.fallback ? ' — FALLBACK' : ''})`);
    const mixStr = months.map(m => `${m.m} ${Math.round(m.w * 100)}%`).join(' · ');
    lines.push(`  ${mixStr}`);
    months.forEach(m => {
      lines.push(`  ${m.m} (Quad ${m.quad ?? '?'})  w=${(m.w * 100).toFixed(1)}%  stance=${m.stance}`);
    });
    const eff = win.eff || {};
    const effStr = ['q1', 'q2', 'q3', 'q4']
      .map(k => `${k.toUpperCase()} ${eff[k] ?? 0}%`).join(' · ');
    lines.push(`  Effective mix: ${effStr}`);
    if (win.tracking) {
      lines.push(`  Tracking: ${win.tracking}`);
    } else {
      lines.push('  Tracking: fighting the quad path (no forward month confirms it)');
    }
    const nv = win.near_vs_far || {};
    if (nv.override && nv.override !== 'none') {
      lines.push(`  Near/far agreement → ${nv.override} (near month=${nv.near}, far-other months=${nv.far})`);
    }
  }

  // ── Category / Subcategory / Outlook drivers ──────────────────────────────
  const mems = det.memberships || [];
  if (mems.length) {
    lines.push('');
    lines.push('CATEGORY DRIVERS');
    mems.forEach(m => {
      const st = m.stance > 0 ? '+1' : m.stance < 0 ? '-1' : ' 0';
      const cat = m.category ? `${m.category} / ${m.sub_cat || m.label}` : m.label;
      lines.push(`  ${cat}  (×${m.weight})  →  ${m.outlook || '—'} [${st}]`);
    });
  }

  // ── Quarter ────────────────────────────────────────────────────────────────
  // det.quarter_window (etl/derive_macro.py, 2026-08-12) is the authoritative
  // source: current-quarter leg always shown; the next-quarter leg is ALSO
  // always shown once its forecast exists (2026-08-12 follow-up), labeled
  // "Next Qtr (Quad N)" so it's identifiable even at w=0% before the last-
  // month fade actually starts blending it in. Falls back to the legacy
  // single-anchor det.quarter only when a derive hasn't populated
  // drv_macro_score yet.
  const qw = det.quarter_window;
  if (qw && qw.cur) {
    const fading = qw.next && qw.next.w > 0;
    lines.push('');
    lines.push(`QUARTER${fading ? ' WINDOW (fading into next quarter)' : ' (current quarter only)'}`);
    lines.push(`  ${qw.cur.label} (Quad ${qw.cur.quad ?? '?'})  w=${(qw.cur.w * 100).toFixed(1)}%  stance=${qw.cur.stance}`);
    if (qw.next) {
      lines.push(`  Next Qtr (Quad ${qw.next.quad ?? '?'}) — ${qw.next.label}  w=${(qw.next.w * 100).toFixed(1)}%  stance=${qw.next.stance}`);
    }
    lines.push(`  → Qtr=${det.quarterly_score ?? '?'}${qw.dtb != null ? `  (${qw.dtb}d left in quarter)` : ''}`);
  } else {
    const qtr = det.quarter || {};
    if (qtr.now) {
      lines.push('');
      lines.push('QUARTER (fixed top-level anchor, no blend)');
      const qtrLine = `  ${qtr.now}  →  Qtr=${det.quarterly_score ?? '?'}`;
      const dtbStr = qtr.dtb != null ? `  (${qtr.dtb}d left)` : '';
      lines.push(qtrLine + dtbStr);
    }
  }

  // ── MacroNet ──────────────────────────────────────────────────────────────
  // Uses quarterly_score/monthly_score (the values actually fed into
  // macro_net, from drv_macro_score) -- NOT det.quarter.Qtr, which is a
  // separate, differently-scaled "Equities outlook" indicator computed by
  // the older live engine and no longer what drives the real combine.
  lines.push('');
  lines.push(`MacroNet = ${det.a}×Qtr(${det.quarterly_score ?? '?'}) + ${det.b}×M_window(${det.monthly_score ?? '?'}) = ${det.macro_net}  →  ${det.vocab}`);

  return lines.join('\n');
}

// Rich HTML popover for a MACRO cell — reuses #sourcePop / _showDataPop.
// F2: macro_detail/macro_howto are no longer shipped with every grid row —
// they're lazy-fetched (see showMacroPop / _macroDetailCache below). `loading`
// renders a "Loading…" placeholder on first hover, before the fetch resolves.
// TASK_126: Cur/Nxt Month + ramp-blend cards replaced by the sliding
// look-ahead window's per-month table + effective mix + tracking tag.
function _buildMacroPopHtml(r, loading) {
  let det = r.macro_detail;
  if (typeof det === 'string') { try { det = JSON.parse(det); } catch (_) { det = null; } }
  const mv   = r.macro_value || '—';
  const conf = r.macro_conf != null ? Math.round(r.macro_conf * 100) : null;
  const sym  = r.tos_symbol || '—';

  const _quadDistBar = dist => {
    if (!dist || !dist.length) return '';
    const segs = dist.map(x =>
      `<div style="width:${x.pct}%;background:${_quadColor(x.quad)};height:100%;" title="${escapeHtml(x.quad)} ${x.pct}%"></div>`
    ).join('');
    return `<div style="display:inline-flex;width:110px;height:7px;border-radius:3px;overflow:hidden;border:1px solid #e2e8f0;vertical-align:middle;margin-right:6px;">${segs}</div>`;
  };
  const _quadDistBreakdown = dist =>
    (dist || []).map(x =>
      `<span style="color:${_quadColor(x.quad)};font-weight:600;">${escapeHtml(x.quad)}</span> ${x.pct}%`
    ).join(' &nbsp;·&nbsp; ');
  // {q1:58,q2:10,...} -> [{quad:'Quad 1',pct:58}, ...] (zero legs dropped)
  const _effToDistArr = eff => !eff ? [] : ['q1', 'q2', 'q3', 'q4']
    .map((k, i) => ({ quad: `Quad ${i + 1}`, pct: eff[k] || 0 }))
    .filter(x => x.pct > 0);

  const _vocabColor = v => {
    if (!v) return '#9ca3af';
    const u = v.toUpperCase();
    if (u === 'SA')  return '#991b1b';
    if (u === 'STM') return '#ef4444';
    if (u === 'BS')  return '#22c55e';
    if (u === 'BM')  return '#14532d';
    return '#9ca3af';
  };
  const _sigColor     = v => v > 0 ? '#16a34a' : v < 0 ? '#dc2626' : '#9ca3af';
  const _coloredQuad  = q => q ? `<span style="color:${_quadColor(q)};font-weight:600;">${escapeHtml(q)}</span>` : '—';
  const _coloredVocab = v => v ? `<span style="color:${_vocabColor(v)};font-weight:700;">${escapeHtml(v)}</span>` : '—';

  const mvColor = _vocabColor(mv !== '—' ? mv : null);
  let h = `<div class="sp-title">${escapeHtml(sym)} &mdash; <span style="color:${mvColor};font-weight:700;">${escapeHtml(mv)}</span></div>`;

  if (!r.sector) {
    h += `<div style="color:#b45309;background:#fffbeb;border:1px solid #fde68a;border-radius:4px;`
       + `padding:3px 6px;font-size:9.5px;margin-bottom:6px;">`
       + `&#9888; No sector classification for ${escapeHtml(sym)} in ref_sector — this score reflects `
       + `Asset Class + style factors only. See Ref &rarr; ref_sector, or GET /api/admin/quad-data-gaps.`
       + `</div>`;
  }

  // Tracking-vs-score conflict banner (2026-08-12) — r.macro_conflict is on
  // the grid row already (api/routers/dash.py), so this shows even before
  // the lazy detail fetch resolves. See _macroConflictMark for the column
  // glyph and the CONFLICT line in _macroTooltip for the plain-text version.
  if (r.macro_conflict === true) {
    h += `<div style="color:#991b1b;background:#fef2f2;border:1px solid #fecaca;border-radius:4px;`
       + `padding:3px 6px;font-size:9.5px;margin-bottom:6px;font-weight:600;">`
       + `&#9889; CONFLICT: MacroNet score disagrees with technical direction (price vs 50-day average).`
       + `</div>`;
  }

  if (!det) {
    h += loading
      ? `<div style="color:#94a3b8;font-size:10px;">Loading&hellip;</div>`
      : `<div style="color:#94a3b8;font-size:10px;">No detail available.</div>`;
    return h;
  }

  const mems = det.memberships || [];
  const win  = det.window || {};
  const wmonths = win.months || [];
  const qtr  = det.quarter || {};
  const qQuad = qtr.quad_label || qtr.now;
  const qDtb  = qtr.dtb;

  const netVal = det.macro_net != null ? Number(det.macro_net) : (r.macronet != null ? Number(r.macronet) : null);
  const Mv = det.monthly_score != null ? Number(det.monthly_score) : (r.monthly_score != null ? Number(r.monthly_score) : null);
  const Qv = det.quarterly_score != null ? Number(det.quarterly_score) : (r.quarterly_score != null ? Number(r.quarterly_score) : null);
  const wQtr = det.a ?? 0.05, wMo = det.b ?? 0.95;
  const qtrContrib = Qv != null ? wQtr * Qv : null;
  const moContrib  = Mv != null ? wMo * Mv : null;
  const macroFormulaHtml =
    `${wQtr}×Qtr(<span style="color:${Qv != null ? _sigColor(Qv) : '#475569'}">${Qv != null ? Qv.toFixed(2) : '?'}</span>) `
    + (qtrContrib != null ? `<span style="color:#94a3b8;">=${qtrContrib >= 0 ? '+' : ''}${qtrContrib.toFixed(4)}</span> ` : '')
    + `+ ${wMo}×M_window(<span style="color:${Mv != null ? _sigColor(Mv) : '#475569'}">${Mv != null ? Mv.toFixed(3) : '?'}</span>) `
    + (moContrib != null ? `<span style="color:#94a3b8;">=${moContrib >= 0 ? '+' : ''}${moContrib.toFixed(4)}</span> ` : '')
    + `= <span style="color:${netVal != null ? _sigColor(netVal) : '#475569'};font-weight:700;">${netVal != null ? netVal.toFixed(4) : '?'}</span>`;

  h += '<table>';

  // ── Window per-month table (nearest-first) -- built here but inserted
  // BELOW the Category Drivers (monthly) table and ABOVE the Quarter table,
  // per user request, rather than appended immediately.
  let windowHtml = '';
  if (wmonths.length) {
    windowHtml += `<tr><td class="sp-sec" colspan="2">Window (${win.h ?? '?'}d look-ahead`
       + (win.coverage_pct != null ? `, coverage ${win.coverage_pct}%` : '')
       + (win.fallback ? ' — <span style="color:#f97316;">fallback</span>' : '') + ')</td></tr>';
    windowHtml += `<tr><td colspan="2" style="padding:2px 0 4px;">`;
    let _mSum = 0;
    let _mSumKnown = true;
    wmonths.forEach(m => {
      const s = m.stance;
      const gc = s > 0 ? '#16a34a' : s < 0 ? '#dc2626' : '#9ca3af';
      const gl = s > 0 ? '▲' : s < 0 ? '▼' : '—';
      let contribHtml = '';
      if (s != null && m.w != null) {
        const contrib = m.w * s;
        _mSum += contrib;
        const cc = contrib > 0 ? '#16a34a' : contrib < 0 ? '#dc2626' : '#9ca3af';
        contribHtml = `<span style="color:#94a3b8;"> &times; </span>`
          + `<span style="color:${cc};font-weight:700;width:56px;display:inline-block;">`
          + `${contrib >= 0 ? '+' : ''}${contrib.toFixed(4)}</span>`;
      } else {
        _mSumKnown = false;
      }
      windowHtml += `<div style="display:flex;align-items:center;gap:5px;font-size:9px;padding:1px 0;">`
         + `<span style="color:${_quadColor('Quad ' + m.quad)};font-weight:700;width:70px;">${escapeHtml(_shortMonth(m.m))} (Q${m.quad ?? '?'})</span>`
         + `<span style="color:#64748b;width:44px;">w=${(m.w * 100).toFixed(1)}%</span>`
         + `<span style="color:${gc};width:56px;">${gl} ${s != null ? s.toFixed(4) : '?'}</span>`
         + contribHtml
         + `</div>`;
    });
    if (wmonths.length > 1 && _mSumKnown) {
      windowHtml += `<div style="display:flex;align-items:center;gap:5px;font-size:9px;padding:2px 0 0;border-top:1px solid #e2e8f0;margin-top:2px;">`
         + `<span style="width:70px;"></span><span style="width:44px;"></span><span style="width:56px;"></span>`
         + `<span style="color:#94a3b8;"> &Sigma; = </span>`
         + `<span style="color:${_sigColor(_mSum)};font-weight:700;">M_window = ${_mSum >= 0 ? '+' : ''}${_mSum.toFixed(4)}</span>`
         + `</div>`;
    }
    windowHtml += `</td></tr>`;
  }

  // ── Window mix tail (effective distribution / tracking / near-far) and
  // the MacroNet formula / confidence / how-to-act -- built here but
  // appended at the BOTTOM of the popup (after Category Drivers/Quarter),
  // per user request, so the per-month math and driver tables read first.
  let mixTailHtml = '';
  if (wmonths.length) {
    const effArr = _effToDistArr(win.eff);
    if (effArr.length) {
      mixTailHtml += `<tr><td colspan="2" style="padding:2px 0 4px;">`
         + `<span style="font-size:8px;color:#94a3b8;">Effective mix&nbsp;</span>`
         + `${_quadDistBar(effArr)}<span style="font-size:9px;color:#475569;">${_quadDistBreakdown(effArr)}</span>`
         + `</td></tr>`;
    }
    // One checkmark/x per window month (m.agrees, from etl/derive_macro.py)
    // instead of naming only the single nearest confirming month -- lets you
    // see at a glance which months back up the current technical direction
    // and which don't. Month/quad text keeps the usual quad palette; the
    // mark itself is always green (agrees) / red (disagrees) / gray (no
    // technical direction to compare against).
    let trackingHtml;
    const _anyDir = wmonths.some(m => m.agrees != null);
    if (!_anyDir) {
      trackingHtml = `<span style="color:#94a3b8;">&#8212; no clear technical direction to compare</span>`;
    } else {
      trackingHtml = wmonths.map(m => {
        const qColor = _quadColor('Quad ' + (m.quad ?? '?'));
        const mark = m.agrees === true  ? `<span style="color:#16a34a;">&#10003;</span>`
                   : m.agrees === false ? `<span style="color:#dc2626;">&#10007;</span>`
                   : `<span style="color:#94a3b8;">&#8212;</span>`;
        return `<span style="display:inline-flex;align-items:center;gap:2px;margin-right:8px;white-space:nowrap;">`
          + `${mark} <span style="color:${qColor};font-weight:700;">${escapeHtml(_shortMonth(m.m))} (Q${m.quad ?? '?'})</span></span>`;
      }).join('');
      if (!win.tracking) {
        trackingHtml += `<div style="color:#d97706;font-size:8px;margin-top:1px;">`
          + `&#9888; fighting the quad path — no month confirms the current technical direction</div>`;
      }
    }
    mixTailHtml += `<tr><td class="k" style="font-size:9px;color:#475569;white-space:nowrap;">Tracking`
       + `<span style="font-size:7.5px;color:#94a3b8;font-weight:400;"> (checked price against 50 DMA)</span></td>`
       + `<td class="v" style="font-size:9px;">${trackingHtml}</td></tr>`;
    const nv = win.near_vs_far || {};
    if (nv.override && nv.override !== 'none') {
      mixTailHtml += `<tr><td class="k" style="font-size:9px;color:#475569;">Near/far</td>`
         + `<td class="v" style="font-size:9px;">agree &rarr; ${_coloredVocab(nv.override)} `
         + `(near month ${nv.near != null ? nv.near.toFixed(2) : '?'}, far-other months ${nv.far != null ? nv.far.toFixed(2) : '?'})</td></tr>`;
    }
  }

  let macroFooterHtml = `<tr><td class="k">MacroNet</td><td class="v" style="font-size:9px;">${macroFormulaHtml} → ${_coloredVocab(mv)}</td></tr>`;
  if (conf != null) {
    const confNum = r.macro_conf != null ? Number(r.macro_conf) : 0;
    const confColor = confNum >= 0.7 ? '#16a34a' : confNum >= 0.4 ? '#d97706' : '#dc2626';
    macroFooterHtml += `<tr><td class="k">Confidence</td><td class="v" style="color:${confColor};font-weight:700;">${conf}%`
       + `<span style="color:#94a3b8;font-weight:400;font-size:8px;"> (window weight agreeing with technical direction)</span></td></tr>`;
  }
  if (det.tracking_conflict === true) {
    macroFooterHtml += `<tr><td class="k">Tracking</td><td class="v" style="color:#dc2626;font-weight:700;">`
       + `&#9889; CONFLICT<span style="color:#94a3b8;font-weight:400;font-size:8px;"> (MacroNet vs. price/50-DMA direction disagree)</span></td></tr>`;
  }

  if (r.macro_howto) {
    const howtoTrimmed = r.macro_howto.replace(/\s*Technical\/Sources.*$/i, '').trim();
    if (howtoTrimmed) {
      // Color the two structured tokens embedded in the free-text howto:
      // "(Quad N)" via the usual quad palette, and action codes "(SA)" /
      // "(STM)" / "(BS)" / "(BM)" / "(HOLD)" via the same vocab colors used
      // for the ACTION badge elsewhere in this popup.
      const howtoHtml = escapeHtml(howtoTrimmed)
        .replace(/\(Quad (\d)\)/g, (_m, q) =>
          `(<span style="color:${_quadColor('Quad ' + q)};font-weight:700;">Quad ${q}</span>)`)
        .replace(/\((SA|STM|BS|BM|HOLD)\)/g, (_m, code) => `(${_coloredVocab(code)})`);
      macroFooterHtml += `<tr><td class="sp-sec" colspan="2">How to Act</td></tr>`;
      macroFooterHtml += `<tr><td colspan="2" style="font-size:10px;color:#374151;padding:2px 0 5px;">${howtoHtml}</td></tr>`;
    }
  }

  // ── Category drivers — full per-window-month breakdown (TASK_126 follow-
  // up): one column per window month instead of just the nearest one, so
  // the visible per-membership math reconciles exactly with each month's
  // stance shown in the Window section above (det.month_breakdown, same
  // _membership_net math as the real derive). Falls back to the old
  // nearest-month-only view if month_breakdown isn't present (e.g. a stale
  // cached API response).
  const _ocOf  = v => { const u = (v || '').toUpperCase(); return u === 'BULLISH' ? '#1c6c30' : u === 'BEARISH' ? '#8c1d1d' : u ? '#5b4900' : '#9ca3af'; };
  const _olLbl = v => { if (!v) return '—'; const u = v.toUpperCase(); return u === 'BULLISH' ? 'Bullish' : u === 'BEARISH' ? 'Bearish' : v; };
  const _stOf  = v => { const u = (v || '').toUpperCase(); return u === 'BULLISH' ? 1 : u === 'BEARISH' ? -1 : 0; };

  const mb = det.month_breakdown;
  if (mb && mb.rows && mb.rows.length && mb.months && mb.months.length) {
    h += `<tr><td class="sp-sec" colspan="2">Category Drivers</td></tr>`;
    h += `<tr><td colspan="2" style="padding:2px 0 4px;overflow-x:auto;">`;
    h += `<table style="border-collapse:collapse;font-size:8.5px;width:100%;">`;
    h += '<tr><td></td>' + mb.months.map((mk, i) => {
      const wm = wmonths[i] || {};
      const q = wm.quad ?? '?';
      return `<td style="padding:1px 4px;text-align:right;white-space:nowrap;">`
           + `<span style="color:${_quadColor('Quad ' + q)};font-weight:700;">${escapeHtml(_shortMonth(mk))}</span>`
           + `<br><span style="color:#94a3b8;">(Q${q})</span></td>`;
    }).join('') + '</tr>';
    const colTotals = new Array(mb.months.length).fill(0);
    const colKnown = new Array(mb.months.length).fill(true);
    mb.rows.forEach(r => {
      const cat = r.category
        ? `${escapeHtml(r.category)} / ${escapeHtml(r.sub_cat || r.label || '')}`
        : escapeHtml(r.label || '');
      h += `<tr><td style="padding:1px 4px 1px 0;max-width:110px;white-space:normal;word-break:break-word;color:#475569;">`
         + `${cat} <span style="color:#94a3b8;">(&times;${r.weight})</span></td>`
         + r.cells.map((c, i) => {
             if (c != null) colTotals[i] += c; else colKnown[i] = false;
             const cc = c > 0 ? '#16a34a' : c < 0 ? '#dc2626' : '#9ca3af';
             return `<td style="padding:1px 4px;text-align:right;color:${cc};">`
                  + `${c != null ? (c >= 0 ? '+' : '') + c.toFixed(2) : '—'}</td>`;
           }).join('') + '</tr>';
    });
    h += '<tr style="border-top:1px solid #e2e8f0;"><td style="padding:2px 4px 0 0;color:#94a3b8;">&Sigma;</td>'
       + colTotals.map((t, i) => {
           const tc = t > 0 ? '#16a34a' : t < 0 ? '#dc2626' : '#9ca3af';
           return `<td style="padding:2px 4px 0;text-align:right;font-weight:700;color:${tc};">`
                + `${colKnown[i] ? (t >= 0 ? '+' : '') + t.toFixed(4) : '?'}</td>`;
         }).join('') + '</tr>';
    h += '</table></td></tr>';
  } else if (mems.length) {
    const nearestQuad = wmonths.length ? `Quad ${wmonths[0].quad ?? '?'}` : null;
    h += `<tr><td class="sp-sec" colspan="2">Category Drivers`
       + (nearestQuad ? ` <span style="color:${_quadColor(nearestQuad)};font-size:9px;font-weight:400;">${escapeHtml(nearestQuad)}</span>` : '')
       + `</td></tr>`;
    let score = 0;
    for (const m of mems) {
      const ol = m.outlook;
      const st = _stOf(ol);
      score += st * (m.weight || 1);
      const stSym   = st > 0 ? '▲' : st < 0 ? '▼' : '→';
      const stColor = st > 0 ? '#16a34a' : st < 0 ? '#dc2626' : '#9ca3af';
      const cat = m.category
        ? `${escapeHtml(m.category)} / ${escapeHtml(m.sub_cat || m.label || '')}`
        : escapeHtml(m.label || '');
      h += `<tr><td class="k" style="font-size:9px;max-width:140px;white-space:normal;word-break:break-word;">${cat}</td>`
         + `<td class="v" style="font-size:9px;white-space:nowrap;">`
         + `<span style="color:${stColor}">${stSym}</span> `
         + `<span style="color:${_ocOf(ol)};font-weight:600;">${escapeHtml(_olLbl(ol))}</span>`
         + ` <span style="color:#94a3b8;">(×${m.weight})</span></td></tr>`;
    }
    const scColor = score > 0 ? '#16a34a' : score < 0 ? '#dc2626' : '#9ca3af';
    h += `<tr><td class="k" style="font-size:9px;color:#475569;">Score</td>`
       + `<td class="v" style="color:${scColor};font-weight:700;font-size:11px;">${score > 0 ? '+' : ''}${score.toFixed(2)}</td></tr>`;
  }

  h += windowHtml;

  // Quarter section (2026-08-12) — authoritative from det.quarter_window
  // (etl/derive_macro.py): current-quarter leg always shown; the next-
  // quarter leg is ALSO always shown once its forecast exists (2026-08-12
  // follow-up: "add next quarter column, fine if all zeros"), labeled
  // "Next Qtr (Quad N)" so it's identifiable before it's actually blended
  // in — its weight only leaves 0% during the current quarter's last
  // calendar month. Same row/summary layout as the Window section above,
  // including its 9px final-score font, so Quarter and Month read as the
  // same kind of number (was 11px here before).
  const qw = det.quarter_window;
  if (qw && qw.cur) {
    const qLegs = [qw.cur, ...(qw.next ? [qw.next] : [])];
    const fading = qw.next && qw.next.w > 0;
    h += `<tr><td class="sp-sec" colspan="2">Quarter${fading ? ' (fading into next quarter)' : ''}`
       + `${qw.dtb != null ? ` <span style="color:#94a3b8;font-size:9px;font-weight:400;">(${qw.dtb}d left)</span>` : ''}</td></tr>`;
    h += `<tr><td colspan="2" style="padding:2px 0 4px;">`;
    let _qSum = 0;
    qLegs.forEach((leg, i) => {
      const s = leg.stance;
      const gc = s > 0 ? '#16a34a' : s < 0 ? '#dc2626' : '#9ca3af';
      const gl = s > 0 ? '▲' : s < 0 ? '▼' : '—';
      const contrib = leg.w * s;
      _qSum += contrib;
      const cc = contrib > 0 ? '#16a34a' : contrib < 0 ? '#dc2626' : '#9ca3af';
      const labelTxt = i === 1
        ? `Next Qtr (Quad ${leg.quad ?? '?'}) — ${leg.label}`
        : `${leg.label} (Quad ${leg.quad ?? '?'})`;
      h += `<div style="display:flex;align-items:center;gap:5px;font-size:9px;padding:1px 0;">`
         + `<span style="color:${_quadColor('Quad ' + leg.quad)};font-weight:700;width:130px;">${escapeHtml(labelTxt)}</span>`
         + `<span style="color:#64748b;width:44px;">w=${(leg.w * 100).toFixed(1)}%</span>`
         + `<span style="color:${gc};width:56px;">${gl} ${s != null ? s.toFixed(4) : '?'}</span>`
         + `<span style="color:#94a3b8;"> &times; </span>`
         + `<span style="color:${cc};font-weight:700;width:56px;display:inline-block;">${contrib >= 0 ? '+' : ''}${contrib.toFixed(4)}</span>`
         + `</div>`;
    });
    if (qLegs.length > 1) {
      h += `<div style="display:flex;align-items:center;gap:5px;font-size:9px;padding:2px 0 0;border-top:1px solid #e2e8f0;margin-top:2px;">`
         + `<span style="width:130px;"></span><span style="width:44px;"></span><span style="width:56px;"></span>`
         + `<span style="color:#94a3b8;"> &Sigma; = </span>`
         + `<span style="color:${_sigColor(_qSum)};font-weight:700;">Qtr_window = ${_qSum >= 0 ? '+' : ''}${_qSum.toFixed(4)}</span>`
         + `</div>`;
    }
    h += `</td></tr>`;
  } else if (mems.length) {
    // Legacy fallback — only reachable if a derive hasn't populated
    // drv_macro_score.detail.quarter_window yet.
    h += `<tr><td class="sp-sec" colspan="2">Quarter${qQuad ? ` <span style="color:${_quadColor(qQuad)};font-size:9px;font-weight:400;">${escapeHtml(qQuad)}</span>` : ''}`
       + `${qDtb != null ? ` <span style="color:#94a3b8;font-size:9px;">(${qDtb}d left)</span>` : ''}</td></tr>`;
    let qScore = 0;
    for (const m of mems) {
      const ol = m.qtr_outlook;
      const st = _stOf(ol);
      qScore += st * (m.weight || 1);
      const stSym   = st > 0 ? '▲' : st < 0 ? '▼' : '→';
      const stColor = st > 0 ? '#16a34a' : st < 0 ? '#dc2626' : '#9ca3af';
      const cat = m.category
        ? `${escapeHtml(m.category)} / ${escapeHtml(m.sub_cat || m.label || '')}`
        : escapeHtml(m.label || '');
      h += `<tr><td class="k" style="font-size:9px;max-width:140px;white-space:normal;word-break:break-word;">${cat}</td>`
         + `<td class="v" style="font-size:9px;white-space:nowrap;">`
         + `<span style="color:${stColor}">${stSym}</span> `
         + `<span style="color:${_ocOf(ol)};font-weight:600;">${escapeHtml(_olLbl(ol))}</span>`
         + ` <span style="color:#94a3b8;">(×${m.weight})</span></td></tr>`;
    }
    const qScColor = qScore > 0 ? '#16a34a' : qScore < 0 ? '#dc2626' : '#9ca3af';
    h += `<tr><td class="k" style="font-size:9px;color:#475569;">Score</td>`
       + `<td class="v" style="color:${qScColor};font-weight:700;font-size:9px;">${qScore > 0 ? '+' : ''}${qScore.toFixed(2)}</td></tr>`;
  }

  h += mixTailHtml + macroFooterHtml;
  h += '</table>';
  return h;
}

// Monthly scores popover — triggered by hovering the sparkline bars.
// Shows current month + future only (no past months).
function _buildScoresPopHtml(r) {
  const sym = r.tos_symbol || '—';
  const _sparksRaw = r.monthly_scores_json;
  const all = Array.isArray(_sparksRaw) ? _sparksRaw
    : (typeof _sparksRaw === 'string'
        ? (() => { try { return JSON.parse(_sparksRaw); } catch (_) { return null; } })()
        : null);
  if (!all || !all.length) return `<div class="sp-title">${escapeHtml(sym)} — Monthly Scores</div><div style="color:#94a3b8;font-size:10px;">No data.</div>`;

  const curIdx = all.findIndex(s => s.is_current);
  const rows = curIdx >= 0 ? all.slice(curIdx) : all;

  const _sigColor = v => v > 0 ? '#16a34a' : v < 0 ? '#dc2626' : '#9ca3af';
  let h = `<div class="sp-title">${escapeHtml(sym)} — Monthly Scores</div><table>`;
  h += `<tr><td class="sp-sec" colspan="2">Current &amp; Forward Months</td></tr>`;
  for (const s of rows) {
    const sc  = s.score != null ? Number(s.score) : null;
    const col = sc == null ? '#9ca3af' : _sigColor(sc);
    const gl  = sc == null ? '—' : sc > 0 ? '▲' : sc < 0 ? '▼' : '→';
    const scHtml = sc != null
      ? `<span style="color:${col};font-weight:700;">${sc >= 0 ? '+' : ''}${sc.toFixed(2)}</span>`
      : '<span style="color:#9ca3af;">—</span>';
    const isCur = !!s.is_current;
    const qcol  = s.quad ? _quadColor(s.quad) : '#9ca3af';
    const distSegs = [
      {q:'Quad 1',pct:s.q1||0},{q:'Quad 2',pct:s.q2||0},
      {q:'Quad 3',pct:s.q3||0},{q:'Quad 4',pct:s.q4||0},
    ].filter(x => x.pct > 0);
    const distBar = distSegs.length
      ? `<span style="display:inline-flex;width:50px;height:4px;border-radius:2px;overflow:hidden;vertical-align:middle;margin-left:4px;border:1px solid #e2e8f0;">`
        + distSegs.map(x => `<div style="width:${x.pct}%;background:${_quadColor(x.q)};height:100%;" title="${escapeHtml(x.q)} ${x.pct}%"></div>`).join('')
        + `</span>`
      : '';
    h += `<tr${isCur ? ' style="background:#f1f5f9;"' : ''}>`
       + `<td class="k" style="font-size:9px;${isCur ? 'font-weight:700;' : ''}padding:1px 4px;">${escapeHtml(s.label || '')}</td>`
       + `<td class="v" style="font-size:9px;padding:1px 4px;white-space:nowrap;">`
       + `<span style="color:${qcol};font-weight:600;font-size:8px;">${escapeHtml(s.quad || '')}</span>`
       + distBar
       + `&nbsp;<span style="color:${col};">${gl}</span>&nbsp;${scHtml}`
       + `</td></tr>`;
  }
  h += '</table>';
  return h;
}

// 2026-08-10 -- MACRO Regime Band (#macroBand) removed entirely per user
// request ("actionable screen -> remove REGIME panel altogether"); its
// Asset Class/Sector/Style filter chips were relocated into
// #moreFiltersPanel (still populated by renderAssetClassSummary() etc.,
// unchanged) rather than deleted -- see web/actionable.html's
// #moreFiltersPanel comment. _buildQuadBandPopHtml (the band's own rich
// quad-factor popover, keyed off state.quadFactors from the now-removed
// /api/quad/band-factors fetch) and _regimeVerdictHtml (the band's same-day
// risk-gauge verdict badge) were both dedicated solely to that band's own
// rendering, so they're removed too, not just left as dead code. The
// "Quads" side panel (#quadOutlookBody, loadQuadOutlook/
// _renderQuadOutlookPanel, plus their _shortMonthLbl/_shortQtrLbl/
// _quadShort/_effectiveQuad/_qdLbl/_qLbl helpers) was kept here for a
// while after that removal, then MOVED to web/app.js entirely (2026-09-01,
// user request: "Move the quads side panel from actionable to dashboard
// side panel") -- it's a Dashboard-only panel now, not a shared one; see
// app.js's own copy for the current implementation. _quadColor stays here
// (duplicated in app.js too) since the MACRO column popover below still
// needs it independently of the Quads panel.
function _msGlyph(score) {
  const s = score == null ? null : Number(score);
  if (s > 0) return '<span style="font-size:6px;color:#16a34a;line-height:1;vertical-align:middle;">▲</span>';
  if (s < 0) return '<span style="font-size:6px;color:#dc2626;line-height:1;vertical-align:middle;">▼</span>';
  return '';
}
// "2026-07" -> "Jul" -- short label for month-keyed values in the MACRO
// popup (Window table, Category Drivers header, Tracking checklist).
const _MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                      'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function _shortMonth(ym) {
  if (!ym) return ym;
  const parts = String(ym).split('-');
  if (parts.length !== 2) return ym;
  const idx = parseInt(parts[1], 10) - 1;
  return _MONTH_ABBR[idx] || ym;
}
function _quadColor(q) {
  if (!q) return '#9ca3af';
  if (/1/.test(q)) return 'var(--quad1)'; // Q1 = bullish/growth
  if (/2/.test(q)) return 'var(--quad2)'; // Q2 = neutral/up
  if (/3/.test(q)) return 'var(--quad3)'; // Q3 = slowing
  if (/4/.test(q)) return 'var(--quad4)'; // Q4 = risk-off
  return '#9ca3af';
}


// Format derived_at timestamp: show M/DD if yesterday, HH:MM AM/PM if today.
function fmtAsOf(ts) {
  if (!ts) return '';
  const dt = new Date(ts);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const tsDate = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate());
  const todayDate = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const yestDate = new Date(yesterday.getFullYear(), yesterday.getMonth(), yesterday.getDate());
  if (tsDate.getTime() === yestDate.getTime()) {
    return (yesterday.getMonth() + 1) + '/' + String(yesterday.getDate()).padStart(2, '0');
  } else if (tsDate.getTime() === todayDate.getTime()) {
    return dt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
  }
  return fmtMD(ts);
}

function fmtAsOfExport(exportDate, exportTime, loadedAt) {
  // Use export_date/time if available, otherwise fall back to loaded_at timestamp
  if (exportDate) {
    // Parse export_date as YYYY-MM-DD string
    const parts = String(exportDate).split('-');
    if (parts.length === 3) {
      const expYear = parseInt(parts[0]);
      const expMonth = parseInt(parts[1]);
      const expDay = parseInt(parts[2]);

      const today = new Date();
      const todayYear = today.getFullYear();
      const todayMonth = today.getMonth() + 1;
      const todayDay = today.getDate();

      const yesterday = new Date(today);
      yesterday.setDate(yesterday.getDate() - 1);
      const yestYear = yesterday.getFullYear();
      const yestMonth = yesterday.getMonth() + 1;
      const yestDay = yesterday.getDate();

      // Compare dates
      if (expYear === yestYear && expMonth === yestMonth && expDay === yestDay) {
        return yestMonth + '/' + String(yestDay).padStart(2, '0');
      } else if (expYear === todayYear && expMonth === todayMonth && expDay === todayDay) {
        // Format time: convert HHMM to HH:MM AM/PM
        if (exportTime) {
          const timeStr = String(exportTime).replace(':', '').trim();
          let hours = parseInt(timeStr.substring(0, timeStr.length - 2)) || 0;
          let minutes = parseInt(timeStr.substring(timeStr.length - 2)) || 0;
          const ampm = hours >= 12 ? 'PM' : 'AM';
          if (hours > 12) hours -= 12;
          if (hours === 0) hours = 12;
          return hours + ':' + String(minutes).padStart(2, '0') + ' ' + ampm;
        }
        return '';
      }
      return fmtMD(exportDate);
    }
  }
  // Fallback to loaded_at if export_date is missing
  if (loadedAt) {
    return fmtAsOf(loadedAt);
  }
  return '';
}
let _statusTimer = null;
function showStatus(msg, kind = 'info', timeout = 4000) {
  const el = $('statusBar');
  el.className = 'status-bar ' + kind;
  el.textContent = msg;
  // 2026-10-21: the hide below is inline, so it must be undone on the next message -- otherwise only the first status of a session ever showed
  // (e.g. "Copied N symbols" was invisible after that).
  el.style.display = '';
  if (_statusTimer) clearTimeout(_statusTimer);
  if (timeout) _statusTimer = setTimeout(() => { el.style.display = 'none'; }, timeout);
}

// ── Column visibility (TASK_105 U1/U4) ──────────────────────────────────────
// Single dynamic <style> tag drives visibility for every data-col cell —
// cheaper than looping every row/cell on toggle, and works for the H column
// too (folded in here as 'h', shown only when show_hidden is on — U4).
function applyColumnVisibility() {
  let styleEl = document.getElementById('colVisibilityStyle');
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = 'colVisibilityStyle';
    document.head.appendChild(styleEl);
  }
  const hidden = new Set(state.hiddenCols);
  if (!state.filters.show_hidden) hidden.add('h');
  const sel = Array.from(hidden).map(id => `.act-grid [data-col="${id}"]`).join(', ');
  styleEl.textContent = sel ? `${sel} { display: none; }` : '';
}

function _renderColMenu() {
  const pop = $('colMenuPop');
  if (!pop) return;
  let html = '<div class="sp-title">Columns</div>'
    + '<div style="display:flex;flex-direction:column;gap:1px;max-height:320px;overflow-y:auto;">';
  for (const c of TOGGLEABLE_COLS) {
    const checked = state.hiddenCols.has(c.id) ? '' : ' checked';
    html += `<label style="display:flex;align-items:center;gap:6px;font-size:11px;padding:2px 4px;cursor:pointer;white-space:nowrap;">`
          + `<input type="checkbox" data-col-toggle="${c.id}"${checked}> ${escapeHtml(c.label)}</label>`;
  }
  html += '</div>';
  pop.innerHTML = html;
}

// Shared positioning for click-toggled popovers (columns manager, legend) —
// same fixed-position-below-anchor logic as the hover popovers, but these
// stay open until dismissed (pointer-events: auto).
function _positionClickPop(pop, anchorEl) {
  pop.style.display = 'block';
  const rect = anchorEl.getBoundingClientRect();
  let top = rect.bottom + 4;
  if (top + pop.offsetHeight > window.innerHeight - 8) top = Math.max(8, rect.top - pop.offsetHeight - 4);
  let left = rect.left;
  if (left + pop.offsetWidth > window.innerWidth - 8) left = Math.max(8, window.innerWidth - pop.offsetWidth - 8);
  pop.style.top = top + 'px';
  pop.style.left = left + 'px';
}

function _closeClickPops() {
  const colPop = $('colMenuPop'); if (colPop) colPop.style.display = 'none';
  const legPop = $('legendPop');  if (legPop)  legPop.style.display  = 'none';
  const msPop  = $('multiSymPop'); if (msPop)  msPop.style.display  = 'none';
  const cfPop  = $('colFilterPop'); if (cfPop)  cfPop.style.display  = 'none';
}

function _initColMenu() {
  const btn = $('columnsBtn');
  const pop = $('colMenuPop');
  if (!btn || !pop) return;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const wasOpen = pop.style.display === 'block';
    _closeClickPops();
    if (!wasOpen) { _renderColMenu(); _positionClickPop(pop, btn); }
  });
  pop.addEventListener('click', (e) => e.stopPropagation());
  pop.addEventListener('change', (e) => {
    const chk = e.target.closest('[data-col-toggle]');
    if (!chk) return;
    const id = chk.dataset.colToggle;
    if (chk.checked) state.hiddenCols.delete(id); else state.hiddenCols.add(id);
    try { localStorage.setItem(COL_STORAGE_KEY, JSON.stringify(Array.from(state.hiddenCols))); } catch (_) {}
    applyColumnVisibility();
  });
}

// ── Per-column header filters (Excel-style) ──────────────────────────────────
// data-key's raw values across the FULL unfiltered dataset (state.allRows),
// same convention as the Universe screen's own Quad filter -- the checklist
// always shows every possible value, not just the currently-visible subset,
// so unchecking one never makes the others disappear out from under you.
function _uniqueColValues(key) {
  const set = new Set();
  for (const r of state.allRows) {
    const v = r[key];
    set.add((v == null || v === '') ? '(blank)' : String(v));
  }
  return Array.from(set).sort();
}

function _renderColFilterPop(key, type, label) {
  const pop = $('colFilterPop');
  if (!pop) return;
  pop.dataset.colKey = key;
  pop.dataset.colType = type;
  pop.dataset.colLabel = label;
  let html = `<div class="sp-title">Filter: ${escapeHtml(label)}</div>`;
  if (type === 'num') {
    const cf = state.colFilters[key];
    const minV = cf && cf.min != null ? cf.min : '';
    const maxV = cf && cf.max != null ? cf.max : '';
    html += '<div style="display:flex;flex-direction:column;gap:6px;padding:4px 2px;font-size:11px;">'
      + `<label style="display:flex;justify-content:space-between;gap:8px;">Min <input type="number" id="colFilterMin" value="${minV}" style="width:80px;"></label>`
      + `<label style="display:flex;justify-content:space-between;gap:8px;">Max <input type="number" id="colFilterMax" value="${maxV}" style="width:80px;"></label>`
      + '<div style="display:flex;gap:6px;margin-top:2px;">'
      + '<button class="btn btn-sm" id="colFilterApply">Apply</button>'
      + '<button class="btn btn-sm" id="colFilterClear">Clear</button>'
      + '</div></div>';
  } else {
    const values = _uniqueColValues(key);
    const cf = state.colFilters[key];
    const selected = cf ? cf.selected : new Set(values);
    html += '<div style="display:flex;gap:8px;padding:2px 2px 6px;font-size:10px;">'
      + '<a href="#" id="colFilterAll">All</a><a href="#" id="colFilterNone">None</a>'
      + '</div>'
      + '<div style="display:flex;flex-direction:column;gap:1px;max-height:260px;overflow-y:auto;">';
    for (const v of values) {
      const checked = selected.has(v) ? ' checked' : '';
      html += '<label style="display:flex;align-items:center;gap:6px;font-size:11px;padding:2px 4px;cursor:pointer;white-space:nowrap;">'
            + `<input type="checkbox" data-col-value="${escapeHtml(v)}"${checked}> ${escapeHtml(v)}</label>`;
    }
    html += '</div>';
  }
  pop.innerHTML = html;
}

// User: "actionable screen -> is it possible to make headers as selectable
// checkboxes so should be able to filter on them?" -- click the funnel icon
// updateSortIndicators() injects next to each sortable header (both are
// keyed off the same th.dataset.key/data-type already used for sorting, no
// separate column registry needed).
function _initColumnFilters() {
  const thead = document.querySelector('#actGrid thead');
  const pop = $('colFilterPop');
  if (!thead || !pop) return;

  // CAPTURE phase (the `true` below), not bubble: initSorting() attaches its
  // own click listener directly on each th, which fires during bubble BEFORE
  // this delegated thead listener would. That sort click re-renders the grid
  // (updateSortIndicators() rebuilds every th's innerHTML), replacing this
  // exact icon element out from under us -- so by the time this ran, `icon`
  // was already a detached node and _positionClickPop's getBoundingClientRect()
  // read back an all-zero rect, landing the popover in the same top-left spot
  // every time regardless of which column was clicked. Capture phase runs
  // top-down (thead before th), so stopping propagation here reaches the sort
  // listener before it fires. User: "It it intentional that popup displayed
  // at the same place instaead of next to selected column."
  thead.addEventListener('click', (e) => {
    const icon = e.target.closest('[data-filter-key]');
    if (!icon) return;
    e.stopPropagation();
    e.preventDefault();
    const key = icon.dataset.filterKey;
    const wasOpenForThisKey = pop.style.display === 'block' && pop.dataset.colKey === key;
    _closeClickPops();
    if (!wasOpenForThisKey) {
      _renderColFilterPop(key, icon.dataset.filterType, icon.dataset.filterLabel);
      _positionClickPop(pop, icon);
    }
  }, true);

  pop.addEventListener('click', (e) => {
    e.stopPropagation();
    const key = pop.dataset.colKey;
    if (!key) return;
    if (e.target.id === 'colFilterAll' || e.target.id === 'colFilterNone') {
      e.preventDefault();
      if (e.target.id === 'colFilterAll') delete state.colFilters[key];
      else state.colFilters[key] = { type: 'values', selected: new Set() };
      _renderColFilterPop(key, pop.dataset.colType, pop.dataset.colLabel);
      applyClientFilter();
      return;
    }
    if (e.target.id === 'colFilterApply' || e.target.id === 'colFilterClear') {
      if (e.target.id === 'colFilterClear') {
        delete state.colFilters[key];
      } else {
        const minEl = $('colFilterMin'), maxEl = $('colFilterMax');
        const min = minEl && minEl.value !== '' ? Number(minEl.value) : null;
        const max = maxEl && maxEl.value !== '' ? Number(maxEl.value) : null;
        if (min == null && max == null) delete state.colFilters[key];
        else state.colFilters[key] = { type: 'range', min, max };
      }
      pop.style.display = 'none';
      applyClientFilter();
      return;
    }
  });

  pop.addEventListener('change', (e) => {
    const key = pop.dataset.colKey;
    if (!key) return;
    const cb = e.target.closest('[data-col-value]');
    if (!cb) return;
    const values = _uniqueColValues(key);
    let cf = state.colFilters[key];
    if (!cf || cf.type !== 'values') cf = { type: 'values', selected: new Set(values) };
    const v = cb.dataset.colValue;
    if (cb.checked) cf.selected.add(v); else cf.selected.delete(v);
    if (cf.selected.size === values.length) delete state.colFilters[key];
    else state.colFilters[key] = cf;
    applyClientFilter();
  });
}

// ── Multi-symbol filter popover ──────────────────────────────────────────────
// Comma-separated symbol list -> exact-match filter (state.filters.symbols_multi),
// combined with every other active filter via AND (matchesBaseFilters).
function _renderMultiSymPop() {
  const pop = $('multiSymPop');
  if (!pop) return;
  const cur = (state.filters.symbols_multi || []).join(', ');
  pop.innerHTML = `
    <div class="sp-title">Filter by symbols</div>
    <div style="font-size:10px;color:#94a3b8;margin-bottom:4px;">Comma-separated, e.g. AAPL, MSFT, NVDA</div>
    <textarea id="multiSymInput" rows="4" style="width:260px;font-size:11px;padding:4px;border:1px solid var(--border);border-radius:4px;resize:vertical;">${escapeHtml(cur)}</textarea>
    <div style="display:flex;gap:6px;margin-top:6px;justify-content:flex-end;">
      <button type="button" id="multiSymClearBtn" class="btn" style="font-size:11px;">Clear</button>
      <button type="button" id="multiSymApplyBtn" class="btn" style="font-size:11px;">Apply</button>
    </div>`;
}

function _initMultiSymPop() {
  const btn = $('multiSymBtn');
  const pop = $('multiSymPop');
  if (!btn || !pop) return;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const wasOpen = pop.style.display === 'block';
    _closeClickPops();
    if (!wasOpen) { _renderMultiSymPop(); _positionClickPop(pop, btn); $('multiSymInput').focus(); }
  });
  pop.addEventListener('click', (e) => {
    e.stopPropagation();
    if (e.target.id === 'multiSymApplyBtn') {
      const raw = ($('multiSymInput').value || '');
      const list = raw.split(/[,\s]+/).map(s => s.trim().toUpperCase()).filter(Boolean);
      state.filters.symbols_multi = list;
      pop.style.display = 'none';
      btn.classList.toggle('active', list.length > 0);
      if (list.length) { _resetToggleFiltersForLookup(); loadActionable(); }
      else applyClientFilter();
    } else if (e.target.id === 'multiSymClearBtn') {
      state.filters.symbols_multi = [];
      pop.style.display = 'none';
      btn.classList.remove('active');
      applyClientFilter();
    }
  });
}

// ── Legend popover (TASK_105 U5) ─────────────────────────────────────────────
function _legendHtml() {
  const row = (a, b) => `<div style="display:flex;gap:14px;margin-bottom:2px;">
      <span style="min-width:70px;font-weight:700;color:#0f172a;">${a}</span>
      <span style="color:#475569;">${b}</span>
    </div>`;
  return `
    <div class="sp-title">Screen Legend</div>
    <div style="font-size:11px;line-height:1.5;max-width:380px;">
      <div style="font-size:9px;text-transform:uppercase;letter-spacing:0.5px;color:#94a3b8;margin:4px 0 3px;">Action codes</div>
      ${row('SA', 'Sell All')}
      ${row('STM', 'Sell Trim (partial)')}
      ${row('SS', 'Sell Some')}
      ${row('BMN', 'Buy to Min — establish a starter position')}
      ${row('BS', 'Buy Some')}
      ${row('BM', 'Buy More')}
      ${row('HOLD', 'No change recommended')}
      <div style="font-size:9px;text-transform:uppercase;letter-spacing:0.5px;color:#94a3b8;margin:8px 0 3px;">Chips</div>
      <div style="color:#475569;">REMOVE / REDUCE / INCREASE / ADD / HOLD / NONE group rows by
        consolidated_action; click a chip to filter, click ALL to clear.</div>
      <div style="font-size:9px;text-transform:uppercase;letter-spacing:0.5px;color:#94a3b8;margin:8px 0 3px;">OVER MAX pill</div>
      <div style="color:#475569;">Held position exceeds an account's own Max (per-account sizes: category % x
        account value x multiplier, rounded to $1k) — orange pill next to ACTION, e.g. "IRA over max ($30.9k / $17k)";
        tooltip lists every trading account's min / max / unit / held. Informational only;
        it never overrides the ACTION badge itself, same as Sources/Technical/Macro inputs.</div>
      <div style="font-size:9px;text-transform:uppercase;letter-spacing:0.5px;color:#94a3b8;margin:8px 0 3px;">NEAR MAX pill</div>
      <div style="color:#475569;">Blue, informational-only pill on a held BUY row:
        NEAR MAX = 75%+ of the way from floor to ceiling. It does not change the
        ACTION badge, AMT$, or confidence — a position already AT or OVER its Max is a hard limit instead,
        capped straight to HOLD (unaffected by this pill).</div>
      <div style="font-size:9px;text-transform:uppercase;letter-spacing:0.5px;color:#94a3b8;margin:8px 0 3px;">Confidence flag</div>
      ${row('Low', 'LOW CONF — the only sell evidence is a sell from a source with no measured edge (SSS / RR / ETF). The Action is unchanged; it is only a caution flag.')}
      ${row('UNPROVEN SELL', 'TASK_141: when ref_settings.unproven_sell_mode=\'suppress\' (default \'annotate\', usually OFF), a LOW CONF-only sell can no longer win the row — suppressed_reason shows "UNPROVEN SELL" and the drilldown still shows the suppressed action')}
      <div style="font-size:9px;text-transform:uppercase;letter-spacing:0.5px;color:#94a3b8;margin:8px 0 3px;">STOP pill / chip</div>
      <div style="color:#475569;">A held position that just crossed below its Trade line ("TD STM") or its Trend
        line ("TN SA") — prior 3 days above the line, today below it — red left edge on the row.
        An effective ADD/INCREASE on a breached row is downgraded to HOLD (suppressed_reason = "STOP BREACHED") —
        breach never auto-forces a sell. Click the STOP chip to filter to these rows.</div>
      <div style="font-size:9px;text-transform:uppercase;letter-spacing:0.5px;color:#94a3b8;margin:8px 0 3px;">Order of the table</div>
      <div style="color:#475569;"><ul style="margin:0;padding-left:16px;">
        <li><strong>Sells and buys</strong>, account by account. A hold with "⚠ Today" is listed here too.</li>
        <li><strong>New adds</strong>: buys no account holds (feasible, Technical ripe, MACRO not selling; no futures, index, FX or Fixed Income). Buy More, Buy Some, Buy To Min. Other stocks nobody holds follow, marked "not a new add"; Hidden and Actionable narrow only those.</li>
        <li><strong>Holds</strong>, account by account (closed): includes cash-like bond funds and holdings with no call.</li>
        <li><strong>Sell / Buy / New / Hold</strong> boxes (all ticked) hide a part when unticked. The Acct box limits the account parts to one account.</li>
      </ul></div>
      <div style="font-size:9px;text-transform:uppercase;letter-spacing:0.5px;color:#94a3b8;margin:8px 0 3px;">Conviction filter</div>
      ${row('Any', 'No filter')}
      ${row('Multi', '2+ sources agree on this row')}
      <div style="font-size:9px;text-transform:uppercase;letter-spacing:0.5px;color:#94a3b8;margin:8px 0 3px;">Other markers</div>
      <div style="margin:0 0 4px;"><a href="/static/icon_help.html" target="_blank" rel="noopener" style="color:#2563eb;font-weight:600;">Row icons: what each one means &#8599;</a></div>
      ${row('IDY', 'Quote is intraday — fresher than the EOD anchor, within market hours')}
      ${row('RVOL', 'Relative volume dot vs 10d avg — hollow=below, gray=~avg, amber/green=above; caret=vs yesterday')}
      ${row('IV', 'IVP (blue) · HV (slate) · IV (dark) glyph; background shade = IV/HV discount')}
      ${row('MACRO', '▲▼ dots = Cur month / Nxt month / Cur quarter direction; sparkline = forward monthly scores')}
      ${row('▼3 / ▲3', 'Symbol: 2 of 3 of MACRO/Sources/Technical agree sell / buy with none opposing. Display-only — no longer drives the default sort.')}
      <div style="font-size:9px;text-transform:uppercase;letter-spacing:0.5px;color:#94a3b8;margin:8px 0 3px;">Default sort</div>
      <div style="color:#475569;">Sells, then buys, then holds. This sort applies inside each part of the table.
        SELL ALL on a held stock is first, then other held sells, largest $ first.
        Buys: Buy More, then Buy Some, then Buy To Min.
        Holds follow by Final Call strength and $ size.
        An unowned buy whose Technical is not ready ranks below the holds (the WL button shows just these).
        Rows that cannot be traded, or are suppressed, are last.
        Click a column header to sort by that column instead; Refresh/date-change restores this default.</div>
    </div>`;
}

function _initLegendPopover() {
  const btn = $('legendBtn');
  const pop = $('legendPop');
  if (!btn || !pop) return;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const wasOpen = pop.style.display === 'block';
    _closeClickPops();
    if (!wasOpen) { pop.innerHTML = _legendHtml(); _positionClickPop(pop, btn); }
  });
  pop.addEventListener('click', (e) => e.stopPropagation());
}

// ---- date picker ----
async function loadDates() {
  const dates = await fetchJson('/api/actionable/dates');
  if (dates.length === 0) {
    showStatus('No actionable data computed yet. Run Admin > Rebuild to generate actionable recommendations.', 'warning', 0);
    return;
  }
  const sel = $('datePicker');
  sel.innerHTML = '';
  for (const d of dates) {
    const o = document.createElement('option');
    o.value = d; o.textContent = d;
    sel.appendChild(o);
  }
  state.date = dates[0] || null;
  state.anchorDate = state.date;
  if (state.date) sel.value = state.date;
  await loadActionable();
  checkEodFeed();
}

// ---- source metadata (base_weight_method per source, for Metric sort) ----
// 2026-08-21: 7 fetches batched into one Promise.all instead of 7 sequential
// awaits -- this ran as a waterfall before, and 3 of the 7 (factor-scorecard,
// source-scorecard, rules/scorecard) each take 1.5-3.2s on their own because
// they hit unmaterialized SQL views that recompute a full aggregation from
// scratch every call (v_factor_scorecard, v_source_edge_scorecard,
// v_rule_scorecard). Sequentially that summed to ~5-10s, awaited before
// loadActionable() even starts fetching the grid's own data. None of the 7
// depend on another's result, so running them concurrently is safe --
// total wait drops to ~max(slowest one) instead of the sum. Each call keeps
// its own try/catch + fallback default exactly as before, just wrapped in
// an immediately-invoked async fn so a rejection can't short-circuit the
// others.
async function loadSources() {
  await Promise.all([
    (async () => {
      try {
        const rows = await fetchJson('/api/actionable/sources');
        state.sourceMethods = {};
        for (const r of rows) state.sourceMethods[r.source_code] = r.base_weight_method;
      } catch (_) { state.sourceMethods = {}; }
    })(),
    // 2026-12-20, user: "My" = the stocks you pin (the Builder's pin list, user_my_stock), NOT the old ~1049-stock tracking
    // list (ref_my_stocks, a frozen snapshot of the first workbook load). Adding / removing here pins / unpins in the Builder.
    (async () => {
      try {
        const resp = await fetchJson('/api/builder/my-stocks' + (state.date ? '?date=' + encodeURIComponent(state.date) : ''));
        state.mySymbols = new Set((resp.stocks || []).map(r => (r.sym || '').toUpperCase()));
      } catch (_) { state.mySymbols = new Set(); }
    })(),
    // Rule track-record (v_rule_scorecard) keyed by composite code, for the
    // edge badges on fired-rule pills. Diagnostic only while history is shallow.
    // TASK_142: also reads the X-Analytics-As-Of/X-Analytics-Stale response
    // headers (drv_rule_outcome's freshness contract) — used to grey the
    // pills + raise the "EDGE DATA <date>" header chip when the table behind
    // them hasn't refreshed. Raw fetch (not fetchJson) so headers are visible.
    (async () => {
      try {
        const resp = await fetch('/api/rules/scorecard?min_fires=0&limit=2000');
        const sc = await resp.json();
        state.scorecard = {};
        for (const r of sc) state.scorecard[r.rule_id] = r;
        state.edgeDataAsOf = resp.headers.get('X-Analytics-As-Of') || null;
        state.edgeDataStale = resp.headers.get('X-Analytics-Stale') === 'true';
      } catch (_) {
        state.scorecard = {};
        state.edgeDataAsOf = null;
        state.edgeDataStale = false;
      }
      updateEdgeDataChip();
    })(),
    // Buysell code→seq map from ref_param_lookup for the default priority sort.
    // SA has seq=21 (highest); sorting by seq DESC puts SA at the top.
    (async () => {
      try {
        state.buysellSeq = await fetchJson('/api/ref/buysell');
      } catch (_) { state.buysellSeq = {}; }
    })(),
    // TASK_106/F5: tunable conviction-proven-edge threshold (ref_settings),
    // instead of hardcoding 0.5 in _hasPositiveEdge.
    (async () => {
      try {
        const settings = await fetchJson('/api/actionable/settings');
        state.convictionProvenEdgeMin = Number(settings.conviction_proven_edge_min);
        if (!isFinite(state.convictionProvenEdgeMin)) state.convictionProvenEdgeMin = 0.5;
        state.rsiOverbought = Number(settings.rsi_overbought);
        if (!isFinite(state.rsiOverbought)) state.rsiOverbought = 70;
        state.rsiOversold = Number(settings.rsi_oversold);
        if (!isFinite(state.rsiOversold)) state.rsiOversold = 30;
        state.rangeTrrZone = Number(settings.range_trr_zone_pct);
        if (!isFinite(state.rangeTrrZone) || state.rangeTrrZone <= 0) state.rangeTrrZone = 0.20;
        state.rangeLrrZone = Number(settings.range_lrr_zone_pct);
        state.prematureDropUpPct = Number(settings.premature_drop_up_pct);
        if (!isFinite(state.prematureDropUpPct)) state.prematureDropUpPct = 4;
        if (!isFinite(state.rangeLrrZone) || state.rangeLrrZone <= 0) state.rangeLrrZone = 0.25;
        state.vlmRvolAvoidThreshold = Number(settings.vlm_rvol_avoid_threshold);
        if (!isFinite(state.vlmRvolAvoidThreshold)) state.vlmRvolAvoidThreshold = 1.5;
        // TASK_140/141: read-only mode flags, both default OFF. Only
        // consumed by finalCall()'s pre-migration fallback path (server
        // always populates final_code/fc_confidence now, so this branch
        // is effectively dead for current data) and the drilldown's
        // measured-edge display — kept in sync anyway per the two-stack
        // drift risk (docs/audit/bull_calc_analysis.md D6).
        state.sourceOrderMode = settings.source_order_mode || 'static';
        state.unprovenSellMode = settings.unproven_sell_mode || 'annotate';
      } catch (_) {
        state.convictionProvenEdgeMin = 0.5;
        state.rsiOverbought = 70;
        state.rsiOversold = 30;
        state.rangeTrrZone = 0.20;
        state.vlmRvolAvoidThreshold = 1.5;
        state.sourceOrderMode = 'static';
        state.unprovenSellMode = 'annotate';
      }
    })(),
    // 2026-09-22: Risk Dial curve_inverting/3m10y_inverted gauges -- whether
    // either is currently firing, for the Financials-only BUY warning in
    // _signalReasons (ref_gauge_transmission links both gauges to sector
    // Financials, db/seeds_cockpit.sql). Market-wide, not date-picker-scoped,
    // so fetched once here like the settings above rather than on every
    // loadActionable(). User: "I think financials are most affected [by
    // curve inversion/flattening]."
    (async () => {
      try {
        const rd = await fetchJson('/api/cockpit/risk-dial');
        const fired = new Set((rd.fired || []).map(g => g.key));
        state.curveInvertedWarn = fired.has('curve_inverting') || fired.has('3m10y_inverted');
      } catch (_) { state.curveInvertedWarn = false; }
    })(),
    // Per-source buy-family hit rate (v_source_edge_scorecard, same table
    // etl/derive_source_edge.py recomputes ref_settings.trade_mode_weak_buy_sources
    // from nightly) — the Trade Mode Symbol-cell badge shows this number
    // directly instead of a binary WEAK SRC flag.
    (async () => {
      try {
        state.sourceScorecard = await fetchJson('/api/actionable/source-scorecard');
      } catch (_) { state.sourceScorecard = {}; }
    })(),
    // TASK_154: per-step win % track record (drv_signal_winrate) shown in the Action popup's Technical chain.
    (async () => {
      try { state.signalWinrate = await fetchJson('/api/actionable/signal-winrate'); }
      catch (_) { state.signalWinrate = null; }
    })(),
    // TASK_69: agreement scorecard — keyed by agreement_class -> avg_fwd_20d.
    (async () => {
      try {
        const asc = await fetchJson('/api/rules/agreement-scorecard');
        state.agreementScorecard = {};
        for (const r of (asc || [])) {
          if (r.agreement_class != null) {
            state.agreementScorecard[r.agreement_class] = r.avg_fwd_20d;
          }
        }
      } catch (_) { state.agreementScorecard = {}; }
    })(),
    // 2026-08-01: factor scorecard (v_factor_scorecard) — keyed by "factor|bucket"
    // for the small track-record tags on the RSI/IV grid cells.
    (async () => {
      try {
        const fsc = await fetchJson('/api/rules/factor-scorecard?min_n=30');
        state.factorScorecard = {};
        for (const r of (fsc || [])) {
          state.factorScorecard[r.factor + '|' + r.bucket] = r;
        }
      } catch (_) { state.factorScorecard = {}; }
    })(),
  ]);
}

// Small track-record tag for a grid cell, reading state.factorScorecard
// (populated from /api/rules/factor-scorecard). Colored/valued by DELTA vs
// the 'Baseline'/'All stocks' row, not raw sign — this data covers a rising
// market where the baseline itself is positive, so most buckets are
// nominally positive even when they clearly underperform the average stock
// (e.g. "RSI Neutral" +1.24% vs baseline +1.27% — worse, but raw-positive).
// Coloring on raw sign made almost every tag show green regardless of
// whether the bucket was actually good or bad; fixed 2026-08-01.
// standalone=true renders a <span> for its own line (no vertical-align:super
// shift); default renders a <sup> for inline placement next to a value.
// Returns '' if no data for that bucket yet (min_n=30 not met) or the
// baseline itself isn't loaded — deliberately quiet rather than misleading.
// Raw numeric delta (bucket's avg_fwd_20d minus the 'Baseline'/'All stocks'
// row) — the same lookup _factorEdgeTag renders as a badge, extracted so the
// buy-tradability score (2026-08-15, see _buyTradabilityScore below) can use
// the actual measured number instead of a hand-picked weight. Returns null
// if there's no data for that bucket yet or the baseline isn't loaded.
function _factorEdgeDelta(factor, bucket) {
  if (!bucket) return null;
  const r = (state.factorScorecard || {})[factor + '|' + bucket];
  const base = (state.factorScorecard || {})['Baseline|All stocks'];
  if (!r || r.avg_fwd_20d == null || !base || base.avg_fwd_20d == null) return null;
  return Number(r.avg_fwd_20d) - Number(base.avg_fwd_20d);
}


function _factorEdgeTag(factor, bucket, standalone) {
  const r = (state.factorScorecard || {})[factor + '|' + bucket];
  const base = (state.factorScorecard || {})['Baseline|All stocks'];
  const delta = _factorEdgeDelta(factor, bucket);
  if (delta == null) return '';
  const e = Number(r.avg_fwd_20d);
  const baseAvg = Number(base.avg_fwd_20d);
  // Suppress near-zero deltas (rounds to "0.0%") instead of showing a tag
  // that carries no signal — e.g. RSI's "Neutral" bucket is ~95% of rows on
  // a given day and sits within 0.03pp of baseline, so showing it on almost
  // every row was just noise (2026-08-01).
  if (Math.abs(delta) < 0.05) return '';
  const color = delta > 0 ? '#15803d' : delta < 0 ? '#b91c1c' : '#64748b';
  const sign = delta >= 0 ? '+' : '';
  const conf = r.confidence || 'unproven';
  const tag = standalone ? 'span' : 'sup';
  const leadSpace = standalone ? '' : ' ';
  // No confidence checkmark here — RSI/IV buckets cover ~1000 stocks/day, so
  // they clear the "proven" sample-size bar almost universally and the mark
  // stopped being a useful distinction (2026-08-01). Still shown as a real
  // column on the Performance screen's Factor scorecard, where bucket sizes
  // vary enough (e.g. Sector, Winning source) for it to mean something.
  return `${leadSpace}<${tag} style="font-size:8px;font-weight:700;color:${color};cursor:help;" `
       + `title="${escapeHtml(bucket)}: historically ${e >= 0 ? '+' : ''}${e.toFixed(1)}% avg 20d fwd return `
       + `vs baseline ${baseAvg >= 0 ? '+' : ''}${baseAvg.toFixed(1)}% (n=${r.n}, ${conf}) `
       + `— /performance Factor scorecard">${sign}${delta.toFixed(1)}%</${tag}>`;
}



// 2026-10-29: IV / HV spike state (drv_vol_spike, from the user's TOS A_IV_Spikes / A_HV_Spike studies). Informational chip in
// the IV cell + sortable/filterable state; never changes the Final Call. Stress = IV spike while the price is falling.
function _volSpikeState(r) {
  if (r.vs_stress) return 'IV stress';
  if (r.vs_iv_spiked) return 'IV spiked';
  if (r.vs_hv_spiked) return 'HV spiked';
  if (r.vs_iv_norm_ago != null && Number(r.vs_iv_norm_ago) <= 5) return 'IV normalized';
  return 'None';
}
const _VS_RANK = { 'IV stress': 4, 'IV spiked': 3, 'HV spiked': 2, 'IV normalized': 1, 'None': 0 };
const _VS_BUCKET = { 'IV stress': 'IV spike + price falling (stress)', 'IV spiked': 'IV spiked (active)',
                     'IV normalized': 'IV just normalized (<=5d)', 'None': 'No IV spike' };
function _volSpikeChipHtml(r) {
  const st = r._vs_state || _volSpikeState(r);
  if (st === 'None') return '';
  const n = r.vs_iv_spike_ago, nn = r.vs_iv_norm_ago;
  const look = {
    'IV stress':     ['#fee2e2', '#b91c1c', 'IV STRESS'],
    'IV spiked':     ['#fef3c7', '#92400e', 'IV SPIKE' + (n != null ? ' ' + n + 'd' : '')],
    'HV spiked':     ['#f3e8ff', '#6b21a8', 'HV SPIKE' + (r.vs_hv_spike_ago != null ? ' ' + r.vs_hv_spike_ago + 'd' : '')],
    'IV normalized': ['#cffafe', '#155e75', 'IV NORM' + (nn != null ? ' ' + nn + 'd' : '')],
  }[st];
  const fx = (k, f) => { const v = (state.factorScorecard || {})[f + '|' + k]; return v && v.avg_fwd_20d != null ? v : null; };
  const me = fx(_VS_BUCKET[st], 'IV spike state'), base = fx('No IV spike', 'IV spike state');
  const pct = v => (Number(v) >= 0 ? '+' : '') + Number(v).toFixed(1) + '%';
  const nl = String.fromCharCode(10);
  const lines = [];
  if (r.vs_iv_ratio != null) lines.push(`IV ratio ${Number(r.vs_iv_ratio).toFixed(2)} (today's IV vs its 63-day average)`);
  if (r.vs_iv_spiked) lines.push(`IV spiked ${n != null ? n + ' trading days ago' : 'recently'}, still above normal`);
  else if (nn != null && Number(nn) <= 5) lines.push(`IV normalized ${nn} trading days ago (fear fading)`);
  if (r.vs_hv_ratio != null) lines.push(`HV ratio ${Number(r.vs_hv_ratio).toFixed(2)}${r.vs_hv_spiked ? ' (HV spiked: the stock is really moving)' : ''}`);
  if (r.vs_px_chg_5d != null) lines.push(`Price ${pct(r.vs_px_chg_5d)} over the last 5 trading days`);
  if (st === 'IV stress') lines.push('Stress = IV spiked while the price fell 3% or more in 5 days');
  if (me && base) lines.push(`History (this app, since late May): after "${_VS_BUCKET[st]}" the next 20 days averaged ${pct(me.avg_fwd_20d)} vs ${pct(base.avg_fwd_20d)} with no IV spike (n=${me.n})`);
  lines.push('Information only: does not change the Final Call');
  const tip = escapeHtml('IV / HV spike (your TOS studies)' + nl + lines.map(l => '• ' + l).join(nl));
  return `<div style="line-height:1.3;margin-top:1px;"><span style="font-size:8px;font-weight:700;padding:0 3px;border-radius:3px;background:${look[0]};color:${look[1]};white-space:nowrap;cursor:help;" title="${tip}">${look[2]}</span></div>`;
}

// 2026-12-28, user: IV against HV in words, in place of the bar chart and the history %. Same five labels, cut-offs (10% / 30%)
// and colours (cheap green, rich red) as the rest of the app. An HV of 10% or less is rounding noise: no label.
function _ivHvStatusHtml(r) {
  const p = typeof _ivPremium === 'function' ? _ivPremium(r) : null;
  if (p == null || (r.hv != null && Number(r.hv) * 100 <= 10)) return '';
  const n = Math.round(Math.abs(p));
  const [text, colour] = p <= -30 ? ['very cheap ' + n + '%', '#15803d'] : p <= -10 ? ['cheap ' + n + '%', '#16a34a']
    : p >= 30 ? ['very rich ' + n + '%', '#b91c1c'] : p >= 10 ? ['rich ' + n + '%', '#dc2626'] : ['fair', '#64748b'];
  const tip = 'IV is ' + n + '% ' + (p < 0 ? 'below' : 'above') + ' HV (expected swings against actual swings)';
  return `<div style="font-size:8px;line-height:1.3;white-space:nowrap;font-weight:700;color:${colour};" title="${escapeHtml(tip)}">IV ${text}</div>`;
}

// TASK_142: amber "EDGE DATA <date>" header chip, shown only when
// drv_rule_outcome (the table behind the Rules-edge pills) is stale per its
// ref_freshness_contract row. Never hides the pills themselves — just marks
// them old (see ruleEdgeBadge below).
function updateEdgeDataChip() {
  const chip = document.getElementById('edgeDataChip');
  if (!chip) return;
  if (state.edgeDataStale && state.edgeDataAsOf) {
    chip.style.display = '';
    chip.textContent = `EDGE DATA ${state.edgeDataAsOf}`;
    chip.title = `Rule-edge data (drv_rule_outcome) last refreshed ${state.edgeDataAsOf} — stale`;
  } else {
    chip.style.display = 'none';
  }
}

// Build the inline edge badge HTML for a fired composite code (or '' if unknown).
// Color = direction (buy=green, sell=red, neutral=grey); fill = edge strength.
// Confidence buckets: 'proven' = solid badge; 'promising' = normal; 'unproven' = muted grey.
// TASK_142: when the backing table (drv_rule_outcome) is stale, the pill
// renders greyed with an as-of tooltip regardless of confidence/direction —
// the data-freshness fact overrides the normal styling, it doesn't replace it.
function ruleEdgeBadge(code) {
  const sc = (state.scorecard || {})[code];
  if (!sc || sc.edge_20d == null) return '';
  const staleAttr = state.edgeDataStale
    ? ` style="opacity:0.45;filter:grayscale(1);" title="edge data as of ${state.edgeDataAsOf || '?'} — stale"`
    : '';
  const e = Number(sc.edge_20d);
  const conf = sc.confidence || 'unproven';
  const n = sc.n_fires != null ? sc.n_fires : (sc.fires != null ? sc.fires : '?');
  const ciLow  = sc.edge_20d_ci_low  != null ? Number(sc.edge_20d_ci_low).toFixed(1)  : null;
  const ciHigh = sc.edge_20d_ci_high != null ? Number(sc.edge_20d_ci_high).toFixed(1) : null;
  const ciStr  = ciLow != null ? ` CI [${ciLow}%,${ciHigh}%]` : '';
  if (conf === 'unproven') {
    // Muted grey badge — no color signal until sample is adequate
    if (staleAttr) {
      return ` <span class="rule-edge-badge rule-neutral rule-weak"${staleAttr}>n=${n}</span>`;
    }
    return ` <span class="rule-edge-badge rule-neutral rule-weak" style="opacity:0.55;" `
         + `title="Unproven (n=${n}, too few fires or CI straddles 0${ciStr}) — diagnostic only">`
         + `n=${n}</span>`;
  }
  const side = _ruleSide(code);
  const sideCls = side === 'buy' ? 'rule-buy' : side === 'sell' ? 'rule-sell' : 'rule-neutral';
  const emphCls = conf === 'proven' ? 'rule-strong' : (e > 0 ? 'rule-strong' : 'rule-weak');
  const wr = (sc.win_rate != null) ? ` · ${(Number(sc.win_rate) * 100).toFixed(0)}%` : '';
  const sign = e >= 0 ? '+' : '';
  const provenMark = conf === 'proven' ? ' ✓' : '';
  if (staleAttr) {
    return ` <span class="rule-edge-badge ${sideCls} ${emphCls}"${staleAttr}>`
         + `${sign}${e.toFixed(1)}%${wr}${provenMark}</span>`;
  }
  return ` <span class="rule-edge-badge ${sideCls} ${emphCls}" `
       + `title="${conf}: 20d edge (n=${n}${ciStr}) — diagnostic, shallow history">`
       + `${sign}${e.toFixed(1)}%${wr}${provenMark}</span>`;
}

// Grid cell: fired rules ordered winning-first (highest score), each with its
// historical edge. Hue = Final Call action side (all pills match row's action);
// fill = edge emphasis (bold border=positive edge, light border=non-positive).
// Unproven rules (n<30 or CI straddles 0) render muted regardless of edge sign.
// maxCount (U1b): caps the grid cell to N pills + a "+n" suffix so the Rules
// column doesn't force the whole grid wide. The drilldown modal and symbol
// tile popover call this with no limit (full list); the grid cell click
// still opens /rule-flow for the complete trace.
function firesCellHtml(r, maxCount) {
  let fires = r.rules_engine_fires;
  if (typeof fires === 'string') { try { fires = JSON.parse(fires); } catch (_) { fires = []; } }
  if (!Array.isArray(fires) || !fires.length) return '<span style="color:#cbd5e1">—</span>';
  const sc = state.scorecard || {};
  const items = fires.map(f => {
    const id = String(f.rule_id || f.id || f);
    const s   = sc[id] || {};
    const e   = s.edge_20d  != null ? Number(s.edge_20d)  : null;
    const conf = s.confidence || 'unproven';
    const n    = s.n_fires   != null ? s.n_fires : (s.fires != null ? s.fires : null);
    const score = (f.score != null) ? Number(f.score) : 0;
    return { id, e, conf, n, score };
  });
  // winning first: highest fired score, then strongest edge
  items.sort((a, b) => (b.score - a.score) || ((b.e ?? -99) - (a.e ?? -99)));
  const extra = (maxCount && items.length > maxCount) ? items.length - maxCount : 0;
  const shown = extra ? items.slice(0, maxCount) : items;
  const _RULE_CLR = {
    'act-sell-strong': '#991b1b', 'act-sell': '#ef4444', 'act-sell-weak': '#f97316',
    'act-buy-strong':  '#14532d', 'act-buy':  '#22c55e', 'act-buy-weak':  '#86efac',
  };
  // D5: _RULE_EXTRA (BR/B overrides) removed — BR and B now in actions.js _MAP.
  const _ruleColor = (id) => {
    for (const part of String(id).toUpperCase().split('-')) {
      const d = actionDisplay(part);
      const cls = (d.colorCls && d.colorCls !== 'act-neutral') ? d.colorCls : null;
      if (cls && _RULE_CLR[cls]) return _RULE_CLR[cls];
    }
    return '#94a3b8';
  };
  const pills = shown.map(it => {
    const color = _ruleColor(it.id);
    if (it.conf === 'unproven') {
      const nLabel = it.n != null ? `n=${it.n}` : '';
      const tip = `Unproven rule${it.n != null ? ' ('+nLabel+')' : ''} — too few fires or CI straddles 0`;
      return `<span style="white-space:nowrap;opacity:0.45;font-size:11px;color:${color};" title="${tip}">`
           + `${escapeHtml(it.id)}${nLabel ? ' <b>'+nLabel+'</b>' : ''}</span>`;
    }
    const weight = (it.e != null && it.e > 0) ? '700' : '400';
    const edge = it.e == null ? '' : ` <b>${it.e >= 0 ? '+' : ''}${it.e.toFixed(1)}</b>`;
    return `<span style="white-space:nowrap;font-size:11px;font-weight:${weight};color:${color};">${escapeHtml(it.id)}${edge}</span>`;
  });
  if (extra) {
    const moreIds = items.slice(maxCount).map(it => it.id).join(', ');
    pills.push(`<span style="white-space:nowrap;font-size:11px;color:#94a3b8;" title="${escapeHtml(moreIds)}">+${extra}</span>`);
  }
  return pills.join(' ');
}

// SSS-style metrics (base_weight_method = rank_pct_delta) are percentages.
function _isPctSource(src) {
  return (state.sourceMethods || {})[src] === 'rank_pct_delta';
}

// Format a fraction as a percentage for display. pct_delta is stored as a
// fraction (e.g. 0.053) - scaled x100 here for display only; the stored
// value is never changed.
function fmtPct(v) {
  if (v === null || v === undefined || v === '') return '';
  const n = Number(v);
  return isFinite(n) ? (formatNum(n * 100) + '%') : '';
}


// ---- core load ----
// opts.preserveState: when true (auto-poll path only), keep the user's current
// column sort and bulk selection instead of resetting them. Manual Refresh /
// date-picker change call loadActionable() with no opts (default reset behavior).
async function loadActionable(opts) {
  const preserveState = !!(opts && opts.preserveState);
  if (!state.date) return;
  // Reset to default actionability sort on every fresh data load (date change / refresh).
  // Column-header clicks override this until the next load or Clear.
  // Skipped when preserveState is true (background auto-refresh) so the user's sort sticks.
  if (!preserveState) {
    state.sort = { key: '_priority', dir: -1, type: 'num' };
  }
  // Always fetch all rows -- action/category filters applied client-side so chip counts stay accurate
  // When show_hidden is on, also fetch acted/suppressed rows from the API.
  const params = new URLSearchParams({ date: state.date });
  if (state.filters.show_hidden) {
    params.append('show_acted', 'true');
    params.append('show_suppressed', 'true');
  }
  // 2026-11-29: holdings are always listed account by account, so suppressed rows are always needed (the
  // Hidden / Actionable buttons narrow only the other unowned stocks under New adds).
  if (!state.filters.show_hidden) {
    params.append('show_suppressed', 'true');
  }
  params.append('keep_acted', 'true');   // 2026-12-16, user: Done rows fill "actioned", Skipped rows stay in place; Snoozed stays hidden
  try {
    const dateParam = state.date ? `?date=${encodeURIComponent(state.date)}` : '';
    // 2026-12-15, user: faster load. The sector-ETF / volatility-zone lookup (macro-areas) and the unrated list are not needed to draw
    // the grid, so they load AFTER it shows (see _loadLazyContext below); the rest load together as before.
    const [rows, accts, betaMap, portfolioRows, assetClassMap, sectorMap] = await Promise.all([
      fetchJson('/api/actionable?' + params.toString()),
      fetchJson(`/api/actionable/accounts${dateParam}`).catch(() => []),
      fetchJson(`/api/portfolio/beta-map${dateParam}`).catch(() => ({})),
      fetchJson(`/api/portfolio${dateParam}`).catch(() => []),
      fetchJson(`/api/portfolio/asset-class-map${dateParam}`).catch(() => ({})),
      fetchJson(`/api/portfolio/sector-map${dateParam}`).catch(() => ({})),
    ]);
    // The scorecards / settings (loadSources) run alongside the date + grid fetches; the grid maths below needs them.
    if (state.sourcesReady) await state.sourcesReady;
    state.allAccounts = Array.isArray(accts) ? accts : [];
    state.allRows = Array.isArray(rows) ? rows : [];
    try { _syncTriggerSourcePills(); } catch (_) { /* TASK_149 chip count; non-fatal */ }
    state.betaMap = (betaMap && typeof betaMap === 'object') ? betaMap : {};
    // 2026-08-14 -- Portfolio Mix now sources its HELD POSITIONS from the raw
    // /api/portfolio feed (hist_cs/hist_f, same as the Sector/Asset class
    // factor-scorecard tables), not from state.allRows (drv_actionable) --
    // drv_actionable only carries symbols with a resolved tos_symbol in the
    // tracked technicals universe, silently dropping any held position that
    // lacks one (found live: QTUM/IVOL/SOFI/WRBY/INTU, ~$44k/5.75% of the
    // portfolio, missing from every pie, not just misclassified). User:
    // "sector is not matching" -> traced to this gap -> "switch all 4 pies
    // to source from /api/portfolio entirely". See _pmHeldRows/_pmCashTotal
    // below (built from state.portfolioRows/assetClassMap/sectorMap/allRows
    // set here, not from drv_actionable's held_today/current_position_dollar).
    state.portfolioRows = Array.isArray(portfolioRows) ? portfolioRows : [];
    state.assetClassMap = (assetClassMap && typeof assetClassMap === 'object') ? assetClassMap : {};
    state.sectorMap = (sectorMap && typeof sectorMap === 'object') ? sectorMap : {};
    state.allRows.forEach(prepareActionableRow);
    // Priority and Final Call must be computed after _amt (uses _agreeingSources +
    // _hasPositiveEdge which need source_actions and scorecard, both already loaded).
    state.allRows.forEach(r => {
      var fc = finalCall(r);
      r._fc_strength = fc.strength;
      r._fc_code     = fc.code;
      r._fc_side     = fc.side;
      r._watchlisted = _buyNoiseGated(r);
      r._priority = _computePriority(r);
      r._pvv_rank = _pvvRank(r.pvv_decision);
      r._vs_state = _volSpikeState(r);
      r._vs_rank = _VS_RANK[r._vs_state];
    });
    // TASK_153: latest live-advice check (LIVE column + Today's actions panel).
    // Own try/catch -- a live-advice failure must never block the grid.
    // 2026-12-15: the three are independent, so they load together instead of one after another.
    await Promise.all([
      _fetchLiveData(),
      _fetchPlanData(),           // 2026-11-14: My plan (Builder); own try/catch inside
      _fetchAcctRoom(),           // 2026-11-20: the picked account's Held / Max / Bucket / Planned columns (empty without an account)
    ]);
    _applyLiveToRows();
    _applyPlanToRows();
    // Expose monthly score map for market_bar.js tape chips
    window._macroScoreMap = Object.fromEntries(
      state.allRows.map(r => [r.tos_symbol, r.monthly_score ?? null])
    );
    if (window._refreshTapeGlyphs) window._refreshTapeGlyphs();
    // 2026-08-31 -- one-time deep-link filter from the Dashboard's Quad
    // Rotation panel ("see all N in Actionable" link): ?filter_sector=/
    // ?filter_asset_class=/?filter_style= pre-applies the same client
    // filter the sector/asset-class/style summary chips already set via
    // state.filters + applyClientFilter() (see renderSectorSummary() etc.
    // above) -- reuses that existing mechanism rather than a new one.
    // Guarded to run only once so a manual Refresh/date-change afterward
    // doesn't keep re-forcing the filter back on if the user cleared it.
    if (!window._qrDeepLinkApplied) {
      window._qrDeepLinkApplied = true;
      const qp = new URLSearchParams(window.location.search);
      const fSector = qp.get('filter_sector');
      const fAssetClass = qp.get('filter_asset_class');
      const fStyle = qp.get('filter_style');
      if (fSector) state.filters.sector = fSector;
      if (fAssetClass) state.filters.asset_class = fAssetClass;
      if (fStyle) state.filters.style = fStyle;
      // init()'s own syncFilterUi() call already ran (before this filter
      // state existed) -- re-sync now so the new sector/asset-class/style
      // <select> dropdowns visually reflect the deep-linked value too, not
      // just the grid.
      if (fSector || fAssetClass || fStyle) syncFilterUi();
    }
    applyClientFilter(preserveState ? { preserveSelection: true } : undefined);
    const now = new Date();
    const mo = now.getMonth() + 1;
    const dd = String(now.getDate()).padStart(2, '0');
    let hh = now.getHours(), mm = String(now.getMinutes()).padStart(2, '0');
    const ap = hh >= 12 ? 'PM' : 'AM';
    if (hh > 12) hh -= 12; else if (hh === 0) hh = 12;
    const el = document.getElementById('loadedAt');
    if (el) el.textContent = mo + '/' + dd + ' ' + hh + ':' + mm + ' ' + ap;
    _loadLazyContext(state.date);
    try { if ($('focusBackdrop').classList.contains('open')) _renderFocusNotes(); } catch (_) { /* optional */ }
  } catch (e) {
    showStatus('Failed to load actionable: ' + e.message, 'error', 0);
  }
}

// 2026-12-15: loads after the grid is on screen, then redraws once.
//  - macro-areas: sector-ETF proxy (Action popup's "Sector ETF" line, 2026-08-20: _actpopSectorEtfHtml) + the volatility gauge zones
//    (VIX/VXN/VXD/RVX/GVZ/OVX/MOVE, 2026-10-01) the Action-icon warnings in _signalReasons use. Keyed lowercase because row.sector
//    is not guaranteed the API's display casing (macro_areas.py::_sector_etf_proxy).
//  - unrated: held symbols with no rating (the Unrated panel).
async function _loadLazyContext(forDate) {
  const dp = forDate ? `?date=${encodeURIComponent(forDate)}` : '';
  const [macroAreas, unrated] = await Promise.all([
    fetchJson(`/api/macro-areas${dp}`).catch(() => null),
    fetchJson(`/api/actionable/unrated${dp}`).catch(() => []),
  ]);
  if (forDate !== state.date) return;               // another date was picked meanwhile
  state.unrated = Array.isArray(unrated) ? unrated : [];
  const zones = {};
  for (const ar of ((macroAreas && macroAreas.areas) || [])) {
    if (ar.area_key !== 'volatility') continue;
    for (const m of (ar.members || [])) if (m.zone) zones[m.label] = { zone: m.zone, last: m.last };
  }
  const etf = {};
  for (const sc of ((macroAreas && macroAreas.sectors && macroAreas.sectors.all) || [])) {
    if (sc.sector && sc.etf) etf[sc.sector.trim().toLowerCase()] = sc.etf;
  }
  state.volZones = zones;
  state.sectorEtfMap = etf;
  try { applyClientFilter({ preserveSelection: true }); } catch (e) { console.warn('lazy redraw:', e); }
}

// TASK_124: Trade Mode — narrow the grid to the three categories measured
// to have positive edge in docs/actionable_playbook.md §3.3. Everything else
// (including the Watchlist band and HOLD/no-action rows) is hidden. Buys from
// ANY source qualify; a buy whose winning source measured negative buy-edge
// (ref_settings.trade_mode_weak_buy_sources) is tagged WEAK SRC instead.
// RTA (Real-Time Alert) is exempt from the Technical check — same rationale
// as the server-side bypass_technical in _compute_final_call: a same-day
// live trigger doesn't need the deep-TA stack to also confirm. SSSCHG and
// TOP5 previously shared this exemption (2026-08-19/07-19) but user decision
// 2026-09-12 reverted them to normal sources — they now need Technical like
// any other source.
// The gate uses rr_action (Technical), not rr_bull_bear, which only says which RR rule table applied.
// These buy tests drive New adds (by-account grid), the sort priority and the win-% badge. The Trade / Trade2
// buttons that first used them were removed 2026-11-29.
const _TECH_GATE_EXEMPT_SRC = ['RTA'];
// 2026-10-28, user: Final Call is BM / BMN / BS and feasible; Technical entry-ripe (RTA skips this); MACRO not
// Sell All / Sell To Min unless you already hold it; macro instruments (index / futures / FX) and Fixed Income
// never count. etl/export_trade_mode.py::_is_qualifying_buy is the server copy -- change both together.
function _isFixedIncome(r) {
  return (r.asset_class || '').toString().toLowerCase() === 'fixed income';
}
function _isTradeModeExcludedClass(r) {
  return r.is_macro_instrument === true || r.is_macro_instrument === 'true' || _isFixedIncome(r);
}
const _BUY_FAIL_WORDS = { SA: 'Sell All', STM: 'Sell To Min', SS: 'Sell Some', SO: 'Sell Over', BS: 'Buy Some', BM: 'Buy More', BMN: 'Buy To Min' };
// The first buy test this stock fails, in plain words; '' when it passes them all.
function _buyFailReason(r) {
  if (r.is_macro_instrument === true || r.is_macro_instrument === 'true') return 'it is an index, futures or currency item';
  if (_isFixedIncome(r)) return 'it is Fixed Income';
  const code = (r.final_code || '').toUpperCase();
  // 2026-10-22, user: BS (Buy Some) buys also qualify for Trade.
  if (code !== 'BM' && code !== 'BMN' && code !== 'BS') return 'the call is ' + (_BUY_FAIL_WORDS[code] || 'Hold') + ', not a buy';
  if (!(r.fc_feasible === true || r.fc_feasible === 'true')) return 'the call cannot be acted on';
  const src = (r.winning_source || '').toString().toUpperCase();
  const tech = (r.rr_action || '').toUpperCase();
  if (_TECH_GATE_EXEMPT_SRC.indexOf(src) === -1 && _ENTRY_RIPE_TECH.indexOf(tech) === -1) {
    return 'Technical does not show a buy' + (_BUY_FAIL_WORDS[tech] ? ' (it says ' + _BUY_FAIL_WORDS[tech] + ')' : '');
  }
  const mv = (r.macro_value || '').toUpperCase();
  if (!r.held_today && (mv === 'SA' || mv === 'STM')) return 'MACRO says ' + _BUY_FAIL_WORDS[mv];
  return '';
}
function _isTradeModeQualifyingBuyLoose(r) {
  return !_buyFailReason(r);
}
// Why a stock you do not own is not a new buy (the hand mark and the Action popup); '' when it is one.
function _notNewBuyReason(r) {
  const why = _buyFailReason(r);
  if (why) return why;
  if (String(r.tos_symbol || '').startsWith('/')) return 'it is a futures item';
  return !_pickedAccountShort() && r.held_today ? 'it is already held' : '';
}
// Strict criteria -- now the Trade Mode button's ONLY buy gate (see comment
// block above). Builds on the loose criteria above, plus 5 tightening passes.
function _isTradeModeQualifyingBuy(r) {
  if (!_isTradeModeQualifyingBuyLoose(r)) return false;
  // 2026-10-28, user: the Tradability Score cut-off is no longer a Trade test (the score only sorts the
  // list, within the same Final Call action). The macro-instrument and Technical checks now live in the
  // shared test above. What separates Trade from Trade2 is the two tests below.
  // 2026-08-27, 4th Strict-only tightening pass -- PVV's own AVOID
  // decision (r.pvv_decision, condition "outlook=Bearish, today=NEUTRAL/
  // NA/DRIFT" -- see _PVV_DECISION_INFO) is a second, independent
  // sell-tilted signal Strict mode wasn't checking; exclude it same as
  // the other tightening rules here. User: "Also remove PVV -> AVOID
  // from strict mode."
  // 2026-11-08 (Spec 12 B4): the PVV AVOID veto is gone (it changed 6 rows in its whole history).
  // 2026-10-28, user: every BUY TO MIN (BMN) buy moves to Trade2 -- Trade keeps Buy More and Buy Some only.
  // (The older "BMN only above the Trade line" test stays removed; the Trade line is scored in the structure term.)
  // 2026-10-29, user: except a Buy To Min that PVV, LIVE or the Tradability icon positively flags as a buy -- that one stays in Trade
  // (PVV AVOID was rejected above, so it still goes to Trade2).
  if ((r.final_code || '').toUpperCase() === 'BMN' && !_isTradeBuyConfirmed(r)) return false;
  return true;
}
// A buy that PVV (BUY_LRR / BUY_DIP / BUY_WATCH), LIVE (dip buy / buy back / buy idea) or the 🎯 Tradability icon (score at/above its badge
// minimum) positively backs.
function _isTradeBuyConfirmed(r) {
  if (_PVV_BUY_SIDE.includes(r.pvv_decision)) return true;
  const lv = r._live;
  if (lv && (lv.signal === 'DIP_BUY_STRONG' || lv.signal === 'BUY_BACK' || lv.signal === 'BUY_IDEA') && _liveShown(lv)) return true;
  return false;   // 2026-11-08 (Spec 12 B1): the Tradability Score leg is gone; only PVV and LIVE rescue a Buy To Min
}
// 2026-09-15, user: "widen Trade to include SELL SOME rows too" -- was SA
// (full exit) only; now also SS/STM (partial sell-some/trim) on a held
// position, same reconciled Final Call the H-flag's SELL carve-out uses
// (see _hiddenReason). Renamed from _isTradeModeHeldSaSell.
function _isTradeModeHeldSell(r) {
  if (!r.held_today) return false;
  const code = (r.final_code || '').toUpperCase();
  return code === 'SA' || code === 'SS' || code === 'STM';
}
// 2026-10-28, user: the "stop-breach rows" part of Trade is gone (a held stock with a breached stop only shows
// if its Final Call is a sell).
// "My" list (ref_my_stocks) membership -- state.mySymbols is loaded once in
// loadSources() and kept current by the quick-add popover (see openMyPop).
function _isMySymbol(r) {
  return !!(r.tos_symbol && state.mySymbols && state.mySymbols.has(r.tos_symbol.toUpperCase()));
}
function _isPrefSymbol(r) {
  return !!(r.tos_symbol && state.prefBuys && state.prefBuys.has(r.tos_symbol.toUpperCase()));
}
// 2026-12-20: small marks beside the symbol: ★ Preferred buy (a Hedgeye list is bullish on it), 📌 pinned (your own list).
// 2026-12-30, user: rank 0-3 on the Focus / Done card and the Action popup, only above the Trade line, and a ⚡ when one
// change could flip the call. Display only: calls and grid order are unchanged. Logic: docs/stock_rank_logic.md.
function _flipNotes(r) {
  const out = [];
  let card = r.why_card;
  if (typeof card === 'string') { try { card = JSON.parse(card); } catch (_) { card = null; } }
  for (const f of (card && card.flip) || []) {                 // the rules' own "what would change it", one condition short only
    const m = /^(.+?) if .+?: still needs ([^;]+)$/.exec(f);
    if (m) out.push('One condition short of ' + m[1] + ': ' + m[2]);
  }
  const px = Number(r.last_price), sell = finalCall(r).side === 'sell';
  for (const [name, v] of [['Trade', Number(r.a_trade_value)], ['Trend', Number(r.a_trend_value)]]) {
    if (!(px > 0 && v > 0) || Math.abs(px - v) / px > 0.01 || (px < v) !== sell) continue;
    out.push('Within 1% ' + (sell ? 'below' : 'above') + ' its ' + name + ' line (' + v.toFixed(2) + '): a small '
      + (sell ? 'rise' : 'drop') + ' could change the call');
  }
  return out;
}
function _rankPoints(r) {   // null = no rank: not above the Trade line, or a number is missing
  const n = v => (v == null || v === '' ? NaN : Number(v));
  const px = n(r.last_price), trade = n(r.a_trade_value), rsi = n(r.rsi), sma = n(r.avg_200), hi = n(r.a_3mn_high);
  if (/^[\/$]/.test(r.tos_symbol || '') || !(px > 3 && trade > 0 && px > trade && rsi >= 0 && sma > 0 && hi > 0)) return null;
  const got = [];
  if (px <= hi * 0.85) got.push('Beaten down: ' + Math.round((1 - px / hi) * 100) + '% below its 3-month high');
  if (rsi <= 45) got.push('RSI ' + Math.round(rsi) + ' (45 or lower)');
  if (px < sma) got.push('Below its 200-day average');
  return got;
}
function _rankChipHtml(r, grid) {   // grid: the smaller chip on rows of the three Watch groups
  const got = _rankPoints(r);
  if (!got) return '';
  const flips = _flipNotes(r), k = got.length;
  const tip = ['Rank ' + k + ' of 3 (higher is better), above its Trade line'].concat(got,
    ['From under a year of history: a tie-breaker only'], flips.map(f => '\u26a1 ' + f), ['Does not change the call'])
    .map(t => '\u2022 ' + t).join('\n');
  const c = k >= 2 ? 'color:#15803d;background:#dcfce7;' : 'color:#475569;background:#e2e8f0;';
  return '<span title="' + escapeHtml(tip) + '" style="' + c + 'font-weight:700;border-radius:4px;'
    + (grid ? 'font-size:8px;padding:0 3px;margin-left:3px;' : 'font-size:11px;padding:0 4px;margin-left:6px;')
    + 'vertical-align:middle;cursor:help;white-space:nowrap;">' + (grid ? '' : 'Rank ') + k + '/3' + (flips.length ? ' \u26a1' : '') + '</span>';
}

// 2026-12-31, user: on no Hedgeye list today -- the crossed-list icon and the Source filter's "Not on a list" share this.
const _NO_LIST = '__NOLIST';
function _onNoList(r) {
  return r.he_listed === false && !r.is_cash_like
    && !_sourcesOf(r).some(s => ['TOP5', 'MACROSHOW'].includes(String(s.source || '').toUpperCase()) && String(s.action || '').toUpperCase() !== 'REMOVE');
}

function _listBadgesHtml(r, card) {   // 2026-12-26, user: beside the symbol everywhere; card = the larger Done / Focus card size
  const pref = _isPrefSymbol(r), mine = _isMySymbol(r);
  // 2026-12-28, user: on none of the Hedgeye lists today (he_listed from the server; Top 5 / Macro Show from the row). Cash is not marked.
  const noList = _onNoList(r);
  if (!pref && !mine && !noList) return '';
  return '<span style="' + (card ? 'font-size:11px;margin-left:5px;' : 'font-size:9px;margin-left:2px;') + 'vertical-align:middle;line-height:1.1;white-space:nowrap;">'
    + (pref ? '<span data-ri="pref" title="Preferred buy: on your starred list (a Hedgeye list is bullish on it)" style="color:#b7791f;">&#9733;</span>' : '')
    + (mine ? '<span data-ri="pin" title="Pinned: on your own My list (stays until you remove it)">&#128204;</span>' : '')
    + (noList ? riNoList('Not on any Hedgeye list today', card ? 14 : 12) : '')
    + '</span>';
}
// A buy that passes the shared tests but not the stricter ones (used by the sort priority).
function _isTradeModeDiffBuy(r) {
  return _isTradeModeQualifyingBuyLoose(r) && !_isTradeModeQualifyingBuy(r);
}
// Numeric hit-rate badge for a qualifying Trade Mode row — the winning
// source's 20d win rate from state.sourceScorecard, shown in place of the
// old binary WEAK SRC pill (TASK_124) so every source's track record is
// visible, not just the three that happened to be below zero at one point
// in time. 2026-08-20: was buy-only (_isTradeModeQualifyingBuy, BM/BMN)
// with no sell-side equivalent even though a held SA row already qualifies
// for Trade Mode on its own (_isTradeModeHeldSell) -- the badge itself
// just never got wired to it. Now covers both, picking .buy/.sell to match
// (same side-aware data source-scorecard's other consumers use).
function _sourceHitRateBadge(r) {
  const side = _isTradeModeQualifyingBuy(r) ? 'buy' : _isTradeModeHeldSell(r) ? 'sell' : null;
  if (!side) return '';
  const src = (r.winning_source || '').toString().toUpperCase();
  // 2026-10-03: the winning source may itself point the OTHER way from the final call (e.g. CALL
  // says ADD while Technical drives a SELL SOME). Its record on the call's side would then be
  // about a call it didn't make, so flag the disagreement with the source's own side instead.
  const _own = _sourcesOf(r).find(x => String(x.source || x.source_code || '').toUpperCase() === src);
  const _act = _own ? String(_own.action || '').toUpperCase() : '';
  const _ownSide = (_act === 'ADD' || _act === 'INCREASE') ? 'buy' : (_act === 'REDUCE' || _act === 'REMOVE') ? 'sell' : null;
  if (_ownSide && _ownSide !== side) {
    const osc = ((state.sourceScorecard || {})[src] || {})[_ownSide];
    const opct = osc && osc.win_rate_20d != null && osc.n >= 5 ? Math.round(osc.win_rate_20d * 100) : null;
    const otitle = `${src} says ${_act}, but the final call is ${side === 'sell' ? 'a SELL' : 'a BUY'} (driven by Technical / other sources). `
      + (opct != null ? `${src}'s own record on ${_ownSide}s: ${opct}% hit rate over ${osc.n} signals.` : `No ${_ownSide} track record for ${src}.`);
    return riOpposite(src + ' says ' + _act + ', the opposite of this call.' + (opct != null ? '\n• ' + src + ' has been right ' + opct + '% of the time' : '') + '\n• ' + otitle, _againstColour(side));
  }
  const sc = ((state.sourceScorecard || {})[src] || {})[side];
  if (!sc || sc.win_rate_20d == null || sc.n < 5) return '';
  const pct = Math.round(sc.win_rate_20d * 100);
  const edgeStr = sc.edge_20d != null ? (sc.edge_20d >= 0 ? '+' : '') + sc.edge_20d.toFixed(2) + '%' : 'n/a';
  const title = `${src} ${side} hit rate: ${pct}% of ${sc.n} historical ${side}s were `
    + `${side === 'buy' ? 'positive' : 'negative'} at 20d (avg edge ${edgeStr}).`;
  return riRing(pct, 'How often this source has been right: ' + pct + '%\n• ' + title);
}

// Client filters EXCEPT the action chip. Kept separate so the action-chip
// counts can reflect every other active filter.
// All active filters combine with AND.
function matchesBaseFilters(r) {
  // 2026-10-03: My is a plain narrowing filter (applied below, next to watch).
  // TASK_153: the "Act (N)" chip picks its own rows (the stocks in Today's actions).
  if (state.filters.act_only && !_liveActSet().has(r.tos_symbol)) return false;
  if (state.filters.plan_only && !_planSet().has(r.tos_symbol)) return false;     // 2026-11-14 My plan chip
  if (state.filters.watchlist_only && !_buyNoiseGated(r)) return false;
  if (state.filters.source) {
    if (state.filters.source === _NO_LIST ? !_onNoList(r) : !_rowHasSource(r, state.filters.source)) return false;
    if (state.filters.side && _srcSide(r, state.filters.source) !== state.filters.side) return false;
  }
  // 2026-12-16, user: picking an account no longer drops stocks here -- what it does not hold is listed under New adds
  // (ActLayout.ownedIn), whoever else holds it.
  if (state.filters.my_only && !_isMySymbol(r)) return false;
  if (state.filters.pref_only && !_isPrefSymbol(r)) return false;
  if (state.filters.watch_only) {
    if (!r.watch_id) return false;
  }
  if (state.filters.conviction === 'multi') {
    if (_agreeingSources(r) < 2) return false;
  } else if (state.filters.conviction === 'proven') {
    if (!_hasPositiveEdge(r)) return false;
  }
  const symSearch = state.filters.symbol_search || '';
  if (symSearch) {
    const search = symSearch.toUpperCase();
    if (!r.tos_symbol || !r.tos_symbol.toUpperCase().includes(search)) return false;
  }
  const symList = state.filters.symbols_multi;
  if (symList && symList.length) {
    if (!r.tos_symbol || !symList.includes(r.tos_symbol.toUpperCase())) return false;
  }
  // TASK_66: bull_prob minimum filter
  const bpMin = Number(state.filters.bull_prob_min) || 0;
  if (bpMin > 0) {
    if (r.bull_prob == null || Number(r.bull_prob) < bpMin) return false;
  }
  // TASK_69: agreement_class filter
  const agCls = state.filters.agreement_class || '';
  if (agCls && r.agreement_class !== agCls) return false;
  // EC / IC pills — recent ETF/II Pro Change event (informational only,
  // doesn't drive ETF's/II's own action — see docs/actionable_logic.md).
  if (state.filters.etfchg_only && !r.etfchg_date) return false;
  if (state.filters.iichg_only && !r.iichg_date) return false;
  if (state.filters.headwind_only && !_inHeadwindArea(r)) return false;
  // RR (Risk Range %) slider — r._rrPos is already computed per-row during
  // load (0-100, null if lrr/trr/last_price unavailable). Rows with no RR
  // data are excluded once the band is narrowed off its full 0-100 default.
  const rrMin = state.filters.rr_min || 0, rrMax = state.filters.rr_max != null ? state.filters.rr_max : 100;
  if (rrMin > 0 || rrMax < 100) {
    if (r._rrPos == null || r._rrPos < rrMin || r._rrPos > rrMax) return false;
  }
  // Quad favorability -- r.quad{N}_net is the symbol's ISOLATED stance for
  // that specific quad ("if Quad N were certain"), already in the
  // /api/actionable payload (same drv_macro_score columns Universe's own
  // Quad filter reads). AND across every selected quad, same as there.
  if (state.filters.quads && state.filters.quads.length) {
    if (!state.filters.quads.every(n => (r['quad' + n + '_net'] ?? null) > 0)) return false;
  }
  if (!_matchesColumnFilters(r)) return false;
  return true;
}

// 2026-09-19 -- per-column header filters (Excel-style): a checklist of
// values for text columns, a min/max range for numeric ones. Keyed by the
// same data-key each th already carries for sorting, so no separate column
// registry is needed. See _renderColFilterPop/_initColumnFilters below for
// the popover UI, and updateSortIndicators() for the header funnel icon.
// User: "actionable screen -> is it possible to make headers as selectable
// checkboxes so should be able to filter on them?"
function _matchesColumnFilters(r) {
  for (const key in state.colFilters) {
    const cf = state.colFilters[key];
    if (!cf) continue;
    if (cf.type === 'range') {
      const n = Number(r[key]);
      if (cf.min != null && (isNaN(n) || n < cf.min)) return false;
      if (cf.max != null && (isNaN(n) || n > cf.max)) return false;
    } else {
      const raw = r[key];
      const v = (raw == null || raw === '') ? '(blank)' : String(raw);
      if (!cf.selected.has(v)) return false;
    }
  }
  return true;
}

// opts.preserveSelection: when true (auto-poll path via loadActionable({preserveState:true})),
// keep state.selected intersected with the new symbol set instead of clearing it outright.
function applyClientFilter(opts) {
  const preserveSelection = !!(opts && opts.preserveSelection);
  if (state.filters.source && state.filters.source !== _NO_LIST && !_availableSources().has(state.filters.source)) {
    state.filters.source = '';
  }
  // Industry cascades under Sector — drop a selection the current Sector no
  // longer offers (e.g. Sector was just changed) before it's used below.
  if (state.filters.industry && !_availableIndustries().has(state.filters.industry)) {
    state.filters.industry = '';
  }
  // baseRows: all filters except the action chip (drives chip counts that reflect
  // every other active filter, via matchesBaseFilters).
  state.baseRows = state.allRows.filter(matchesBaseFilters);
  // rows: baseRows + action chip filter + actionable_only (AND combined)
  state.watchRows = [];      // rows the Watch sections choose from: every filter except Hidden / Actionable
  state.rows = state.baseRows.filter(r => {
    // Asset class filter lives here (not in matchesBaseFilters) so baseRows —
    // and the asset-class chip $ amounts computed from it — stay unrestricted
    // by this specific filter, same reasoning as action/stopOnly below: you
    // can see every category's total while one is selected, not just the one.
    if (state.filters.asset_class && r._assetClass !== state.filters.asset_class) return false;
    // 2026-10-03 (user): Fixed Income is hidden by default. It shows when the Asset Class filter
    // (or its chip) is set to Fixed Income, when you search a symbol, or when you hold it.
    if (!state.filters.asset_class && r._assetClass === 'Fixed Income' && !r.held_today && !_plannedBuy(r.tos_symbol)
        && !state.filters.symbol_search
        && !(state.filters.symbols_multi && state.filters.symbols_multi.length)) return false;
    if (state.filters.sector && (r.sector || 'Unclassified') !== state.filters.sector) return false;
    if (state.filters.industry && r.industry !== state.filters.industry) return false;
    if (state.filters.analyst && r.sss_analyst !== state.filters.analyst) return false;
    if (state.filters.style && !_rowStyleLabels(r).includes(state.filters.style)) return false;
    if (state.filters.stopOnly && !r.stop_breached) return false;
    if (state.filters.action) {
      const grp = _ACTION_GROUPS[state.filters.action];
      return grp ? grp.indexOf(_chipAction(r)) !== -1 : _chipAction(r) === state.filters.action;
    }
    state.watchRows.push(r);
    return _passesElseRules(r);
  });
  state.rows = ActLayout.rowsIn(_layoutSections(state.rows).filter(s => s.key !== 'watch'));     // only what the ticked boxes leave on screen
  renderAssetClassSummary();
  renderSectorSummary();
  renderStyleSummary();
  renderSourceFilter();
  renderAccountFilter();
  renderIndustryFilter();
  renderGrid();
  _updateChgHeaderIdy();
}

// 2026-11-29: Hidden / Actionable narrow only the other unowned stocks under New adds. Holdings and New adds always show.
function _passesElseRules(r) {
  const f = state.filters;
  if (f.act_only || f.plan_only || f.watchlist_only) return true;     // these pick their own rows
  const picked = _pickedAccountShort();
  if (ActLayout.ownedIn(r, picked).length || ActLayout.isNewAdd(r, { qualifies: _isTradeModeQualifyingBuyLoose, picked: picked })) return true;
  if (_plannedBuy(r.tos_symbol)) return true;
  if (r.last_user_action === 'SKIPPED' || Object.keys(r.acct_state || {}).length || (r.done_accounts || []).some(a => a !== '*')) return true;
  if (_watchLit(r)) return true;
  if (!f.show_hidden && _hiddenReason(r)) return false;
  if (f.actionable_only) {
    const a = _chipAction(r);
    return a !== 'HOLD' && a !== 'NONE';
  }
  return true;
}

// 2026-12-29, user: which Watch section a stock belongs to, or null. The price is at or above Trade in all three; the other
// New add rules still apply (stocks only, not Fixed Income, MACRO not selling unless held). r.no_trend_call = what Technical
// would say above the Trend line (etl/below_trend.py), set only for a price between Trade and Trend.
const _WATCH_BUY = ['BM', 'BS', 'BMN'];
function _watchPlace(r) {
  const px = Number(r.last_price), trade = Number(r.a_trade_value), trend = Number(r.a_trend_value);
  if (!(px > 0 && trade > 0 && trend > 0 && px >= trade)) return null;
  if (_isTradeModeExcludedClass(r) || r.is_cash_like || String(r.tos_symbol || '').startsWith('/') || !r.asset_class) return null;
  if (!r.held_today && ['SA', 'STM'].includes(String(r.macro_value || '').toUpperCase())) return null;
  const he = r.he_listed !== false
    || _sourcesOf(r).some(s => ['TOP5', 'MACROSHOW'].includes(String(s.source || '').toUpperCase()) && String(s.action || '').toUpperCase() !== 'REMOVE');
  if (px < trend) {
    if (!r.no_trend_call || _WATCH_BUY.includes(String(r.final_code || '').toUpperCase())) return null;
    if (he && !['ADD', 'INCREASE', 'BS', 'BM', 'BMN'].includes(String(r.consolidated_action || '').toUpperCase())) return null;
    return { key: he ? 'he_low' : 'out_low', rank: trend / px };          // closest to the Trend line first
  }
  const tech = _WATCH_BUY.indexOf(String(r.rr_action || '').toUpperCase());
  return !he && tech >= 0 ? { key: 'out_tech', rank: tech } : null;          // Buy More, Buy Some, Buy To Min
}
// The line under a symbol in a "Below Trend" section.
function _belowTrendHtml(r) {
  const px = Number(r.last_price), trend = Number(r.a_trend_value);
  if (!(r.no_trend_call && px > 0 && px < trend)) return '';
  const now = _BUY_FAIL_WORDS[String(r.rr_action || '').toUpperCase()] || 'no signal';
  return '<div style="font-size:8px;line-height:1.3;color:#64748b;white-space:nowrap;" title="'
    + escapeHtml('• Technical today: ' + now + '\n• Without the Trend line: ' + _BUY_FAIL_WORDS[r.no_trend_call]
      + '\n• Price ' + px.toFixed(2) + ', Trend line ' + trend.toFixed(2)) + '">'
    + escapeHtml(now) + ' now<br>' + escapeHtml(_BUY_FAIL_WORDS[r.no_trend_call]) + ' w/o Trend<br>+'
    + ((trend / px - 1) * 100).toFixed(0) + '% to Trend</div>';
}

// Holdings with no row (mutual funds etc.) are listed only while no row filter is narrowing the grid.
function _unratedShown() {
  const f = state.filters;
  const narrowing = f.action || f.source || f.sector || f.industry || f.analyst || f.asset_class || f.style || f.stopOnly
    || f.etfchg_only || f.iichg_only || f.headwind_only || f.act_only || f.plan_only || f.watch_only
    || f.watchlist_only || f.my_only || f.pref_only || f.bull_prob_min > 0 || f.agreement_class || f.conviction !== 'any'
    || (f.rr_min || 0) > 0 || (f.rr_max != null && f.rr_max < 100) || (f.quads && f.quads.length)
    || Object.keys(state.colFilters || {}).length;
  if (narrowing) return [];
  const q = (f.symbol_search || '').toUpperCase(), list = f.symbols_multi || [];
  return state.unrated.filter(u => (!q || u.symbol.toUpperCase().includes(q))
    && (!list.length || list.includes(u.symbol.toUpperCase())));
}

function _layoutSections(rows) {
  const f = state.filters;
  // planned buys per account; a planned name with no row (e.g. a mutual fund not owned) gets a plain line
  const planned = {}, unrated = _unratedShown().slice();
  const rated = new Set(state.allRows.map(r => r.tos_symbol));
  for (const [a, h] of Object.entries(state.acctHeader || {})) {
    planned[a] = (h.lines || []).filter(l => l.side === 'BUY').map(l => l.sym);
    for (const s of planned[a]) {
      if (!rated.has(s) && !state.unrated.some(u => u.account === a && u.symbol === s)) unrated.push({ account: a, symbol: s, value: 0 });
    }
  }
  return ActLayout.build(rows, {
    watch: f.chk_he_low || f.chk_out_tech || f.chk_out_low
      ? { rows: state.watchRows || [], place: r => { const at = _watchPlace(r); return at && f['chk_' + at.key] ? at : null; } } : null,
    codeOf: r => { const c = finalCall(r).code; return (r.fc_signal_code && String(c || '').toUpperCase() === 'BMN') ? r.fc_signal_code : c; }, qualifies: _isTradeModeQualifyingBuyLoose, picked: _pickedAccountShort(),
    show: { sell: f.chk_sell, buy: f.chk_buy, neu: f.chk_new, hold: f.chk_hold },
    entries: ActLayout.todaysEntries(state.live && state.live.data), unrated: unrated, planned: planned,
    // 2026-12-31, user: Hidden view / "Not on a list" do not add the ✋ (not a new buy) stocks to New adds. A symbol search still shows them.
    noOthers: (state.filters.show_hidden || state.filters.source === _NO_LIST)
      && !state.filters.symbol_search && !(state.filters.symbols_multi || []).length,
    watchBuys: r => window.WatchAlerts && _liveLatest() ? WatchAlerts.buyAccounts(r.tos_symbol) : [],
    pref: state.prefBuys,       // 2026-12-02: Builder's Preferred buys go first inside each action
    doneIn: (r, account) => { const d = r.done_accounts || []; return !_watchLit(r) && (d.includes('*') || d.includes(account)); },    // 2026-12-15: Done for this account today
    doneAccounts: r => _watchLit(r) ? [] : r.done_accounts || [],
    snoozed: (r, account) => !state.filters.show_hidden && !_watchLit(r) && (r.acct_state || {})[account] === 'SNOOZED',
    inline: a => !!state.doneInline[a],   // 2026-12-16, user: the actioned header's link shows Done rows in the main list again
    noRoom: (r, account, side) => {        // 2026-12-13: $0 for this account; unknown amounts and accounts without limits stay
      const a = (r.account_sizes || []).find(x => x.name === account);
      return !!a && a.computed !== false && !_acctTradeAmt(a, side);
    },
  });
}

// RR (Risk Range %) dual-thumb slider — same pattern as Universe's
// wireRrSlider() (web/universe.js), split into a UI-sync helper (called from
// syncFilterUi/clearAllFilters, no re-render) and the input listeners below
// (added in the DOM-wiring block, drive state + applyClientFilter).
function _syncRrSliderUi() {
  const minEl = $('actRrMin'), maxEl = $('actRrMax'), rangeEl = $('actRrRange'), row = $('actRrRow');
  if (!minEl || !maxEl || !rangeEl || !row) return;
  const lo = state.filters.rr_min || 0, hi = state.filters.rr_max != null ? state.filters.rr_max : 100;
  minEl.value = String(lo); maxEl.value = String(hi);
  rangeEl.style.left = lo + '%';
  rangeEl.style.right = (100 - hi) + '%';
  // No visible label (2026-09-01, compact main-toolbar placement) — current
  // range is conveyed via the container's title tooltip instead.
  row.title = `Risk Range %: ${lo}–${hi}%`;
}

// ---- Portfolio Mix panel (renderPortfolioMix/_pmHeldRows/_pmCashTotal) --
// REMOVED (2026-09-01, user request: "remove the side panel from
// actionable screen altogether"). The whole Actionable side panel
// (#actSidePanel) is gone -- every panel it had (Volatility, Major
// Markets, Econ Indicators, Earnings, Dollar Correlation, Sectors,
// Portfolio Mix, Rates & Duration, Credit, USD & Currency, Commodities,
// Tech & ETFs, Crypto, Country ETFs) already has a Dashboard equivalent.
// Portfolio Mix specifically: Asset Allocation/Beta/Sector/Concentration
// via web/portfolio_mix.js (shared, unchanged); Macro Stance (the one pie
// that wasn't already on Dashboard, since it needs actionDisplay()'s
// vocabulary) moved to web/app.js::_renderDashMacroStance() -- see that
// function's own comment and #dashPortfolioMixSection's dpmBetaCard in
// web/index.html (Macro Stance now takes that card's pie slot; Beta
// demoted to a legend-only row underneath it).
// ---- staleness banner ----
async function checkFreshness() {
  const banner = $('staleBanner');
  if (!banner || !state.date) return;
  try {
    const f = await fetchJson('/api/actionable/freshness?date=' +
      encodeURIComponent(state.date));
    if (f && f.stale) {
      $('staleBannerMsg').textContent =
        "This date's data is stale - newer source data was loaded after it " +
        "was last derived. Re-derive to refresh.";
      banner.style.display = 'flex';
    } else {
      banner.style.display = 'none';
    }
  } catch (_) {
    banner.style.display = 'none';
  }
}

// ---- Task 2: EOD feed missing banner ----
async function checkEodFeed() {
  const banner = $('eodMissingBanner');
  if (!banner || !state.date) return;
  try {
    const f = await fetchJson('/api/eod-feed-status?date=' +
      encodeURIComponent(state.date));
    if (f && f.missing) {
      $('eodMissingMsg').textContent = f.message ||
        'EOD price feed (TOSL) missing for this date — recommendations may be unreliable.';
      banner.style.display = 'block';
      // Apply warning style to every data row
      document.querySelectorAll('#actGrid tbody tr').forEach(tr => {
        tr.style.opacity = '0.7';
      });
    } else {
      banner.style.display = 'none';
      document.querySelectorAll('#actGrid tbody tr').forEach(tr => {
        tr.style.opacity = '';
      });
    }
  } catch (_) {
    banner.style.display = 'none';
  }
}

async function rederiveStale() {
  const btn = $('staleRederiveBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Re-deriving...'; }
  try {
    await fetchJson('/api/monitor/derive-stale/run', { method: 'POST' });
  } catch (_) { /* ignore - banner re-check below reflects the result */ }
  if (btn) { btn.disabled = false; btn.textContent = 'Re-derive now'; }
  await loadActionable();
  await checkFreshness();
}

// Portfolio-composition chips: held $ grouped by normalized asset class
// (r._assetClass — see _normAssetClass). Computed from state.baseRows (every
// active filter EXCEPT this one's own selection — see the asset_class check
// in applyClientFilter's second stage) so the amounts reflect whatever else
// is filtered (Source/Acct/Trade Mode/Conviction/...) without being
// self-restricted by this specific selection.
// Doubles as the filter UI — clicking a chip toggles state.filters.asset_class.
function renderAssetClassSummary() {
  const wrap = $('assetClassSummary');
  if (!wrap) return;
  const byClass = new Map();  // class -> dollars
  for (const r of state.baseRows) {
    if (!r.held_today) continue;
    const cls = r._assetClass || 'Unclassified';
    const amt = Math.abs(_curPos(r));
    byClass.set(cls, (byClass.get(cls) || 0) + amt);
  }
  wrap.innerHTML = '';
  if (byClass.size === 0) return;
  const entries = Array.from(byClass.entries()).sort((a, b) => b[1] - a[1]);
  for (const [cls, dollars] of entries) {
    const chip = document.createElement('div');
    chip.className = 'act-chip' + (state.filters.asset_class === cls ? ' active' : '');
    chip.title = `${cls}: ${window.fmtUsd ? window.fmtUsd(dollars) : dollars} held — click to filter`;
    chip.innerHTML = `<span>${escapeHtml(cls)}</span><span class="count">`
                    + `${window.fmtUsd ? window.fmtUsd(dollars, { compact: true }) : Math.round(dollars)}</span>`;
    chip.onclick = () => {
      state.filters.asset_class = (state.filters.asset_class === cls) ? '' : cls;
      applyClientFilter();
    };
    wrap.appendChild(chip);
  }
}

// Held $ by GICS-11 equity sector (r.sector, already shipped on every
// /api/actionable row from drv_actionable.sector — no API change needed).
// Same "computed from baseRows, doubles as the filter UI" pattern as
// renderAssetClassSummary above.
function renderSectorSummary() {
  const wrap = $('sectorSummary');
  if (!wrap) return;
  const bySector = new Map();  // sector -> dollars
  for (const r of state.baseRows) {
    if (!r.held_today) continue;
    const sec = r.sector || 'Unclassified';
    const amt = Math.abs(_curPos(r));
    bySector.set(sec, (bySector.get(sec) || 0) + amt);
  }
  wrap.innerHTML = '';
  if (bySector.size === 0) return;
  const entries = Array.from(bySector.entries()).sort((a, b) => b[1] - a[1]);
  for (const [sec, dollars] of entries) {
    const chip = document.createElement('div');
    chip.className = 'act-chip' + (state.filters.sector === sec ? ' active' : '');
    chip.title = `${sec}: ${window.fmtUsd ? window.fmtUsd(dollars) : dollars} held — click to filter`;
    chip.innerHTML = `<span>${escapeHtml(sec)}</span><span class="count">`
                    + `${window.fmtUsd ? window.fmtUsd(dollars, { compact: true }) : Math.round(dollars)}</span>`;
    chip.onclick = () => {
      state.filters.sector = (state.filters.sector === sec) ? '' : sec;
      applyClientFilter();
    };
    wrap.appendChild(chip);
  }
}

// Style labels carried by a row (drv_macro_score.style_stances — Momentum/
// High Beta/Low Beta/Value/Dividend/Cyclical/Defensives/Secular/Small Caps/
// Mid Caps/...). Kept as a JSONB array, not a single value, because a symbol
// can carry several independent style tags that disagree with each other.
function _rowStyleLabels(r) {
  const arr = Array.isArray(r.style_stances) ? r.style_stances : [];
  return arr.map(s => s && s.label).filter(Boolean);
}

// Held $ by equity style. A row can contribute to more than one chip (a
// symbol tagged both Momentum and Small Caps counts toward both totals),
// unlike asset_class/sector which are one-per-row buckets.
function renderStyleSummary() {
  const wrap = $('styleSummary');
  if (!wrap) return;
  const byStyle = new Map();  // style label -> dollars
  for (const r of state.baseRows) {
    if (!r.held_today) continue;
    const amt = Math.abs(_curPos(r));
    for (const label of _rowStyleLabels(r)) {
      byStyle.set(label, (byStyle.get(label) || 0) + amt);
    }
  }
  wrap.innerHTML = '';
  if (byStyle.size === 0) return;
  const entries = Array.from(byStyle.entries()).sort((a, b) => b[1] - a[1]);
  for (const [label, dollars] of entries) {
    const chip = document.createElement('div');
    chip.className = 'act-chip' + (state.filters.style === label ? ' active' : '');
    chip.title = `${label}: ${window.fmtUsd ? window.fmtUsd(dollars) : dollars} held — click to filter`;
    chip.innerHTML = `<span>${escapeHtml(label)}</span><span class="count">`
                    + `${window.fmtUsd ? window.fmtUsd(dollars, { compact: true }) : Math.round(dollars)}</span>`;
    chip.onclick = () => {
      state.filters.style = (state.filters.style === label) ? '' : label;
      applyClientFilter();
    };
    wrap.appendChild(chip);
  }
}

// Set of industries (ref_sector.industry, via r.industry on every
// /api/actionable row) present in the full dataset, restricted to whatever
// Sector is currently selected — the cascading behind renderIndustryFilter.
// No Sector selected -> every industry in the dataset.
function _availableIndustries() {
  const have = new Set();
  const sector = state.filters.sector;
  for (const r of state.allRows) {
    if (sector && (r.sector || 'Unclassified') !== sector) continue;
    if (r.industry) have.add(r.industry);
  }
  return have;
}

function renderAnalystFilter() {
  const sel = $('analystFilter');
  if (!sel) return;
  const have = new Set(state.allRows.map(r => r.sss_analyst).filter(Boolean));
  const cur = state.filters.analyst;
  sel.innerHTML = '<option value="">Analyst</option>';
  for (const c of Array.from(have).sort()) {
    const o = document.createElement('option');
    o.value = c; o.textContent = c;
    if (c === cur) o.selected = true;
    sel.appendChild(o);
  }
}

function renderIndustryFilter() {
  const sel = $('industryFilter');
  if (!sel) return;
  const have = _availableIndustries();
  const cur = state.filters.industry;
  // Placeholder reads "Industry" (no separate label), same convention as
  // Source/Acct/Sectors/Asset Classes/Styles.
  sel.innerHTML = '<option value="">Industry</option>';
  for (const c of Array.from(have).sort()) {
    const o = document.createElement('option');
    o.value = c; o.textContent = c;
    if (c === cur) o.selected = true;
    sel.appendChild(o);
  }
}

// Set of every source code present in the current dataset (winning + other).
function _availableSources() {
  const have = new Set();
  for (const r of state.allRows) {
    if (r.winning_source) have.add(r.winning_source);
    for (const s of _sourcesOf(r)) {
      const c = s.source || s.source_code || '';
      if (c) have.add(c);
    }
  }
  return have;
}

function renderSourceFilter() {
  const sel = $('sourceFilter');
  const have = _availableSources();
  // preserve current selection if still present
  const cur = state.filters.source;
  // Placeholder reads "Source" (no separate label), same convention as the
  // Acct/Sectors/Asset Classes/Styles dropdowns.
  sel.innerHTML = '<option value="">Source</option>';
  for (const c of Array.from(have).sort()) {
    const o = document.createElement('option');
    o.value = c; o.textContent = c;
    if (c === cur) o.selected = true;
    sel.appendChild(o);
  }
  sel.appendChild(new Option('Not on a list', _NO_LIST, false, cur === _NO_LIST));
  _syncTriggerSourcePills();
}

// Keeps the RTA/EC/SC/IC quick-filter pills' active state in sync with
// state.filters.source (RTA/SC) or the etfchg_only/iichg_only flags (EC/IC),
// whichever control (pill or dropdown) last changed it.
function _syncTriggerSourcePills() {
  const wrap = $('triggerSourcePills');
  if (!wrap) return;
  wrap.querySelectorAll('[data-src-pill]').forEach(el => {
    el.classList.toggle('active', state.filters.source === el.dataset.srcPill);
  });
  _syncSideFilter();
  wrap.querySelectorAll('[data-flag-pill]').forEach(el => {
    el.classList.toggle('active', !!state.filters[el.dataset.flagPill]);
  });
  // TASK_149: live count on the "In headwind area" chip.
  const hw = wrap.querySelector('[data-flag-pill="headwind_only"] .hw-count');
  if (hw) hw.textContent = String((state.allRows || []).filter(_inHeadwindArea).length);
  // TASK_153: "Act (N)" = stocks in Today's actions (MUST + CONSIDER + Buy ideas).
  const ac = wrap.querySelector('[data-flag-pill="act_only"] .act-count');
  if (ac) ac.textContent = String(_liveActSet().size);
  const pcn = wrap.querySelector('[data-flag-pill="plan_only"] .plan-count');   // 2026-11-14: My plan (N)
  if (pcn) pcn.textContent = String(_planSet().size);
}

// Returns the display name for an account_number using state.allAccounts lookup.
function _acctDisplayName(acctNum) {
  const a = state.allAccounts.find(x => x.account_number === acctNum);
  return a ? (a.display_name || a.account_number) : acctNum;
}

// 2026-12-22, user: today's Done amounts that the positions file does not show yet (acct-room done_buy / done_sell) count in
// what the screen shows as held, marked with a dot. Display only: calls and suggested amounts still come from the file.
function _doneAdj(sym, account) {
  const all = state.acctRoomAll || {};
  let buy = 0, sell = 0;
  for (const n of (account ? [account] : Object.keys(all))) {
    const x = ((all[n] || {}).rows || {})[sym];
    if (x) { buy += Number(x.done_buy) || 0; sell += Number(x.done_sell) || 0; }
  }
  return { buy, sell, net: buy - sell };
}
function _heldNowUsd(v, sym, account) { return Math.max(0, (Number(v) || 0) + _doneAdj(sym, account).net); }
function _curPos(r) { return _heldNowUsd(r.current_position_dollar, r.tos_symbol, ''); }
function _doneMark(sym, account) {
  const d = _doneAdj(sym, account);
  if (!(d.buy > 0 || d.sell > 0)) return '';
  const tip = ['Includes today\u2019s Done, not in your positions file yet', d.buy > 0 ? 'bought ' + _planUsd(d.buy) : '', d.sell > 0 ? 'sold ' + _planUsd(d.sell) : '']
    .filter(Boolean).map(t => '\u2022 ' + t).join('\n');
  return ' <span class="done-adj" style="color:#d97706;font-size:10px;cursor:help;" title="' + escapeHtml(tip) + '">&#9679;</span>';
}

// Returns comma-separated display names for a held_accounts string (account_numbers).
function _heldAccountsDisplay(held) {
  if (!held) return '';
  return held.split(',').map(n => _acctDisplayName(n.trim())).join(', ');
}

// 2026-10-23, user: the POS cell lists each account with its own amount in brackets -- "F-A (3.2k), F-M (6.3k), IRA ($64)".
// Amount = shares held in that account x the current price (the same maths as the Action popup's account lines).
function _posAcctAmt(v) { return _amtK(v); }
function _posBreakdown(r) {
  const px = Number(r.last_price);
  const a = (Array.isArray(r.held_by_account) ? r.held_by_account : []).filter(x => Number(x.qty) > 0);
  if (!(px > 0) || !a.length) return null;
  const rows = a.map(x => ({ name: x.name, qty: Number(x.qty), amt: Number(x.qty) * px }));
  return {
    line: rows.map(x => `${x.name} (${_posAcctAmt(x.amt)})`).join(', '),
    title: ['Held by account:'].concat(rows.map(x => `\u2022 ${x.name}: $${Math.round(x.amt).toLocaleString()} (${Math.round(x.qty).toLocaleString()} sh)`)).join('\n'),
  };
}

// The picked account's own $ in this stock (shares in that account x current price), or null when no account is picked / it holds none.
function _posSelectedAmt(r) {
  const sn = r._ctxAcct || _pickedAccountShort();
  const px = Number(r.last_price);
  if (!sn || !(px > 0)) return null;
  const h = (Array.isArray(r.held_by_account) ? r.held_by_account : []).find(x => x.name === sn);
  return h && Number(h.qty) > 0 ? Number(h.qty) * px : null;
}

function _availableAccounts() {
  const have = new Set();
  for (const r of state.allRows) {
    if (!r.held_accounts) continue;
    for (const a of r.held_accounts.split(',')) {
      const t = a.trim();
      if (t) have.add(t);
    }
  }
  return have;
}

function renderAccountFilter() {
  const sel = $('accountFilter');
  if (!sel) return;
  // Use dedicated accounts list (objects with account_number + display_name).
  // Fall back to scraping raw account_numbers from state.allRows.
  const fallbackNums = state.allAccounts.length ? null : _availableAccounts();
  const accounts = state.allAccounts.length
    ? state.allAccounts
    : Array.from(fallbackNums).map(n => ({ account_number: n, display_name: n }));

  if (state.filters.account && !accounts.some(a => a.account_number === state.filters.account)) {
    state.filters.account = '';
  }
  const cur = state.filters.account;
  // Placeholder reads "Acct" (no separate <label> anymore), same convention
  // as the Sectors/Asset Classes/Styles dropdowns.
  sel.innerHTML = '<option value="">Acct</option>';
  const sorted = [...accounts].sort((a, b) =>
    (a.display_name || a.account_number).localeCompare(b.display_name || b.account_number));
  for (const a of sorted) {
    const o = document.createElement('option');
    o.value = a.account_number;
    o.textContent = a.display_name || a.account_number;
    if (a.account_number === cur) o.selected = true;
    sel.appendChild(o);
  }
}


// 2026-09-10: Trade/Trade2 (renamed from Trade Mode/Non-Strict) + WL (new)
// are 3 independent toggle buttons, not mutually exclusive -- clicking one
// only ever flips its own boolean; matchesBaseFilters ORs whichever are
// active. Shared by syncFilterUi() (init/restore) and all 3 click handlers
// so the pills never fall out of sync with state.filters.
// Toolbar tooltips for the two filter groups: a name line, bullet lines, then the live
// state (ON/OFF, or why the button is being ignored). Rendered by the [data-tip].tip-rich CSS.
const _BTN_TIPS = {
  showHidden: ['Hidden', ['Done, Skipped, hidden, no-action and $0-buy rows']],
  actionableOnlyBtn: ['Actionable', ['Narrows the other stocks under New adds to ones with something to act on', 'Your holdings and the New adds always show']],
  watchlistOnlyBtn: ['WL (waiting list)', ['Unheld buy ideas waiting for better entry timing', 'Technical not yet ready (not BS/BM)', 'Never includes positions you hold']],
  myOnlyBtn: ['My', ['Only the stocks you pinned (📌)', 'Narrows whatever view is on', 'Use the + button to edit the list']],
  prefOnlyBtn: ['Preferred', ['Only your starred buys (★)', 'A star goes away when no Hedgeye list is bullish on the stock', 'Narrows whatever view is on']],
  watchOnlyBtn: ['Watching', ['Only symbols you set an alert on (bell)', 'Narrows whatever view is on']],
};
function _refreshToolbarTips() {
  const f = state.filters;
  const on = { showHidden: f.show_hidden, actionableOnlyBtn: f.actionable_only, watchlistOnlyBtn: f.watchlist_only,
    myOnlyBtn: f.my_only, prefOnlyBtn: f.pref_only, watchOnlyBtn: f.watch_only };
  const ignored = {};
  for (const id in _BTN_TIPS) {
    const b = $(id); if (!b) continue;
    const [name, lines] = _BTN_TIPS[id];
    const ig = ignored[id] || '';
    b.classList.toggle('filter-ignored', !!ig);
    const status = ig ? 'Not used right now: ' + ig : (on[id] ? 'ON - click to turn off' : 'OFF - click to turn on');
    b.setAttribute('data-tip', name + String.fromCharCode(10) + lines.map(l => '• ' + l).join(String.fromCharCode(10))
      + String.fromCharCode(10) + status);
  }
}

function _syncViewButtons() {
  const f = state.filters;
  const set = (id, on) => { const b = $(id); if (b) b.classList.toggle('active', !!on); };
  set('watchlistOnlyBtn', f.watchlist_only);
  set('myOnlyBtn', f.my_only);
  set('prefOnlyBtn', f.pref_only);
  set('actionableOnlyBtn', f.actionable_only);
  set('showHidden', f.show_hidden);
  for (const [id, key] of Object.entries(_VIEW_CHECKS)) { const c = $(id); if (c) c.checked = !!f[key]; }
  _syncShowMenu();
  _refreshToolbarTips();
}
const _VIEW_CHECKS = { chkSell: 'chk_sell', chkBuy: 'chk_buy', chkNew: 'chk_new', chkHold: 'chk_hold', 
  chkHeLow: 'chk_he_low', chkOutTech: 'chk_out_tech', chkOutLow: 'chk_out_low' };
// The Show button turns blue when the ticked boxes differ from the usual view; hover lists what is shown.
function _syncShowMenu() {
  const btn = $('viewChecksBtn');
  if (!btn) return;
  const f = state.filters, names = { chk_sell: 'Sell', chk_buy: 'Buy', chk_new: 'New', chk_hold: 'Hold',
    chk_he_low: 'Hedgeye - Below Trend', chk_out_tech: 'Outside Hedgeye - Technical Buy', chk_out_low: 'Outside Hedgeye - Below Trend' };
  const changed = !(f.chk_sell && f.chk_buy && f.chk_new && f.chk_hold) || f.chk_he_low || f.chk_out_tech || f.chk_out_low;
  btn.style.background = changed ? '#dbeafe' : '';
  btn.style.color = changed ? '#1d4ed8' : '';
  btn.title = 'Showing: ' + (Object.keys(names).filter(k => f[k]).map(k => names[k]).join(', ') || 'nothing');
}
document.addEventListener('click', ev => {
  const d = document.getElementById('viewChecks');
  if (d && d.open && !d.contains(ev.target)) d.open = false;
});

function syncFilterUi() {
  // Sync all UI elements to current state.filters
  const f = state.filters;
  const watchOnly = $('watchOnlyBtn');
  if (watchOnly) {
    watchOnly.classList.toggle('active', !!f.watch_only);
    _refreshToolbarTips();
  }
  const acctFilter = $('accountFilter'); if (acctFilter) acctFilter.value = f.account || '';
  _syncViewButtons();
  const multiSymBtn = $('multiSymBtn');
  if (multiSymBtn) multiSymBtn.classList.toggle('active', !!(f.symbols_multi && f.symbols_multi.length));
  const sym = $('symbolSearch');        if (sym) sym.value = f.symbol_search || '';
  const bp = $('bullProbFilter');       if (bp) bp.value = f.bull_prob_min || 0;
  const ag = $('agreementFilter');      if (ag) ag.value = f.agreement_class || '';
  // 2026-08-31 -- Sector/Asset class/Style dropdowns (all values, not just
  // held) -- same sync-on-load/refresh pattern as Agree above.
  const sf = $('sectorFilter');         if (sf) sf.value = f.sector || '';
  renderIndustryFilter();
  renderAnalystFilter();
  const indf = $('industryFilter');     if (indf) indf.value = f.industry || '';
  const anf = $('analystFilter');       if (anf) anf.value = f.analyst || '';
  const acf = $('assetClassFilter');    if (acf) acf.value = f.asset_class || '';
  const styf = $('styleFilter');        if (styf) styf.value = f.style || '';
  _syncRrSliderUi();
  // conviction segmented
  document.querySelectorAll('#convictionCtrl button').forEach(b => {
    b.classList.toggle('seg-active', b.dataset.conv === f.conviction);
  });
}

// A Source/Account/Symbol/P(up) lookup is a targeted search — the row(s) it
// names shouldn't be silently swallowed by an unrelated toggle (Positions
// Only / Active Only / Actionable Only / Sell / Buy / New / Hold / WL) left on from
// earlier browsing. Reset those to their "show everything" state whenever
// one of the lookup filters is actively set to a non-empty value.
function _resetToggleFiltersForLookup() {
  const f = state.filters;
  f.show_hidden = true;
  f.actionable_only = false;
  f.watch_only = false;
  f.chk_sell = true;
  f.chk_buy = true;
  f.chk_new = true;
  f.chk_hold = true;
  f.watchlist_only = false;
  f.my_only = false;
  f.pref_only = false;
  syncFilterUi();
}

// Visible reminder that column (header funnel) filters are narrowing the grid; click to clear them.
function _updateColFilterChip() {
  const el = $('colFilterChip');
  if (!el) return;
  const keys = Object.keys(state.colFilters || {});
  if (!keys.length) { el.style.display = 'none'; return; }
  const names = keys.map(k => {
    const ic = document.querySelector('.col-filter-ic[data-filter-key="' + k + '"]');
    return ic ? ic.dataset.filterLabel : k;
  });
  el.textContent = '▾ ' + keys.length + ' column filter' + (keys.length === 1 ? '' : 's') + ' ✕';
  el.title = 'Column filters on: ' + names.join(', ') + '. Click to clear them.';
  el.style.display = '';
}

function clearAllFilters() {
  const f = state.filters;
  f.action = ''; f.source = ''; f.side = ''; f.account = ''; f.chk_sell = true; f.chk_buy = true; f.chk_new = true; f.chk_hold = true; f.chk_he_low = f.chk_out_tech = f.chk_out_low = false;
  f.show_hidden = false; f.actionable_only = true; f.watch_only = false;
  f.symbol_search = ''; f.conviction = 'any';
  f.bull_prob_min = 0;
  f.agreement_class = '';
  f.symbols_multi = [];
  f.etfchg_only = false; f.iichg_only = false; f.headwind_only = false; f.act_only = false; f.plan_only = false;
  f.sector = ''; f.style = ''; f.asset_class = ''; f.industry = ''; f.analyst = '';
  f.rr_min = 0; f.rr_max = 100;
  state.colFilters = {};
  _resetHoldToggles();
  const bpEl = $('bullProbFilter'); if (bpEl) bpEl.value = '0';
  const agEl = $('agreementFilter'); if (agEl) agEl.value = '';
  const sfEl = $('sectorFilter'); if (sfEl) sfEl.value = '';
  const indfEl = $('industryFilter'); if (indfEl) indfEl.value = '';
  const anfEl = $('analystFilter'); if (anfEl) anfEl.value = '';
  const acfEl = $('assetClassFilter'); if (acfEl) acfEl.value = '';
  const styfEl = $('styleFilter'); if (styfEl) styfEl.value = '';
  const rrMinEl = $('actRrMin'); if (rrMinEl) rrMinEl.value = '0';
  const rrMaxEl = $('actRrMax'); if (rrMaxEl) rrMaxEl.value = '100';
  _syncRrSliderUi();
  _syncTriggerSourcePills();
  // Reset sort to default actionability order (updateSortIndicators called in renderGrid)
  state.sort = { key: '_priority', dir: -1, type: 'num' };
  // Reset show_hidden -> requires refetch (show_hidden=false excludes acted/suppressed from API)
  syncFilterUi();
  loadActionable();
}

// ---- grid ----
// Helper: render other (non-winning) source actions as inline pills
// ---- source-data hover popover ----
const _srcDataCache = new Map();   // symbol -> { RR:{...}, ETF:{...}, ... }
// F2: lazy MACRO detail cache, keyed "sym@date" (macro_detail/macro_howto are
// no longer shipped with every /api/actionable row — see showMacroPop below).
const _macroDetailCache = new Map();
const _FEED_SRC = ['RR', 'ETF', 'PS', 'SSS', 'GOANY'];

function _saFor(row, src) {
  let sa = row && row.source_actions;
  if (typeof sa === 'string') { try { sa = JSON.parse(sa); } catch (_) { sa = []; } }
  if (!Array.isArray(sa)) return null;
  return sa.find(s => (s.source || s.source_code || '') === src) || null;
}


// Per-code colors shared by Sources and Technical columns — matches Final Call / Portfolio palette.
const ACTION_CODE_COLOR = {
  SA:'#d83a3a',
  SS:'#e07c1a', STM:'#e07c1a', SO:'#e07c1a', SW:'#e07c1a', SWW:'#e07c1a',
  BM:'#2f9e2f', BS:'#2f9e2f',
  BMN:'#1f7af2', BW:'#1f7af2', BSW:'#1f7af2',
};
function _actionCodeColor(disp) {
  return ACTION_CODE_COLOR[disp.code] || (disp.side === 'sell' ? '#d83a3a' : disp.side === 'buy' ? '#2f9e2f' : '#888');
}

// Action color lookup: returns a CSS class from the token palette (actions.js).
// Used to color the "was X" overlay annotation via the act-* CSS utility classes.
function _actionColorCls(act) {
  return actionDisplay(act).colorCls || 'act-neutral';
}
// Aggregate summary-chip groups — S (all sells) / B (all buys) — map onto
// state.filters.action alongside the individual REMOVE/REDUCE/INCREASE/ADD
// values; matched in matchesBaseFilters via _chipAction membership.
const _ACTION_GROUPS = {
  SELL: ['REMOVE', 'REDUCE'],
  BUY:  ['INCREASE', 'ADD'],
};
// Chip bucket for a row — derived from finalCall() so filter pills match
// what the Final Call column actually shows.
// Returns one of: REMOVE | REDUCE | INCREASE | ADD | HOLD | NONE
function _chipAction(row) {
  const fc = finalCall(row);
  if (!fc.feasible) return 'NONE';
  const code = (fc.code || '').toUpperCase();
  if (code === 'SA') return 'REMOVE';
  if (code === 'SS' || code === 'STM' || code === 'SO') return 'REDUCE';
  if (code === 'BM' || code === 'BS') return 'INCREASE';
  if (code === 'BMN') return 'ADD';
  if (fc.side === 'neutral' || code === 'HOLD') return 'HOLD';
  return 'NONE';
}

// Badge color class — mirrors consolidated_action.
function _badgeAction(row) {
  return ((row && row.consolidated_action) || 'NONE').toUpperCase();
}
// Bulleted per-account list (plain text, one "• " line per trading account).
function _acctSizeLines(row) {
  const L = (row && row.account_sizes) || [];
  const lines = L.map(a => `• ${a.name} x${a.mult.toFixed(1)}: min ${_fmtK(a.min)} / max ${_fmtK(a.max)}`
    + ` / unit ${_fmtK(a.unit)} / held ${_fmtK(a.held)}${a.over ? ' (OVER MAX)' : ''}`);
  return lines;
}
function _overMaxTitle(row) {
  return 'Over its per-account max (informational only, does not change the action):\n'
    + _acctSizeLines(row).join('\n');
}


function _sizingStagePill(row) {
  const i = _sizingStageInfo(row);
  if (!i) return '';
  return ' ' + riDrawn('near', 'Near maximum\n\u2022 ' + i.detail
    + '\n\u2022 Information only: the call does not change');
}


// ETF/II source-reason entries carry the shared weekly-bundle snapshot_date
// (e.g. last Sunday's rotation), not the date an intra-week ETFCHG/IICHG
// event actually landed. The row already carries that receipt date via the
// 5-day-lookback etfchg_date/iichg_date fields (api/routers/dash.py) — this
// looks it up so the source badge can show both.
function _srcChangeEventDate(row, srcCode) {
  const sc = (srcCode || '').toUpperCase();
  if (sc === 'ETF') return row.etfchg_date || null;
  if (sc === 'II') return row.iichg_date || null;
  return null;
}

// Source-code abbreviations for the Sources column's tight 2-char label.
// Most codes are legible from their own first 2 chars (RR, PS, II, ETF...);
// a few need an explicit override because the blind slice reads as
// something else entirely -- TOP5 -> "TO" looked like nothing. 2026-08-19
// (user decision "change TO to T5 everywhere"): only overrides listed here.
const _SRC_ABBR = { TOP5: 'T5', MACROSHOW: 'MS', GOANY: 'GA' };
function _srcAbbr(srcCode) {
  const up = (srcCode || '').toString().toUpperCase();
  return _SRC_ABBR[up] || (srcCode || '').toString().slice(0, 2);
}



function _srcReasonsHtml(r) {
  const sources = _sourcesOf(r);
  if (!sources.length) return '';
  const winning = (r.winning_source || '').toString();
  const winner = sources.filter(s => (s.source || s.source_code || '') === winning);
  const others = sources.filter(s => (s.source || s.source_code || '') !== winning);
  others.sort((a, b) =>
    (ACTION_RANK[(b.action || '').toUpperCase()] || 0) -
    (ACTION_RANK[(a.action || '').toUpperCase()] || 0));
  const rows = winner.concat(others).map(s => {
    const srcCode = s.source || s.source_code || '?';
    const src    = escapeHtml(_srcAbbr(srcCode));
    const ic     = actionIcon(s.action);
    const reason = s.reason ? escapeHtml(s.reason) : '';
    const dtRaw  = fmtMD(s.snapshot_date);
    const dt     = dtRaw ? `<span style="font-size:9px;font-weight:400;opacity:0.7;"> (${dtRaw.replace(/^0/, '')})</span>` : '';
    const chgRaw = fmtMD(_srcChangeEventDate(r, srcCode));
    const chg    = (chgRaw && chgRaw !== dtRaw)
      ? `<span style="font-size:9px;font-weight:400;opacity:0.7;"> → ${chgRaw.replace(/^0/, '')}</span>`
      : '';
    const dropPct = _dropPctPillHtml(s);
    // 2026-08-20: winning-source indicator -- same "drove it" black pill
    // the Action popup's driver bullets already use (_actpopDriverBullets),
    // so a row with several source lines shows at a glance which one
    // actually determined the row's action instead of just sorting the
    // winner first with no visual distinction from the others. Shortened
    // to just "D" to save space in the compact grid column.
    // 2026-10-01: no "D" when Technical overrode the winning source (the
    // source points the opposite way from the Final Call) -- the popup
    // gives "drove it" to Technical in that case.
    const _wSide = actionDisplay((s.action || '').toUpperCase()).side;
    const _overridden = !!(r.final_side && _wSide && _wSide !== r.final_side
      && actionDisplay((r.rr_action || '').toUpperCase()).side === r.final_side);
    // 2026-10-09: no "D" when the stop-breach gate downgraded the buy to
    // HOLD -- the stop drove it (popup shows a Stop line), not the source.
    const droveIt = (srcCode === winning && !_overridden && !_stopGated(r))
      ? `<span class="dv-tag drove-it-pill" style="margin-left:3px;" title="Drove the action">D</span>` : '';
    return `<div class="src-reason-line">
      <span class="src-ic" style="color:${ic.color};">${ic.glyph}</span>
      <span class="src-tag">${src}${dt}${chg}</span>${droveIt}
      <span class="src-rsn">${reason}${dropPct}</span>
    </div>`;
  });
  return `<div class="src-reasons">${rows.join('')}</div>`;
}

function _srcTooltip(r) {
  const sources = _sourcesOf(r);
  if (!sources.length) return '';
  const winning = (r.winning_source || '').toString();
  const winner = sources.filter(s => (s.source || s.source_code || '') === winning);
  const others = sources.filter(s => (s.source || s.source_code || '') !== winning);
  others.sort((a, b) =>
    (ACTION_RANK[(b.action || '').toUpperCase()] || 0) -
    (ACTION_RANK[(a.action || '').toUpperCase()] || 0));
  const lines = winner.concat(others).map(s => {
    const isWin = (s.source || s.source_code || '') === winning;
    const src   = s.source || s.source_code || '?';
    const ic    = actionIcon(s.action);
    const act   = (s.action || '').toUpperCase();
    const dtRaw = fmtMD(s.snapshot_date);
    const chgRaw = fmtMD(_srcChangeEventDate(r, src));
    const dt    = (dtRaw || '?') + (chgRaw && chgRaw !== dtRaw ? ` → ${chgRaw}` : '');
    const rsn   = s.reason || '';
    return (isWin ? '✓ ' : '  ') + src + '  ' + ic.glyph + '  ' + act + '  ' + dt + '  ' + rsn;
  });
  return 'ALL SOURCES\n' + lines.join('\n');
}

// ── Pass 1: Conviction ─────────────────────────────────────────────────────
// Count source_actions entries whose action aligns with consolidated_action direction.
// "align" = same sell/buy side (REMOVE/REDUCE/OVER_MAX → sell; INCREASE/ADD → buy).
function _agreeingSources(row) {
  const ca = (row.consolidated_action || '').toUpperCase();
  const isSell = ca === 'REMOVE' || ca === 'REDUCE' || ca === 'OVER_MAX';
  const isBuy  = ca === 'INCREASE' || ca === 'ADD';
  const sources = _sourcesOf(row);
  if (!sources.length) return 0;
  let count = 0;
  for (const s of sources) {
    const sa = (s.action || '').toUpperCase();
    if (s.warning_only) continue;
    if (isSell && (sa === 'REMOVE' || sa === 'REDUCE')) count++;
    else if (isBuy && (sa === 'INCREASE' || sa === 'ADD')) count++;
  }
  return count;
}

// True if any fired rule has positive 20d edge.
function _hasPositiveEdge(row) {
  let fires = row.rules_engine_fires;
  if (typeof fires === 'string') { try { fires = JSON.parse(fires); } catch (_) { fires = []; } }
  if (!Array.isArray(fires) || !fires.length) return false;
  const sc = state.scorecard || {};
  const threshold = (state.convictionProvenEdgeMin != null)
    ? state.convictionProvenEdgeMin : 0.5;
  for (const f of fires) {
    const id = String(f.rule_id || f.id || f);
    if (sc[id] && sc[id].edge_20d != null && Number(sc[id].edge_20d) > threshold) return true;
  }
  return false;
}

// Returns the hidden reason string for a row, or null if not hidden.
// 2026-09-15, user: "for all SELLs I want to see the action/row regardless
// of the amount" -- a reconciled Final Call of SELL (SA/SS/STM) is never
// hidden by the suppressed-reason or AMT$=0 checks below, which exist only
// to silence redundant *buy* noise (ALREADY ESTABLISHED/AT CEILING) or a
// stale $0 buy target. Confirmed cases: ILMN, TXG, OIH.
// 2026-10-19, user-directed: a held stock whose buy signal is only suppressed because the position already meets
// the floor / ceiling stays listed instead of being hidden (2026-11-30: no longer greyed; see _holdReason).
// 2026-10-23, user-directed: "at target" is judged per ACCOUNT when one is picked in
// the Acct dropdown (that account's own floor/max from r.account_sizes), else it means
// every account is there (the server's suppressed_reason; nothing is added).
function _acctSizeFor(r) {
  const sn = r._ctxAcct || _pickedAccountShort();
  return (sn && (r.account_sizes || []).find(x => x.name === sn)) || null;
}
// Returns null (not at target) or {scope: 'every account' | account short name, lines: [...]}.
function _atTargetScope(r) {
  if (!r.held_today || finalCall(r).side === 'sell') return null;
  const as = _acctSizeFor(r);
  if (as) {
    const ca = (r.consolidated_action || '').toUpperCase();
    if ((ca === 'ADD' || ca === 'INCREASE') && as.max > 0 && as.held >= as.max)
      return {scope: as.name, lines: [`${as.name} holds ${fmtUsd(as.held)}`, `its maximum is ${fmtUsd(as.max)}`]};
    return null;
  }
  if (/^AT CEILING/.test(r.suppressed_reason || ''))
    return {scope: 'every account', lines: ['every account is at its maximum', 'judged account by account']};
  return null;
}
// 2026-11-30, user: a short reason under every HOLD badge (replaces greying "at target" rows and the small "At target" label).
// Mirrors the HOLD branches of etl/derive_actionable.py::_compute_final_call; a held REMOVE that shows HOLD is the softened list drop.
// Returns '' when the row is not a HOLD (or an unheld stock with no call at all).
function _holdReason(r) {
  const fc = finalCall(r);
  const noCall = !fc.feasible || fc.confidence === 'none';
  if (noCall) return r.held_today ? 'No signal' : '';
  if (fc.side !== 'neutral') return '';
  const ca = String(r.consolidated_action || '').toUpperCase();
  const tech = String(r.rr_action || '').toUpperCase();
  const techSell = ['SS', 'STM', 'SO', 'REDUCE', 'SA', 'REMOVE'].includes(tech);
  if (!ca || ca === 'NONE') return 'No signal';
  if (ca === 'REMOVE' || ca === 'SA') return r.held_today ? 'Sell on hold · price held up' : 'Not held';
  if (['INCREASE', 'ADD', 'BS', 'BM', 'BMN'].includes(ca)) {
    if (!r.held_today && techSell) return 'Technical says sell · not held';
    if (_atTargetScope(r)) {
      return 'Nothing to buy: you already hold the maximum';
    }
    return 'Waiting for Technical';
  }
  if (!r.held_today) return 'Not held';
  if (['REDUCE', 'SS', 'STM'].includes(ca)) return 'Sell not confirmed';
  return 'Lists say hold';
}

function _holdReasonHtml(r) {
  const why = _holdReason(r);
  // 2026-12-28, user: no hourglass -- the badge already says HOLD; only the "hold enough / maximum" icons stay (they explain $0)
  if (!/hold (enough|the maximum)$/.test(why)) return '';
  let card = r.why_card;
  if (typeof card === 'string') { try { card = JSON.parse(card); } catch (_) { card = null; } }
  const at = _atTargetScope(r);
  const tech = String(r.rr_action || '').toUpperCase();
  const lines = [
    r.consolidated_action ? 'Lists: ' + r.consolidated_action + (r.winning_source ? ' (' + r.winning_source + ')' : '') : 'Lists: no signal',
    'Technical: ' + (tech ? (actionDisplay(tech).label || tech) : 'no signal'),
  ].concat(at ? at.lines : [], card && card.result ? [card.result] : []);
  const tip = why + '\n• ' + lines.join('\n• ');
  const icon = /hold the maximum$/.test(why) ? riDrawn('max', tip) : riDrawn('min', tip);
  return icon;
}
// 2026-12-28, user: ONE amount icon, in the Held / Act$ column, before "Act" (or before the holding when there is no Act
// line). Over the max first, then why the amount is zero (zeroIcon, from the row), then why a HOLD buys nothing, then how
// full (has the minimum / near max).
function _amountIconHtml(row, zeroIcon) {
  if (_isOverMaxOverlay(row)) return riDrawn('over', _overMaxLabel(row) + '\n' + _overMaxTitle(row));
  return zeroIcon || _holdReasonHtml(row) || _sizingStagePill(row).trim();
}
function _heldAtTarget(r) { return !!_atTargetScope(r); }
// All-accounts buy-suppression that doesn't apply to the picked account: keep the row live.
function _acctNotAtTarget(r) {
  return !!_acctSizeFor(r) && /^(ALREADY ESTABLISHED|AT CEILING)/.test(r.suppressed_reason || '') && !_atTargetScope(r);
}
function _hiddenReason(r) {
  if (_heldAtTarget(r) && !r.last_user_action) return null;
  const _isSell = finalCall(r).side === 'sell';
  if (!_isSell && r.suppressed_reason && !_acctNotAtTarget(r)) return 'Hidden: ' + r.suppressed_reason;
  const ua = (r.last_user_action || '').toUpperCase();
  if (ua === 'DONE' || ua === 'SKIPPED' || ua === 'OVERRIDDEN') return 'Acted: ' + ua;
  if (ua === 'SNOOZED' && (!r.snooze_until || r.snooze_until >= state.date)) return 'Acted: SNOOZED';
  if (!r.consolidated_action) return 'No action';
  // picked account: nothing for it to do; no account picked: nothing for ANY account to do
  if (!_isSell && !r._amtUnknown && !(r._amt == null ? r._amtAny : r._amt)) return 'AMT$ = 0';
  const ca = (r.consolidated_action || '').toUpperCase();
  if (ca === 'REMOVE' && !r.held_today) return 'REMOVE – not held';
  return null;
}


function _fcStrength(code) {
  if (!code) return 0;
  var v = _FC_SCALE[('' + code).toUpperCase()];
  return (v !== undefined) ? v : 0;
}


// 2026-08-16: sibling to _gateReasonFor -- same branch order/classifiers,
// crisp per-scenario text for the High/Mixed confidence tiers instead of
// the flat "Sources and Technical align"/"...conflict" the popover used to
// show regardless of which of the several High/Mixed branches actually
// fired. User: "did we add these to tooltip with crisp reasoning/why?" —
// Gate already was (this function's sibling); High/Mixed weren't. Returns
// null when neither tier's scenario matches (falls back to the generic
// text in the caller).
function _highMixedReasonFor(row) {
  var ca  = (row.consolidated_action || '').toUpperCase();
  var rra = (row.rr_action           || '').toUpperCase();
  if (!ca || ca === 'NONE') return null;

  var isHeld      = !!row.held_today;
  var srcIsReduce = (ca === 'REDUCE' || ca === 'SS' || ca === 'STM');
  var srcIsBuy    = (ca === 'INCREASE' || ca === 'BS' || ca === 'BM' || ca === 'ADD' || ca === 'BMN');
  var srcIsAdd    = (ca === 'ADD' || ca === 'BMN');
  var techIsSell    = (rra === 'SS' || rra === 'STM' || rra === 'SO' || rra === 'REDUCE' || rra === 'SA' || rra === 'REMOVE');
  var techIsBuy     = (rra === 'BS' || rra === 'BM' || rra === 'INCREASE');
  var techIsBuyMin  = (rra === 'BMN' || rra === 'ADD');
  var src = (row.winning_source || '').toString().toUpperCase();

  // Live-trigger bypass (RTA only, 2026-09-12) — resolves the buy on its
  // own, no Technical confirmation needed. Checked first, same as the server.
  if (src === 'RTA' && srcIsBuy) {
    return src + ' is a live, same-day trigger — resolves the buy on its own, Technical confirmation not required';
  }
  if (techIsSell) {
    if (!isHeld) return 'Technical says sell, but nothing is held to sell — netted to HOLD';
    if (srcIsReduce) return 'Sources and Technical both say sell — confirmed';
    return 'Technical says sell but Sources doesn’t confirm it — Technical overrides the call, flagged as Mixed';
  }
  if (techIsBuy || techIsBuyMin) {
    if (srcIsReduce) return 'Technical says buy but Sources says reduce — direct conflict, netted to HOLD';
    if (!isHeld && srcIsAdd) return 'Sources and Technical both confirm — starter position';
    if (srcIsBuy) return 'Sources and Technical both confirm buy';
    return 'Technical says buy but Sources isn’t backing it — Technical driving the call alone';
  }
  if (srcIsReduce) return 'Sources says reduce but Technical has no read either way — flagged as Mixed';
  return null;
}


// Two-way signal reasons for the ACTION column's icon: { warn: [...], buy: [...] }.
// warn = amber "argues against this call" reasons; buy = green "argues for /
// confirms this call" reasons. A row can only show one icon color — warn
// takes precedence over buy when both fire (caution wins on conflict).
// Checks are written buy-oriented first (e.g. oversold RSI = supportive)
// then swapped for sell-side rows (2026-08-12) so the color always reflects
// agreement with the row's own Final Call side, not a hardcoded buy
// assumption.
// Checks earnings proximity, VLM, IV/vol caution, RSI, and Rules(edge).
// MACD/MACDH momentum moved out (2026-08-20) to a caret on the grid
// columns themselves — see _macdCaret. No-fired-rules is not itself a
// warning or a buy signal.
// Standalone earnings-proximity check (split out from _signalReasons
// 2026-08-01) — earnings-date risk is a different kind of caution than
// technical/rules signals: it's calendar-driven, not resolved by waiting
// for a better RSI/MACD/IV read, and applies uniformly regardless of the
// direction of the other signals. Returns the days-until-earnings number,
// or null if not within the warning window (mt.earnings_days: NUMERIC
// days-until, decremented daily; -99 sentinel means no data).
function _earningsWarning(row) {
  const ed = row.earnings_days;
  if (ed == null) return null;
  const n = Number(ed);
  if (n >= 0 && n <= 3) return n;
  return null;
}

// 2026-12-26, user: the price drops by about the dividend on the ex-dividend date -- say so (etl/ex_dividend.py). Display only.
function _exDivPill(row) {
  const x = row.ex_div;
  if (!x) return '';
  const md = x.ex_date.slice(5).replace('-', '/');
  const when = x.days > 0 ? 'in ' + x.days + 'd (' + md + ')' : x.days === 0 ? 'today' : 'was ' + md;
  const tip = ['Ex-dividend date ' + when + (x.estimated ? ', estimated from past dates' : '')];
  if (x.amount != null) tip.push('About $' + Number(x.amount).toFixed(2) + ' a share' + (x.pct != null ? ' (' + x.pct + '% of the price)' : '') + (x.estimated || x.days > 0 ? ', may change' : ''));
  tip.push('A price drop of about this much on that day is the dividend, not a loss');
  tip.push('Paid to you as cash if you held it before that date');
  tip.push('Information only: the call does not change');
  return ' ' + riEmoji('💸', tip.map(t => '\u2022 ' + t).join('\n'), x.days >= 0 ? x.days + 'd' : '', '#1d4ed8');
}

// 2026-12-30, user: say it in words where the decision is made (Focus card, Action popup). Display only: the call is unchanged.
function _exDivLineHtml(row) {
  const x = row.ex_div;
  if (!x || x.amount == null) return '';
  const md = x.ex_date.slice(5).replace('-', '/'), amt = '$' + Number(x.amount).toFixed(2) + ' a share';
  let txt = x.paid ? 'Paid ' + amt + ' (ex-dividend ' + md + '). That part of the drop is not a loss.'
    : 'Ex-dividend ' + md + ': about ' + amt + (x.estimated ? ' (estimated)' : '') + '.';
  const sells = ((row.why_card && row.why_card.steps) || []).some(s => s.key === 'technical' && s.tone === 'sell');
  if (x.paid && sells && finalCall(row).side === 'sell') txt += ' The price-based sell may be caused by this payment.';
  return '<div class="ex-div-line" style="margin:4px 0;font-size:12px;font-weight:600;color:#1d4ed8;line-height:1.35;">&#128184; ' + txt + '</div>';
}

function _inHeadwindArea(r) {
  const fl = r && r.driver_flags;
  if (!fl || !fl.length) return false;
  return _areaFlagsFor(r, finalCall(r).side).some(f => f.verdict === 'headwind');
}


// 2026-12-26, user: the price-and-volume mark (dots / crossed circle) is folded into the thumbs. Agreement with the call is a
// reason for; disagreement or a caution tier is a reason against. HOLD / no-call rows read it as for or against buying.
// Grid thumbs and their hover list only -- _signalReasons stays as it was (the score and popup checklist count PVV themselves).
function _pvvReason(row, fcSide) {
  const d = row.pvv_decision;
  const pvvSide = _PVV_BUY_SIDE.includes(d) ? 'buy' : (_PVV_SELL_SIDE.includes(d) ? 'sell' : null);
  if (!pvvSide) return null;
  const info = _PVV_DECISION_INFO[d];
  const agrees = pvvSide === (fcSide === 'sell' ? 'sell' : 'buy');
  const text = 'Price and volume: ' + (_PVV_LABEL[d] || d) + (info ? ' — ' + info.meaning : '');
  return { good: agrees && !_PVV_CAUTION.includes(d), text };
}
// 2026-12-28, user: a reason for the call takes the call's own colour; a reason against it is red on a buy, green on a
// sell. HOLD / no call keep green / red (read as for / against buying).
function _againstColour(side) { return side === 'sell' ? _actColor('BM') : side === 'buy' ? _actColor('SA') : ''; }
function _thumbPillsHtml(row, fc) {
  const called = fc.feasible && fc.confidence !== 'none' && (fc.side === 'buy' || fc.side === 'sell');
  return riReasons(reasonItems(row, called ? fc.side : ''),       // the same list as the Watch box (web/done_glance.js)
                   called ? _actColor(fc.code) : '', called ? _againstColour(fc.side) : '');
}

// 2026-12-23, user: three price-against-volume checks, each its own line when volume is at least 10% higher or lower and price
// moved at least 0.5%. 1 today vs the 20-day average, 2 the week (5-day average volume vs the 20 days before), 3 today vs the
// previous 5 days. Amber = price up on lower volume or down on higher volume; the other two are green (user's colours).
// Display only -- never changes the PVV signal or the Final Call.
function _fadingVolHtml(row, words) {   // words = the Action popup's own [when, lower, higher] per line
  const det = row.pvv_detail || {}, t = det.today || {}, w = det.d5 || {};
  const checks = [       // when, price change, volume change, words for lower volume, for higher, hover text
    ['Today', t.p_roc, t.v_roc, 'volume light', 'volume heavy', 'Today against its 20-day average volume'],
    ['Week', w.p_roc, w.v_avg_roc, 'volume fading', 'volume rising', 'Week: 5-day average volume against the 20 days before'],
    ['Today', t.p_roc, t.v_wk_roc, 'volume below week', 'volume above week', 'Today\u2019s volume against the previous 5 days'],
  ];
  const pct = v => (v == null ? 'n/a' : (v > 0 ? '+' : '') + (Number(v) * 100).toFixed(1) + '%');
  const lines = [], tip = [];
  for (const [i, [gridWhen, p, v, gridLower, gridHigher, what]] of checks.entries()) {
    const [when, lower, higher] = words ? words[i] : [gridWhen, gridLower, gridHigher];
    tip.push(what + ': price ' + pct(p) + ', volume ' + pct(v));
    if (p == null || v == null || Math.abs(p) < 0.005 || Math.abs(v) < 0.10) continue;
    const up = p > 0, less = v < 0;
    const tone = 'color:' + (up === less ? '#b45309' : '#15803d') + ';';
    const mark = '<span style="' + tone + '">', arrow = mark + (up ? '\u25B2' : '\u25BC') + '</span> ';
    const rest = (up ? 'up' : 'down') + ', ' + (less ? lower : higher);
    // arrow and result coloured, the heading words plain; one line each (2026-12-24, user), which the popup never wraps
    lines.push('<div' + (words ? ' style="white-space:nowrap;"' : '') + '>' + arrow + when + ': ' + mark + rest + '</span></div>');
  }
  if (!lines.length) return '';
  tip.push('Information only: the call does not change');
  return '<div style="font-size:9px;font-weight:700;line-height:1.3;cursor:help;margin-top:2px;" title="' + escapeHtml(tip.map(x => '\u2022 ' + x).join('\n')) + '">'
    + lines.join('') + '</div>';
}

// HTML for the Final Call cell (label + confidence badge).
function _finalCallHtml(row) {
  // 2026-12-28, user: bought out / delisted / halted -- no buy or sell signal is shown (etl/not_trading.py).
  if (row.not_trading) {
    return '<span style="display:inline-block;padding:2px 8px;border:1px solid #94a3b8;border-radius:4px;color:#64748b;font-size:10px;font-weight:700;white-space:nowrap;cursor:help;" data-actionpop="'
      + escapeHtml(row.tos_symbol) + '" title="' + escapeHtml(row.not_trading + '.\nBuy and sell signals are hidden. Check the stock before acting.') + '">NOT TRADING</span>';
  }
  var fc = finalCall(row);
  if (!fc.feasible || fc.confidence === 'none') {
    var _thumbsNone = _thumbPillsHtml(row, fc).trim();
    // 2026-10-21, user: the Action popup must open even when there is no action -- the dash is the hover/click target.
    return '<span style="color:#cbd5e1;cursor:help;display:inline-block;padding:2px 12px;" data-actionpop="' + escapeHtml(row.tos_symbol) + '">—</span>'
      + (_thumbsNone ? '<div class="pills-line" style="text-align:center;">' + _thumbsNone + '</div>' : '')   // one line: the cell stacks its children
      + (row.ex_div ? '<div class="pills-line" style="text-align:center;margin-top:2px;">' + _exDivPill(row).trim() + '</div>' : '');
  }
  // TASK_118: low_confidence — sell evidence comes only from rules with a
  // proven-negative historical edge (v_unproven_sell_rules). Annotation only;
  // consolidated_action / final_code are unchanged server-side. 2026-08-15:
  // gated on fc.side === 'sell' — the flag is computed purely from SELL-side
  // fired composites (etl/derive_actionable.py's own comment: "does not
  // touch consolidated_action or any BUY-side logic"), but was being applied
  // to ANY row regardless of side, muting/burying legitimate BUY signals
  // that merely had an unrelated unproven SELL rule also fire in the
  // background (found live: REAL — a real BMN buy, wrongly shown muted with
  // a "LOW CONF — Sell evidence..." badge that doesn't even apply to it).
  // 2026-10-21: a reclaim buy (Technical BUY SOME from a price move back above a recent Trade line) is low confidence too -- muted badge.
  var isLowConf = (!!row.low_confidence && fc.side === 'sell') || (!!row.reclaim_buy && fc.side === 'buy');
  // Badge
  // 2026-08-20: confidence badge (High/Gate/Mixed) removed from display —
  // user: it's after-the-fact from the Final Call decision itself
  // (_compute_final_call), not new information on top of it. fc.confidence
  // still drives the underlying decision logic (untouched); fc.gateReason /
  // _highMixedReasonFor() are no longer read by anything but left in place
  // (cheap, still correct) in case a future feature wants them again.
  // LT-conflict icon below still uses this badge slot.
  var badgeHtml = '';
  // 2026-08-15: LT conflict — a SELL-side Final Call on a symbol with an
  // active conviction HOLD note, OR a BUY-side Final Call on a symbol with
  // an active conviction AVOID note ("don't buy" — mirrors HOLD the other
  // direction, User: "if I have a note saying don't buy, it should do the
  // same for Buy actions"). User: "I need stronger color change... hard to
  // see the change" (the plain 🔭 icon in the SYMBOL cell wasn't loud enough
  // on a SELL ALL). A thick ring around the badge (purple for HOLD, amber for
  // AVOID), on top of whatever color the action already uses, plus the
  // direction icon next to the confidence text (High/Gate/Mixed) —
  // annotation only, the underlying action/color is untouched, this is a
  // visual overlay. (Tried a separate pill + sub-line first; user asked to
  // drop those and fold the icon into the confidence slot instead.)
  var ltPipe = row.conviction_direction === 'PIPELINE';
  var ltAvoid = row.conviction_direction === 'AVOID';
  var ltConflict = !!row.conviction_hold && !ltPipe && fc.side === (ltAvoid ? 'buy' : 'sell');
  if (!!row.conviction_hold && ltPipe && fc.side === 'buy') {
    // 2026-12-09: a Buy-side Final Call on a Pipeline stock = the one you were waiting for (not a conflict)
    var ltPlanIc = riEmoji('📝', 'You were waiting to buy this, and the call now says buy.\n• Your note: ' + (row.conviction_note || ''));
    badgeHtml = badgeHtml ? badgeHtml + ' ' + ltPlanIc : ltPlanIc;
  }
  if (ltConflict) {
    var ltIcon = '<span title="Goes against your own ' + (ltAvoid ? 'avoid' : 'long-term hold') + ' note.&#10;Long-term conviction ' + (ltAvoid ? 'avoid' : 'hold') + ' on file — '
      + escapeHtml(row.conviction_note || '') + '\n\nConflicts with this '
      + (ltAvoid ? 'BUY/ADD/INCREASE' : 'SELL/REDUCE') + ' signal.">' + (ltAvoid ? '🚫' : '🔭') + '</span>';
    badgeHtml = badgeHtml ? badgeHtml + ' ' + ltIcon : ltIcon;
  }
  // 2026-12-15, user: a new add starts at Buy to Min, but the signal may be stronger -- show it.
  if (row.fc_signal_code === 'BM' && fc.side === 'buy' && String(fc.code || '').toUpperCase() === 'BMN') {   // Buy More only; Buy Some still sorts higher but has no tag
    var _sgLbl = 'Buy More';
    var _sgIc = riStartMin('Strong buy signal, but a first purchase starts at the minimum.\n• The Final Call signal is ' + _sgLbl + '\n• Click the badge for why');
    badgeHtml = badgeHtml ? badgeHtml + ' ' + _sgIc : _sgIc;
  }
  // 2026-10-21, user (SNOW): a HOLD whose Technical read is a buy keeps the call but shows a small tag so the buy signal is visible.
  // Display only -- the sources keep the call at HOLD (e.g. a softened SELL ALL).
  if (fc.side === 'neutral' && /^(BS|BM|BMN)$/i.test(String(row.rr_action || ''))) {
    var _tbIc = riTechBuy('Technical sees a buy, but your lists say hold.\n• Technical: ' + String(row.rr_action || '') + '\n• Click the badge for why');
    badgeHtml = badgeHtml ? badgeHtml + ' ' + _tbIc : _tbIc;
  }
  // 2026-12-26, user: LOW CONF sits beside the badge, small; the zero-width holder keeps the badge exactly where it was.
  var lowConfSide = isLowConf
    ? '<span style="display:inline-block;position:relative;width:0;vertical-align:middle;"><span style="position:absolute;left:6px;top:-7px;font-size:7px;line-height:7px;font-weight:700;color:#b45309;text-align:left;cursor:help;" title="Sell evidence comes only from unproven rules or sources with no measured edge (SSS/RR/ETF) — cross-check before acting">LOW<br>CONF</span></span>' : '';
  // 2026-12-25, user: the ▼TD / ▼TN pill is off the grid (the call already takes the break into account; the red row edge stays)
  var earningsDays = _earningsWarning(row);
  var earningsPill = earningsDays != null
    ? ' ' + riEmoji('📅', 'Earnings in ' + earningsDays + ' days.\n• Calendar risk, separate from technical and rules signals', earningsDays + 'd', '#6d28d9')
    : '';
  // 2026-12-26, user: reasons for / against show as 👍 / 👎 + count; hover lists them (#sourcePop).
  var signalPill = _thumbPillsHtml(row, fc);
  var subIcon = badgeHtml ? '<div style="font-size:9px;line-height:1.4;text-align:center;margin-top:3px;">' + badgeHtml + '</div>' : '';
  // 2026-08-15: user asked for the action badge on its own centered line,
  // with everything else (stop/earnings/signal pills, confidence text,
  // LOW CONF) moved to line(s) below instead of crowding the same line.
  // 2026-08-16: rich hover popover (data-actionpop + _showDataPop, same
  // mechanism as PVV/signal popovers) replaces the old plain `title`
  // attribute -- user: "instead of repeating what I see for action (SELL
  // SOME) it should say how it got there." See _buildActionPopHtml().
  var badgeLine = '<div style="text-align:center;white-space:nowrap;">'
    + _actBtnHtml(row, '', ' data-actionpop="' + escapeHtml(row.tos_symbol) + '"', 'cursor:help;') + lowConfSide
    + '</div>';
  // 2026-09-03, user: "Sell Overage ... should be one of the input[s]
  // like Sources, Technicals, Macro ... should not drive the main
  // action" -- OVER_MAX used to REPLACE the badge outright (see
  // etl/derive_actionable.py::_compute_final_call, gate 1, now removed);
  // the badge always shows the real consolidated_action/rr_action-driven
  // Final Call now, and over-max is just another informational pill
  // alongside stop/earnings/signal, not a badge override.
  var exDivPill = _exDivPill(row);
  // 2026-09-02, user: "supporting signals and caution signals are not
  // centered when they are by themselves in that line" -- each of
  // stopPill/earningsPill/signalPill carries its own leading space (a
  // separator for when more than one is present); with only the LAST one
  // present, that stray leading space became part of the centered text
  // content and text-align:center dutifully centered THAT (space+icon),
  // visibly shifting the lone icon right. .trim() drops only the outer
  // leading/trailing space, leaving the separator between two-or-more
  // pills intact.
  // Follow-up (still user-reported, "bottom two are not aligned"): that
  // wasn't the whole story -- .stop-pill/.dontbuy-warn-pill/.earnings-
  // warn-pill/.buy-signal-pill (web/actionable.html) all carry their own
  // margin-left:4px as a same-line separator from a PRECEDING pill. A
  // lone pill still gets that 4px on its left only, asymmetrically
  // widening the box text-align:center centers -- same rightward-shift
  // symptom as the leading-space bug, different cause, and .trim() alone
  // can't touch a CSS margin. .pills-line's own CSS zeroes it on
  // whichever pill ends up first (see web/actionable.html), so a lone
  // pill is never shifted while 2nd/3rd pills keep their separation.
  var pillsLine = (earningsPill || exDivPill || signalPill)
    ? '<div class="pills-line" style="text-align:center;margin-top:2px;">' + (earningsPill + exDivPill + signalPill).trim() + '</div>'
    : '';
  return badgeLine + pillsLine + subIcon;
}


// 'sell' | 'buy' | null. Renamed from _agreementDir (TASK_120): the old name
// implied 2-of-3 agreement but the logic was really "no dissent" — a single
// signal with the other two silent/neutral qualified. Now requires >= 2 of
// the 3 columns (MACRO / Sources / Technical) to point the same way AND zero
// columns opposing before calling it agreement. 2026-09-02: the grid's own
// "3W" ▼3/▲3 column was dropped (see git history) -- this now only feeds
// the "3-Way" row in the Final-Call side panel checklist.
function _threeWayAgreement(row) {
  const m = (row.macro_value || '').toUpperCase();
  const s = (row.consolidated_action || '').toUpperCase();
  const t = (row.rr_action || '').toUpperCase();
  const sellVotes = (_MACRO_SELL.has(m) ? 1 : 0) + (_SRC_SELL.has(s) ? 1 : 0) + (_TECH_SELL.has(t) ? 1 : 0);
  const buyVotes  = (_MACRO_BUY.has(m)  ? 1 : 0) + (_SRC_BUY.has(s)  ? 1 : 0) + (_TECH_BUY.has(t)  ? 1 : 0);
  if (sellVotes >= 2 && buyVotes === 0) return 'sell';
  if (buyVotes  >= 2 && sellVotes === 0) return 'buy';
  return null;
}


// Fired composite rule ids from rules_engine_fires (same parsing as
// firesCellHtml, kept separate so the sort path doesn't depend on rendering).
function _firedRuleIds(row) {
  let fires = row.rules_engine_fires;
  if (typeof fires === 'string') { try { fires = JSON.parse(fires); } catch (_) { fires = []; } }
  if (!Array.isArray(fires)) return [];
  return fires.map(f => String((f && (f.rule_id || f.id)) || f));
}

// Sum of edge_20d across fired composites present in state.scorecard, or
// null when none of the row's fired rules have a scorecard entry yet.
function _netEdge(row) {
  const sc = state.scorecard || {};
  let sum = 0, any = false;
  for (const id of _firedRuleIds(row)) {
    const s = sc[id];
    if (s && s.edge_20d != null) { sum += Number(s.edge_20d); any = true; }
  }
  return any ? sum : null;
}

// Ordering only (never displayed): the picked account's amount, else the largest single account's, for
// actionable rows; current position $ for HOLD/NONE rows.
function _dollarsAtStake(row) {
  const a = _chipAction(row);
  const isActionable = a !== 'HOLD' && a !== 'NONE';
  const amt = row._amt == null ? row._amtAny : row._amt;
  return Math.abs(Number(isActionable ? amt : _curPos(row)) || 0);
}

// Fallback "edge" for rows with no scored fired composites: the buysell SEQ
// (same vocabulary the old tier-3 sort used) normalized to [-1, 1] against
// its observed range (SA=21 highest, -1 = infeasible/none) then halved to
// [-0.5, +0.5] — deliberately smaller than a single real proven rule's edge
// (typically |edge_20d| >= 1) so unscored rows sit inside the scored cluster
// near 0 rather than out-ranking or under-ranking genuinely scored rows.
function _fallbackEdge(row) {
  var fc = finalCall(row);
  var code = (fc.code || '').toUpperCase();
  if (code === 'OVER_MAX') code = 'SO';
  var seqMap = state.buysellSeq || {};
  var seq = (seqMap[code] !== undefined) ? seqMap[code] : -1;
  var norm = Math.max(-1, Math.min(1, seq / 21));
  return norm * 0.5;
}

function _dollarWeightedScore(row) {
  const dollars = _dollarsAtStake(row);
  const netEdge = _netEdge(row);
  const edge = netEdge != null ? netEdge : _fallbackEdge(row);
  return edge * Math.log10(1 + dollars);
}




// "Near-equal score" threshold for the Watchlist band's NEW-first tiebreak
// (see renderGrid's watchRows sort) — roughly half a buysell-SEQ step at a
// typical $10k-$50k position, per _fallbackEdge/_dollarWeightedScore's scale.
const _NEW_TIEBREAK_EPS = 0.15;

const _TIER_SELLALL   = 1e11;  // Tier -1 (2026-10-03, user): SELL ALL on a held position, always first, by $ at stake
const _TIER_SELL      = 1e8;   // Tier 1: credible SELLs on held positions, by $ at stake
const _TIER_BUY       = 1e6;   // Tier 2: buys past the gate, sub-ranked by agreement (2a/2b/2c)
const _TIER_HOLD      = 1e4;   // Tier 3: HOLD / mixed / no-action, dollar-weighted edge
const _TIER_WATCHLIST = 0;     // Watchlist band: gated unheld ADD/BMN rows, dollar-weighted
                                // edge UNscaled — deliberately sits in a narrow band around 0,
                                // well clear of Tier 3 (1e4 ± ~150) and Bottom (-1e6 ± ~20) so
                                // gated rows stay contiguous in the sorted list with no overlap.
const _TIER_BOTTOM    = -1e6;  // Bottom: low_confidence-only sells / infeasible / suppressed
// _BUY_SUBTIER_STEP (2a/2b/2c as a hard outer tier) retired 2026-08-15 —
// agreement is now a small additive term inside _buyTradabilityScore
// instead of a wall that could bury a clean entry below a merely-agreed-on
// mediocre one. See _buyTradabilityScore's header comment.

// 2026-08-19 (user decision): Tier 1 (credible held sells) sub-ranked 1a/1b
// by whether trig_action (rules-engine trend/trade read, BuySell vocab) also
// confirms bearish. A sell where Sources AND the rules engine both agree
// (e.g. dropped from a list AND the trend line is breaking down) is more
// convicted than a sell driven by Sources alone (e.g. dropped from a list
// while the trend still looks fine) — should rank above it regardless of
// dollar size. 1e7 sits well inside the 1e6-1e8 gap between Tier 2 (buys)
// and Tier 1's own $-at-stake range (real positions run well under $1e6),
// so 1a-with-small-$ always outranks 1b-with-large-$ but never spills into
// an adjacent tier.
const _TIER_SELL_CONFIRMED = 1e7;
const _TREND_TRADE_BEARISH = ['SA', 'STM', 'SS'];

function _computePriority(row) {
  // Tier -1: SELL ALL on a held position goes above everything, including stop breaches.
  // 2026-10-28, user: LOW CONF no longer demotes a sell -- the badge stays, the user decides.
  var _fcTop = finalCall(row);
  if (row.held_today && _fcTop.feasible && String(_fcTop.code || '').toUpperCase() === 'SA'
      && !row.suppressed_reason) {
    return _TIER_SELLALL + _dollarsAtStake(row);
  }
  // 2026-11-09, user: a stop breach no longer ranks a row (flag only, since 2026-10-26) -- it sorts by its Final Call.
  var fc = finalCall(row);
  // Bottom: a low_confidence sell (TASK_118), an infeasible Final Call, or a
  // suppressed row sinks below every real tier regardless of dollars — still
  // ordered internally by dollar-weighted score. low_confidence sells are
  // never "credible" (Tier 1) — this check runs first so they land here
  // instead. 2026-08-15: low_confidence gated on fc.side === 'sell' — it's
  // computed purely from SELL-side fired composites (see _finalCallHtml's
  // comment on isLowConf) and was wrongly burying legitimate BUY rows that
  // merely had an unrelated unproven SELL rule also fire in the background.
  // 2026-10-28, user: low_confidence no longer sinks a sell to Bottom (badge only).
  if (!fc.feasible || row.suppressed_reason) {
    return _TIER_BOTTOM + _dollarWeightedScore(row);
  }

  // Watchlist band: unheld ADD/BMN rows whose Technical isn't entry-ripe
  // (row._watchlisted, set by the caller via _buyNoiseGated before this runs)
  // collapse below Tier 3 instead of flooding Tier 2.
  if (row._watchlisted) {
    return _TIER_WATCHLIST + _dollarWeightedScore(row);
  }

  // TASK_122 Tier 1: a credible SELL on a HELD position — sub-ranked 1a/1b
  // by whether trig_action also confirms bearish (see _TIER_SELL_CONFIRMED
  // above), then by $ at stake desc within each sub-tier. (low_confidence
  // sells already routed to Bottom above, so every sell that reaches here
  // is "credible" per the spec's definition.)
  if (row.held_today && fc.side === 'sell') {
    var trigConfirms = _TREND_TRADE_BEARISH.indexOf((row.trig_action || '').toUpperCase()) !== -1;
    return _TIER_SELL + (trigConfirms ? _TIER_SELL_CONFIRMED : 0) + _dollarsAtStake(row);
  }

  // TASK_122 Tier 2: a BUY that passed the technical gate (never watchlisted
  // — held buys are never gated; unheld buys only reach here when
  // _buyNoiseGated already said no), sub-ranked 2a/2b/2c by how many of
  // Technical/Sources/MACRO agree. 2026-08-15: within each 2a/2b/2c group,
  // ranked by _buyTradabilityScore (how clean the entry looks right now —
  // see that function's header comment) instead of plain dollar size —
  // "bring the most tradable stock to the top". 2026-08-15: agreement is no
  // longer an outer tier here either — folded into _buyTradabilityScore
  // itself as a small bonus (see that function), so this is one flat
  // ranking across every buy, not agreement-group-then-tradability. Dollar-
  // weighted edge drops to a *0.01 tiebreak, only decisive on an exact
  // tradability-score tie (score range ~[-3,+21] * 10 vs dollarWeightedScore's
  // own "well under a few hundred" range, so tradability always wins short
  // of a tie).
  if (fc.side === 'buy') {
    // 2026-08-27 -- Trade Mode only: PVV-confirmed buys sub-ranked above
    // everything else within Tier 2 -- BUY_DIP highest, other confirmed
    // bullish PVV reads (_PVV_BUY_SIDE) next, NO_ACTION/unconfirmed last --
    // mirrors etl/export_trade_mode.py's own Buys sort exactly (see that
    // module's docstring on keeping the two in sync). Off (the general
    // grid, Trade Mode not active) stays pixel-identical to before: pure
    // tradability-score ranking, untouched. Bonuses (2000/1000) dwarf
    // tradability's own max contribution (~210, score range ~[-3,+21]*10)
    // so a PVV tier always wins over score, same guarantee the Python sort
    // makes via tuple ordering. User: "Bring BUY_DIP stocks to the top in
    // Buys." -> "NO ACTION ones are coming in the middle." -> "EX: XLRE &
    // FWONK should be below ETSY."
    // 2026-10-28, user: within the same Final Call action, sort by Tradability Score descending. The PVV
    // grouping bonus (BUY_DIP first) is gone -- PVV is already a +-3 term inside the score.
    // 2026-10-03 (user): BUY MORE above BUY SOME above BUY TO MIN. The gaps (1000) are bigger than the
    // whole score range (-24..27, x10 = about 510 wide) so the action always comes first.
    const _bc = String(fc.code || '').toUpperCase();
    const codeBonus = _bc === 'BM' ? 2000 : (_bc === 'BS' ? 1000 : 0);
    // 2026-11-08 (Spec 12 B1/B4): the Tradability Score and the PVV boost are gone -- buys sort by action, then dollar-weighted edge.
    // 2026-11-09, user: Trade2 rows sort by (1) price above BOTH the Trade and Trend lines first, then (2) the Technical
    // action (BM > BS > BMN > other), then (3) lowest Risk Range position (nearest LRR). Max 890 stays under the 1000 action gap.
    if (_isTradeModeDiffBuy(row)) {
      const px = Number(row.last_price), td = Number(row.trade_line_value), tn = Number(row.trend_line_value);
      const above = row.last_price != null && row.trade_line_value != null && row.trend_line_value != null
        && px > td && px > tn;
      const tech = { BM: 2, BS: 1, BMN: 0 }[String(row.rr_action || '').toUpperCase()];
      const rr = row._rrPos != null ? (100 - Math.max(0, Math.min(100, row._rrPos))) * 0.9 : 0;
      return _TIER_BUY + codeBonus + (above ? 500 : 0) + (tech != null ? 100 * tech + 100 : 0) + rr;
    }
    return _TIER_BUY + codeBonus + _dollarWeightedScore(row);
  }

  // TASK_122 Tier 3: HOLD / mixed / no-action — dollar-weighted edge desc.
  return _TIER_HOLD + _dollarWeightedScore(row);
}

// True if `src` drove this row OR appears among its other sources.
// Sources that carry a short side. Side = sign of that source's own weight (Bullish/Top-5 long = +, Bearish/short = -).
// A source "has a short side" when at least one loaded row carries a negative weight for it (data-driven, no fixed list).
function _srcHasShort(src) {
  return !!src && (state.allRows || []).some(r => { const sa = _saFor(r, src); return sa && sa.weight < 0; });
}
function _srcSide(row, src) {
  const sa = _saFor(row, src);
  if (!sa || sa.weight == null || sa.weight === 0) return '';
  return sa.weight > 0 ? 'long' : 'short';
}
// Show the Long/Short radios only for a sided source; reset to All whenever the source changes.
function _syncSideFilter() {
  const w = $('sideFilter');
  if (!w) return;
  const on = _srcHasShort(state.filters.source);
  if (!on) state.filters.side = '';
  w.hidden = !on;
  const v = state.filters.side || '';
  w.querySelectorAll('input').forEach(i => { i.checked = i.value === v; });
}
function _rowHasSource(row, src) {
  if (!src) return true;
  if ((row.winning_source || '') === src) return true;
  return _sourcesOf(row).some(s => (s.source || s.source_code || '') === src);
}

// Normalized weight delta for `src` on this row — per-source default sort key.
function _renderSourcePop(el, sym, src, feed, loading) {
  if (_srcPopEl !== el) return;
  const pop = $('sourcePop');
  if (!pop) return;
  const row = state.rows.find(r => r.tos_symbol === sym);
  const sa = _saFor(row, src);
  const kv = [];
  let saActionHtml = '';
  if (sa) {
    if (sa.action) {
      const saAct = (sa.action || '').toUpperCase();
      const saDisp = actionDisplay(saAct);
      const saText = actionText(saDisp) || saAct;
      const saCls = (saDisp.colorCls || 'act-neutral') + '-tint';
      saActionHtml = `<span class="act-badge act-badge-sm ${saCls}" style="font-size:10px;">${escapeHtml(saText)}</span>`;
    }
    if (sa.weight != null)       kv.push(['Weight', formatNum(sa.weight)]);
    if (sa.prev_weight != null)  kv.push(['Prev wt', formatNum(sa.prev_weight)]);
    if (sa.weight_delta != null) kv.push(['&#916;', formatNum(sa.weight_delta)]);
  }
  const f = feed && feed[src];
  if (f && f.snapshot_date) kv.push(['Snapshot', f.snapshot_date]);
  const feedKv = [];
  if (src === 'RR' && f) {
    feedKv.push(['Buy Trade', formatNum(f.buy_trade)], ['Sell Trade', formatNum(f.sell_trade)]);
  } else if (src === 'ETF' && f) {
    feedKv.push(['BRR', formatNum(f.brr)], ['TRR', formatNum(f.trr)]);
  } else if (src === 'PS' && f) {
    feedKv.push(['Rank', formatNum(f.rank)]);
  } else if (src === 'GOANY' && f) {
    feedKv.push(['Status', f.status || ''],
                ['Entry price', formatNum(f.entry_price)],
                ['Total return', f.total_return == null ? '' : formatNum(f.total_return) + '%'],
                ['Date added', f.date_added || '']);
  } else if (src === 'SSS' && f) {
    feedKv.push(['Pct Delta', fmtPct(f.pct_delta)],
                ['Analyst Rank', (f.anlst_best_idea_rank == null ? '' : f.anlst_best_idea_rank)]);
  }
  let html = '<div class="sp-title">' + escapeHtml(src) + '</div><table>';
  if (saActionHtml) {
    html += '<tr><td class="k">Action</td><td class="v">' + saActionHtml + '</td></tr>';
  }
  for (const [k, v] of kv) {
    html += '<tr><td class="k">' + k + '</td><td class="v">' + escapeHtml(v) + '</td></tr>';
  }
  const showFeed = feedKv.length || (loading && _FEED_SRC.indexOf(src) >= 0);
  if (showFeed) {
    html += '<tr><td class="sp-sec" colspan="2">Feed</td></tr>';
    if (loading && !feedKv.length) {
      html += '<tr><td class="k" colspan="2">loading...</td></tr>';
    }
    for (const [k, v] of feedKv) {
      html += '<tr><td class="k">' + k + '</td><td class="v">' + escapeHtml(v) + '</td></tr>';
    }
  }
  if (sa && sa.reason) {
    html += '<tr><td class="sp-sec" colspan="2">Reason</td></tr>' +
            '<tr><td colspan="2" style="white-space:normal;">' + escapeHtml(sa.reason) + '</td></tr>';
  }
  html += '</table>';
  pop.innerHTML = html;
  pop.style.display = 'block';
  const rect = el.getBoundingClientRect();
  let top = rect.bottom + 4;
  if (top + pop.offsetHeight > window.innerHeight - 8) {
    top = Math.max(8, rect.top - pop.offsetHeight - 4);
  }
  let left = rect.left;
  if (left + pop.offsetWidth > window.innerWidth - 8) {
    left = Math.max(8, window.innerWidth - pop.offsetWidth - 8);
  }
  pop.style.top = top + 'px';
  pop.style.left = left + 'px';
}

async function showSourcePop(el) {
  const sym = el.dataset.sym;
  const src = el.dataset.src;
  if (!sym || !src) return;
  _srcPopEl = el;
  _renderSourcePop(el, sym, src, _srcDataCache.get(sym), !_srcDataCache.has(sym));
  if (!_srcDataCache.has(sym)) {
    let data = {};
    try {
      data = await fetchJson('/api/actionable/source-data?symbol=' +
        encodeURIComponent(sym) + '&date=' + encodeURIComponent(state.date || ''));
    } catch (_) { data = {}; }
    _srcDataCache.set(sym, data);
    _renderSourcePop(el, sym, src, data, false);
  }
}

// F2: lazy-fetch the heavy MACRO detail/how-to on first hover, cached by
// "sym@date" (same pattern as showSourcePop/_srcDataCache above).
async function showMacroPop(el, r) {
  const sym = r.tos_symbol || '';
  const key = sym + '@' + (state.date || '');
  if (_macroDetailCache.has(key)) {
    _showDataPop(el, _buildMacroPopHtml(Object.assign({}, r, _macroDetailCache.get(key))));
    return;
  }
  _showDataPop(el, _buildMacroPopHtml(r, true)); // "Loading…" placeholder
  let detail;
  try {
    detail = await fetchJson('/api/actionable/macro-detail?symbol=' +
      encodeURIComponent(sym) + '&date=' + encodeURIComponent(state.date || ''));
  } catch (_) {
    detail = { macro_detail: null, macro_howto: null };
  }
  _macroDetailCache.set(key, detail);
  _showDataPop(el, _buildMacroPopHtml(Object.assign({}, r, detail)));
}







// _initSidePanels() (per-panel collapse/expand wiring for #actSidePanel
// .sp-hdr headers) REMOVED (2026-09-01, user request: "remove the side
// panel from actionable screen altogether") -- #actSidePanel no longer
// exists.

function initEcoBarClick() {
  ['rrTape1'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('click', (e) => {
      const chip = e.target.closest('.rr-chip[data-sym]');
      if (!chip) return;
      const sym = chip.dataset.sym;
      const r   = state.rows.find(row => row.tos_symbol === sym)
               || { tos_symbol: sym, as_of_date: state.date };
      openDrilldown(r);
    });
  });
}

// ---- rich Vol popover -------------------------------------------------------
function _decodeVolumeSpike(FF) {
  // Reproduces Excel: FH = RIGHT("0000000000" & FG & REPT("0",9-LEN(FG)), 10)
  // Source of truth: etl/derive_cat_atomic_input.py::_decode_vs (Python).
  // Step 1: right-pad fgStr to >=9 chars; Step 2: prepend 10 zeros; Step 3: last 10.
  if (FF == null || FF === 0) return null;
  const FG = Math.abs(Number(FF));
  const fgStr = FG.toFixed(2);
  const reptPad = Math.max(0, 9 - fgStr.length);
  const FH = ('0000000000' + fgStr + '0'.repeat(reptPad)).slice(-10);
  const nv = s => { const n = parseInt(s, 10); return isNaN(n) ? 0 : n; };
  return { FI: nv(FH.slice(0,2)), FJ: nv(FH.slice(2,5)),
           FL: nv(FH.slice(5,7)), FM: nv(FH.slice(8,10)) };
}

function _macdColor(v) {
  if (v == null) return '';
  const n = Number(v);
  if (n >  0.5) return '#15803d';   // strong bull  — green-700
  if (n >  0)   return '#4ade80';   // mild bull    — green-400
  if (n < -0.5) return '#b91c1c';   // strong bear  — red-700
  if (n <  0)   return '#f87171';   // mild bear    — red-400
  return '#6b7280';                  // flat         — gray-500
}
// 2026-08-20: MACD momentum direction used to only show up as a "MACD
// momentum strengthening/weakening" line in the Action popup's caution/
// confirm signals (_signalReasons) — moved here instead, as a caret right
// on the MACD/MACDH grid columns themselves, so it's visible without
// opening the popup. MACDH's sign IS the direction (positive = MACD rising
// above its own signal line; <=0 = falling below it — same convention
// _signalReasons used); MACD's raw level doesn't carry direction on its
// own, so both columns mirror the same MACDH-derived caret.
function _macdCaret(macdhVal) {
  if (macdhVal == null) return '';
  const mv = Number(macdhVal);
  const up = mv > 0;
  return `<span style="margin-left:2px;color:${_macdColor(mv)};" `
    + `title="MACD momentum ${up ? 'strengthening' : 'weakening'} (MACDH ${mv.toFixed(2)})">${up ? '▲' : '▼'}</span>`;
}
function _rsiColor(v) {
  if (v == null) return '';
  const n = Number(v);
  if (n >= 70) return '#b91c1c';    // overbought   — red-700
  if (n >= 60) return '#f97316';    // elevated     — orange-500
  if (n <= 30) return '#15803d';    // oversold     — green-700
  if (n <= 40) return '#4ade80';    // low          — green-400
  return '#6b7280';                  // neutral      — gray-500
}

function _buildVolPopHtml(r) {
  const fmtV = v => v != null ? Number(v).toLocaleString() : '—';
  const fmtR = v => v != null ? Number(v).toFixed(2) + '×' : '—';
  const fmtN = v => v != null ? Number(v).toFixed(2) : '—';
  const fmtP = v => v != null ? Number(v).toFixed(1) + '%' : '—';
  const dir = r.rvol != null && r.rvol_prior != null && r.rvol_prior > 0
    ? (r.rvol / r.rvol_prior > 1.05 ? '▲' : r.rvol / r.rvol_prior < 0.95 ? '▼' : '→') : '';
  const dirCls = dir === '▲' ? 'color:#16a34a' : dir === '▼' ? 'color:#dc2626' : 'color:#888';
  const vs = _decodeVolumeSpike(r.a_volume_spike);
  const rows = [
    // 2026-08-21: "(d ÷ 10d)" added per user -- clarifies RVOL is today's
    // daily volume (hist_tw.volume, loaded fresh every day) over the 10-day
    // average, not a weekly figure -- the "W_" in the source Excel's
    // W_Vlm_Expn_Ratio formula name is just that tab's naming prefix, not a
    // weekly time window (see etl/derive_v2.py's mirrored formula comment).
    ['Rel Vlm (RVOL, d ÷ 10d)', fmtR(r.rvol)],
    ['Prior Day RVOL',   fmtR(r.rvol_prior)],
    ['vs Prior',         dir ? `<span style="${dirCls}">${dir}</span>` : '—'],
    ['Volume',           fmtV(r.w_volume || r.volume)],
    ['Proj Volume',      fmtV(r.vlm_projected)],
    ['Avg Vlm 10d',      fmtV(r.volume_avg_10d)],
    ['Avg Vlm 3m',       fmtV(r.volume_avg_3m)],
    ['Vlm vs 3m Avg',    fmtP(r.vlm_3m_pct)],
    ['Vlm Rate Chg',     fmtN(r.volume_rate_change)],
    ['Vlm Signal',       r.vlm_desc || '—'],
    ['Vlm Action',       r.vlm_action ? _vlmActionLabel(r.vlm_action) : '—'],
  ];
  let html = '<div class="sp-title">Volume</div><table>';
  for (const [k, v] of rows)
    html += `<tr><td class="k">${k}</td><td class="v">${v}</td></tr>`;
  if (vs && vs.FI > 60) {
    const dir = (r.a_volume_spike || 0) >= 0 ? '↑' : '↓';
    const spikeStr = vs.FI === 0 ? '—' : vs.FI <= 15 ? 'Minor' : vs.FI <= 35 ? 'Mild' : vs.FI <= 60 ? 'Moderate' : vs.FI <= 80 ? 'Strong' : 'Extreme';
    const priceStr = vs.FJ === 0 ? '—' : `${dir} ${vs.FJ <= 100 ? 'Small' : vs.FJ <= 300 ? 'Moderate' : vs.FJ <= 600 ? 'Large' : 'Sharp'}`;
    const volStr   = vs.FL === 0 ? '—' : vs.FL <= 25 ? 'Low' : vs.FL <= 50 ? 'Moderate' : vs.FL <= 75 ? 'Elevated' : 'High';
    const daysStr  = vs.FM === 0 ? '—' : vs.FM === 1 ? '1 day' : `${vs.FM} days`;
    html += '<tr><td class="sp-sec" colspan="2">Vlm Spike (decoded)</td></tr>';
    html += '<tr><td colspan="2" style="font-size:9px;color:#94a3b8;padding:1px 4px 4px;">TOS unusual volume event: how big, price direction, volatility, when it occurred</td></tr>';
    html += `<tr><td class="k">Spike Strength</td><td class="v">${spikeStr}</td></tr>`;
    html += `<tr><td class="k">Price Move</td><td class="v">${priceStr}</td></tr>`;
    html += `<tr><td class="k">Volatility</td><td class="v">${volStr}</td></tr>`;
    html += `<tr><td class="k">Days Ago</td><td class="v">${daysStr}</td></tr>`;
  }
  return html + '</table>';
}

// ---- rich IV popover --------------------------------------------------------
function _buildIvPopHtml(r) {
  const fmtP = v => v != null ? Number(v).toFixed(1) + '%' : '—';
  const fmtN = v => v != null ? Number(v).toFixed(1) : '—';
  const iv  = r.imp_volatility != null ? r.imp_volatility * 100 : null;
  const hv  = r.hv             != null ? r.hv             * 100 : null;
  // 2026-10-17: iv_to_hv_discount is empty for every symbol, so fall back to the IV/HV ratio shown in the row below
  // (d_iv_to_hv: 2.0 = options priced at twice the actual move -> rich 100%; 0.9 -> cheap 10%).
  const _ratio = r.d_iv_to_hv != null ? Number(r.d_iv_to_hv) : null;
  const dc  = r.iv_to_hv_discount != null ? r.iv_to_hv_discount
            : (_ratio != null && isFinite(_ratio) && _ratio > 0 ? (1 - _ratio) * 100 : null);
  const dcStr = dc != null
    ? (Math.abs(dc) < 0.5 ? '<span style="color:#64748b">fair</span>'
      : (dc > 0 ? '<span style="color:#16a34a">cheap ' : '<span style="color:#dc2626">rich ') +
        Math.abs(dc).toFixed(1) + '%</span>')
    : '—';
  const ivpVal = r.iv_percentile != null ? Math.round(Number(r.iv_percentile)) : null;
  const ivpColor = window._ivpBarColor ? window._ivpBarColor(ivpVal) : '#333';
  const ivpHtml = ivpVal != null
    ? `<span style="color:${ivpColor};font-weight:700;">${ivpVal}</span>`
    : '—';
  const rows = [
    ['IVP (IV Rank)',    ivpHtml],
    ['HV (Hist Vol)',    fmtP(hv)],
    ['IV (Impl Vol)',    fmtP(iv)],
    ['IV/HV Status',    dcStr],
    ['HV Percentile',   fmtN(r.hv_percentile)],
    ['Range Compress',  fmtN(r.range_compression)],
    ['IV/HV Ratio',     r.d_iv_to_hv != null ? Number(r.d_iv_to_hv).toFixed(3) : '—'],
  ];
  let html = '<div class="sp-title">Volatility</div><table>';
  for (const [k, v] of rows)
    html += `<tr><td class="k">${k}</td><td class="v">${v}</td></tr>`;
  return html + _volSpikePopRows(r) + '</table>';
}

// 2026-10-29: "Spike studies" section of the IV popup (drv_vol_spike -- the user's TOS A_IV_Spikes / A_HV_Spike).
function _volSpikePopRows(r) {
  if (r.vs_iv_ratio == null && r.vs_hv_ratio == null) return '';
  const st = r._vs_state || _volSpikeState(r);
  const pct = v => (Number(v) >= 0 ? '+' : '') + Number(v).toFixed(1) + '%';
  const col = { 'IV stress': '#b91c1c', 'IV spiked': '#92400e', 'HV spiked': '#6b21a8', 'IV normalized': '#155e75', 'None': '#64748b' }[st];
  const d = n => n != null ? n + ' trading day' + (Number(n) === 1 ? '' : 's') + ' ago' : '—';
  const row = (k, v) => `<tr><td class="k">${k}</td><td class="v">${v}</td></tr>`;
  let h = '<tr><td class="sp-sec" colspan="2">Spike studies (TOS)</td></tr>';
  h += row('State', `<span style="color:${col};font-weight:700;">${st === 'None' ? 'No spike' : st}</span>`);
  if (r.vs_iv_ratio != null) h += row('IV ratio', Number(r.vs_iv_ratio).toFixed(2));
  if (r.vs_iv_spike_ago != null) h += row('Last IV spike', d(r.vs_iv_spike_ago));
  if (r.vs_iv_norm_ago != null) h += row('Last IV normalized', d(r.vs_iv_norm_ago));
  if (r.vs_hv_ratio != null) h += row('HV ratio', Number(r.vs_hv_ratio).toFixed(2));
  if (r.vs_hv_spike_ago != null) h += row('Last HV spike', d(r.vs_hv_spike_ago));
  if (r.vs_px_chg_5d != null) h += row('Price, 5 days', pct(r.vs_px_chg_5d));
  const sc = state.factorScorecard || {};
  const me = sc['IV spike state|' + _VS_BUCKET[st]], base = sc['IV spike state|No IV spike'];
  if (me && base && me.avg_fwd_20d != null && base.avg_fwd_20d != null)
    h += `<tr><td colspan="2" style="font-size:9px;color:#64748b;white-space:normal;">History: next 20 days averaged ${pct(me.avg_fwd_20d)} after this state vs ${pct(base.avg_fwd_20d)} with no IV spike (n=${me.n}). Information only.</td></tr>`;
  return h;
}


function initSourcePopover() {
  const body = $('actBody');
  if (!body) return;
  let _hideT = null;   // short grace period so the mouse can cross the gap between the cell and the Action popup
  const _onOver = (e) => {
    clearTimeout(_hideT);
    const el = e.target.closest('[data-srcpop]');
    if (el && el.dataset.src) { showSourcePop(el); return; }
    const volEl = e.target.closest('[data-volpop]');
    if (volEl) {
      const r = state.rows.find(x => x.tos_symbol === volEl.dataset.sym);
      if (r) _showDataPop(volEl, _buildVolPopHtml(r));
      return;
    }
    const ivEl = e.target.closest('[data-ivpop]');
    if (ivEl) {
      const r = state.rows.find(x => x.tos_symbol === ivEl.dataset.sym);
      if (r) _showDataPop(ivEl, _buildIvPopHtml(r));
      return;
    }
    const scoresEl = e.target.closest('[data-scorespop]');
    if (scoresEl) {
      const r = state.rows.find(x => x.tos_symbol === scoresEl.dataset.scorespop);
      if (r) _showDataPop(scoresEl, _buildScoresPopHtml(r));
      return;
    }
    const macroEl = e.target.closest('[data-macropop]');
    if (macroEl) {
      const r = state.rows.find(x => x.tos_symbol === macroEl.dataset.macropop);
      if (r) showMacroPop(macroEl, r);
      return;
    }
    const notesEl = e.target.closest('[data-notespop]');
    if (notesEl && notesEl.dataset.notespop) {
      const nr = state.rows.find(x => x.tos_symbol === notesEl.dataset.notespop);
      showNotesPop(notesEl, notesEl.dataset.notespop, nr && nr.company_name);
      return;
    }
    const liveEl = e.target.closest('[data-livepop]');
    if (liveEl) {
      const r = state.rows.find(x => x.tos_symbol === liveEl.dataset.livepop);
      if (r) _showDataPop(liveEl, _buildLivePopHtml(r));
      return;
    }
    const pvvEl = e.target.closest('[data-pvvpop]');
    if (pvvEl) {
      const r = state.rows.find(x => x.tos_symbol === pvvEl.dataset.pvvpop);
      if (r) _showDataPop(pvvEl, _buildPvvPopHtml(r));
      return;
    }
    const actionEl = e.target.closest('[data-actionpop]');
    if (actionEl) {
      const r = state.rows.find(x => x.tos_symbol === actionEl.dataset.actionpop);
      // V2 redesign (driver-first layout, see _buildActionPopHtmlV2) is now
      // the default. Rollback escape hatch: `localStorage.setItem('actionPopV2','0')`
      // in the browser console. Drop this branch + _buildActionPopHtml once
      // V2 is validated in the field.
      if (r) {
        _showDataPop(actionEl, _actionPopV2Enabled() ? _buildActionPopHtmlV2(r) : _buildActionPopHtml(r));
        if (_actionPopV2Enabled()) _actpopLoadNotes(r.tos_symbol);
        if (_actionPopV2Enabled() && typeof _actpopAlignStopBanner === 'function') _actpopAlignStopBanner();
      }
      return;
    }
    const sizeEl = e.target.closest('[data-sizepop]');
    if (sizeEl) {
      // 2026-12-28, user: on an amount icon, show only the icon's own hover, not the size box on top of it
      if (e.target.closest('[data-ri]')) { hideSourcePop(); return; }
      const r = state.rows.find(x => x.tos_symbol === sizeEl.dataset.sizepop);
      if (r) _showDataPop(sizeEl, _buildSizePopHtml(r, sizeEl.dataset.sizeacct, sizeEl.dataset.sizenote));
      return;
    }
  };
  const _onOut = (e) => {
    if (e.relatedTarget && e.relatedTarget.closest('[data-srcpop],[data-volpop],[data-ivpop],[data-macropop],[data-scorespop],[data-notespop],[data-pvvpop],[data-livepop],[data-signalpop],[data-actionpop],[data-sizepop]')) return;
    // 2026-10-22, user: an Action popup stays open while the mouse is on it.
    if (_popInteractive()) {
      if (e.relatedTarget && e.relatedTarget.closest('#sourcePop')) return;
      clearTimeout(_hideT); _hideT = setTimeout(hideSourcePop, 200);
      return;
    }
    hideSourcePop();
  };
  body.addEventListener('mouseover', _onOver);
  body.addEventListener('mouseout', _onOut);
  const _pop = $('sourcePop');
  if (_pop) {
    _pop.addEventListener('mouseenter', () => clearTimeout(_hideT));
    _pop.addEventListener('mouseleave', (e) => {
      if (!_popInteractive()) return;
      if (e.relatedTarget && e.relatedTarget.closest && e.relatedTarget.closest('[data-actionpop]')) return;
      clearTimeout(_hideT); _hideT = setTimeout(hideSourcePop, 120);
    });
  }
}

// ---- TASK_66: bull_prob cell renderer ----
// Shows probability as a percent with color coding.
// Agreement badge: green dot = high agreement (≥0.7), amber = mixed (0.4–0.7), red = split (<0.4).
function _bullProbCellHtml(r) {
  const prob = r.bull_prob;
  if (prob == null) return '<span style="color:#cbd5e1;font-size:10px;">—</span>';
  const pct = Math.round(Number(prob) * 100);
  const probColor = pct >= 65 ? '#16a34a' : pct >= 50 ? '#d97706' : '#dc2626';
  const agr = r.bull_agreement;
  let agrBadge = '';
  if (agr != null) {
    const agrVal = Number(agr);
    const agrColor = agrVal >= 0.7 ? '#16a34a' : agrVal >= 0.4 ? '#d97706' : '#dc2626';
    const agrTitle = `Signal agreement: ${Math.round(agrVal * 100)}% of signals bullish`;
    agrBadge = `<span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${agrColor};margin-left:3px;vertical-align:middle;" title="${agrTitle}"></span>`;
  }
  return `<span style="font-weight:700;font-size:11px;color:${probColor};">${pct}%</span>${agrBadge}`;
}

// ---- TASK_69: agreement_class cell renderer ----
// Colors: agree_bull=green, agree_bear=red, split_tech_bull=amber, split_tech_bear=orange, neutral=slate.
// Edge badge loaded from v_agreement_scorecard (stored in state.agreementScorecard).
const _AGR_LABEL = {
  agree_bull:      'Bull',
  agree_bear:      'Bear',
  split_tech_bull: 'SplTB',
  split_tech_bear: 'SplTSB',
  neutral:         'Neutral',
};
const _AGR_COLOR = {
  agree_bull:      '#16a34a',
  agree_bear:      '#dc2626',
  split_tech_bull: '#d97706',
  split_tech_bear: '#ea580c',
  neutral:         '#94a3b8',
};
function _agreementCellHtml(r) {
  const cls = r.agreement_class;
  if (!cls) return '<span style="color:#cbd5e1;font-size:10px;">—</span>';
  const lbl = _AGR_LABEL[cls] || cls;
  const color = _AGR_COLOR[cls] || '#64748b';
  // Edge badge from scorecard (populated after /api/rules/agreement-scorecard loads)
  let edgeBadge = '';
  if (state.agreementScorecard && state.agreementScorecard[cls] != null) {
    const e = Number(state.agreementScorecard[cls]);
    const eColor = e > 0.5 ? '#16a34a' : e < -0.5 ? '#dc2626' : '#d97706';
    const eSign = e >= 0 ? '+' : '';
    edgeBadge = `<span style="font-size:9px;color:${eColor};margin-left:3px;" title="Avg fwd 20d for ${cls}: ${eSign}${e.toFixed(2)}%">${eSign}${e.toFixed(1)}</span>`;
  }
  return `<span style="font-size:10px;font-weight:700;color:${color};" title="${cls}">${lbl}</span>${edgeBadge}`;
}

// ---- PVV (Price/Volume/Volatility) cell renderer ----
// Informational-only decision badge; hover shows the 4-bucket detail table
// (same data-XXXpop / _showDataPop mechanism as MACRO/Vol/Scores popovers).
// 2026-08-16 revision (user-directed, dip-buyer philosophy): plain "BUY" is
// gone -- BUY_LRR only fires when price is at LRR; NO_ACTION ("no confirmed
// setup") replaces WATCH everywhere, including the Neutral/no-outlook
// fallback; BUY_WATCH/SELL_WATCH are new caution tiers. "WATCH" itself is
// retired as a decide_pvv() output but kept below so already-derived
// historical drv_pvv rows (past dates, pre-2026-08-16) still render instead
// of falling through to the unknown-code default. Sort order (ascending =
// most-actionable first): BUY_LRR, BUY_DIP, SELL, SELL_WATCH, BUY_WATCH,
// REDUCE, TRIM, AVOID, WATCH, NO_ACTION, then no-row last.
const _PVV_RANK = {
  BUY_LRR: 0, BUY_DIP: 1, SELL: 2, SELL_WATCH: 3, BUY_WATCH: 4,
  REDUCE: 5, TRIM: 6, AVOID: 7, WATCH: 8, NO_ACTION: 9,
};
function _pvvRank(decision) {
  return (decision != null && _PVV_RANK[decision] != null) ? _PVV_RANK[decision] : 10;
}
// Reuses the existing act-badge classes rather than inventing new CSS.
// -fill (solid background + white text), not -tint (2026-09-02, user:
// "change action button similar to Action button in Action column") --
// _finalCallHtml's ACTION badge (fcDisp) uses the same -fill family, so a
// PVV decision now reads with the same visual weight as the reconciled
// ACTION call, not a lighter/secondary-looking outline badge.
const _PVV_CLASS = {
  BUY_LRR:    'act-buy-strong-fill',
  BUY_DIP:    'act-buy-fill',
  BUY_WATCH:  'act-buy-fill',
  SELL:       'act-sell-strong-fill',
  SELL_WATCH: 'act-sell-fill',
  REDUCE:     'act-sell-fill',
  TRIM:       'act-sell-weak-fill',
  AVOID:      'act-sell-weak-fill',
  WATCH:      'act-neutral-fill',
};
// 2026-12-22, user: today's price / volume / volatility reading in plain words, under the PVV signal in the column itself.
const _PVV_PLAIN = {
  STRONG_BULL: 'Strong rise', OVEREXT_BULL: 'Overheated', WEAK_BULL: 'Weak rise', BEAR_DIV: 'Rise not supported',
  STRONG_BEAR: 'Strong selling', MILD_BEAR: 'Mild selling', DRIFT: 'Quiet drift', BEAR_LEAN: 'Weak selling, nerves up',
  NEUTRAL: 'Price flat',
};
function _pvvPlainHtml(r, beside) {   // beside: on the same line as the signal (the grid); else under it (the popup)
  const sig = ((r.pvv_detail || {}).today || {}).sig, t = _PVV_PLAIN[sig];
  if (!t) return '';
  return `<div style="font-size:9px;line-height:1.2;color:#64748b;${beside ? '' : 'margin-top:2px;'}cursor:help;" data-pvvpop="${escapeHtml(r.tos_symbol || '')}">${t}</div>`;
}
// 2026-12-24, user: the signal and the price words side by side; they wrap only if the column has no room
const _pvvTopHtml = (badge, r) => '<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:2px 3px;">' + badge + _pvvPlainHtml(r, true) + '</div>';
function _pvvCellHtml(r) {
  const decision = r.pvv_decision;
  if (!decision || decision === 'NO_ACTION') {
    return _pvvTopHtml(`<span style="color:#cbd5e1;font-size:10px;" data-pvvpop="${escapeHtml(r.tos_symbol || '')}">—</span>`, r) + _fadingVolHtml(r);
  }
  const cls = _PVV_CLASS[decision] || 'act-neutral-fill';
  // 2026-09-02, user: "remove _ from actions" -- any decision code not
  // explicitly relabeled above (e.g. BUY_DIP) falls through to the raw DB
  // code; strip underscores from THAT fallback so it never shows raw
  // "BUY_DIP" on the badge, present or future.
  const label = _PVV_LABEL[decision] || decision.replace(/_/g, ' ');
  return _pvvTopHtml(`<span class="act-badge ${cls}" data-pvvpop="${escapeHtml(r.tos_symbol)}" `
       + `style="font-size:10px;padding:1px 5px;cursor:help;">${escapeHtml(label)}</span>`, r) + _fadingVolHtml(r);
}
// ── TASK_153: LIVE column + "Today's actions" panel ───────────────────────
// Data = GET /api/actionable/live (etl/derive_live_advice.py): the latest saved
// live check merged with the frozen night plan. Display only -- nothing here
// changes the Final Call, AMT$ or any size. docs/live_advice_logic.md.
const _LIVE_SIG = {
  TRIM_TO_MAX:    { label: 'TRIM→MAX', cls: 'act-sell-strong-tint', rank: 0 },
  SELL_ALL:       { label: 'SELL ALL',      cls: 'act-sell-strong-tint', rank: 0 },
  TRIM:           { label: 'TRIM',          cls: 'act-sell-tint',        rank: 1 },
  SELL_SOME:      { label: 'SELL SOME',     cls: 'act-sell-tint',        rank: 1 },
  DIP_BUY_STRONG: { label: 'DIP BUY',       cls: 'act-buy-strong-tint',  rank: 2 },
  BUY_BACK:       { label: 'BUY BACK',      cls: 'act-buy-tint',         rank: 3 },
  BUY_IDEA:       { label: 'BUY IDEA',      cls: 'act-buy-tint',         rank: 3 },
  DIP_BUY_LIGHT:  { label: 'dip buy',       cls: 'act-neutral-tint',     rank: 4, light: true },
  WAIT:           { label: 'WAIT',          cls: 'act-neutral-tint',     rank: 5 },
};
const _LIVE_TIER_IDX = { MUST: 0, CONSIDER: 1, BUYIDEA: 2, INFO: 3 };
const _LIVE_TIER_LABEL = { MUST: 'Do today', CONSIDER: 'Consider', BUYIDEA: 'Buy idea', INFO: 'Info only' };
state.live = { data: null, bySym: {}, act: new Set(), showAll: false, panelOpen: null };

// 2026-11-20: the picked account's own numbers per stock (Builder plan maths): what it holds, the most this stock can still be bought (Stk Room $), the room left
// in its buckets (Room Left $) and the planned buy still to do. Information only. Columns are hidden until an account is picked in the Acct box.
state.acctRoom = { short: '', data: null };
state.acctRoomAll = {};   // 2026-11-29: every account's acct-room data (a grid row shows its own account's figures)
state.planAll = {}; state.planAllBuyers = new Set(); state.planIn = {};      // no-account mode: every account's plan lines by stock; planIn = accounts that pick it
function _pickedAccountShort() {
  if (!state.filters.account) return '';
  const a = (state.allAccounts || []).find(x => x.account_number === state.filters.account);
  return (a && a.short_name) || '';
}
// The account the plan columns and Plan labels are about: the one picked in Acct, else the only account that has an active plan (so they always appear together)
function _roomAccountShort() {
  return _pickedAccountShort();       // 2026-11-20, user: the plan columns belong to an account, so they show only when one is picked
}
async function _fetchAcctHeader() {
  try { state.acctHeader = await fetchJson('/api/builder/header' + (state.date ? '?date=' + encodeURIComponent(state.date) : '')); }
  catch (e) { console.warn('account header unavailable:', e); state.acctHeader = {}; }
  // 2026-12-10, user: Today = the dashboard's figure beside the account checkboxes: live prices, plus the pre-market /
  // after-hours move of the shares held (same rule as web/macro_areas.js::_acctExtMove).
  state.acctChangeExt = {};
  try {
    const dq = state.date ? '&date=' + encodeURIComponent(state.date) : '';
    const d = await fetchJson('/api/portfolio/summary?latest_prices=true' + dq);
    const sum = {}, missing = {};
    (d.by_account || []).forEach(a => {
      const tag = a.account_tag || a.account;
      if (a.value_change_dollar == null) missing[tag] = true; else sum[tag] = (sum[tag] || 0) + Number(a.value_change_dollar);
    });
    Object.keys(missing).forEach(t => { delete sum[t]; });
    state.acctChange = sum;
    const day = (d.pricing === 'live' && d.live_date) || d.snapshot_date || null;
    try {
      const [ext, ma] = await Promise.all([fetchJson('/api/cockpit/ext-quotes'), fetchJson('/api/macro-areas' + (state.date ? '?date=' + encodeURIComponent(state.date) : ''))]);
      const em = ext.rows || {};
      const area = ((ma && ma.areas) || []).find(a => a.area_key === 'accounts');
      const acc = {};
      ((area && area.members) || []).forEach(m => {
        const e = em[m.symbol];
        if (!e || m.qty == null || e.ref == null || !e.d || !day || !m.account_group) return;
        if (e.sess === 'PRE' ? !(e.d > day) : e.d !== day) return;
        const o = acc[m.account_group] || (acc[m.account_group] = { move: 0, sess: {} });
        o.move += Number(m.qty) * (e.px - e.ref); o.sess[e.sess] = true;
      });
      state.acctChangeExt = acc;
    } catch (e) { /* no extended-hours figure: the day's change shows alone */ }
  } catch (e) { console.warn('account change unavailable:', e); state.acctChange = {}; }
}
// Is there a planned buy of this stock in `acct` (default: the picked account, else any account)?
function _plannedBuy(sym, acct) {
  const only = acct || _pickedAccountShort();
  return Object.entries(state.acctHeader || {}).some(([a, h]) => (!only || a === only)
    && (h.lines || []).some(l => l.side === 'BUY' && l.sym === sym));
}
// An account's header line (2026-11-30, user), all on ONE line: today's change, held, cash, then PLAN (cash and asset type
// bars), then the SECTORS bars. The CALLS group (sell calls, stocks over their max) was removed the same day.
// Whole numbers only; what does not fit is cut off and listed on hover. Returns [{text, red, green}] ([] = nothing known).
function _hdrRound(v) { const n = Number(v) || 0; return Math.abs(n) >= 1000 ? Math.round(n / 1000) * 1000 : Math.round(n); }
function _hdrUsd(v) {
  const n = _hdrRound(v), a = Math.abs(n);
  return (n < 0 ? '-$' : '$') + (a >= 1000 ? Math.round(a / 1000) + 'K' : a);
}
function _acctHeaderParts(account) {
  const h = (state.acctHeader || {})[account];
  if (!h) return [];
  const parts = [], active = h.state === 'active';
  const change = (state.acctChange || {})[account];
  if (change != null) {
    const x = (state.acctChangeExt || {})[account], tot = change + (x ? x.move : 0);
    const kinds = x ? Object.keys(x.sess) : [];
    const lbl = kinds.length > 1 ? 'Extended-hours' : kinds[0] === 'PRE' ? 'Pre-market' : 'After-hours';
    parts.push({ text: 'Today ' + (tot >= 0 ? '+' : '') + _hdrUsd(tot), red: tot < 0, green: tot > 0,
      tip: x ? _hdrTip(["Today's change + " + lbl.toLowerCase(), "Day's change " + _hdrUsd(change), lbl + ' move ' + _hdrUsd(x.move),
        'Deposits and withdrawals left out']) : undefined });
  }
  if (h.held != null) parts.push({ text: 'Held ' + _hdrUsd(h.held) });
  parts.push({ text: 'Cash ' + _hdrUsd(h.cash) });
  // PLAN group: everything that comes from the account's active Builder plan
  const plan = (text, red) => parts.push({ group: 'PLAN', text, red });
  if (!active) plan(h.state === 'draft' ? 'draft only, not active' : 'none');
  else if (h.cash_plan != null) parts.push(_cashBarPart(h));
  const names = { 'Fixed Income': 'Bonds' };
  for (const x of (active && h.assets) || []) parts.push(_bucketBarPart('PLAN', names[x.cls] || x.cls, names[x.cls] || x.cls, x));
  if (h.stale) parts.push({ text: '⚠ Positions out of date', red: true });     // not tied to the plan: first group
  // SECTORS: after the asset bars (2026-11-30, user), one bar per sector limit, over first, then the least room
  const stocks = ((active && h.assets) || []).find(x => x.cls === 'Equities');
  const stocksFree = stocks ? stocks.plan - stocks.held - (stocks.planned || 0) + (stocks.selling || 0) : null;
  const stocksNote = free => (stocksFree == null || stocksFree >= free ? ''
    : stocksFree < 1000 ? 'But Equities has nothing free' : 'But Equities has only ' + _hdrUsd(stocksFree) + ' free');
  for (const x of [...((active && h.sectors) || [])].sort((a, b) => (a.plan - a.held) - (b.plan - b.held))) {
    if (x.plan > 0 || x.held > 0 || x.planned > 0) {
      parts.push(_bucketBarPart('SECTORS', x.name, _SECTOR_SHORT[x.name] || x.name, x, stocksNote));
    }
  }
  return parts;
}
function _hdrTip(lines) { return escapeHtml(lines.map((t, i) => (i ? '• ' : '') + t).join('\n')); }
// 2026-11-30, user: cash bar, drawn like the bucket bars -- grey = cash the plan keeps, green = extra above it (red = short),
// blue underneath = extra going to planned buys (after planned sales), tick = what the plan keeps.
function _cashBarPart(h) {
  const cash = Math.max(0, Number(h.cash) || 0), keep = Math.max(0, Number(h.cash_plan) || 0);
  const total = side => (h.lines || []).filter(l => l.side === side).reduce((s, l) => s + (Number(l.amount) || 0), 0);
  const buys = total('BUY'), sells = total('SELL'), extra = Math.max(0, cash - keep);
  const used = Math.min(extra, Math.max(0, buys - sells));
  const bar = _gridBar(Math.min(cash, keep), [[keep, cash, _BAR_C.add], [cash, keep, _BAR_C.over]], [[keep, keep + used]],
    keep, Math.max(cash, keep));
  const inv = _hdrRound(cash) - _hdrRound(keep);
  const left = cash + sells - buys - keep;
  const tip = _hdrTip(['Cash ' + _hdrUsd(cash), 'Plan keeps ' + _hdrUsd(keep),
    inv < 0 ? 'Short of the plan by ' + _hdrUsd(-inv) : 'Extra to invest ' + _hdrUsd(inv),
    'Planned buys ' + _hdrUsd(buys) + (sells ? ', planned sales ' + _hdrUsd(sells) : ''),
    left < 0 ? 'Planned buys exceed the extra by ' + _hdrUsd(-left) : 'Not yet assigned ' + _hdrUsd(left)]);
  const html = `<span title="${tip}">Cash ${bar} ${_barFigures(inv < 0 ? _hdrUsd(inv) : 'Inv ' + _hdrUsd(inv),
    inv < 0 ? '#b91c1c' : inv > 0 ? '#15803d' : '#334155')}</span>`;
  return { group: 'PLAN', html, text: `Cash: keep ${_hdrUsd(keep)}, Inv ${_hdrUsd(inv)}` };
}
// 2026-11-30, user: header bars drawn like the Builder's grid bars. Thick grey = held (up to the plan), thin green = room to
// buy, thin red = over the plan, thin blue underneath = planned buys (past the held part) or sales (the end of it), black
// tick = the plan. Any part drawn is at least 3px.
const _BAR_W = 56, _BAR_H = 22;      // 22px: room strip at the top, planned strip at the bottom, clear space between
const _BAR_C = { held: '#94a3b8', add: '#16a34a', over: '#dc2626', plan: '#2563eb', track: '#f1f0ec' };   // add = room to buy
// fill = end of the thick part; thin = [[from, to, colour]]; under = [[from, to]]; all in dollars, `reach` = the largest one.
function _gridBarParts(fill, thin, under, tickAt, reach) {
  const x = v => Math.max(0, v) / ((reach || 1) * 1.08) * _BAR_W;     // a little room past the longest part, as in the Builder
  const part = (from, to, color, top, height) => {
    if (!(to > from)) return null;
    const width = Math.max(3, x(to) - x(from));
    return { left: Math.min(x(from), _BAR_W - width), width, color, top, height };
  };
  const parts = [part(0, fill, _BAR_C.held, 1, 7)].concat(thin.map(t => part(t[0], t[1], t[2], 2.5, 4)),
    under.map(u => part(u[0], u[1], _BAR_C.plan, 15.5, 4))).filter(Boolean);
  return { parts, tick: tickAt > 0 ? Math.max(0, x(tickAt) - 1) : null };
}
function _gridBar(fill, thin, under, tickAt, reach) {
  const b = _gridBarParts(fill, thin, under, tickAt, reach);
  const parts = b.parts.map(p => `<span style="position:absolute;left:${p.left.toFixed(1)}px;top:${p.top}px;`
    + `width:${p.width.toFixed(1)}px;height:${p.height}px;border-radius:2px;background:${p.color};"></span>`).join('');
  const tick = b.tick == null ? '' : `<span style="position:absolute;left:${b.tick.toFixed(1)}px;top:-2px;width:2px;`
    + `height:${_BAR_H + 4}px;background:var(--text-1,#1c1917);"></span>`;
  return `<span style="display:inline-block;position:relative;width:${_BAR_W}px;height:${_BAR_H}px;vertical-align:middle;`
    + `margin:0 3px;border-radius:3px;background:${_BAR_C.track};">${parts}${tick}</span>`;
}
function _bucketBar(plan, held, buys, sells) {
  const h = Math.abs(plan - held) < 1000 ? plan : held;      // a gap under $1,000 is drawn as full
  return _gridBar(Math.min(h, plan), [[h, plan, _BAR_C.add], [plan, h, _BAR_C.over]],
    [[h, h + buys], [h - Math.min(sells, h), h]], plan, Math.max(plan, h + buys));
}
// The figure(s) beside a bar, level with its strips: `top` beside the room strip, `bottom` (optional) beside the planned one.
function _barFigures(top, color, bottom) {
  return `<span style="display:inline-block;vertical-align:middle;height:${_BAR_H}px;font-size:9px;line-height:10px;">`
    + `<span style="display:block;color:${color};">${top}</span>`
    + (bottom ? `<span style="display:block;margin-top:${_BAR_H - 20}px;color:${_BAR_C.plan};">${bottom}</span>` : '') + '</span>';
}
// One bucket (asset type or sector): the bar, then what remains (plan - held; negative = over). Hover lists the dollars.
function _bucketBarPart(group, name, label, x, note) {
  const plan = Math.max(0, Number(x.plan) || 0), held = Math.max(0, Number(x.held) || 0);
  const buys = Math.max(0, Number(x.planned) || 0), sells = Math.max(0, Number(x.selling) || 0);
  const full = Math.abs(plan - held) < 1000;
  const room = full ? 0 : _hdrRound(plan - held);     // round the difference, so it agrees with Can Buy $ (2026-12-01)
  const figure = full ? '$0' : (room > 0 ? '+' : '') + _hdrUsd(room);
  const free = plan - held - buys + sells;
  const tip = [name, 'Plan ' + _hdrUsd(plan), 'Held ' + _hdrUsd(held),
    full ? 'Remaining: none (full)' : (room < 0 ? 'Over the plan by ' + _hdrUsd(-room) : 'Remaining ' + _hdrUsd(room)),
    'Planned buys ' + _hdrUsd(buys), 'Planned sales ' + _hdrUsd(sells),
    free <= -1000 ? 'After planned trades: over by ' + _hdrUsd(-free) : 'Free after planned trades ' + _hdrUsd(Math.max(0, free))];
  const extra = note && free >= 1000 ? note(free) : '';
  if (extra) tip.push(extra);
  const color = room < 0 ? '#b91c1c' : room > 0 ? '#15803d' : '#334155';
  // 2026-12-01, user: two small figures beside the bar -- top (beside the room strip) what remains, bottom (beside the blue
  // strip) the planned buys with what is still free for other stocks, as Can Buy $ shows them, or by how much they go past the
  // limit; or the planned sale
  const unplanned = plan - held - buys;
  let after = '', under = '';
  if (buys >= 1000) {
    const rest = unplanned <= -1000 ? `(over ${_hdrUsd(-unplanned)})` : `(free ${unplanned < 1000 ? '$0' : _hdrUsd(unplanned)})`;
    after = `${_hdrUsd(buys)} ${rest}`;
    under = `${_hdrUsd(buys)} <span style="color:${unplanned <= -1000 ? '#b91c1c' : '#64748b'};">${rest}</span>`;
  } else if (sells >= 1000) {
    after = `sell ${_hdrUsd(sells)}`;
    under = after;
  }
  const html = `<span title="${_hdrTip(tip)}">${escapeHtml(label)} ${_bucketBar(plan, held, buys, sells)} `
    + `${_barFigures(figure, color, under)}</span>`;
  return { group, html, text: `${name} ${figure}${after ? ' ' + after : ''}` };
}
const _SECTOR_SHORT = { 'Consumer Staples': 'Staples', 'Consumer Discretionary': 'Discr', 'Information Technology': 'Tech',
  'Health Care': 'Health', 'Real Estate': 'RE', 'Communication Services': 'Comm', 'Financials': 'Fin', 'Utilities': 'Util',
  'Industrials': 'Indu', 'Materials': 'Matl' };
// One line (2026-11-30, user); bar groups are spaced rather than separated by bars so that more of it fits.
function _acctHeaderHtml(account) {
  const parts = _acctHeaderParts(account);
  if (!parts.length) return '';
  const of = name => parts.filter(x => (x.group || '') === name);
  const groups = ['', 'PLAN', 'SECTORS'].map(name => [name, of(name)]).filter(g => g[1].length);
  const tip = escapeHtml(groups.map(([name, xs]) => (name ? name + '\n' : '') + xs.map(x => '• ' + x.text).join('\n')).join('\n'));
  const one = x => x.html || `<span${x.red || x.green ? ` style="color:${x.red ? '#b91c1c' : '#15803d'};"` : ''}>${escapeHtml(x.text)}</span>`;
  const sep = '<span style="color:#94a3b8;"> | </span>', gap = '<span style="display:inline-block;width:9px;"></span>';
  const label = name => (name === 'PLAN'
    // PLAN opens the Builder on this account (stopPropagation: the line itself opens / closes the group)
    ? `<a href="/builder?account=${encodeURIComponent(account)}" onclick="event.stopPropagation()" `
        + `title="Open ${escapeHtml(account)}'s plan in the Builder" style="font-weight:800;color:#2563eb;text-decoration:underline;">PLAN:</a> `
    : name ? `<span style="font-weight:800;color:#64748b;">${name}:</span> ` : '');
  const html = groups.map(([name, xs], i) => `<span style="margin-left:${i ? 18 : 0}px;">` + label(name)
    + xs.map(one).join(name ? gap : sep) + '</span>').join('');
  return `<span title="${tip}" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;`
    + `font-size:9.5px;font-weight:500;color:#334155;margin-left:14px;">${html}</span>`;
}
async function _fetchAcctRoom() {
  await _fetchAcctHeader();
  const sn = _roomAccountShort();
  state.acctRoom = { short: sn, data: null };
  state.planAll = {}; state.planAllBuyers = new Set(); state.planIn = {};
  if (sn) {
    try { state.acctRoom.data = await fetchJson('/api/builder/acct-room?account=' + encodeURIComponent(sn) + (state.date ? '&date=' + encodeURIComponent(state.date) : '')); }
    catch (e) { console.warn('account room unavailable:', e); }
  } else {
    // 2026-11-23, user: no account picked = the plan of EVERY account with an active plan (Planned $ shows one line per account)
    try {
      const d = await fetchJson('/api/builder/todo-all' + (state.date ? '?date=' + encodeURIComponent(state.date) : ''));
      for (const p of (d.in_plan || [])) (state.planIn[p.sym] = state.planIn[p.sym] || []).push(p.account);
      for (const l of (d.lines || [])) {
        (state.planAll[l.sym] = state.planAll[l.sym] || []).push(l);
        if (l.side === 'BUY') for (const m of (l.members && l.members.length ? l.members : [l.sym])) state.planAllBuyers.add(l.account + '|' + m);
      }
    } catch (e) { console.warn('plan to-do (all accounts) unavailable:', e); }
  }
  const all = {};
  await Promise.all(Object.entries(state.acctHeader || {})
    .map(async ([a]) => {
      if (a === sn && state.acctRoom.data) { all[a] = state.acctRoom.data; return; }
      try { all[a] = await fetchJson('/api/builder/acct-room?account=' + encodeURIComponent(a) + (state.date ? '&date=' + encodeURIComponent(state.date) : '')); }
      catch (e) { console.warn('account room unavailable for ' + a + ':', e); }
    }));
  state.acctRoomAll = all;
  const rows = (state.acctRoom.data && state.acctRoom.data.rows) || {};
  for (const r of (state.allRows || [])) {
    const x = rows[r.tos_symbol] || {};
    const each = sn ? [x] : Object.values(all).map(d => (d.rows || {})[r.tos_symbol] || {});
    const top = k => each.reduce((m, v) => (v[k] != null && v[k] > m ? v[k] : m), -1);
    _setRowAmt(r, sn);       // 2026-11-25: the amount follows the picked account (none picked = no amount)
    _setAcctAmt(r, x, sn);
    if (sn) {
      r._a_plan = _instrValue(x);
      r._a_plan_kind = x.planned_sell > 0 ? 'Sell' : (x.planned > 0 ? 'Buy' : '');
    } else {      // no account: every account's plan lines (buys +, sells -); kind = Buy, Sell or both
      const ls = state.planAll[r.tos_symbol] || [];
      r._a_plan = ls.reduce((s, l) => s + (l.side === 'SELL' ? -l.amount : l.amount), 0);
      const b = ls.some(l => l.side === 'BUY'), sl = ls.some(l => l.side === 'SELL');
      r._a_plan_kind = b && sl ? 'Buy + Sell' : (b ? 'Buy' : (sl ? 'Sell' : ''));
    }
  }
  _applyAcctColsVisibility();
  try { _syncTriggerSourcePills(); } catch (e) { /* chips are optional */ }
}
// 2026-11-23, user: with an account picked, the AMT$ column shows what THIS account can do. A buy is held down to the room the account has
// (its cash / the stock's Max / the buckets, once it has an active plan); a sell is held down to what the account actually holds of it. _amt itself is
// untouched (sorting, filters and the Final Call still use it); _amt_acct / _amt_acct_why are display only.
function _setAcctAmt(r, x, sn) {
  r._amt_acct = null; r._amt_acct_why = ''; r._amt_noroom = false;
  const amt = Math.abs(Number(r._amt) || 0);
  if (!sn) return;
  const d = state.acctRoom && state.acctRoom.data;
  let sell = false;
  try { sell = finalCall(r).side === 'sell'; } catch (e) { sell = ['REMOVE', 'REDUCE'].includes(String(r.consolidated_action || '').toUpperCase()); }
  let cap = null, why = '';
  if (sell) {
    cap = Math.max(0, Number(x.held) || 0);
    why = cap > 0 ? 'this account holds only ' + _amtK(cap) : 'this account does not hold it';
  } else if (d && d.state === 'active' && x.max != null) {
    cap = Math.max(0, Number(x.max));
    why = (cap > 0 ? 'room is ' + _amtK(cap) : 'no room') + (x.binding ? ' (' + (x.binding === 'Cash to spend' ? 'cash' : x.binding) + ')' : '');
  }
  // 2026-12-16, user: $500 or less of room counts as none
  // 2026-11-23, user: a buy with NO room keeps showing the suggested amount, with a red "no room" note, instead of $0
  // 2026-12-16, user: an Act $0 buy with no room is shown the same way (struck, with the note)
  if (!sell && cap != null && cap <= 500) {
    let buy = false;
    try { buy = finalCall(r).side === 'buy'; } catch (e) { /* no call: nothing to mark */ }
    if (amt || (buy && !r._amtUnknown)) { r._amt_noroom = true; r._amt_acct_why = why; }
    return;
  }
  if (!amt) return;
  if (cap != null && cap < amt) { r._amt_acct = cap; r._amt_acct_why = why; }
}
// What the picked account's Builder plan still allows for this stock ('' without an active plan).
function _planLimitText(sym) {
  const d = state.acctRoom && state.acctRoom.data;
  const x = d && d.state === 'active' && (d.rows || {})[sym];
  if (!x || x.max == null) return '';
  const why = x.binding ? ' (' + (x.binding === 'Cash to spend' ? 'cash' : x.binding) + ')' : '';
  return x.max > 0 ? 'Plan limit: room is ' + _amtK(x.max) + why : 'Plan limit: no room' + why;
}
// 2026-12-15, user: shares next to dollars. Buys round down (never overspend); sells round to nearest, capped at what the account holds (when one is known).
function _sharesFor(row, amt, acct, side) {
  const px = Number(row.last_price);
  amt = Number(amt);
  if (!(amt > 0) || !(px > 0)) return null;
  let n = String(side).toUpperCase() === 'BUY' ? Math.floor(amt / px) : Math.round(amt / px);
  if (String(side).toUpperCase() === 'SELL' && acct) {
    const h = (Array.isArray(row.held_by_account) ? row.held_by_account : []).find(z => z.name === acct);
    // 2026-12-31, user: the cap includes today's Done (shares bought today can be sold too)
    if (h && Number(h.qty) > 0) n = Math.min(n, Math.max(0, Math.round(Number(h.qty)) + Math.round(_doneAdj(row.tos_symbol, acct).net / px)));
  }
  return n;
}
function _shTag(row, amt, acct, side) {
  const n = _sharesFor(row, amt, acct, side);
  return n == null ? '' : ' &middot; ' + n.toLocaleString() + ' sh';
}
// The grid's suggested amount for the picked account: "Act $7.2K" / "Act $0" (hover says why). Nothing without an account.
function _gridActHtml(r) {
  if (r._amt == null) return '';
  const _sn = r._ctxAcct || _pickedAccountShort(), _sd = finalCall(r).side;
  const act = v => 'Act $' + _amtK(v) + (_sd === 'buy' || _sd === 'sell' ? _shTag(r, v, _sn, _sd) : '');
  const col = `style="color:${_rowActColor(r)}"`;       // same colour as the Action button
  if (r._amt_noroom) return `<span class="amt-primary" style="color:#dc2626;text-decoration:line-through;">${act(r._amt)}</span><div style="font-size:9px;color:#dc2626;font-weight:600;white-space:nowrap;" title="${escapeHtml('• Plan limit: ' + r._amt_acct_why + ', so this account cannot buy it now\n• ' + (r._amt ? 'Suggested trade: ' + _amtK(r._amt) : _zeroTip((r.account_sizes || []).find(a => a.name === _sn), _sd, r.tos_symbol)))}">${escapeHtml(r._amt_acct_why)}</div>`;
  if (r._amt_acct != null) return `<span class="amt-primary" ${col} title="${escapeHtml('• ' + act(r._amt_acct) + ': ' + (finalCall(r).side === 'buy' ? 'Plan limit, ' : '') + r._amt_acct_why + '\n• Suggested trade before that limit: ' + _amtK(r._amt))}">${act(r._amt_acct)}</span><div style="font-size:9px;color:#9ca3af;white-space:nowrap;" title="${escapeHtml(r._amt_acct_why)}">of ${_amtK(r._amt)} &middot; ${escapeHtml(r._amt_acct_why)}</div>`;
  if (!r._amt) {
    const sn = r._ctxAcct || _pickedAccountShort();
    const a = (r.account_sizes || []).find(a => a.name === sn), short = r._amtUnknown ? '' : _smallShort(a, _sd);
    const tip = escapeHtml(_zeroTip(a, _sd, r.tos_symbol));
    return `<span class="amt-primary" ${col} title="${tip}">${r._amtUnknown ? 'Act $—' : 'Act $0'}</span>`
      + (short ? `<div style="font-size:9px;line-height:11px;color:#64748b;max-width:110px;margin:0 auto;white-space:normal;" title="${tip}">${escapeHtml(short)}</div>` : '');
  }
  return `<span class="amt-primary" ${col}>${act(r._amt)}</span>`;
}
// 2026-12-14, user: this stock's Min / Max / Unit for the row's account (blank when no account applies).
function _sizeLineHtml(r) {
  const sn = r._ctxAcct || _pickedAccountShort();
  const a = sn ? (r.account_sizes || []).find(x => x.name === sn) : null;
  if (!a || a.computed === false || !(a.max > 0)) return '';
  const v = [a.min, a.max, a.unit].map(n => _amtK(Number(n) || 0));
  return `<div style="font-size:9px;color:#64748b;white-space:nowrap;" >${escapeHtml(v.join(' / '))}</div>`
    + _sizeBarHtml(_heldNowUsd(a.held, r.tos_symbol, sn), Number(a.min) || 0, Number(a.max));
}
// 2026-12-30, user: a small bar of what the account holds against its Min and Max (marks); amber below Min, green in
// range, red over Max. The figures are in the cell's hover.
function _sizeBarHtml(held, min, max) {
  const scale = Math.max(max, held) * 1.1, at = v => (v / scale * 100).toFixed(1) + '%';
  const color = held > max + 0.5 ? '#dc2626' : held < min - 0.5 ? '#d97706' : '#16a34a';
  const mark = v => `<b style="position:absolute;left:${at(v)};top:-1.5px;bottom:-1.5px;width:1px;background:#334155;"></b>`;
  return `<div class="size-bar" style="position:relative;height:3px;width:56px;margin:2px auto 1px;background:#e2e8f0;border-radius:2px;">`
    + `<i style="position:absolute;left:0;top:0;bottom:0;width:${at(held)};background:${color};border-radius:2px;"></i>`
    + (min > 0 ? mark(min) : '') + mark(max) + '</div>';
}
// The Held/Act$ hover (_buildSizePopHtml): only when one account applies and the stock has a maximum there.
function _sizePopAttrs(r) {
  if (!_sizeLineHtml(r)) return '';
  const sn = r._ctxAcct || _pickedAccountShort();
  const a = (r.account_sizes || []).find(x => x.name === sn);
  const side = finalCall(r).side;
  const note = (r._amt_noroom && r._amt) || r._amt_acct != null ? 'Plan limit: ' + r._amt_acct_why
    : ((side === 'buy' || side === 'sell') && !_acctTradeAmt(a, side) ? _zeroLead(_zeroWhy(a, side), '$0 now: ') : '');
  return ` data-sizepop="${escapeHtml(r.tos_symbol)}" data-sizeacct="${escapeHtml(sn)}" data-sizenote="${escapeHtml(note)}"`;
}
function _applyAcctColsVisibility() {
  let st = document.getElementById('acctColsStyle');
  if (!st) { st = document.createElement('style'); st.id = 'acctColsStyle'; document.head.appendChild(st); }
  // 2026-11-29, user: Can Buy / Planned show for each row's account; the Plan tag column is left out
  // (and no Held $ column: POS$ already starts with that account's amount)
  st.textContent = '[data-col="plan"]{display:none !important;}';
}
// One account's number for a stock, for sorting inside that account's group.
function _acctSortValue(account, sym, key) {
  const x = ((((state.acctRoomAll || {})[account] || {}).rows) || {})[sym] || {};
  return _instrValue(x);
}
// The amount in the This stock line's instruction, for sorting: a sale is negative, else what can be bought.
function _instrValue(x) { return x.planned_sell > 0 ? -x.planned_sell : (_canBuy(x) ?? x.planned ?? 0); }
// The amount that can be bought of a stock in an account (2026-12-01, user). x.max = what fits once every OTHER stock's planned buy is set
// aside (and within this stock's own maximum). A planned stock: the smaller of its planned buy and what fits. Not planned:
// what fits. null = no active plan for it.
function _canBuy(x) {
  if (!x || x.max == null) return null;
  return x.planned > 0 ? Math.min(x.planned, x.max) : x.max;
}
// 2026-12-03, user: one column per stock. "Room / Plan" = one line per level, always in the same order: the asset class (cash
// instead when cash leaves less), the sector, then this stock -- what remains (plan - held). Another limit (style, beta, Quad)
// shows only when it is the tightest. This stock's line carries the instruction (_ownPlanHtml) and the Done marks.
// Bold room = the line that limits the buy.
function _remaining(l) { return l.kind === 'cash' ? l.plan : l.plan - l.held; }
function _chainLevels(x) {
  const all = (x && x.levels) || [];
  const find = kind => all.find(l => l.kind === kind);
  const cls = find('cls'), sector = find('sector');
  const out = [];
  if (cls) out.push(cls);       // 2026-12-26, user: no Cash line; Plan says "low cash" when cash limits the buy
  if (sector) out.push(sector);
  const shown = out.length ? Math.min(...out.map(l => l.room)) : Infinity;
  const other = all.filter(l => !['cash', 'cls', 'sector'].includes(l.kind) && l.room < shown).sort((a, b) => a.room - b.room)[0];
  if (other) out.push(other);
  return out;
}
function _levelName(l) { return l.kind === 'sector' ? (_SECTOR_SHORT[l.name] || l.name) : _groupName(l.name); }
function _signedUsd(v) { return (v < 0 ? '-' : '') + _planUsd(Math.abs(v)); }
function _levelTip(l) {
  const left = _remaining(l), open = left - (l.total || 0);
  return (l.kind === 'cls' ? _groupName(l.name) : l.kind === 'cash' ? 'Cash' : l.name) + ': remaining ' + _signedUsd(left)
    + ', planned ' + _planUsd(l.total || 0) + ', ' + (open >= 0 ? 'unplanned ' + _planUsd(open) : 'planned past it by ' + _planUsd(-open));
}
// $1,000 or more of a planned buy that does not fit (0 = it fits, or nothing planned).
function _planOver(x) {
  const over = x && x.max != null ? (x.planned || 0) - x.max : 0;
  return over >= 1000 ? over : 0;
}
// What sets the buy amount: 'plan' (the planned buy fits), 'own' (this stock's maximum), or the tightest level; null = nothing known.
function _tightLine(x) {
  if (_canBuy(x) == null) return null;
  if (x.planned > 0 && !_planOver(x)) return 'plan';
  if (x.stock != null && (x.bucket == null || x.stock <= x.bucket)) return 'own';
  const cash = (x.levels || []).find(l => l.kind === 'cash');       // not a Room line, but it can still be what limits the buy
  const levels = _chainLevels(x).concat(cash ? [cash] : []);        // cash last: a tie goes to the line on screen
  return levels.length ? levels.reduce((m, l) => (l.room < m.room ? l : m)) : null;
}
function _hoverAttr(lines) { return escapeHtml(lines.map(t => '• ' + t).join('\n')); }
// 2026-12-03, user: the This stock line carries the one instruction (the separate Plan Buy column is gone):
// "Sell $X" (planned sale), "Buy $X · as planned / plan $Y", "Can buy $X · in plan / not in your plan / not planned", or "No buy · ...".
// A buy of tol or less counts as none (same cut-off as "full" / "no cash").
// 2026-12-16, user: a planned buy that is not ready yet reads "On hold: <reasons> · then Buy $X ..." -- the reasons first, as a block that wraps
// (wrapped lines indented) so it does not widen the column. hold = reasons from the call (e.g. 'needs a Buy call'); the sector wait is added here.
function _ownPlanHtml(x, tol, hold, noGate) {
  const base = _ownPlanHtmlBase(x, tol);
  const gate = noGate ? '' : _gateChipHtml(x);       // 2026-12-16, user: the sector wait shows on the sector line instead (noGate)
  if (!hold || !hold.length) return base + gate;
  const tip = _hoverAttr(['Nothing is bought yet: the plan buys once it can', ...hold.map(h => h === 'needs a Buy call' ? "The Final Call is not a buy yet" : h), 'The Final Call is unchanged']);
  return `<span style="display:inline-block;white-space:normal;max-width:260px;padding-left:12px;text-indent:-12px;vertical-align:top;line-height:1.3;">`
    + `<span title="${tip}" style="color:#b45309;font-weight:600;font-size:11px;">On hold: ${escapeHtml(hold.join(', '))}</span>`
    + ` <span style="color:#64748b;font-size:10px;">&middot; then</span> ${base}${gate}</span>`;
}
// 2026-12-06, user: sector risk rules. 'Waiting #n' = no room in the sector (or too many stocks already at Max); a sector 80%+ full gets an early warning. Information only; the Final Call is unchanged.
function _gateChipHtml(x, bare) {
  const g = x && x.gate;
  if (!g) return '';
  const chip = (txt, col, tip) => `${bare ? '' : ' '}<span style="color:${col};font-size:10px;font-weight:600;" title="${_hoverAttr(tip)}">${bare ? '' : '&middot; '}${escapeHtml(txt)}</span>`;
  const ord = n => n + (['th', 'st', 'nd', 'rd'][(n % 100 >= 11 && n % 100 <= 13) ? 0 : (n % 10 < 4 ? n % 10 : 0)]);
  if (g.state === 'wait') return chip(ord(g.pos || 1) + ' in line for room', '#b45309', [g.why, 'Sector ' + Math.round(g.pct_full) + '% full, ' + g.at_max + ' of ' + g.cap + ' stocks at Max', 'Sells at the top free room for the waiting list (order set in the Builder)']);
  if (g.pct_full >= 80) return chip('sector ' + Math.round(g.pct_full) + '% full', '#b45309', ['Early warning: this sector is about full', g.at_max + ' of ' + g.cap + ' stocks at Max']);
  return '';
}
function _ownPlanHtmlBase(x, tol) {
  const main = (txt, color) => `<span style="color:${color};font-weight:700;font-size:11px;">${escapeHtml(txt)}</span>`;
  const side = (txt, color) => ` <span style="color:${color || '#64748b'};font-size:9.5px;">&middot; ${escapeHtml(txt)}</span>`;
  const wrap = (html, tip) => `<span title="${_hoverAttr(tip)}">${html}</span>`;
  if (x.planned_sell > 0) {
    return wrap(main('Sell ' + _planUsd(x.planned_sell), '#b91c1c'),
      ["Your plan's Target for this stock is below what you hold: sell this much to reach it", 'The Final Call is separate']);
  }
  const planned = x.planned > 0;
  const mark = x.in_plan ? 'in plan' : (x.not_in_plan ? 'not in your plan' : 'not planned');
  const buy = _canBuy(x);
  if (buy == null) {      // no limits known for this stock: say only what the plan says
    if (planned) return main('Buy ' + _planUsd(x.planned), '#15803d') + side('as planned');
    return x.in_plan || x.not_in_plan ? side(mark) : '';
  }
  const over = _planOver(x), none = buy <= (tol || 500), tight = _tightLine(x);
  const limit = tight === 'own' ? "this stock's own maximum" : (tight && tight !== 'plan' ? _levelName(tight) : '');
  const held = !planned && tight && tight.planned >= 1000 ? tight.planned : 0;      // money in the limiting level planned for other stocks
  const note = planned ? (over || none ? 'plan ' + _planUsd(x.planned) : 'as planned') : mark;
  const bad = planned && (over || none);
  const tip = [none ? 'Nothing to buy now' : 'Buy ' + _planUsd(buy)];
  if (planned) tip.push('Your planned buy: ' + _planUsd(x.planned) + (x.planned_group ? ' (a buy-one-of group)' : ''));
  tip.push("Fits without using other stocks' planned money: " + _planUsd(x.max));
  if (held) tip.push(_planUsd(held) + ' is held for other planned stocks');
  if (limit) tip.push('Limited by ' + limit);
  tip.push('The Final Call is separate');
  const head = none ? main('No buy', bad ? '#b45309' : '#64748b') : main((planned ? 'Buy ' : 'Can buy ') + _planUsd(buy), bad ? '#b45309' : '#15803d');
  const lowCash = tight && tight.kind === 'cash' ? side('low cash', '#b45309') : '';
  return wrap(head + lowCash + side(note,bad || x.not_in_plan ? '#b45309' : (x.in_plan ? '#2563eb' : '')), tip);
}
// 2026-12-14, user: labels line up down the rows -- every row uses the same fixed label and room widths, from the left
// (long group names are shortened in _groupName to fit). Centring each row's own grid made the labels wander.
// 2026-12-26, user: Room (label + amount) and Plan (the instruction) are two columns. Both use 15px lines so they stay level.
function _roomGrid(body, tip) {
  return `<div${tip ? ' title="' + tip + '"' : ''} style="display:grid;width:100%;grid-template-columns:58px 70px;grid-auto-rows:minmax(15px,auto);column-gap:6px;justify-content:start;`
    + `text-align:left;align-items:baseline;justify-items:start;font-size:10px;line-height:15px;white-space:nowrap;">${body}</div>`;
}
function _planStack(lines) {
  return '<div style="width:100%;text-align:left;font-size:10px;line-height:15px;white-space:nowrap;">'
    + lines.map(l => `<div style="min-height:15px;">${l}</div>`).join('') + '</div>';
}
// 2026-12-03, user: words with the room figure. tol = a miss this small counts as nothing left / at the limit.
function _roomWords(left, cash, tol) {
  if (cash) return left <= tol ? 'no cash' : _planUsd(left) + ' left';
  if (left < -tol) return 'over ' + _planUsd(-left);
  return left <= tol ? 'full' : _planUsd(left) + ' left';
}
function _roomPlanHtml(x, doneHtml, value, hold) {
  const tol = Math.min(500, 0.005 * (value || 0)) || 500;
  const hasSector = _canBuy(x) != null && _chainLevels(x).some(l => l.kind === 'sector');      // its wait is shown on the sector line
  const own = _ownPlanHtml(x, tol, hold, hasSector) + (doneHtml || '');
  const dash = '<span style="color:#9ca3af">-</span>';
  if (_canBuy(x) == null) return own ? { room: _roomGrid('<span style="color:#9ca3af;">This stock</span><span></span>'), plan: _planStack([own]) } : { room: dash, plan: dash };
  const levels = _chainLevels(x), tight = _tightLine(x);
  const plans = [];                                   // the Plan column's lines, one per Room line
  const row = (label, num, bold, third, tip) => { plans.push(third); return `<span style="color:#9ca3af;">${escapeHtml(label)}</span>`
    + `<span style="color:${num.startsWith('over') ? '#b91c1c' : '#1f2937'};${bold ? 'font-weight:700;font-size:11px;' : ''}" title="${tip}">${escapeHtml(num)}</span>`; };
  // 2026-12-03, user: these lines show only the room (planned totals are in the hover). An asset class over its target is
  // still said, on the top line; it is not assigned to any stock.
  const co = x.cls_over ? `<span style="color:#b45309;" title="${_hoverAttr([_groupName(x.cls_over.cls) + ' is over its target by ' + _planUsd(x.cls_over.by), 'No stock is chosen to be sold: set a lower Target in the Builder'])}">${escapeHtml(_groupName(x.cls_over.cls))} over ${_planUsd(x.cls_over.by)}</span>` : '';
  // 2026-12-14, user: this stock first (level with the Action button), then its sector, then the asset class (or cash)
  const rank = l => l.kind === 'sector' ? 0 : (l.kind === 'cls' || l.kind === 'cash' ? 1 : 2);
  const first = x.over_max > 0          // built before the group lines, so its Plan line is first
      ? row('This stock', 'over ' + _planUsd(x.over_max), tight === 'own', own, _hoverAttr(['You hold ' + _planUsd(x.over_max) + " more than this stock's maximum"]))
      : row('This stock', x.stock == null ? 'no limit' : (x.stock <= tol ? 'at max' : _planUsd(x.stock) + ' left'), tight === 'own', own,
        _hoverAttr([x.stock == null ? 'No per-stock limit' : _planUsd(x.stock) + ' to its own maximum']));
  const groups = levels.slice().sort((a, b) => rank(a) - rank(b))
    .map(l => row(_levelName(l), _roomWords(_remaining(l), l.kind === 'cash', tol), l === tight, (l === levels[0] ? co : '') + (l.kind === 'sector' ? _gateChipHtml(x, true) : ''), _hoverAttr([_levelTip(l)]))).join('');
  return { room: _roomGrid(first + groups), plan: _planStack(plans) };
}
// 2026-12-03, user: an account with no active plan shows this stock's own Min / Max (drv_account_size) and says "no plan".
// Cash and the class / sector limits are not checked, so there is no Buy / Sell instruction here.
function _noPlanHtml(a, value) {
  const note = '<span style="color:#64748b;font-size:9.5px;">no plan</span>';
  const label = t => `<span style="color:#9ca3af;">${t}</span>`;
  if (!a || !(a.max > 0)) return { room: _roomGrid(label('This stock') + '<span></span>'), plan: _planStack([note]) };
  const tol = Math.min(500, 0.005 * (value || 0)) || 500;
  const left = a.max - (a.held || 0);
  const words = left < -tol ? 'over ' + _planUsd(-left) : (left <= tol ? 'at max' : _planUsd(left) + ' left');
  const tip = _hoverAttr(['This account has no active plan', 'You hold ' + _planUsd(a.held || 0) + '; the room is up to this stock\'s own maximum only', 'Cash and stock-type / sector limits are not checked']);
  return { room: _roomGrid(label('This stock') + `<span style="color:${left < -tol ? '#b91c1c' : '#1f2937'};">${escapeHtml(words)}</span>`, tip), plan: _planStack([note]) };
}
// The short name of a stock's tightest group limit.
function _groupName(b) {
  const short = { 'Fixed Income': 'Bonds', 'Cash to spend': 'Cash', Commodities: 'Commod', 'Foreign Currency': 'FX', 'Digital Assets': 'Crypto' };
  return short[b] || String(b || '').replace(/ favored \(Bull\)/, '') || 'Group';
}
function _acctWhy(b) { return b === 'Cash to spend' ? 'no cash' : (b === "The stock's own Max" ? 'own max' : String(b || '').replace(/ favored \(Bull\)/, '') + ' full'); }
function _acctCellHtml(r, kind) {
  const acct = r._ctxAcct || state.acctRoom.short;     // the row's own account, else the picked one
  const dash = '<span style="color:#9ca3af">-</span>';
  if (!acct) {       // a New adds row with no account picked: only Planned $ has something to say (every account's lines)
    if (kind !== 'pln') return dash;
    const ls = (state.planAll && state.planAll[r.tos_symbol]) || [];
    if (!ls.length) {
      const inA = (state.planIn || {})[r.tos_symbol] || [];
      return inA.length ? '<span style="color:#2563eb;font-size:10px" title="' + escapeHtml('Picked in the active plan of ' + inA.join(', ') + '. No amount is planned.') + '">in plan · ' + escapeHtml(inA.join(', ')) + '</span>' : '<span style="color:#9ca3af">-</span>';
    }
    return ls.map(l => '<div style="white-space:nowrap;"><span style="color:#9ca3af;font-size:9px">' + escapeHtml(l.account) + '</span> <span style="color:' + (l.side === 'BUY' ? '#2f6b45' : '#9e3636') + '" title="' + escapeHtml(l.account + ' plan: ' + (l.side === 'BUY' ? 'buy' : 'sell') + ' ' + _planUsd(l.amount)) + '">' + (l.side === 'BUY' ? 'Buy ' : 'Sell ') + _planUsd(l.amount) + '</span></div>').join('');
  }
  const d = (state.acctRoomAll || {})[acct];
  if (!d) return dash;
  const part = o => (kind === 'pln' ? o.plan : o.room);
  if (d.state === 'none') return part(_noPlanHtml((r.account_sizes || []).find(a => a.name === acct), d.value));
  const x = (d.rows || {})[r.tos_symbol];
  if (!x) return dash;
  if (kind === 'apl' || kind === 'pln') {
    const sym = escapeHtml(r.tos_symbol);
    const done = (v, word) => v > 0 ? ' <span style="color:#9ca3af;font-size:9px" title="Marked Done today for ' + _planUsd(v) + ' (' + word + '); it clears when the positions file shows it">done ' + _planUsd(v) + '</span>' : '';
    const doneTxt = done(x.done_buy, 'bought') + done(x.done_sell, 'sold');
    const undo = acct === state.acctRoom.short && (x.done_buy > 0 || x.done_sell > 0) ? ' <a href="#" data-planundo="' + sym + '" style="font-size:9px;color:#9ca3af" title="Remove today\'s Done amounts for this stock">undo</a>' : '';
    const hold = x.planned > 0 && finalCall(r).side !== 'buy' ? ['needs a Buy call'] : [];      // the plan buys only once the Final Call says buy
    return part(_roomPlanHtml(x, doneTxt ? doneTxt + undo : '', d.value, hold));
  }
  return dash;
}

// 2026-11-14: My plan (Builder). Per symbol, what each account's ACTIVE plan says: a planned pick / buy-one-of group, a sell (its class
// is above the plan), or a Buy call that would be over plan or out of cash there. Information only: never changes the Final Call.
state.plan = { rows: {}, accounts: [] };
async function _fetchPlanData() {
  try {
    const d = await fetchJson('/api/builder/plan-check' + (state.date ? '?date=' + encodeURIComponent(state.date) : ''));
    state.plan.rows = d.rows || {}; state.plan.accounts = d.accounts || [];
  } catch (e) {
    console.warn('plan check unavailable:', e);
    state.plan.rows = {}; state.plan.accounts = [];
  }
  try { _syncTriggerSourcePills(); } catch (e) { console.warn('plan chip:', e); }
  try {      // 2026-12-02: Preferred buys (all accounts) sort to the top inside each action
    const p = await fetchJson('/api/builder/pref-buys' + (state.date ? '?date=' + encodeURIComponent(state.date) : ''));
    state.prefBuys = new Set((p.stocks || []).map(x => x.sym));
  } catch (e) { console.warn('preferred buys unavailable:', e); state.prefBuys = new Set(); }
}
// The Plan column's value for sort + the header filter: the most important thing any active plan says about the stock.
const _PLAN_RANK = { 'Over plan': 5, 'Low cash': 4, 'Sell': 3, 'Buy one of': 2, 'Buy': 1, '': 0 };
function _planStateFor(sym) {
  const it = (state.plan && state.plan.rows[sym]) || [];
  if (!it.length) return '';
  if (it.some(i => i.kind === 'sell')) return 'Sell';
  if (it.some(i => i.kind === 'group')) return 'Buy one of';
  return 'Buy';
}
function _applyPlanToRows() {
  for (const r of (state.allRows || [])) { r._plan_state = _planStateFor(r.tos_symbol); r._plan_rank = _PLAN_RANK[r._plan_state] || 0; }
}
function _planItems(sym) {
  const all = (state.plan && state.plan.rows[sym]) || [];
  const sn = _roomAccountShort();
  return (sn ? all.filter(i => i.account === sn) : all).filter(i => i.kind === 'buy' || _planItemReal(sym, i));      // 2026-11-20: with an account picked, only its own plan tags
}
function _planSet() {
  // 2026-11-20, user: the My plan count and filter follow the account (only that account's plan items are counted)
  // 2026-11-23, user: the count/filter must equal the Planned $ list: only stocks with a real planned buy/sell line (a stock with a planned buy is not also sold; under $1,000 is no entry)
  const out = new Set();
  if (_roomAccountShort()) {
    const rows = (state.acctRoom.data && state.acctRoom.data.rows) || {};
    Object.keys(rows).forEach(s => { if (rows[s].planned > 0 || rows[s].planned_sell > 0 || rows[s].in_plan) out.add(s); });   // 2026-12-03: every pick counts
  } else {
    Object.keys(state.planAll || {}).forEach(s => out.add(s));
    Object.keys(state.planIn || {}).forEach(s => out.add(s));
  }
  return out;
}
// Is there a real planned line behind this plan-check item? (plan-check also tags holdings of an over-plan class that the plan does not actually sell)
function _planItemReal(sym, i) {
  const sn = _roomAccountShort();
  if (sn) {
    const x = ((state.acctRoom.data && state.acctRoom.data.rows) || {})[sym] || {};
    return i.kind === 'sell' ? x.planned_sell > 0 : x.planned > 0;
  }
  if (i.kind === 'sell') return (state.planAll[sym] || []).some(l => l.account === i.account && l.side === 'SELL');
  return state.planAllBuyers.has(i.account + '|' + sym);
}
function _planUsd(n) { return '$' + (n >= 1e3 ? (n / 1e3).toFixed(1) + 'K' : Math.round(n)); }
function _planPillsHtml(r) {
  const items = _planItems(r.tos_symbol);
  if (!items.length) return '';
  const tip = lines => escapeHtml(lines.filter(Boolean).map(l => '\u2022 ' + l).join('\n')).replace(/\n/g, '&#10;');
  const pill = (bg, fg, text, lines) => `<div style="margin-top:2px;"><span style="display:inline-block;padding:0 6px;border-radius:9px;font-size:10px;font-weight:600;background:${bg};color:${fg};white-space:nowrap;" title="${tip(lines)}">${escapeHtml(text)}</span></div>`;
  // 2026-11-20, user: the account name only when no account is picked (with one picked, every tag is about it); no "information only" line
  const who = _roomAccountShort();
  const inAcct = i => (who ? '' : ' in ' + i.account);
  const pre = i => (who ? '' : i.account + ' plan: ');
  return items.map(i => {
    if (i.kind === 'buy') return '';      // 2026-11-20, user: the Plan column shows only what the PLAN says. Labels that came from today's Buy calls are gone.
    if (i.kind === 'sell') {
      return pill('#f4e6e6', '#9e3636', (i.all ? 'Sell all' : 'Sell') + inAcct(i),
        [pre(i) + (i.all ? 'sell all of it' : 'sell about ' + _planUsd(i.need) + ' to reach your Target'), 'You hold ' + _planUsd(i.value) + ' of ' + r.tos_symbol]);
    }
    const grp = i.kind === 'group';
    return pill('#e3ebfb', '#1d4ed8', grp ? 'Buy one of ' + i.members.join(' or ') + inAcct(i) : 'Buy' + inAcct(i),
      [pre(i) + (grp ? 'buy any one of ' + i.members.join(', ') : 'planned buy'), 'Amount: ' + _planUsd(i.amount || 0)]);
  }).join('');
}

async function _fetchLiveData() {
  try {
    // Live advice is for "now": skip it when a past date is on screen.
    const viewingLatest = !state.anchorDate || !state.date || state.date === state.anchorDate;
    const d = viewingLatest ? await fetchJson('/api/actionable/live') : null;
    state.live.data = d;
    // 2026-10-23, user: the LIVE column only carries what TODAY'S PRICE triggered (spike trim, dip buy, buy-back, wait).
    // SELL ALL / SELL SOME / TRIM->MAX / BUY IDEA come from last night's data and repeat the Final Call, so they are left out here.
    const po = _livePriceOnly((d && d.stocks) || {});
    state.live.bySym = po.stocks;
    state.live.act = po.act;
  } catch (e) {
    console.warn('live advice unavailable:', e);
    state.live.data = null; state.live.bySym = {}; state.live.act = new Set();
  }
  try { _syncTriggerSourcePills(); } catch (e) { console.warn('act chip:', e); }
}
const _LIVE_PRICE_SIGS = new Set(['TRIM', 'DIP_BUY_STRONG', 'DIP_BUY_LIGHT', 'BUY_BACK', 'WAIT']);
function _livePriceOnly(stocks) {
  const out = {}, act = new Set();
  for (const [sym, s] of Object.entries(stocks || {})) {
    const lines = (s.lines || []).filter(l => _LIVE_PRICE_SIGS.has(l.signal));
    const keep = Object.assign({}, s, { lines });
    if (!lines.length) {
      Object.assign(keep, { signal: null, tier: null, est_value: null, chase: false });
    } else {
      const best = lines.slice().sort((a, b) => _LIVE_SIG[a.signal].rank - _LIVE_SIG[b.signal].rank)[0];
      const tierIdx = Math.min(...lines.map(l => _LIVE_TIER_IDX[l.tier] != null ? _LIVE_TIER_IDX[l.tier] : 3));
      keep.signal = best.signal;
      keep.tier = Object.keys(_LIVE_TIER_IDX).find(k => _LIVE_TIER_IDX[k] === tierIdx);
      keep.chase = lines.some(l => l.chase);
      if (keep.tier === 'MUST' || keep.tier === 'CONSIDER') act.add(sym);
    }
    out[sym] = keep;
  }
  return { stocks: out, act };
}
// Today's price signals plus fired watches (web/watch_alerts.js). Both are "for now": nothing on a past date.
// A fired watch not yet reviewed: its bell is lit and its row stays on screen, whatever was marked Done / Hidden.
function _watchLit(r) {
  return !!(r._watchAlert || (r.watch_id && r.watch_triggered && !r.watch_reviewed && !r.watch_down_day));
}
function _liveLatest() { return !state.anchorDate || !state.date || state.date === state.anchorDate; }
function _liveActSet() {
  const act = (state.live && state.live.act) || new Set();
  const watched = window.WatchAlerts && _liveLatest() ? WatchAlerts.openSymbols() : [];
  return watched.length ? new Set([...act, ...watched]) : act;
}

// Row sort key: tier first (MUST 0, CONSIDER 1, BUYIDEA 2, INFO 3, none 9), then the
// signal order (TRIM->MAX, TRIM, DIP BUY, BUY BACK, dip buy, WAIT), then
// larger dollars first. INFO is treated as "none" while "Show all live signals" is off.
function _liveShown(s) {
  if (!s || !s.signal || !_LIVE_SIG[s.signal]) return false;
  if (s.tier === 'INFO' && s.signal !== 'TRIM_TO_MAX' && !state.live.showAll) return false;
  return true;
}
function _liveDollars(s) {
  // ordering only: the largest single account line (amounts are never added across accounts)
  return (s.lines || []).filter(l => !l.small && !l.optional).reduce((a, l) => Math.max(a, Number(l.size) || 0), 0);
}
function _liveRankFor(s) {
  if (!_liveShown(s)) return 9e9;
  const t = _LIVE_TIER_IDX[s.tier] != null ? _LIVE_TIER_IDX[s.tier] : 3;
  const sr = _LIVE_SIG[s.signal].rank;
  return t * 1e9 + sr * 1e8 + (1e7 - Math.min(_liveDollars(s), 1e7 - 1));
}
function _applyLiveToRows() {
  const by = (state.live && state.live.bySym) || {};
  for (const r of (state.allRows || [])) {
    const s = by[r.tos_symbol] || null;
    r._live = s;
    r._watchAlert = !!(window.WatchAlerts && _liveLatest() && WatchAlerts.open(r.tos_symbol).length);
    r._live_rank = r._watchAlert ? -1 : _liveRankFor(s);      // your fired watch sorts first
  }
}

function _liveTimeText(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' }) + ' ET';
  } catch (_) { return ''; }
}
function _liveAgeText(min) {
  if (min == null) return '';
  const h = Math.floor(min / 60), m = min % 60;
  return h ? `${h} h ${m} m` : `${m} m`;
}
function _liveK(v) { return _amtK(v); }                    // holdings / limits: 7.2K, 720
function _liveAct(v) { return 'Act $' + _amtK(v); }         // suggested amounts
// LIVE popup: each line's "Act $..." takes the colour of the matching Action button.
const _LIVE_ACT_CODE = { SELL_ALL: 'SA', TRIM_TO_MAX: 'SA', TRIM: 'SS', SELL_SOME: 'SS', DIP_BUY_STRONG: 'BS', BUY_BACK: 'BS', BUY_IDEA: 'BS' };
function _liveColorAct(html, signal) { return html.replace(/Act \$[\d.]+K?/g, m => _actSpan(m, _actColor(_LIVE_ACT_CODE[signal]))); }
function _liveP(v) { return v == null ? '' : '$' + Number(v).toFixed(2); }

// One cell per row: badge + chase / ! tags. Dash (still hoverable) when nothing is live.
function _liveCellHtml(r) {
  const alert = r._watchAlert ? WatchAlerts.badge(r.tos_symbol) : '';
  if (!alert) return _liveSignalCellHtml(r);
  return _liveShown(r._live) && state.live.data ? alert + ' ' + _liveSignalCellHtml(r) : alert;
}
function _liveSignalCellHtml(r) {
  const sym = escapeHtml(r.tos_symbol || '');
  const s = r._live;
  if (!state.live || !state.live.data) return '<span style="color:#cbd5e1;font-size:10px;">—</span>';
  if (!_liveShown(s)) {
    const bang = s && s.caution ? ' <span class="live-tag live-tag-warn" title="Caution — hover for detail">!</span>' : '';
    return `<span style="color:#cbd5e1;font-size:10px;" data-livepop="${sym}">—</span>${bang}`;
  }
  const m = _LIVE_SIG[s.signal];
  const stale = s.stale ? 'outline:2px solid var(--warn);outline-offset:1px;' : '';
  const light = m.light || s.tier === 'INFO' ? 'opacity:.6;' : '';
  let h = `<span class="act-badge ${m.cls}" data-livepop="${sym}" `
        + `style="font-size:10px;padding:1px 5px;cursor:help;${stale}${light}">${escapeHtml(m.label)}</span>`;
  if (s.chase) h += ' <span class="live-tag" title="Price is near the top of its risk range">chase</span>';
  if (s.caution) h += ' <span class="live-tag live-tag-warn" title="Caution — hover for detail">!</span>';
  return h;
}

// Bulleted hover tooltip (same _showDataPop mechanism as data-pvvpop).
function _buildLivePopHtml(r) {
  const s = r._live;
  const sym = r.tos_symbol || '—';
  const li = (t, style) => `<li${style ? ` style="${style}"` : ''}>${t}</li>`;
  const lis = [];
  const live = state.live.data || {};
  const m = s && s.signal ? _LIVE_SIG[s.signal] : null;
  let title = `${escapeHtml(sym)} — ${m ? escapeHtml(m.label) : 'no live signal'}`;
  if (s && s.tier) title += ` <span style="color:#64748b;font-weight:400;font-size:10px;">(${escapeHtml(_LIVE_TIER_LABEL[s.tier] || s.tier)})</span>`;
  if (r._watchAlert) {
    if (!m) title = `${escapeHtml(sym)} — your watch`;
    for (const b of WatchAlerts.bullets(sym)) lis.push(li(b));
  }
  if (!s) {
    if (!r._watchAlert) lis.push(li('No live plan for this stock today (not held and not on the dip-buy list).'));
  } else {
    const p = s.plan || {};
    for (const rl of _liveRuleLinesHtml(s)) lis.push(rl);   // when it fires + the formula, first
    if (p.prior_close != null) {
      lis.push(li(`Price ${s.price != null ? _liveP(s.price) : 'n/a'}, prior close ${_liveP(p.prior_close)}`
        + (p.sd_pct != null ? `, normal daily move ${p.sd_pct.toFixed(1)}% (SD)` : '')));
    }
    if (p.trim_line != null) lis.push(li(`Trim line ${_liveP(p.trim_line)} (prior close + 1.5 SD)`));
    if (p.dip_line != null && p.dip_tier) lis.push(li(`Dip-buy line ${_liveP(p.dip_line)} (${p.dip_tier === 'Strong' ? 'Strong: buy call last night, −1.5 SD' : 'Light: −2.0 SD'})`));
    const lines = (s.lines || []).filter(l => l.signal && l.signal !== 'NONE');
    const acct = n => (s.accounts || []).find(a => a.name === n) || {};
    for (const l of lines) {
      const a = acct(l.account);
      const sh = l.shares ? `${Math.round(l.shares)} shares` : '';
      const opt = l.optional ? ' <i style="color:#64748b;">(optional)</i>' : '';
      const small = l.small ? ` <i style="color:#64748b;">(${_liveAct(l.size)} — too small to list)</i>` : '';
      let t = '';
      if (l.signal === 'TRIM_TO_MAX') {
        t = `<b>${escapeHtml(l.account)}:</b> over max (${_liveK(a.held)} vs ${_liveK(a.max)}`
          + `${a.over_ratio ? ', ' + a.over_ratio.toFixed(2) + '×' : ''}) → sell ${sh} to max (${_liveAct(l.size)})`;
      } else if (l.signal === 'SELL_ALL') {
        t = `<b>${escapeHtml(l.account)}:</b> sell the whole position (${sh}, ~${_liveAct(l.size)})`;
      } else if (l.signal === 'TRIM') {
        t = `<b>${escapeHtml(l.account)}:</b> sell 1 unit (${_liveAct(l.size)}) ≈ ${sh}`
          + (l.price ? ` at ${_liveP(l.price)}+` : '');
      } else if (l.signal === 'SELL_SOME') {
        t = `<b>${escapeHtml(l.account)}:</b> sell 1 unit (${_liveAct(l.size)}) ≈ ${sh}`;
      } else if (l.signal === 'BUY_BACK') {
        t = `<b>${escapeHtml(l.account)}:</b> buy back ${_liveAct(l.size)} ≈ ${sh} at ${_liveP(l.price)} or less`
          + (a.last_sell_price ? ` (you sold near ${_liveP(a.last_sell_price)})` : '');
      } else if (l.signal === 'DIP_BUY_STRONG' || l.signal === 'DIP_BUY_LIGHT') {
        const starter = (l.verb || '') === 'START';
        t = starter
          ? `Starter in <b>${escapeHtml(l.account)}</b> at min (${_liveAct(l.size)}) ≈ ${sh}${_liveStarterNext(s, l.account)}`
          : `<b>${escapeHtml(l.account)}:</b> add 1 unit (${_liveAct(l.size)}) ≈ ${sh} at ${_liveP(l.price)} or less`;
      } else if (l.signal === 'WAIT') {
        t = `<b>${escapeHtml(l.account)}:</b> buy-back line reached but the price is still falling — wait for it to stop`;
      } else if (l.signal === 'BUY_IDEA') {
        const _row = (state.allRows || []).find(x => x.tos_symbol === l.symbol || x._live === s);
        const _bys = ((_row && _row.account_sizes) || []).filter(a => a.buy > 0).map(a => `${a.name} ${_liveAct(a.buy)}`);
        t = `Trade-mode buy idea${_bys.length ? ' — ' + escapeHtml(_bys.join(', ')) : ''} (each account's own size)`;
      }
      if (t) lis.push(li(_liveColorAct(t + opt + small, l.signal)));
      if (l.hold_note) lis.push(li(`You marked this stock <b>Hold</b> — moved from required to optional`, 'color:#64748b;'));
      if (l.also) lis.push(li(`Also fired today: ${escapeHtml(String(l.also).replace(/_/g, ' ').toLowerCase())}`, 'color:#64748b;'));
    }
    // range bullets for buys
    const isBuy = lines.some(l => l.side === 'buy' && l.signal !== 'WAIT');
    if (isBuy && p.room_pct != null) {
      lis.push(li(`Room to top of range: ${p.room_pct.toFixed(1)}%` + (p.room_sd != null ? ` (${p.room_sd.toFixed(1)} normal moves)` : '')));
      if (p.range_width_pct != null) lis.push(li(`Range width: ${p.range_width_pct.toFixed(1)}% (LRR ${_liveP(p.lrr)} – TRR ${_liveP(p.trr)})`));
    }
    if (lines.some(l => l.signal === 'WAIT') && s.pvv_line) lis.push(li(escapeHtml(s.pvv_line)));
    // caution + sell-the-bounce
    if (s.caution) {
      for (const c of String(s.caution).split('\n')) lis.push(li(`<b style="color:var(--warn);">Caution:</b> ${escapeHtml(c)}`));
      if (s.bounce_price != null) lis.push(li(`If you still want out: sell the bounce at ${_liveP(s.bounce_price)} (good for 5 days)`));
    }
    if (lines.some(l => l.side === 'sell') && s.final_action && /BUY/i.test(s.final_action)) {
      lis.push(li(`Final Call: ${escapeHtml(s.final_action)} — limits and price beat the night call`, 'color:#64748b;'));
    }
    // why required / est value
    const must = lines.find(l => l.tier === 'MUST' && !l.optional);
    if (must) {
      if (must.signal === 'TRIM_TO_MAX') {
        const a = acct(must.account);
        lis.push(li(`Why required: ${a.over_ratio ? a.over_ratio.toFixed(1) + '×' : 'over'} your ${_liveK(a.max)} ${escapeHtml(must.account)} max; stocks over 1.25× fell vs your book about 75% of the time`));
      } else if (must.signal === 'SELL_ALL') {
        lis.push(li(`Why required: ${escapeHtml(must.reason || 'a kept source says SELL ALL')} on a stock you hold`));
      }
    }
    const _ev = (s.lines || []).filter(l => l.est_value);
    if (_ev.length) lis.push(li(`Est. value (size × typical edge): ${_ev.map(l => `${escapeHtml(l.account)} ≈ $${Math.round(l.est_value)}`).join(', ')}`));
    // notes
    const n = s.notes || {};
    if (n.gain_pct != null && n.gain_pct >= (n.gain_note_min || 20)) lis.push(li(`Gain +${n.gain_pct.toFixed(0)}% since cost`));
    if (n.outlook_turned) lis.push(li('Outlook turned from Bullish today'));
    if (n.sector && n.sector_share_pct != null && n.sector_share_pct >= (n.sector_note_min || 35)) {
      lis.push(li(`Sector: ${escapeHtml(_liveSectorName(n.sector))}, ${n.sector_share_pct.toFixed(0)}% of your stock book`));
    }
    if (n.stop_breached) lis.push(li('Caution: STOP hit (warning only)', 'color:var(--warn);'));
    if (s.carried_days > 0) lis.push(li(`Open since ${escapeHtml(_liveDayName(s.since_date))} (day ${s.carried_days + 1})`));
    lis.push(li(s.stale
      ? `Price ${_liveAgeText(live.stale_minutes)} old — no new signals from it`
      : `Checked ${_liveTimeText(live.price_time)}`, 'color:#94a3b8;'));
  }
  return `<div class="sp-title">${title}</div>`
       + `<ul style="margin:2px 0 4px 16px;padding:0;list-style:disc;font-size:10.5px;line-height:1.5;color:#334155;">${lis.join('')}</ul>`;
}
// 2026-10-23, user: the top lines of the LIVE hover say WHEN each signal fires and the FORMULA behind it, with this stock's own numbers.
// Mirrors etl/derive_live_advice.py (evaluate_row + the night plan); see docs/live_advice_logic.md.
function _liveRuleLinesHtml(s) {
  const p = s.plan || {};
  const li = t => `<li style="list-style:none;margin-left:-16px;">${t}</li>`;
  const fires = t => li(`<b style="color:#0f172a;">Fires when:</b> ${t}`);
  const formula = t => li(`<b style="color:#0f172a;">Formula:</b> ${t}`);
  const sd = p.sd_pct != null ? p.sd_pct.toFixed(1) + '%' : 'SD';
  const prior = p.prior_close != null ? _liveP(p.prior_close) : 'prior close';
  const seen = new Set(), out = [];
  for (const l of (s.lines || [])) {
    if (!l.signal || l.signal === 'NONE' || seen.has(l.signal)) continue;
    seen.add(l.signal);
    const a = (s.accounts || []).find(x => x.name === l.account) || {};
    if (l.signal === 'SELL_ALL') {
      out.push(fires('a trusted source (CALL, RTA, TOP5 ...) dropped or cut the stock and you hold it'));
      out.push(formula('sell the whole position, in every account that holds it'));
    } else if (l.signal === 'SELL_SOME') {
      out.push(fires('a trusted source cut its weight and no other signal fired'));
      out.push(formula('sell 1 unit, never below the account minimum'));
    } else if (l.signal === 'TRIM') {
      out.push(fires(`today’s high reaches the trim line${p.trim_line != null ? ' ' + _liveP(p.trim_line) : ''}`));
      out.push(formula(`trim line = lower of prior close × (1 + 1.5 SD) and max(TRR, prior close × (1 + 1.0 SD)); prior ${prior}, SD ${sd}`
        + `${p.trim_line != null ? ' → ' + _liveP(p.trim_line) : ''}; size = 1 unit`));
    } else if (l.signal === 'TRIM_TO_MAX') {
      out.push(fires('the account is over its max AND (held is above 1.25× max, or today’s high reaches the over-max line)'));
      out.push(formula(`over-max line = lower of prior close × (1 + 1.0 SD) and 80% of the risk range; size = held − max`
        + `${a.held != null && a.max != null ? ' = ' + _liveK(a.held) + ' − ' + _liveK(a.max) : ''}`));
    } else if (l.signal === 'DIP_BUY_STRONG' || l.signal === 'DIP_BUY_LIGHT') {
      const k = l.signal === 'DIP_BUY_STRONG' ? '1.5' : '2.0';
      out.push(fires(`today’s low reaches the dip-buy line${p.dip_line != null ? ' ' + _liveP(p.dip_line) : ''}; stock is Bullish with no stop, SELL ALL or Avoid note`));
      out.push(formula(`dip line = prior close × (1 − ${k} SD) (${l.signal === 'DIP_BUY_STRONG' ? 'Strong: last night’s call was BM / BMN / BS' : 'Light: any other Bullish stock'}); `
        + `${prior} × (1 − ${k} × ${sd})${p.dip_line != null ? ' = ' + _liveP(p.dip_line) : ''}; size = 1 unit up to max, or a starter at min`));
    } else if (l.signal === 'BUY_BACK') {
      out.push(fires('you sold it in the last 5 trading days, today’s low reaches the buy-back line and price is at or above the prior close'));
      out.push(formula(`buy-back line = average sell price − 0.5 SD${l.price ? ' = ' + _liveP(l.price) : ''}; size = net dollars sold, capped at the room to max`));
    } else if (l.signal === 'WAIT') {
      out.push(fires('the buy-back line is reached but price is still below the prior close (still falling)'));
      out.push(formula('no order is suggested until the price stops falling'));
    } else if (l.signal === 'BUY_IDEA') {
      out.push(fires('a strict Trade Mode buy: BM / BMN call, Technical entry-ripe, no stop, tradability score 12 or more'));
      out.push(formula('size = what each account can buy under the Final Call'));
    }
  }
  return out;
}
function _liveStarterNext(s, acct) {
  const rest = (s.accounts || []).filter(a => a.starter_order && a.name !== acct)
    .sort((x, y) => x.starter_order - y.starter_order).map(a => a.name);
  return rest.length ? ` (next: ${rest.join(', then ')})` : '';
}
// Sector names arrive in mixed case ("Health care" / "Health Care"); show Title Case.
function _liveSectorName(s) {
  return String(s || '').toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase());
}
function _liveDayName(iso) {
  if (!iso) return '';
  try { return new Date(iso + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short' }); } catch (_) { return iso; }
}

// The top "Today's actions" panel was removed 2026-10-12 (user): the LIVE column + Act (N) chip carry it.
function initTodayPanel() {
  if (window.WatchAlerts) {
    WatchAlerts.start(() => {
      const have = new Set(state.allRows.map(r => r.tos_symbol));
      if (state.allRows.length && WatchAlerts.openSymbols().some(s => !have.has(s))) { loadActionable({ preserveState: true }); return; }
      _applyLiveToRows(); _syncTriggerSourcePills(); if (state.allRows.length) renderGrid();
    });
  }
  // Pick up new checks without a full reload (a check is saved after each price pull).
  setInterval(async () => {
    const before = state.live.data && state.live.data.checked_at;
    await _fetchLiveData();
    const after = state.live.data && state.live.data.checked_at;
    if (after !== before) { _applyLiveToRows(); if (state.allRows.length) renderGrid(); }
  }, 120000);
}

// Small arrow glyph for a bucket leg direction ('up'/'down'/'flat'/null).
function _pvvArrow(dir) {
  if (dir === 'up')   return '<span style="color:#16a34a;">&#9650;</span>';
  if (dir === 'down') return '<span style="color:#dc2626;">&#9660;</span>';
  if (dir === 'flat') return '<span style="color:#94a3b8;">&#8212;</span>';
  return '<span style="color:#cbd5e1;">?</span>';
}
function _pvvSigColor(sig) {
  if (!sig) return '#94a3b8';
  if (['STRONG_BULL', 'OVEREXT_BULL', 'WEAK_BULL'].includes(sig)) return '#16a34a';
  if (['STRONG_BEAR', 'MILD_BEAR', 'BEAR_LEAN', 'BEAR_DIV'].includes(sig)) return '#dc2626';
  if (sig === 'NA') return '#cbd5e1';
  return '#94a3b8';
}
function _pvvPct(v) {
  if (v == null) return '—';
  const color = Number(v) >= 0 ? '#16a34a' : '#dc2626';
  return `<span style="color:${color};">${v >= 0 ? '+' : ''}${(Number(v) * 100).toFixed(2)}%</span>`;
}
// Ratio version for the 3m bucket's P/50 and 50/200 (centered on 1.0, not 0 --
// "positive" there means above the reference average, not a positive sign).
function _pvvRatio(v) {
  if (v == null) return '—';
  const n = Number(v);
  const color = n > 1 ? '#16a34a' : (n < 1 ? '#dc2626' : '#94a3b8');
  return `<span style="color:${color};">${n.toFixed(2)}</span>`;
}
// green = buy-tilted, red = sell-tilted, gray = neutral/no-action.
const _PVV_DECISION_COLOR = {
  BUY_LRR: '#16a34a', BUY_DIP: '#16a34a', BUY_WATCH: '#16a34a',
  SELL: '#dc2626', SELL_WATCH: '#dc2626', REDUCE: '#dc2626', TRIM: '#dc2626', AVOID: '#dc2626',
  WATCH: '#94a3b8', NO_ACTION: '#94a3b8',
};
// Rich hover tooltip: 4-row table (Today / 5d / 3w / 3m), signal + P/V/Vol
// arrows + ROC values, gated/vol-src annotations. Reuses _showDataPop/#sourcePop.
// 2026-08-16: rich "how it got there" hover for the ACTION column's Final
// Call badge -- reuses already-computed fields/helpers, no new data.
// Rewritten (v3) per user, iterating on the same request: "organize it
// proper way so I can see information from all sources and maybe a
// recommended final decision." Structure, top to bottom:
//   1. Header (symbol + Final Call)
//   2. Recommended Decision -- a synthesized headline verdict (Strong /
//      Moderate / Weak / Conflicted), computed from the SAME agreement
//      checklist as (5) below, so it's not just restating the badge --
//      distinct from finalCall()'s own confidence tier.
//   3. Confidence -- fc.confidence (High/Gate/Mixed) + why
//   4. Sources (ALL of them, full per-source list via _srcReasonsHtml --
//      the earlier v2 trimmed this to just the winning vote; user asked
//      for full source visibility back) + Technical's tactical read
//   5. Agreement checklist -- ✓ agree / ✗ conflict / ○ no signal, one
//      short reason each, for 3-Way / CALC model / Signals / PVV --
//      collapsing what used to be six scattered agreement mechanisms
//      (fc.confidence, 3-Way badge, CALC-vs-ACTION border, RULES edge
//      pills, PVV icon) into one place
//   6. Risk flags (STOP/LT/LOW CONF/earnings) -- risk, not disagreement,
//      kept separate and always shown last regardless of how strong the
//      recommendation reads above.
function _buildActionPopHtml(row) {
  const fc = finalCall(row);
  const sym = row.tos_symbol || '—';
  const text = fc.label || actionText(fc);
  const side = fc.side;
  const color = side === 'sell' ? '#dc2626' : side === 'buy' ? '#16a34a' : '#64748b';
  let h = `<div class="sp-title">${escapeHtml(sym)} Final Call &mdash; `
        + `<span style="color:${color};font-weight:700;">${escapeHtml(text)}</span></div>`;

  // ---- Agreement checklist (built first -- the Recommendation headline
  // above it is derived from this same tally) ----
  let checklist = [];
  if (side === 'buy' || side === 'sell') {
    const sig = _signalReasons(row, side);
    const threeWay = _threeWayAgreement(row);
    const calSide = row.final_side_cal || null;
    const pvvD = row.pvv_decision;
    const pvvSide = (pvvD && pvvD !== 'NO_ACTION' && pvvD !== 'WATCH')
      ? (_PVV_BUY_SIDE.includes(pvvD) ? 'buy' : (_PVV_SELL_SIDE.includes(pvvD) ? 'sell' : null)) : null;
    // Icons reuse the SAME glyphs these concepts already wear elsewhere on
    // the grid, not new ones: 3-Way mirrors the agree3 column's own ▲3/▼3
    // badge; Signals mirrors the ⚠/▲ warn/buy-signal pills; PVV mirrors the
    // ACTION column's own 🟢/🔴/🟡 PVV dot; Tradability mirrors the SYMBOL
    // cell's 🎯 badge. CALC model has no existing icon anywhere else, so
    // 🧮 is a new pick there.
    checklist = [
      { agree: threeWay === side, conflict: !!threeWay && threeWay !== side,
        icon: side === 'buy' ? '▲3' : '▼3', label: '3-Way',
        reason: threeWay === side ? 'MACRO+Sources+Technical all ' + side
          : threeWay ? 'MACRO+Sources+Technical lean ' + threeWay : 'no 3-way alignment' },
      { agree: calSide === side, conflict: !!calSide && calSide !== side,
        icon: '🧮', label: 'CALC model',
        reason: calSide === side ? 'independent model agrees'
          : calSide ? 'independent model says ' + calSide : 'no independent model score' },
      { agree: !sig.warn.length && !!sig.buy.length, conflict: !!sig.warn.length,
        icon: sig.warn.length ? '⚠' : sig.buy.length ? '▲' : null, label: 'Signals',
        reason: sig.warn.length ? sig.warn[0] : sig.buy.length ? sig.buy[0] : 'no RSI/MACD/rule signal' },
      { agree: pvvSide === side, conflict: !!pvvSide && pvvSide !== side,
        icon: pvvD && _PVV_CAUTION.includes(pvvD) ? '🟡' : pvvSide === 'buy' ? '🟢' : pvvSide === 'sell' ? '🔴' : null,
        label: 'PVV',
        reason: pvvSide === side ? (_PVV_LABEL[pvvD] || pvvD) + ' confirms'
          : pvvSide ? (_PVV_LABEL[pvvD] || pvvD) + ' conflicts' : 'no confirmed setup today' },
    ];
    // 2026-11-08 (Spec 12 B1): the Tradability row is gone from this checklist.
  }

  // ---- Risk flags (computed early too -- the Recommendation caveats on these) ----
  const flags = [];
  if (row.low_confidence && side === 'sell') {
    flags.push('LOW CONF — sell evidence comes only from unproven rules or sources with no measured edge (SSS/RR/ETF)');
  }
  if (row.reclaim_buy && side === 'buy') {
    flags.push('LOW CONF — Technical buy comes from the reclaim rule (price back above a recent Trade line); no other Technical setup matched');
  }
  if (row.stop_breached) {
    flags.push((row.stop_signal || 'STOP') + ' — held, just crossed below its '
      + (row.stop_signal === 'TN SA' ? 'Trend' : 'Trade') + ' line');
  }
  const ed = _earningsWarning(row);
  if (ed != null) flags.push('Earnings in ' + ed + 'd');
  const ltAvoid = row.conviction_direction === 'AVOID';
  const ltConflict = !!row.conviction_hold && row.conviction_direction !== 'PIPELINE' && side === (ltAvoid ? 'buy' : 'sell');
  if (ltConflict) {
    flags.push('Conflicts with long-term conviction ' + (ltAvoid ? 'AVOID' : 'HOLD')
      + ' note: ' + (row.conviction_note || ''));
  }

  // ---- Recommended Decision headline ----
  if (side === 'buy' || side === 'sell') {
    const agreeN = checklist.filter(c => c.agree).length;
    const conflictN = checklist.filter(c => c.conflict).length;
    const strongMin = Math.ceil(checklist.length * 0.75); // 3/4 or 4/5
    let tier, why;
    if (conflictN === 0 && agreeN >= strongMin) { tier = 'Strong ' + side.toUpperCase(); why = agreeN + '/' + checklist.length + ' confirm, no conflicts'; }
    else if (conflictN === 0 && agreeN >= 1) { tier = 'Moderate ' + side.toUpperCase(); why = agreeN + '/' + checklist.length + ' confirm, no conflicts'; }
    else if (agreeN > conflictN) { tier = 'Moderate ' + side.toUpperCase(); why = agreeN + ' confirm vs ' + conflictN + ' conflict'; }
    else if (agreeN === conflictN && conflictN > 0) { tier = 'Conflicted'; why = 'evenly split (' + agreeN + ' vs ' + conflictN + ')'; }
    else if (conflictN > agreeN) { tier = 'Weak'; why = conflictN + ' conflict vs ' + agreeN + ' confirm'; }
    else { tier = 'Unproven'; why = 'no supporting signal yet'; }
    const tierColor = tier === 'Conflicted' || tier === 'Weak' ? '#b45309' : color;
    const caution = flags.length ? ' — ⚠ ' + flags.length + ' risk flag' + (flags.length > 1 ? 's' : '') + ' below' : '';
    h += `<div style="font-size:11px;margin:3px 0 6px;padding:3px 6px;background:#f8fafc;border-radius:3px;">`
       + `Recommendation : <span style="color:${tierColor};font-weight:700;">${escapeHtml(tier)}</span>`
       + ` <span style="color:#64748b;">(${escapeHtml(why)}${caution})</span></div>`;
  }

  // 2026-08-20: "Confidence : High/Gate/Mixed" line removed from display —
  // user: it's after-the-fact from the Final Call decision itself
  // (_compute_final_call), not new information on top of it. fc.confidence
  // still exists and drives the underlying decision logic, just not shown
  // as its own line here anymore.

  // Fresh-signal note (same condition as the SYMBOL cell's NEW pill) --
  // informational, not a risk flag: Technical hasn't had a chance to
  // confirm yet, it's not disagreeing.
  if (row._watchlisted && row._isNew) {
    h += `<div style="font-size:10px;color:#0a84ff;margin:0 0 4px;">🆕 Fresh signal — winning source data just landed, `
       + `Technical isn't entry-ripe yet</div>`;
  }

  // ---- All sources (full list, not just the winner) + Technical ----
  const ca = row.consolidated_action ? escapeHtml(String(row.consolidated_action)) : 'none';
  // Winning source's own historical win rate (same data as the SYMBOL
  // cell's Trade-Mode-only hit-rate badge -- shown here regardless of
  // Trade Mode, since it's directly relevant to how much to trust this call).
  const winSrcCode = (row.winning_source || '').toString().toUpperCase();
  // 2026-08-20: side-matched (was hardcoded buy-family, blank on sell rows).
  const winSrcSc = ((state.sourceScorecard || {})[winSrcCode] || {})[finalCall(row).side];
  let winRateStr = '';
  if (winSrcCode && winSrcSc && winSrcSc.win_rate_20d != null && winSrcSc.n >= 5) {
    const wrPct = Math.round(winSrcSc.win_rate_20d * 100);
    const wrCls = wrPct < 45 ? 'hit-rate-pill-low' : wrPct > 55 ? 'hit-rate-pill-high' : 'hit-rate-pill-mid';
    const wrEdge = winSrcSc.edge_20d != null
      ? (winSrcSc.edge_20d >= 0 ? '+' : '') + Number(winSrcSc.edge_20d).toFixed(2) + '%' : 'n/a';
    winRateStr = `<span class="hit-rate-pill ${wrCls}" style="font-size:9px;vertical-align:middle;margin:0 4px;">${wrPct}%</span>`
      + `<span style="color:#94a3b8;">(${escapeHtml(winSrcCode)} hit rate, n=${Number(winSrcSc.n)}, avg edge ${escapeHtml(wrEdge)})</span>`;
  }
  // Sources/Technical colored the same way -- does THIS lens's own side
  // agree with the row's overall side (color), actively oppose it (amber),
  // or have no directional read at all (gray)?
  const caUpper = (row.consolidated_action || '').toUpperCase();
  const srcSide = _SRC_BUY.has(caUpper) ? 'buy' : _SRC_SELL.has(caUpper) ? 'sell' : null;
  const srcColor = srcSide === side ? color : srcSide ? '#b45309' : '#94a3b8';
  h += `<div style="font-size:10px;line-height:1.5;"><div>Sources : <b style="color:${srcColor};">${ca}</b>${winRateStr}</div>`;
  const srcHtml = _srcReasonsHtml(row);
  h += srcHtml ? `<div style="margin:2px 0 4px 4px;">${srcHtml}</div>`
               : `<div style="margin:2px 0 4px 4px;color:#94a3b8;">no source rows</div>`;
  const rra = row.rr_action ? escapeHtml(String(row.rr_action)) : 'none';
  const rraUpper = (row.rr_action || '').toUpperCase();
  const techSide = _TECH_BUY.has(rraUpper) ? 'buy' : _TECH_SELL.has(rraUpper) ? 'sell' : null;
  const techColor = techSide === side ? color : techSide ? '#b45309' : '#94a3b8';
  const techDesc = _whyPlain(row.rr_why || row.rr_desc || row.tn_td_desc || row.bb_desc || '');  // rr_why: plain-English reason (etl/technical_why.py)
  h += `<div>Technical : <b style="color:${techColor};">${rra}</b></div>`
     + `<div style="margin:2px 0 4px 4px;color:#64748b;">${techDesc ? escapeHtml(techDesc) : 'no descriptor'}</div></div>`;

  // ---- Agreement checklist -- rows with a `sub` breakdown (Tradability)
  // get the same full item-by-item list the SYMBOL cell's 🎯 popover shows
  // (_tradabilityBreakdown), indented underneath, instead of just the
  // one-line summary -- user: "what I see in [the Tradability] popover, can
  // we add the missing parts to Final Call popover?"
  if (checklist.length) {
    h += `<div style="font-size:10px;line-height:1.6;border-top:1px solid #e5e7eb;margin-top:4px;padding-top:4px;">`
       + checklist.map(rw => {
           // Same color-by-value treatment as the Tradability sub-list's
           // own labels (_tradabilityBreakdown's it.color) -- bold, colored
           // by agree/conflict/neutral, not just the ✓/✗/○ glyph.
           const rowColor = rw.agree ? color : rw.conflict ? '#b45309' : '#94a3b8';
           const icon = rw.agree ? '<span style="color:' + color + ';">✓</span>'
             : rw.conflict ? '<span style="color:#b45309;">✗</span>'
             : '<span style="color:#cbd5e1;">○</span>';
           const glyph = rw.icon ? escapeHtml(rw.icon) + ' ' : '';
           let line = `<div>${icon} ${glyph}<span style="color:${rowColor};font-weight:700;">${escapeHtml(rw.label)}</span>`
             + ` — <span style="color:#374151;">${escapeHtml(rw.reason)}</span></div>`;
           if (rw.sub && rw.sub.length) {
             line += `<div style="margin:2px 0 4px 16px;">` + rw.sub.map(it =>
               `<div><span style="color:${it.color};font-weight:700;">${escapeHtml(it.label)}</span>: `
               + `<span style="color:#374151;">${escapeHtml(it.detail)}</span></div>`
             ).join('') + `</div>`;
           }
           return line;
         }).join('') + `</div>`;
  }

  if (flags.length) {
    h += `<div style="font-size:10px;color:#b45309;border-top:1px solid #e5e7eb;padding-top:4px;margin-top:4px;">`
       + flags.map(f => '⚠ ' + escapeHtml(f)).join('<br>') + `</div>`;
  }
  return h;
}

// ==========================================================================
// Action popup V2 — driver-first redesign (mockup approved 2026-08-20).
// Reuses the SAME real computations _buildActionPopHtml already relies on
// (finalCall, _tradabilityBreakdown, _signalReasons, state.scorecard,
// state.sourceScorecard, _macroMemberBarsHtml's stance data) rendered into
// the mockup's 3-tier layout instead of the original's checklist layout.
// Behind a temporary toggle — see the [data-actionpop] handler above.
// ==========================================================================

function _actionPopV2Enabled() {
  // V2 is the default as of 2026-08-20. Old layout (_buildActionPopHtml) is
  // kept only as a rollback escape hatch (localStorage.actionPopV2='0') until
  // V2 is validated in the field, at which point delete _buildActionPopHtml,
  // this function, and the ternary at the [data-actionpop] handler above.
  try { return localStorage.getItem('actionPopV2') !== '0'; } catch (_) { return true; }
}



























function _buildPvvPopHtml(r) {
  const sym = r.tos_symbol || '—';
  let det = r.pvv_detail;
  if (typeof det === 'string') { try { det = JSON.parse(det); } catch (_) { det = null; } }
  const isNoAction = !r.pvv_decision || r.pvv_decision === 'NO_ACTION';
  const todaySig = det && det.today ? det.today.sig : null;
  const decision = isNoAction
    ? `– ${todaySig ? `(${todaySig}, no confirmed setup)` : '(no confirmed setup)'}`
    : (_PVV_LABEL[r.pvv_decision] || r.pvv_decision);
  const dColor = _PVV_DECISION_COLOR[r.pvv_decision] || '#94a3b8';
  const info = _PVV_DECISION_INFO[r.pvv_decision] || null;
  let h = `<div class="sp-title">${escapeHtml(sym)} PVV &mdash; `
        + `<span style="color:${dColor};font-weight:700;">${escapeHtml(decision)}</span>`
        + (info ? ` <span style="color:#94a3b8;font-weight:400;font-size:9px;">(${escapeHtml(info.condition)})</span>` : '')
        + `</div>`;
  if (info) {
    h += `<div style="color:#64748b;font-size:10px;margin:2px 0 6px;">${escapeHtml(info.meaning)}</div>`;
  }
  if (!det) {
    h += `<div style="color:#94a3b8;font-size:10px;">No PVV detail available.</div>`;
    return h;
  }
  // TASK_127: outlook line + decision-formula line, above the bucket table.
  const outlookInfo = det.outlook || null;
  const outlookVal = outlookInfo ? outlookInfo.value : null;
  const outlookSrc = outlookInfo ? outlookInfo.source : null;
  const outlookColor = outlookVal === 'Bullish' ? '#16a34a' : (outlookVal === 'Bearish' ? '#dc2626' : '#94a3b8');
  const outlookLabel = outlookVal
    ? `${outlookVal} (${outlookSrc || 'RR'})`
    : 'no outlook — BB fallback';
  const sigTodayForFormula = (det.today && det.today.sig) ? det.today.sig : '—';
  h += `<div style="font-size:10px;margin:0 0 2px;">Outlook: `
     + `<span style="color:${outlookColor};font-weight:700;">${escapeHtml(outlookLabel)}</span></div>`;
  h += `<div style="color:#94a3b8;font-size:9px;margin:0 0 6px;">decision = outlook &times; today `
     + `= ${escapeHtml(outlookVal || 'none')} &times; ${escapeHtml(sigTodayForFormula)}</div>`;
  const rowsDef = [
    ['Today', det.today],
    ['5d',    det.d5],
    ['3w',    det.w3],
    ['3m',    det.m3],
  ];
  h += '<table class="pvv-tbl"><colgroup>'
     + '<col class="pvv-col-k"><col class="pvv-col-v"><col class="pvv-col-v"><col class="pvv-col-v"><col class="pvv-col-v">'
     + '</colgroup>';
  h += `<tr class="pvv-hdr"><td class="k"></td><td class="v">Signal</td><td class="v">Price</td>`
     + `<td class="v">Volume</td><td class="v">Vol</td></tr>`;
  for (const [label, b] of rowsDef) {
    if (!b) { h += `<tr><td class="k">${label}</td><td colspan="4" class="v">—</td></tr>`; continue; }
    const sig = b.sig || 'NA';
    const sigColor = _pvvSigColor(sig);
    const gatedMark = b.gated ? ' <span style="color:#f59e0b;" title="Demoted by the 3w trend-value gate">(gated)</span>' : '';
    const srcMark = b.vol_src === 'hv' ? ' <span style="color:#94a3b8;" title="IV unavailable — using historical_vol">[hv]</span>' : '';
    if (label === '3m') {
      h += `<tr><td class="k">${label}</td>`
         + `<td class="v" style="color:${sigColor};font-weight:700;">${escapeHtml(sig)}</td>`
         + `<td class="v" style="white-space:normal;" title="Price/SMA50 &middot; SMA50/SMA200 (ratio, >1 = above)">`
         +   `P/50 ${_pvvRatio(b.price_vs_sma50)}<br>50/200 ${_pvvRatio(b.sma50_vs_sma200)}</td>`
         + `<td class="v" style="color:#94a3b8;" title="3m bucket has no volume leg (price-structure + IV only, per spec)">n/a</td>`
         + `<td class="v" title="IV percentile">IVp ${b.iv_pctile != null ? Number(b.iv_pctile).toFixed(0) : '—'}${srcMark}</td></tr>`;
      continue;
    }
    h += `<tr><td class="k">${label}${gatedMark}</td>`
       + `<td class="v" style="color:${sigColor};font-weight:700;">${escapeHtml(sig)}</td>`
       + `<td class="v">${_pvvArrow(b.p_dir)} ${_pvvPct(b.p_roc)}</td>`
       + `<td class="v">${_pvvArrow(b.v_dir)} ${_pvvPct(b.v_roc)}</td>`
       + `<td class="v">${_pvvArrow(b.vol_dir)} ${_pvvPct(b.vol_roc)}${srcMark}</td></tr>`;
  }
  h += '</table>';
  return h;
}

// ---- TASK_70: Final Call (cal) cell renderer ----
// Shows the calibrated final call (derived from bull_prob) beside the existing
// Final Call column so the user can compare them side-by-side.
// Uses the same badge style as _finalCallHtml but reads *_cal fields.
// A "vs" highlight (amber border) is added when the two disagree on side.
function _finalCallCalHtml(r) {
  const code = r.final_code_cal;
  // No placeholder dash (2026-09-01, user: "CALC column remove -") -- the
  // CALC model is currently inactive (ref_bull_model has no active row, see
  // docs/audit -- every row shows this empty state right now), so a "—" in
  // every cell was just clutter; blank reads cleaner until it's reactivated.
  if (code == null || code === '') {
    return '';
  }
  const label    = r.final_action_cal || code;
  const side     = r.final_side_cal   || 'neutral';
  const strength = Number(r.fc_strength_cal) || 0;
  // Treat as feasible when code is non-null.
  var fcDisp = actionDisplay(code);
  var colorCls = (fcDisp.colorCls || 'act-neutral') + '-fill';
  // "vs" highlight: amber left-border when cal side differs from existing FC side.
  var vsBorder = '';
  var vsTitle   = '';
  const existSide = r.final_side || 'neutral';
  if (existSide && side !== existSide) {
    vsBorder = 'border-left:3px solid #f59e0b;padding-left:3px;';
    vsTitle  = ' — disagrees with Final Call (' + existSide + ' vs ' + side + ')';
  }
  var tipText = 'Cal: ' + label + ' (strength ' + strength + ', p=' +
    (r.bull_prob != null ? Math.round(Number(r.bull_prob)*100) + '%' : '?') +
    ')' + vsTitle;
  return '<span class="act-badge act-badge-sm ' + colorCls + '" ' +
    'style="' + vsBorder + '" title="' + escapeHtml(tipText) + '">' +
    escapeHtml(label) + '</span>';
}

// ---- column sorting ----
function sortRows() {
  const { key, dir, type } = state.sort;
  const num = type === 'num';
  state.rows.sort((a, b) => {
    let va = a[key], vb = b[key];
    const aE = va === null || va === undefined || va === '';
    const bE = vb === null || vb === undefined || vb === '';
    if (aE && bE) return 0;
    if (aE) return 1;
    if (bE) return -1;
    if (num) {
      va = Number(va); vb = Number(vb);
      if (isNaN(va) && isNaN(vb)) return 0;
      if (isNaN(va)) return 1;
      if (isNaN(vb)) return -1;
      return (va - vb) * dir;
    }
    va = String(va).toLowerCase();
    vb = String(vb).toLowerCase();
    return va < vb ? -dir : va > vb ? dir : 0;
  });
}

function updateSortIndicators() {
  document.querySelectorAll('#actGrid th.sortable').forEach(th => {
    const base = th.dataset.label || th.textContent.trim();
    const key = th.dataset.key;
    // 2026-09-19: header filter funnel, rebuilt here every time alongside
    // the sort arrow since this innerHTML rewrite would otherwise wipe out
    // any icon appended separately (same reasoning as _applyChgIdyBadge's
    // own comment below).
    //
    // filterKey/filterType default to the sort key/type, but a few columns
    // (ACTION, MACRO, PVV, CALC) sort by a numeric strength/rank score while
    // actually DISPLAYING a small fixed set of text codes (e.g. ACTION sorts
    // by _fc_strength but shows "SELL TO MIN"/"BUY MORE"/...) -- filtering
    // those by min/max on the hidden score make no sense to look at, so
    // data-filter-key/data-filter-type (set in actionable.html) override to
    // the actual displayed field for just those. User: "why all columns have
    // min/max instead of distinct values for example action column?"
    const filterKey  = th.dataset.filterKey  || key;
    const filterType = th.dataset.filterType || th.dataset.type || 'str';
    const filterActive = !!state.colFilters[filterKey];
    th.classList.toggle('col-filtered', filterActive);
    const filterIcon = key
      ? ` <span class="col-filter-ic${filterActive ? ' active' : ''}" data-filter-key="${filterKey}" data-filter-type="${filterType}" data-filter-label="${escapeHtml(base)}" title="Filter ${escapeHtml(base)}">&#9662;</span>`
      : '';
    if (key === state.sort.key) {
      th.innerHTML = escapeHtml(base) + ' <span class="sort-ind">' +
        (state.sort.dir === 1 ? '&#9650;' : '&#9660;') + '</span>' + filterIcon;
    } else {
      th.innerHTML = escapeHtml(base) + filterIcon;
    }
  });
  // Re-apply after every rebuild above (a sort click rewrites every th's
  // innerHTML, which would otherwise wipe this out) -- see its own comment.
  _applyChgIdyBadge();
}

// %CHG column IDY badge (2026-09-02, user: "since all stocks get the
// update at the same time can we display IDY in the header" -- was a
// per-row "IDY @ HH:MM" tag repeated on every intraday row, which is
// exactly the same info on every one of them since the whole batch lands
// in one TL/Y load (verified: every intraday-tagged row shares one
// export_time/quote_source). One badge on the column header instead.
// _lastChgIdy is module state (not recomputed inline) because the badge
// has to survive updateSortIndicators() rebuilding the header's innerHTML
// on every sort click, independent of when the data itself last loaded.
let _lastChgIdy = null;  // {time, source} | null

// Today's close as HHMM, from the market calendar (1300 on an early close).
let _closeHhmm = 1600;   // close-ok: until the calendar answers
fetch('/api/market-session').then(r => r.json()).then(s => {
  if (s.close_min) _closeHhmm = Math.floor(s.close_min / 60) * 100 + s.close_min % 60;
}).catch(() => {});

function _computeChgIdy() {
  const idyRow = (state.allRows || []).find(r => {
    if (!r.quote_is_intraday) return false;
    const raw = String(r.export_time || '').replace(/:/g, '');
    if (raw.length < 4) return false;
    const hhmm = parseInt(raw.slice(0, 4), 10);
    return hhmm >= 930 && hhmm < _closeHhmm;  // regular market hours
  });
  if (!idyRow) return null;
  const raw = String(idyRow.export_time || '').replace(/:/g, '');
  const time = raw.slice(0, 2) + ':' + raw.slice(2, 4);
  const source = { TL: 'TOS Level', TD: 'TOS Daily', Y: 'Yahoo', CACHE: 'Yahoo (cached)' }[idyRow.quote_source]
    || idyRow.quote_source || 'unknown';
  return { time, source };
}

// Called from the load pipeline once fresh data is in state.allRows.
function _updateChgHeaderIdy() {
  _lastChgIdy = _computeChgIdy();
  _applyChgIdyBadge();
}

function _applyChgIdyBadge() {
  const th = document.querySelector('#actGrid th[data-col="chg"]');
  if (!th) return;
  const existing = th.querySelector('.chg-idy-badge');
  if (existing) existing.remove();
  if (!_lastChgIdy) return;
  const badge = document.createElement('span');
  badge.className = 'chg-idy-badge';
  badge.textContent = 'IDY';
  badge.title = `Intraday quote as of ${_lastChgIdy.time} — source ${_lastChgIdy.source}. `
    + `Every symbol updates in this same batch, so this applies to the whole column, not just one row.`;
  badge.style.cssText = 'font-size:8px;color:#0a84ff;font-weight:700;margin-left:3px;vertical-align:top;';
  th.appendChild(badge);
}

// Columns whose most useful first-click order is descending, not the
// generic ascending default — empty for now (was "3W"/_agree3, removed
// with the grid column; kept as reusable infra for the next column that
// wants this).
const _DEFAULT_DESC_SORT_KEYS = new Set([]);

function initSorting() {
  document.querySelectorAll('#actGrid th.sortable').forEach(th => {
    // Preserve data-label if already set in HTML (e.g. for multi-line headers)
    if (!th.dataset.label) th.dataset.label = th.textContent.trim();
    th.addEventListener('click', () => {
      const key = th.dataset.key;
      if (state.sort.key === key) {
        state.sort.dir = -state.sort.dir;
      } else {
        state.sort.key = key;
        state.sort.dir = _DEFAULT_DESC_SORT_KEYS.has(key) ? -1 : 1;
        state.sort.type = th.dataset.type || 'str';
      }
      updateSortIndicators();
      renderGrid();
    });
  });
}

// Empty-state message (U11). Distinguishes "nothing left to do" (everything
// acted/snoozed — matchesBaseFilters excluded every row) from "your filters
// hid everything" (action chip / actionable-only filtered a non-empty
// baseRows down to zero), each with the right message + affordance.
function _emptyStateHtml() {
  if (state.allRows.length > 0 && state.baseRows.length === 0) {
    return `All caught up for ${escapeHtml(state.date || '')}.`;
  }
  if (state.allRows.length > 0 && state.rows.length === 0) {
    return 'No rows match these filters. '
      + '<button type="button" id="emptyClearFiltersBtn" class="btn" style="margin-left:6px;">Clear Filters</button>';
  }
  return 'No actionable rows match these filters.';
}




function renderGrid() {
  for (const r of state.rows) {
    r._snapshot = _winningSnapshot(r);
    r._isNew = _isNewSnapshot(r);
    // Re-compute priority and final call here in case scorecard loaded after allRows.
    var fc = finalCall(r);
    r._fc_strength = fc.strength;
    r._fc_code     = fc.code;
    r._fc_side     = fc.side;
    // TASK_124: Trade Mode's own criteria already narrows to entry-ripe
    // qualifying buys — never band these into the collapsed Watchlist.
    r._watchlisted = (state.filters.act_only || state.filters.plan_only) ? false : _buyNoiseGated(r);
    r._actionInfo = _actionedInfo(r);
    r._priority = _computePriority(r);
    r._pvv_rank = _pvvRank(r.pvv_decision);
  }
  _applyLiveToRows();
  hideSourcePop();
  sortRows();
  updateSortIndicators();
  const tb = $('actBody');
  tb.innerHTML = '';
  const sections = _layoutSections(state.rows);
  state.lastSections = sections;       // for the Copy groups button
  const total = state.rows.length;
  $('rowCount').textContent = `${total} row${total === 1 ? '' : 's'}`;
  _updateColFilterChip();
  const emptyEl = $('emptyState');
  if (emptyEl) {
    emptyEl.style.display = sections.length === 0 ? 'block' : 'none';
    if (sections.length === 0) emptyEl.innerHTML = _emptyStateHtml();
  }
  if (state.sort.key === '_a_plan') {
    const rank = i => (i.side === 'sell' ? 0 : 1);        // sells stay above buys
    for (const g of sections.filter(x => x.key !== 'new' && x.key !== 'watch').flatMap(x => x.groups)) {
      const val = i => _acctSortValue(g.title, i.row.tos_symbol, state.sort.key);
      g.items.sort((p, q) => rank(p) - rank(q) || (val(p) - val(q)) * state.sort.dir);
    }
  }

  // 2026-12-16, user: Focus follows the grid -- one card per line, top to bottom (read after the sort above).
  state.actionLines = sections.filter(s => s.key === 'act' || s.key === 'new')
    .flatMap(s => s.groups.flatMap(g => g.items.filter(i => !i.other && !i.done).map(i => ({ row: i.row, account: i.account || '' }))));
  // 2026-12-30, user: the ✋ stocks under New adds are stepped through by Focus too
  state.gridLines = sections.flatMap(s => s.groups.flatMap(g => g.items.map(i => ({ row: i.row, account: i.account || '', other: !!i.other, act: (s.key === 'act' || s.key === 'new') && !i.done }))));

  // Cached so copySymbols() can copy exactly what's on screen right now.
  const visible = new Set(), summed = new Set();
  for (const sec of sections) {
    for (const g of sec.groups) {
      const open = _groupOpen(g.key, sec.key);
      let summary = '';
      const acct = sec.key !== 'new' && sec.key !== 'watch';
      const first = acct && !summed.has(g.title);      // the account's first header line
      if (first) {
        summary = _acctHeaderHtml(g.title); summed.add(g.title);
      }
      tb.appendChild(_groupRowEl(g, sec.key, open, summary, first));
      if (!open) continue;
      for (const item of g.items) {
        tb.appendChild(_buildRowEl(item.row, { section: sec.key, account: item.account, warn: item.warn, other: item.other,
          planned: item.planned, done: item.done }));
        visible.add(item.row);
      }
      for (const u of g.unrated) tb.appendChild(_unratedRowEl(u));
    }
  }
  state.visibleRows = Array.from(visible);
  _fitSourcesCol();
  _alignAnchorBoxes(tb);
}

// 2026-12-14, user: the Action button, Act $ and the This stock line sit level. Cells are middle-aligned, so every
// .hdr-anchor-box of a row gets the row's tallest height. All heights are read first, then written (one reflow).
function _alignAnchorBoxes(tb) {
  const rows = Array.from(tb.rows, tr => Array.from(tr.querySelectorAll('.hdr-anchor-box')));
  const tallest = rows.map(boxes => boxes.reduce((m, b) => Math.max(m, b.offsetHeight), 0));
  rows.forEach((boxes, i) => { if (tallest[i]) boxes.forEach(b => { b.style.minHeight = tallest[i] + 'px'; }); });
}

// 2026-12-03, user: Sources narrowed to 60% of its natural width; the room it frees is shared by the first five columns and
// RR..RSI, in proportion to their widths. Measured on screen, because the natural width depends on the longest reason shown;
// a cut-off reason is still in the hover popup. (Room / Plan is as wide as its one-line text.)
const _WIDEN_COLS = ['bulk', 'h', 'chg', 'action','rr', 'vlm', 'iv', 'macd', 'macdh', 'rsi'];
function _fitSourcesCol() {
  const grid = document.getElementById('actGrid');
  if (!grid) return;
  const th = c => grid.querySelector(`thead th[data-col="${c}"]`);
  const src = th('sources'), others = _WIDEN_COLS.map(th).filter(Boolean);
  if (!src) return;
  grid.style.setProperty('--src-max', 'none');
  for (const el of others) {                              // back to the page's own widths before measuring
    if (el.dataset.w0 === undefined) { el.dataset.w0 = el.style.width; el.dataset.m0 = el.style.minWidth; }
    el.style.width = el.dataset.w0; el.style.minWidth = el.dataset.m0;
  }
  const sw = src.offsetWidth;                             // 0 = column hidden
  if (!sw) return;
  const widths = others.map(el => el.offsetWidth), total = widths.reduce((a, w) => a + w, 0);
  const srcW = Math.round(sw * 0.6);
  grid.style.setProperty('--src-max', (srcW - 8) + 'px');     // 8 = the cell's left and right padding
  if (total) others.forEach((el, i) => { if (widths[i]) el.style.width = el.style.minWidth = Math.round(widths[i] + (sw - srcW) * widths[i] / total) + 'px'; });
}

// Holds start closed; picking an account, ticking only Hold, a search or a pick-your-own-rows filter opens them. A click
// wins until the Acct choice changes (_resetHoldToggles).
function _resetHoldToggles() {
  for (const k of Object.keys(state.secOpen)) if (k.startsWith('hold:')) delete state.secOpen[k];
  _saveSecOpen();
}

// 2026-12-22, user: expand / collapse icons for everything (first column header) and per account (its first header line).
// The choice is kept for this tab, so the automatic page refresh does not undo it.
function _loadSecOpen() {
  try { return JSON.parse(sessionStorage.getItem('actSecOpen')) || {}; } catch (e) { return {}; }
}
function _saveSecOpen() {
  try { sessionStorage.setItem('actSecOpen', JSON.stringify(state.secOpen)); } catch (e) {}
}
const _SEC_ICONS = [['expand', '&#8862;', 'Expand all'], ['collapse', '&#8863;', 'Collapse all'],
  ['actions', '&#9889;', 'Actions only: open sells, buys and new adds; close the rest'], ['only', '&#9678;', 'Only this account']];
// mode = expand | collapse | actions | only; account = one account's sections, '' = every section ('only' needs an account).
function _secApply(mode, account) {
  for (const sec of state.lastSections || []) {
    for (const g of sec.groups) {
      const mine = sec.key !== 'new' && sec.key !== 'watch' && g.title === account;
      if (account && mode !== 'only' && !mine) continue;
      state.secOpen[g.key] = mode === 'expand' ? true : mode === 'collapse' ? false
        : mode === 'only' ? mine : (sec.key === 'act' || sec.key === 'new');
    }
  }
  _saveSecOpen();
  renderGrid();
}
document.addEventListener('click', ev => {
  const b = ev.target.closest && ev.target.closest('[data-secmode]');
  if (!b) return;
  ev.preventDefault(); ev.stopPropagation();
  _secApply(b.dataset.secmode, b.dataset.secacct || '');
}, true);

function _groupOpen(key, section) {
  if (state.focusKeys) return state.focusKeys.has(key);      // Focus is open: only the groups it steps through
  if (state.secOpen[key] !== undefined) return state.secOpen[key];
  if (section === 'act' || section === 'new' || section === 'watch') return true;
  const f = state.filters;
  if (section === 'zero' || section === 'done') {   // actioned and $0 rows stay closed unless the user is looking for particular stocks
    return !!(f.symbol_search || (f.symbols_multi && f.symbols_multi.length) || f.watch_only || f.act_only || f.plan_only);
  }
  const holdOnly = f.chk_hold && !f.chk_sell && !f.chk_buy && !f.chk_new;
  if (f.account || holdOnly || f.symbol_search || (f.symbols_multi && f.symbols_multi.length) || f.watch_only) return true;
  return !!(f.act_only || f.plan_only);
}

function _bandRowEl(html, cssText) {
  const tr = document.createElement('tr');
  tr.className = 'watchlist-band-row';
  const td = document.createElement('td');
  td.colSpan = document.querySelectorAll('#actGrid thead th').length || 1;
  td.style.cssText = cssText;
  td.innerHTML = html;
  tr.appendChild(td);
  return tr;
}

// Clickable header of one account (or of New adds) with its counts.
function _groupRowEl(g, section, open, summary, first) {
  const count = side => g.items.filter(i => i.side === side).length;
  let counts;
  if (section === 'act' || section === 'zero' || section === 'done') {
    counts = section === 'done' ? String(g.all.length) + (g.inline ? ', shown in the main list' : '')
      : section === 'zero' ? g.items.length + ' $0'
      : [['sell', 'sell'], ['buy', 'buy']].filter(([s]) => count(s)).map(([s, w]) => `${count(s)} ${w}`).join(' · ');
  } else if (section === 'new') {
    const others = g.items.filter(i => i.other).length;
    counts = String(g.items.length - others) + (others ? ` + ${others} other` : '');
  } else {
    counts = String(g.items.length + g.unrated.length);
  }
  const icons = !first ? '' : _SEC_ICONS.map(([m, ic, tip]) => `<button type="button" data-secmode="${m}" data-secacct="${escapeHtml(g.title)}" `
    + `title="${tip}${m === 'only' ? '' : ' (' + escapeHtml(g.title) + ')'}" style="flex:none;cursor:pointer;border:1px solid #cbd5e1;background:#fff;`
    + `border-radius:3px;font-size:11px;padding:0 5px;margin-left:3px;">${ic}</button>`).join('');
  const right = section === 'done' || first;                 // something already pushed the copy button right
  const tr = _bandRowEl(
    // width:0 + min-width:100% keeps a long header line from widening the table
    `<div style="display:flex;align-items:center;width:0;min-width:100%;"><span style="flex:none;">`
    + `<span style="display:inline-block;width:14px;">${g.inline ? '' : open ? '&#9660;' : '&#9654;'}</span>`
    + `${escapeHtml(g.title)}${section === 'hold' ? ' holds' : section === 'zero' ? ' &ndash; nothing to do' : section === 'done' ? ' &ndash; actioned' : ''} <span style="font-weight:400;color:#64748b;">(${counts})</span></span>`
    + (summary || '')
    + (section === 'done' ? `<a href="#" class="grp-inline-link" style="flex:none;margin-left:auto;margin-right:10px;font-weight:600;color:#2563eb;">${g.inline ? 'Move back to actioned' : 'Show in main list'}</a>` : '')
    + (first ? `<span style="flex:none;display:inline-flex;margin-left:${section === 'done' ? '0' : 'auto'};margin-right:8px;">${icons}</span>` : '')
    + `<button type="button" class="grp-copy-btn" style="flex:none;margin-left:${right ? '0' : 'auto'};cursor:pointer;border:1px solid #cbd5e1;`
    + `background:#fff;border-radius:3px;font-size:11px;padding:0 5px;" title="Copy the symbols in this section">&#10697;</button></div>`,
    'padding:5px 10px;font-size:11px;font-weight:700;color:#1e293b;cursor:pointer;background:#f1f5f9;'
    + 'border-bottom:1px solid #e2e8f0;');
  tr.dataset.group = g.key;
  const cbtn = tr.querySelector('.grp-copy-btn');
  if (cbtn) cbtn.addEventListener('click', ev => {
    ev.stopPropagation();
    const syms = [...new Set([...(g.all || g.items).map(i => i.row && i.row.tos_symbol), ...(g.unrated || []).map(u => u.symbol)].filter(Boolean))];
    const done = () => { cbtn.textContent = '✓'; setTimeout(() => { cbtn.innerHTML = '&#10697;'; }, 1200); };
    const text = syms.join(', ');
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, () => {});
    else { const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); done(); } catch (e) {} ta.remove(); }
  });
  const link = tr.querySelector('.grp-inline-link');
  if (link) link.addEventListener('click', ev => {
    ev.preventDefault(); ev.stopPropagation();
    const show = !g.inline;
    state.doneInline[g.title] = show;
    if (show) for (const i of g.all) state.secOpen[(i.side === 'hold' ? 'hold:' : 'act:') + g.title] = true;   // open where they land
    _saveSecOpen();
    renderGrid();
  });
  tr.addEventListener('click', ev => {
    if (g.inline) return;
    if (ev.altKey) {                        // Alt+click: the same for this kind of section in every account
      for (const sec of state.lastSections || []) if (sec.key === section) for (const x of sec.groups) state.secOpen[x.key] = !open;
    } else state.secOpen[g.key] = !open;
    _saveSecOpen(); renderGrid();
  });
  return tr;
}

// A holding the dashboard does not rate (no row in /api/actionable), e.g. a mutual fund.
function _unratedRowEl(u) {
  const plan = (((state.acctHeader || {})[u.account] || {}).lines || []).filter(l => l.sym === u.symbol)
    .map(l => (l.side === 'BUY' ? 'Planned buy $' : 'Planned sell $') + _amtK(l.amount)).join(' · ');
  return _bandRowEl(`<strong>${escapeHtml(u.symbol)}</strong> &nbsp; ${u.value ? _amtK(u.value) + ' held' : 'not owned'} &nbsp; `
    + '<span style="color:#94a3b8;">No call</span>'
    + (plan ? ` &nbsp; <span style="color:#2f6b45;font-weight:600;">${escapeHtml(plan)}</span>` : ''),
    'padding:5px 24px;font-size:11px;color:#475569;');
}

// Td/Tn diagonal-arrow chip — same convention as the macro rail at the
// bottom of this screen (web/macro_areas.js's durArrow): label + up/down/
// flat glyph, colored green/red/gray, reusing that file's .msr-dur* CSS
// (styles.css) so the two read as one visual language. val: >0 up (↗),
// <0 down (↘), 0 flat (–), null/undefined = no data (blank, keeps the
// fixed-width box so nothing shifts).
function _durArrow(val, label) {
  if (val === null || val === undefined) {
    return `<span class="msr-dur" title="${escapeHtml(label)}: no data"></span>`;
  }
  if (val > 0) {
    return `<span class="msr-dur msr-dur-up" title="${escapeHtml(label)} up">${escapeHtml(label)}&#8599;</span>`;
  }
  if (val < 0) {
    return `<span class="msr-dur msr-dur-down" title="${escapeHtml(label)} down">${escapeHtml(label)}&#8600;</span>`;
  }
  return `<span class="msr-dur msr-dur-flat" title="${escapeHtml(label)}">${escapeHtml(label)}&ndash;</span>`;
}

// Td/Tn cell content for the Technical column: sign of (last_price - the
// Trade/Trend line), i.e. is price currently above or below each line —
// same formula api/routers/macro_areas.py uses for the rail's Td/Tn arrows.
function _technicalDurHtml(r) {
  const last = r.last_price != null ? Number(r.last_price) : null;
  const tradeVal = r.a_trade_value != null ? Number(r.a_trade_value) : null;
  const trendVal = r.a_trend_value != null ? Number(r.a_trend_value) : null;
  const tradeSig = (last != null && tradeVal != null) ? Math.sign(last - tradeVal) : null;
  const trendSig = (last != null && trendVal != null) ? Math.sign(last - trendVal) : null;
  if (tradeSig === null && trendSig === null) return '';
  return `<div style="display:flex;gap:4px;">${_durArrow(tradeSig, 'Td')}${_durArrow(trendSig, 'Tn')}</div>`;
}

// Builds one <tr> of the grid. ctx = {section, account, warn}: in an account's section the dollar cells are
// that account's (a stock held in two accounts has two rows).
function _buildRowEl(r, ctx) {
    const acct = (ctx && ctx.account) || '';
    if (!ctx) return _rowEl(r, ctx);
    // 2026-12-31, user: a line under no account (New adds, watch sections) is never marked as acted on -- no green button,
    // ✅ tag or dimming. A Done shows on its account's line.
    if (!acct) {
      const was = { ai: r._actionInfo, ua: r.last_user_action, dt: r.done_today, pa: r.prior_action };
      r._actionInfo = null; r.done_today = false;
      if (r.last_user_action === 'DONE') r.last_user_action = null;
      if (r.prior_action && r.prior_action.user_action === 'DONE') r.prior_action = null;
      try { return _rowEl(r, ctx); }
      finally { r._actionInfo = was.ai; r.last_user_action = was.ua; r.done_today = was.dt; r.prior_action = was.pa; }
    }
    const picked = _pickedAccountShort();
    r._ctxAcct = acct;
    if (!picked) _setRowAmt(r, acct);
    // 2026-12-15: a Done belongs to one account, so only that account's line is dimmed and tagged
    const keep = { ai: r._actionInfo, ua: r.last_user_action, dt: r.done_today }, notDone = r.done_today && !(ctx && ctx.done) && (r.done_accounts || []).length && !(r.done_accounts || []).includes('*');
    if (notDone && keep.ai && keep.ai.doneOnly) { r._actionInfo = null; r.last_user_action = null; r.done_today = false; }
    try { return _rowEl(r, ctx); }
    finally { delete r._ctxAcct; if (!picked) _setRowAmt(r, ''); r._actionInfo = keep.ai; r.last_user_action = keep.ua; r.done_today = keep.dt; }
}

function _rowEl(r, ctx) {
    const tr = document.createElement('tr');
    const _ua = (r.last_user_action || '').toUpperCase();
    const isActed = r._rowActed || (r.acct_state || {})[(ctx && ctx.account) || ''] === 'SKIPPED' || _ua === 'DONE' || _ua === 'SKIPPED' || _ua === 'OVERRIDDEN';
    if (isActed) tr.classList.add('row-acted');
    // Actioned rows stay in place, dimmed.
    if (r._actionInfo) { tr.classList.add('row-actioned-today'); tr.style.opacity = '0.6'; }
    if (r.stop_breached) tr.classList.add('row-stop-breach');
    if (r.conviction_hold && r.conviction_direction === 'AVOID' && r._fc_side === 'buy') {
      tr.classList.add('row-lt-avoid-conflict');
    } else if (r.conviction_hold && r.conviction_direction !== 'AVOID' && r.conviction_direction !== 'PIPELINE' && r._fc_side === 'sell') {
      tr.classList.add('row-lt-conflict');
    }
    if (r.watch_triggered && !r.watch_reviewed) tr.classList.add('row-watch-triggered');
    tr.dataset.sym = r.tos_symbol;
    tr.dataset.acct = (ctx && ctx.account) || '';

    const hitRateBadge = ctx && (ctx.section === 'act' || ctx.section === 'new') && !ctx.other ? _sourceHitRateBadge(r) : '';
    const otherHtml = ctx && ctx.other
      ? '<div>' + riEmoji('✋', 'Not a new buy\n• Reason: ' + (_notNewBuyReason(r) || 'it did not pass the New add tests') + '\n• Nobody holds it') + '</div>'
      : '';
    const warn = ctx && ctx.warn;
    if (ctx && ctx.account) (r._todayWarn = r._todayWarn || {})[ctx.account] = warn || null;   // read by the Action popup
    const warnHtml = warn
      ? '<div>' + riEmoji(warn.side === 'sell' ? '⏰💰' : '⏰🛒', 'Today\'s actions list says ' + (warn.side === 'sell' ? 'sell' : 'buy') + ', which differs from this row.'
          + (warn.listedOn ? '\n• ' + warn.listedOn + ' list' : '') + '\n• ' + warn.text) + '</div>'
      : '';
    let idleHtml = '';
    if (ctx && ctx.section === 'zero') {
      const zw = _zeroWhy((r.account_sizes || []).find(a => a.name === ctx.account), finalCall(r).side);
      idleHtml = riDrawn(/hold (enough|only the minimum)|^Already at the minimum/.test(zw) ? 'min' : /hold the maximum/.test(zw) ? 'max' : 'zero', zw);
    }

    // TrTnBBRskRng cell: run action through actionDisplay; attach rr-action-cell for hover tooltip
    const rrRaw = r.rr_action || '';
    const rrDisp = actionDisplay(rrRaw);
    const _rrIcData = actionIcon(rrRaw);
    const rrHtml = rrRaw
      ? `<span class="rr-main-ic" style="font-family:ui-monospace,monospace;font-size:24px;font-weight:700;color:${_rrIcData.color};cursor:help;flex-shrink:0;display:inline-block;width:36px;text-align:center;">${_rrIcData.glyph}</span>`
      : `<span class="rr-main-ic" style="font-size:12px;color:#cbd5e1;cursor:default;flex-shrink:0;display:inline-block;width:36px;text-align:center;">—</span>`;
    // TASK_132: BB-vs-RR band drift flag (drv_bb_rr_gap) — shows only when
    // the rolling 20d median APE has crossed WARN/ALERT; see
    // docs/tos_rr_calibration.md "Ongoing monitoring".
    const _bbDriftLine = _bbDriftHtml(r);
    const _rrSubLineHtml = (() => {
      const td = r.tn_td_desc || '', bb = r.bb_desc || '';
      const rr = r.rr_desc || (rrRaw && r.rr_bull_bear ? (r.rr_bull_bear === 'B' ? 'Bull' : 'Not-Bull') : '');
      if (!td && !bb && !rr && !_bbDriftLine) return '';
      const line = t => `<div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:120px;">${escapeHtml(t)}</div>`;
      return `<div class="rr-sub-line" style="font-size:9px;color:#94a3b8;line-height:1.4;" data-filled="1">${td ? line('TnTd: ' + td) : ''}${bb ? line('BB: ' + bb) : ''}${rr ? line('RR: ' + rr) : ''}${_bbDriftLine}</div>`;
    })();

    // RR column: reuses the shared .rr-rb/.rr-rb-tick bar (also used by
    // market_bar.js's mini-tape) — a tick showing where last price sits
    // between LRR (0%, left) and TRR (100%, right). Computed directly from
    // lrr/trr/last_price — NOT quote_pct_brr/ma_pct_brr, which position price
    // between the Trend/Trade technical lines (a different reference frame;
    // see etl/derive.py's pct_brr formula), not the Risk Range at all.
    const _lrrNum = r.lrr != null ? Number(r.lrr) : null;
    const _trrNum = r.trr != null ? Number(r.trr) : null;
    // r._rrPos is hoisted to load time (same formula, see the state.allRows
    // normalization pass) so the RR column header can sort by it — reused
    // here instead of recomputing, to avoid the two ever drifting apart.
    const _rrBarW = r._rrPos;
    // Compact number format so LRR/TRR labels fit the narrow 44px column
    // without wrapping: fewer decimals as magnitude grows.
    const _fmtRR = v => Math.abs(v) >= 100 ? Math.round(v).toString()
                       : Math.abs(v) >= 10  ? v.toFixed(1)
                       : v.toFixed(2);
    // % position number, colored the same low=green/high=red scale as the
    // IV percentile column (window._ivpBarColor) — low (near LRR) is the
    // favorable entry zone, high (near/at TRR, >=85) is the "caution" zone
    // _srcReasonsHtml's warn logic already flags (see _rawRrPos comment
    // above), so the color meaning lines up with that existing convention.
    // 2026-10-21, user: below LRR is not green -- amber when turning up, red while still falling (the clamped 0% used to read as the favourable end).
    const _rawP = (typeof _rawRrPos === 'function') ? _rawRrPos(r) : null;
    const _rrPosColor = (_rawP != null && _rawP < 0) ? ((r.pct_change != null && Number(r.pct_change) >= 0) ? '#b45309' : '#b91c1c')
                      : (window._ivpBarColor ? window._ivpBarColor(_rrBarW) : '#7c3aed');
    const _rrPosPctHtml = _rrBarW != null
      ? `<div style="font-size:10px;line-height:1;font-weight:700;text-align:center;font-variant-numeric:tabular-nums;color:${_rrPosColor};" title="Risk Range position: ${_rrBarW}% (LRR ${_lrrNum.toFixed(2)} – TRR ${_trrNum.toFixed(2)})">${_rrBarW}% ${_rrSrcTag(r)}</div>`
      : '';
    // 2026-10-21, user: a visible "TRR" (red, right) / "LRR" (green, left) pill under the bar when price is at that end. At TRR uses the same
    // range_trr_zone_pct width as the Caution warning; at LRR uses the same <= 15% convention as the Tradability read.
    const _trrZoneW = state.rangeTrrZone != null ? state.rangeTrrZone : 0.20;
    const _atTrrBar = _rrBarW != null && _rrBarW >= 100 * (1 - _trrZoneW);
    const _rawG = (typeof _rawRrPos === 'function') ? _rawRrPos(r) : null;       // unclamped: negative = below LRR
    const _belowLrr = _rawG != null && _rawG < 0;
    const _turnG = r.pct_change != null && Number(r.pct_change) >= 0;
    const _atLrrBar = _rrBarW != null && !_belowLrr && _rrBarW <= 15;
    // 2026-10-22, user: same as the popup bar -- outlined "TRR · high" / "LRR · low" when only the day's high / low reached the end zone.
    const _rngG = (_lrrNum != null && _trrNum != null && _trrNum > _lrrNum) ? (_trrNum - _lrrNum) : null;
    const _hiG = (_rngG && r.high_price != null) ? (Number(r.high_price) - _lrrNum) / _rngG * 100 : null;
    const _loG = (_rngG && r.low_price != null) ? (Number(r.low_price) - _lrrNum) / _rngG * 100 : null;
    const _lrrZoneW = state.rangeLrrZone != null ? state.rangeLrrZone : 0.25;
    const _highTrrBar = _hiG != null && _hiG >= 100 * (1 - _trrZoneW) && _rawG != null && _rawG > 50;
    const _lowLrrBar = _loG != null && _loG <= 100 * _lrrZoneW && _rawG != null && _rawG >= 0 && _rawG <= 50;
    const _aboveTrr = _rawG != null && _rawG > 100;
    // 2026-10-23, user: specific labels for every TRR / LRR case -- one shared spec with the Action popup (_rrPillSpec in actionable_pops.js).
    const _rrSp = _rrPillSpec({ lrr: _lrrNum, trr: _trrNum, price: r.last_price, high: r.high_price, low: r.low_price,
      trrZone: state.rangeTrrZone, lrrZone: state.rangeLrrZone, turnUp: _turnG });
    // 2026-12-28, user: two lines only -- [pill] % source (an LRR pill before, a TRR pill after), then LRR, bar, TRR
    const _rrAtPill = _rrSp ? _rrPillHtml({ ..._rrSp, top: _rrSp.top + ' ' + _rrSp.bottom }, 7, 7, true) : '';
    const _rrEnd = (v, name) => `<span style="font-size:8px;line-height:1;color:#94a3b8;" title="${name} ${v.toFixed(2)}">${_fmtRR(v)}</span>`;
    const rrBarHtml = _rrBarW != null
      ? `<div style="display:flex;flex-direction:column;align-items:stretch;gap:13px;">
           <div style="display:flex;justify-content:center;align-items:center;gap:9px;white-space:nowrap;">${_rrSp && _rrSp.side === 'lrr' ? _rrAtPill : ''}${_rrPosPctHtml}${_rrSp && _rrSp.side === 'trr' ? _rrAtPill : ''}</div>
           <div style="display:flex;align-items:center;gap:3px;">
             ${_rrEnd(_lrrNum, 'LRR')}
             <div class="rr-rb" style="flex:1 1 auto;min-width:24px;" title="Risk Range position: ${_rrBarW}% (LRR ${_lrrNum.toFixed(2)} – TRR ${_trrNum.toFixed(2)})"><div class="rr-rb-tick" style="left:${_rrBarW}%;"></div></div>
             ${_rrEnd(_trrNum, 'TRR')}
           </div>
         </div>`
      : '';

    // Final Call cell — reconciled action + confidence badge
    const fcHtml = _finalCallHtml(r);
    const amtIcon = _amountIconHtml(r, idleHtml);
    const actHtml = _sizePopAttrs(r) ? _gridActHtml(r).replace(/ title="[^"]*"/g, '') : _gridActHtml(r);

    const _tot = _curPos(r);                              // includes today's Done (see _doneAdj)
    let posStr = _tot ? _amtK(_tot) : '';
    // 2026-10-23, user: with an account picked in the Acct dropdown the POS cell reads "that account's $ (total $)", e.g. "$4k ($10k)".
    const _selAmt = _posSelectedAmt(r);
    // 2026-11-29, user: the total in brackets only when more than one account holds the stock
    const _ctx = r._ctxAcct || _pickedAccountShort(), _adj = _ctx ? _doneAdj(r.tos_symbol, _ctx).net : 0;
    if (_selAmt != null || _adj > 0) {
      posStr = _posAcctAmt(_heldNowUsd(_selAmt, r.tos_symbol, _ctx));
      if (ActLayout.heldAccounts(r).length > 1) posStr += ` (${_posAcctAmt(_tot)})`;
    }
    // 2026-12-16, user: everything is by account -- a row for an account that holds none of the stock must not show another account's $
    const _acctCtx = r._ctxAcct || _pickedAccountShort(), _noneHere = !!_acctCtx && _selAmt == null && !(_adj > 0);
    if (_noneHere) posStr = '0K' + (_tot ? ` (${_posAcctAmt(_tot)})` : '');      // $0 (total)
    posStr += _doneMark(r.tos_symbol, _acctCtx);
    // 2026-12-31, user: under New adds, an amount held in some account stands out (bold blue; hover names the accounts)
    const _heldSomewhere = ctx && ctx.section === 'new' ? ActLayout.heldAccounts(r) : [];
    if (_heldSomewhere.length && _tot) {         // only the held amount, not bold: the "($10K)" after "0K", else the amount itself
      const mark = v => `<span style="color:#0891b2;font-weight:800;" title="${escapeHtml('• Held in ' + _heldSomewhere.join(', '))}">${v}</span>`;
      posStr = /\([^)]*\)/.test(posStr) ? posStr.replace(/\([^)]*\)/, mark) : posStr.replace(/^[^<]+?(?=\s*<|$)/, mark);
    }
    const _hReason = _hiddenReason(r);
    tr.innerHTML = `
      <td data-col="bulk" style="padding:4px 4px; text-align:center; line-height:1.5;">
        <button type="button" class="row-act-btn${r._actionInfo ? ' row-act-done' : ''}" data-sym="${escapeHtml(r.tos_symbol)}" data-acct="${escapeHtml(r._ctxAcct || '')}" title="Done / Skip / Hide this stock, with an amount if it is part of a planned buy or sell">&#10003;</button>
        <div>${r.conviction_hold
          ? `<span class="lt-quick-btn lt-scope-btn lt-scope-active" data-sym="${escapeHtml(r.tos_symbol)}" title="Long-term conviction ${r.conviction_direction === 'AVOID' ? 'avoid' : r.conviction_direction === 'PIPELINE' ? 'pipeline (plan to buy)' : 'hold'} — ${escapeHtml(r.conviction_note || '')}\n\nClick to view/close.">${_ltSvg(r.conviction_direction)}</span>`
          : `<span class="lt-quick-btn lt-scope-btn" data-sym="${escapeHtml(r.tos_symbol)}" title="Add a long-term conviction note (analyst call note) — a reminder only. Hold badges this row so a SELL/REDUCE signal doesn't get mistaken for a reason to abandon the thesis; Avoid badges it so a BUY/ADD/INCREASE signal doesn't get mistaken for a reason to chase it. Doesn't suppress or change the signal itself.">${_ltSvg()}</span>`}</div>
        <div>${_watchLit(r)
          ? `<span class="watch-quick-btn watch-scope-btn watch-scope-lit" data-sym="${escapeHtml(r.tos_symbol)}" title="Your watch fired: ${escapeHtml((r._watchAlert && WatchAlerts.open(r.tos_symbol)[0]?.triggered_reason) || r.watch_triggered_reason || '')} — click to review">${_WATCH_BELL}</span>`
          : r.watch_id
          ? (r.watch_triggered
              ? `<span class="watch-quick-btn watch-scope-btn watch-scope-triggered" data-sym="${escapeHtml(r.tos_symbol)}" title="Triggered: ${escapeHtml(r.watch_triggered_reason || '')}${r.watch_reviewed ? ' (reviewed)' : ' — click to review'}">${_WATCH_BELL}</span>`
              : `<span class="watch-quick-btn watch-scope-btn watch-scope-active" data-sym="${escapeHtml(r.tos_symbol)}" title="Watching — ${escapeHtml(_watchConfigSummary(r))}\n\nClick to view/stop.">${_WATCH_BELL}</span>`)
          : `<span class="watch-quick-btn watch-scope-btn" data-sym="${escapeHtml(r.tos_symbol)}" title="Watch this symbol — set a % move, LRR/TRR/Trade/Trend/$ crossing, or a plain end-of-close reminder. Gets a combined email if it fires and you haven't reviewed it before the close-time digest.">${_WATCH_BELL}</span>`}</div>
      </td>
      <td data-col="h" class="num" style="font-size:10px;color:#f59e0b;font-weight:700;text-align:center;">${_hReason ? `<span title="${escapeHtml(_hReason)}">Y</span>` : ''}</td>
      <td data-col="chg" class="num">
        <!-- 2026-09-02, user: "make sure all vertical bars are aligned in
             the grid" -- both inner columns of _chgCandleControlsHtml are
             FIXED width (was shrink-to-fit), so the candle's X position
             can't drift with how wide this row's own %/price/range text
             happens to be. Verified with a real render across every row:
             candle X spread was ~4.5px shrink-to-fit, then ~1.5px with
             just the candle column fixed (the price/chip column's own
             varying width was still shifting the shared centered flex
             row) -- fixing BOTH columns' width brought it to exactly 0px.
             Widths sized from the real worst case across all 1053 rows
             measured with canvas.measureText, not guessed: candle column
             22px comfortably fits "-100%"-class text; price/chip column
             60px fits the widest range seen ("$26,063 - $26,234", ~55px).
             Margin-top calibration inside the widget (chip~Symbol name,
             price~hit-rate badge, range~tradability badge) -- history in
             _chgCandleControlsHtml's own comment (factored out 2026-09-02
             so the Action popup can reuse this exact markup). Candle<->
             chip gap, 2026-09-02: 9px -> 4.5px (user: "reduce the space
             between vertical bar and % change number box by half") ->
             3px -> 0.125px -> 0px ("make it to 0px here and also in the
             popover window") -- horizontal-only, doesn't touch any of
             the vertical calibration above (that's all margin-top,
             unaffected by this row's own gap). -->
        ${_chgCandleControlsHtml(r, 0)}
      </td>
      <td data-col="sym" data-sym-cell="${escapeHtml(r.tos_symbol)}" style="padding:6px 4px; text-align:center;" title="${r.rr_name && r.rr_name !== r.tos_symbol ? escapeHtml(r.tos_symbol) : ''}">
        <div class="hdr-anchor-box">
          <div class="sym-line"><strong class="tv-sym-link" data-notespop="${escapeHtml(r.tos_symbol)}" style="font-size:11px;color:${_symOutlookColor(r)};" title="Hover for comments">${escapeHtml(r.rr_name || r.tos_symbol || '')}</strong>${_listBadgesHtml(r)}${ctx && ctx.section === 'watch' ? _rankChipHtml(r, true) : ''}${ctx && ctx.planned ? riDrawn('plan', 'Your Builder plan buys this.\n• The account does not own it yet', 12) : ''}</div>
          ${ctx && ctx.section === 'watch' ? _belowTrendHtml(r) : ''}
          ${r._watchlisted && r._isNew
            ? riDrawn('newdata', 'On list. Waiting for a good price to buy.\n• The list\'s data just arrived for this date\n• Technical is not ready to buy yet', 17)
            : ''}
          ${hitRateBadge ? '<div style="margin-top:1px;">' + hitRateBadge + '</div>' : ''}
          ${_actionTagHtml(r)}
          ${warnHtml}
          ${otherHtml}
        </div>
      </td>
      <td data-col="action" style="padding:6px 4px;"><div class="hdr-anchor-box">${fcHtml}</div></td>
      <td data-col="amt" class="num">
        <div class="hdr-anchor-box"${_sizePopAttrs(r)}>
        <div class="amt-act">${actHtml && amtIcon ? amtIcon + ' ' : ''}${actHtml}</div>
        <div style="font-size:11px; color:#475569;" ${r.held_accounts && !_noneHere ? `title="${escapeHtml(_posBreakdown(r) ? _posBreakdown(r).title : 'Held in: ' + _heldAccountsDisplay(r.held_accounts))}"` : ''}>${!actHtml && amtIcon ? amtIcon + ' ' : ''}${posStr || (r.held_accounts && !_noneHere ? '<span style="color:#cbd5e1;">—</span>' : '<span style="color:#94a3b8;white-space:nowrap;">Not held</span>')}${r.held_accounts && !r._ctxAcct ? `<div style="font-size:8px;line-height:1.2;color:#94a3b8;white-space:normal;">${escapeHtml(_posBreakdown(r) ? _posBreakdown(r).line : _heldAccountsDisplay(r.held_accounts))}</div>` : ''}</div>
        ${_sizeLineHtml(r)}
        </div>
      </td>
      <td data-col="apl" class="num" style="padding:4px 3px; white-space:nowrap;"><div class="hdr-anchor-box">${_acctCellHtml(r, 'apl')}</div></td>
      <td data-col="pln" class="num" style="padding:4px 3px; white-space:nowrap;"><div class="hdr-anchor-box">${_acctCellHtml(r, 'pln')}</div></td>
      <td data-col="macro" style="padding:4px 6px; text-align:center;"><div class="hdr-anchor-box">${macroCellHtml(r)}</div></td>
      <td data-col="pvv" style="padding:4px 6px; text-align:center; white-space:nowrap;">${_pvvCellHtml(r)}</td>
      <td data-col="live" style="padding:4px 6px; text-align:center; white-space:nowrap;">${_liveCellHtml(r)}</td>
      <td data-col="plan" style="padding:4px 6px; text-align:left;">${_planPillsHtml(r)}</td>
      <td data-col="rr" style="padding:6px 4px;">${rrBarHtml}</td>
      <td data-col="vlm" class="num rvol-cell" data-sym="${escapeHtml(r.tos_symbol)}" data-volpop style="cursor:default;">
        <div style="line-height:16px;">${typeof rvolDot === 'function' ? rvolDot(r.rvol, r.rvol_prior) : ''}</div>
        ${_vrocHtml(r)}
      </td>
      <td data-col="iv" class="num" data-sym="${escapeHtml(r.tos_symbol)}" data-ivpop style="padding:3px 4px;cursor:default;text-align:center;">${(() => {
        const ivpVal = r.iv_percentile != null ? Math.round(Number(r.iv_percentile)) : null;
        const hvVal  = r.hv != null ? Number(r.hv) * 100 : null;
        const ivVal  = r.imp_volatility != null ? Number(r.imp_volatility) * 100 : null;
        const ivpCol = window._ivpBarColor ? window._ivpBarColor(ivpVal) : '#7c3aed';
        const fmt = v => v != null ? Math.round(v) : '—';
        return `<div style="font-size:8px;line-height:1.2;white-space:nowrap;font-variant-numeric:tabular-nums;">`
          + `<span style="color:#374151;">HV:${fmt(hvVal)}</span>`
          + `<span style="margin-left:5px;color:#000;">IV:${fmt(ivVal)}</span>`
          + `<span style="margin-left:5px;color:${ivpCol};font-weight:700;">RK:${fmt(ivpVal)}</span>`     // 2026-12-28, user
          + `</div>`
          + _volSpikeChipHtml(r)
          + _ivHvStatusHtml(r);
      })()}</td>
      <td data-col="macd" class="num" style="font-size:11px;font-weight:600;color:${_macdColor(r.a_macd_brr)}">${r.a_macd_brr != null ? Number(r.a_macd_brr).toFixed(2) : ''}${_macdCaret(r.a_macdh_d_brr)}</td>
      <td data-col="macdh" class="num" style="font-size:11px;font-weight:600;color:${_macdColor(r.a_macdh_d_brr)}">${r.a_macdh_d_brr != null ? Number(r.a_macdh_d_brr).toFixed(2) : ''}${_macdCaret(r.a_macdh_d_brr)}</td>
      <td data-col="rsi" class="num" style="font-size:11px;font-weight:600;color:${_rsiColor(r.rsi)}">${r.rsi != null ? Number(r.rsi).toFixed(1) : ''}${r.rsi != null ? `<div style="line-height:1.2;">${_factorEdgeTag('RSI', _rsiBucket(r.rsi), true)}</div>` : ''}</td>
      <td data-col="calc" style="padding:6px 4px; text-align:center;">${_finalCallCalHtml(r)}</td>
      <td data-col="sources" class="act-action-cell" data-sym="${escapeHtml(r.tos_symbol)}" style="padding:6px 4px; cursor:help;">
        <div style="display:flex;align-items:flex-start;gap:8px;">
          ${_srcReasonsHtml(r)}
        </div>
      </td>
      <td data-col="technical" class="rr-action-cell" data-sym="${escapeHtml(r.tos_symbol)}" data-date="${escapeHtml(r.as_of_date || state.date || '')}" style="padding:6px 4px;">
        <div style="display:flex;align-items:flex-start;gap:6px;">
          ${rrHtml}
          <div>
            ${_technicalDurHtml(r)}
            ${_rrSubLineHtml}
          </div>
        </div>
      </td>
      <td data-col="rules" class="rules-link-cell" data-sym="${escapeHtml(r.tos_symbol)}" style="padding:4px 6px; max-width:219px; overflow:hidden; cursor:pointer;" title="Open Rule Flow for ${escapeHtml(r.tos_symbol)}"><div style="max-width:219px;line-height:1.35;">${firesCellHtml(r, 4)}</div></td>
      <td data-col="bullprob" class="num" style="padding:4px 6px; white-space:nowrap;">${_bullProbCellHtml(r)}</td>
      <td data-col="agree" style="padding:4px 6px; white-space:nowrap;">${_agreementCellHtml(r)}</td>
    `;
    // 2026-12-03, user: clicking a row no longer opens the detail window. Only the Rules cell is still a link.
    tr.onclick = (e) => {
      const rulesCell = e.target.closest('.rules-link-cell');
      if (rulesCell) window.location.href = '/rule-flow?symbol=' + encodeURIComponent(rulesCell.dataset.sym);
    };
    return tr;
}

// escapeHtml is provided by _common.js (window.escapeHtml).

// Inline action: call the same endpoint as the modal Save/Dismiss.
// 2026-11-20, user: Done on a stock the picked account's plan buys or sells asks how much was done (pre-filled with what is left) and records it, so the plan counts it
// today even though the positions file only loads after hours. Cancel leaves everything as it was.
async function _recordPlanDone(sym, ask, amtOverride) {
  const sn = _roomAccountShort();
  const x = sn && state.acctRoom && state.acctRoom.data && (state.acctRoom.data.rows || {})[sym];
  if (!x) return true;
  const side = x.planned > 0 ? 'BUY' : (x.planned_sell > 0 ? 'SELL' : '');
  if (!side) return true;
  const left = side === 'BUY' ? x.planned : x.planned_sell;
  let amt = amtOverride != null ? amtOverride : left;
  if (amtOverride != null && !(amt > 0)) return true;
  if (ask && amtOverride == null) {
    const v = window.prompt(sym + ': how much did you ' + (side === 'BUY' ? 'buy' : 'sell') + ' (in dollars)? The plan has $' + Math.round(left).toLocaleString() + ' left.', String(Math.round(left)));
    if (v === null) return false;
    amt = Number(String(v).replace(/[$,\s]/g, ''));
    if (!(amt > 0)) return false;
  }
  try {
    await fetchJson('/api/builder/done' + (state.date ? '?date=' + encodeURIComponent(state.date) : ''), { method: 'POST', body: JSON.stringify({ account: sn, symbol: sym, side, amount: amt }) });
    await _fetchAcctRoom();
  } catch (e) { showStatus('Could not record the amount: ' + e.message, 'error'); return false; }
  return true;
}
// 2026-11-20, user: one button per row (replaces the checkbox) opens a popup for THAT stock: Done (with the amount, if the plan buys or sells it), Skip or Snooze.
// host: Focus mode shows the same fields inside its own card (its buttons call the returned done / skip / snooze);
// without a host they open as the popup with its own buttons. onDone runs after Done / Skip / Snooze.
// Dollar amount as shown in the Done popup's box: 15,674 (blank when nothing).
// 2026-12-16, user: "what to do" in plain words -- used by the Done card and the Action popup's account table.
function _todayLineFor(sym, acct) {                       // Today's actions' line for this account, if it has one
  const d = state.live && state.live.data;
  const e = d ? ActLayout.todaysEntries(d)[sym] : null;
  return e ? (e.lines || []).find(l => l.account === acct) || null : null;
}
function _callAmtFor(r, acct) {                           // the call's own amount; null = not worked out
  const side = finalCall(r).side, a = (r.account_sizes || []).find(z => z.name === acct);
  if (side !== 'buy' && side !== 'sell') return 0;
  return a && a.computed !== false ? _acctTradeAmt(a, side) : null;
}
function _todayText(l) {
  const what = { SELL_ALL: 'selling all', TRIM: 'trimming', TRIM_TO_MAX: 'trimming', SELL_SOME: 'selling', BUY_BACK: 'buying back', DIP_BUY_STRONG: 'buying the dip:', DIP_BUY_LIGHT: 'buying the dip:' }[l.signal]
    || (l.side === 'sell' ? 'selling' : 'buying');
  const n = Number(l.shares) > 0 ? ' ' + Math.round(l.shares).toLocaleString() + ' sh' : '';
  const at = Number(l.price) > 0 ? ' at ' + fmtUsd(l.price) + (/_ge$/.test(l.price_kind || '') ? ' or higher' : /_le$/.test(l.price_kind || '') ? ' or lower' : '') : '';
  return 'Consider ' + what + n + at;
}
// {main, today}: what the call asks for in this account, and Today's actions' suggestion when it adds something.
function _todoParts(r, acct) {
  const fc = finalCall(r), l = _todayLineFor(r.tos_symbol, acct), amt = _callAmtFor(r, acct), buy = fc.side === 'buy';
  let main;
  if (fc.side !== 'buy' && fc.side !== 'sell') main = 'Nothing to do: the call is Hold';
  else if (amt == null) main = 'Amount not worked out yet';
  else if (!amt) main = buy ? 'Nothing to buy' : 'Nothing to sell';
  else { const n = _sharesFor(r, amt, acct, fc.side.toUpperCase()); main = (buy ? 'Buy ' : 'Sell ') + (n == null ? '' : n.toLocaleString() + ' sh, about ') + _planUsd(amt); }
  return { main, today: l && (!amt || l.side !== fc.side) ? _todayText(l) : '' };
}
function _commaAmt(v) { return v > 0 ? Math.round(v).toLocaleString('en-US') : ''; }
// 2026-12-24, user: the grid's purple line (Bought / Sold / Done today) on the card too, for the account on the card
function _cardActedHtml(row, acct) {
  const list = row.done_accounts || [], ai = row._actionInfo;
  const elsewhere = row.done_today && list.length && !list.includes('*') && !list.includes(acct);
  if (elsewhere && ai && ai.doneOnly) return '';      // that Done belongs to another account
  if (acct) row._ctxAcct = acct;
  try {
    const html = _actionTagHtml(row, false, true);
    return html.includes('action-tag-ctx') ? '' : html;      // the grey "Bought <date>" note is already under "last bought"
  } finally { delete row._ctxAcct; }
}

// 2026-12-17, user: one card for the grid's Done button and Focus; this fills the card's fields.
const RAP_ARROW = '<span class="rap-arrow"><svg width="13" height="10" viewBox="0 0 13 10" aria-hidden="true"><path d="M1 5h10M7.5 1.5 11 5 7.5 8.5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg></span>';   // drawn, so it centres the same in every font
// 2026-12-29, user: "201sh" with no gap, in the same width as "201 sh" (.rap-tight pads both ends) so nothing else moves.
function _tightSh(t) { return t ? '<span class="rap-tight">' + t.replace(' sh', 'sh') + '</span>' : ''; }
function _openRowActPopup(sym, rowAcct, onDone, host) {
  const row = state.allRows.find(r => r.tos_symbol === sym);
  if (!row) return;
  const picked = _roomAccountShort();
  const accts = Array.from(new Set((state.allAccounts || []).map(a => a.short_name).filter(Boolean)));
  const _heldFirst = (Array.isArray(row.held_by_account) ? row.held_by_account : []).filter(h => Number(h.qty) > 0).sort((a, b) => Number(b.qty) - Number(a.qty));
  // 2026-12-16, user: a new add (held nowhere, no account given) makes you choose the account; that choice is then reused
  const isAdd = !picked && !rowAcct && !_heldFirst.length;
  const defAcct = isAdd ? (state.newAddAcct || '') : picked || rowAcct || (_heldFirst[0] && _heldFirst[0].name) || (accts.slice().sort((a, b) => _acctRank(a) - _acctRank(b))[0] || '');
  if (defAcct && !accts.includes(defAcct)) accts.push(defAcct);        // the dropdown must always contain the account shown in the label
  const heldQty = n => {                       // shares, with today's Done estimated at the latest price
    const h = _heldFirst.find(x => x.name === n), px = Number(row.last_price);
    return Math.max(0, (h ? Number(h.qty) : 0) + (n && px > 0 ? Math.round(_doneAdj(sym, n).net / px) : 0));
  };
  accts.sort((a, b) => (heldQty(b) > 0) - (heldQty(a) > 0));        // accounts that hold the stock first
  const x = picked && state.acctRoom && state.acctRoom.data && (state.acctRoom.data.rows || {})[sym];
  const planned = x ? (x.planned > 0 ? 'BUY' : (x.planned_sell > 0 ? 'SELL' : '')) : '';
  // 2026-12-14, user: Bought / Sold follows the Final Call. With no buy or sell call: held stocks open on Sold, stocks not held
  // (new adds) on Bought. "Held" = in the row's (or picked) account.
  const heldIn = rowAcct || picked;
  const held = (Array.isArray(row.held_by_account) ? row.held_by_account : []).some(h => Number(h.qty) > 0 && (!heldIn || h.name === heldIn));
  const fc = finalCall(row);
  const side0 = fc.side === 'buy' ? 'BUY' : fc.side === 'sell' ? 'SELL' : (held ? 'SELL' : 'BUY');
  // The call line: the call, its amount in the chosen account (or why there is none), then that account's holding and sizes.
  // 2026-12-15, user: shares next to the dollars. Buys round down (never overspend); sells round to nearest, capped at what the account holds.
  const pxRow = Object.assign({}, row);      // last_price here follows the Price box (your fill price)
  // 2026-12-24, user: no price (the stock is not in TOS): shares use the positions file's price; the Price box stays empty
  const heldSh = _heldFirst.reduce((n, h) => n + Number(h.qty), 0);
  const basePx = Number(row.last_price) > 0 ? row.last_price : (heldSh > 0 ? Number(row.current_position_dollar) / heldSh || 0 : 0);
  pxRow.last_price = basePx;
  const shTxt = (amt, acct, sideWord) => { const n = _sharesFor(pxRow, amt, acct, sideWord); return n == null ? '' : n.toLocaleString() + ' sh'; };
  // 2026-12-24, user: shares and amounts sit in fixed slots (999 sh, $99.9K), so they line up from stock to stock
  const callNums = (sh, amt) => '<span class="rap-n rap-nsh">' + sh + '</span><span class="rap-n">' + _planUsd(amt) + '</span>';
  const callLine = acct => {
    const trading = fc.side === 'buy' || fc.side === 'sell';
    const a = (row.account_sizes || []).find(z => z.name === acct);
    const name = !fc.feasible || fc.confidence === 'none' ? '—' : (fc.label || actionText(fc));
    // 2026-12-15, user: only the action is coloured; amount and shares stay plain.
    // 2026-12-16, user: the call on its own line, bigger ("BUY SOME 10 sh $2K"); Held and then Min / Max / Unit under it.
    let head = name === '\u2014' ? '<b class="rap-act">\u2014</b>' : _actBtnHtml(row, 'rap-act'), tail = '';
    // 2026-12-30, user: LOW CONF on the card too, as on the grid. Over the button's corner, so nothing on the line moves.
    const lowWhy = row.low_confidence && fc.side === 'sell' ? 'Sell evidence comes only from unproven rules or sources with no measured edge (SSS/RR/ETF)'
      : row.reclaim_buy && fc.side === 'buy' ? 'The buy comes only from the price moving back above a recent Trade line' : '';
    if (lowWhy && name !== '\u2014') head = '<span style="position:relative;display:inline-block;">' + head
      + '<span style="position:absolute;right:-4px;top:-3px;font-size:8px;line-height:9px;font-weight:700;color:#b45309;background:#fff;border:1px solid #fcd34d;border-radius:4px;padding:0 2px;white-space:nowrap;cursor:help;" title="' + lowWhy + ' - cross-check before acting">LOW CONF</span></span>';
    if (a && a.computed !== false) {
      if (trading) {
        const amt = _acctTradeAmt(a, fc.side);
        const sh = shTxt(amt, acct, fc.side.toUpperCase());
        head += '<span id="rapCallAmt">' + callNums(_tightSh(sh), amt) + '</span>';
        if (!amt) tail = '<div class="rap-why">' + escapeHtml(_zeroWhy(a, fc.side)) + '</div>';     // the reason on its own line
      }
    }
    return '<div class="rap-head">' + head + ' <span id="rapAfter" style="font-weight:700;"></span></div>' + tail
      + '<div id="rapAsk" style="font-size:12px;line-height:1.3;color:#475569;"></div>';
  };
  // 2026-12-16, user: the card says what to do and why.
  const todayLine = acct => _todayLineFor(sym, acct);
  const callAmt = acct => _callAmtFor(row, acct);
  // Nothing to do on the call, but Today's actions suggests a sell: the boxes start on that sell.
  const trimFor = acct => {
    const l = todayLine(acct), px = Number(row.last_price);
    if (!l || l.side !== 'sell' || callAmt(acct) !== 0 || !(heldQty(acct) > 0) || !(Number(l.shares) > 0) || !(px > 0)) return null;
    return { act: l.signal === 'SELL_ALL' ? 'SA' : 'SS', amt: Math.min(Number(l.shares), heldQty(acct)) * px };
  };
  // 2026-12-22, user: the sentence that repeated the call line is gone; only what the call line does not say is left.
  const todoLine = acct => {
    if (!acct) return 'Choose the account first';
    const t = _todoParts(pxRow, acct), side = finalCall(row).side;
    const unknown = (side === 'buy' || side === 'sell') && _callAmtFor(row, acct) == null ? 'Amount not worked out yet' : '';
    return escapeHtml([unknown, t.today].filter(Boolean).join('. '));
  };
  const whyLines = acct => {
    const l = todayLine(acct), d = v => { const p = String(v || '').split('-'); return p.length === 3 ? Number(p[1]) + '/' + Number(p[2]) : ''; };
    // 2026-12-24, user: a date the purple line above already says ("Bought more 12/23") is not repeated here
    const ai = row._actionInfo, told = ai && !ai.doneOnly && _cardActedHtml(row, acct).includes(fmtMD(ai.date)) ? ai.date : '';
    const dates = [row.last_bought_date && row.last_bought_date !== told ? 'last bought ' + d(row.last_bought_date) : '',
      row.last_sold_date && row.last_sold_date !== told ? 'last sold ' + d(row.last_sold_date) : ''].filter(Boolean).join(' \u00b7 ');
    const line = (k, v) => v ? '<div><span>' + escapeHtml(k) + '</span> ' + escapeHtml(v) + '</div>' : '';
    return (l && l.reason ? line(l.side === 'sell' ? "Today's sell:" : "Today's buy:", l.reason) : '')
      + (dates ? '<div class="rap-dates">' + escapeHtml(dates) + '</div>' : '');
  };
  // 2026-12-14, user: one dropdown with every action and its amount for the chosen account, plus custom buy / sell.
  const ACTS = [['BMN', 'Buy to Min'], ['BS', 'Buy Some'], ['BM', 'Buy More'], ['BU', 'Buy Unit'], ['BHU', 'Buy Half Unit'], ['SU', 'Sell Unit'], ['SHU', 'Sell Half Unit'], ['SS', 'Sell Some'], ['STM', 'Sell to Min'], ['SA', 'Sell All'], ['BTX', 'Buy to Max'], ['TTX', 'Trim to Max'], ['TTU', 'Trim to Unit'], ['TTH', 'Trim to Half Unit'], ['CBUY', 'Buy custom'], ['CSELL', 'Sell custom']];
  const sideOf = act => ['BMN', 'BS', 'BM', 'BU', 'BHU', 'BTX', 'CBUY'].includes(act) ? 'BUY' : 'SELL';
  const callCode = String(fc.code || '').toUpperCase();
  const callAct = (fc.side === 'buy' || fc.side === 'sell') && ACTS.some(o => o[0] === callCode) ? callCode : (side0 === 'BUY' ? 'CBUY' : 'CSELL');
  // 2026-12-22, user: a new add (held in no account) opens on Buy to Min, when the account has a Min for it
  const defaultAct = acct => {
    const t = trimFor(acct);
    if (t) return t.act;
    const sz = (row.account_sizes || []).find(a => a.name === acct);
    return !_heldFirst.length && !(_doneAdj(sym, acct).net > 0) && fc.side !== 'sell' && sz && sz.computed !== false && Number(sz.min) > 0 ? 'BMN' : callAct;
  };
  const act0 = defaultAct(defAcct);
  const sizeOf = acct => {                     // 2026-12-22, user: held includes today's Done
    const a = (row.account_sizes || []).find(z => z.name === acct);
    return a && Object.assign({}, a, { held: _heldNowUsd(a.held, sym, acct) });
  };
  // The amount of one action in one account; null = not known. The call's own amount is the screen's (etl/account_sizing.py).
  const actAmt = (act, acct) => {
    const size = sizeOf(acct);
    if (!size || size.computed === false || act.startsWith('C')) return null;
    const trim = trimFor(acct);
    if (trim && act === trim.act) return trim.amt;
    if (act === callCode && (fc.side === 'buy' || fc.side === 'sell')) return _acctTradeAmt(size, fc.side);   // the recommended action keeps the recommended amount
    // 2026-12-15, user: these four go exactly to the account's own Min / Max, whatever the call says: Buy to Min, Sell to Min, Buy to Max, Trim to Max.
    const mn = Number(size.min) || 0, mx = Number(size.max) || 0, hd = Number(size.held) || 0;
    if (act === 'BMN') return mn > 0 ? Math.max(0, mn - hd) : null;
    if (act === 'STM') return mn > 0 ? Math.max(0, hd - mn) : null;
    if (act === 'BTX') return mx > 0 ? Math.max(0, mx - hd) : null;
    if (act === 'TTX') return mx > 0 ? Math.max(0, hd - mx) : null;
    // 2026-12-24, user: trim down to one unit / half a unit of the account's unit size
    const keep = { TTU: 1, TTH: 0.5 }[act];
    if (keep) return Number(size.unit) > 0 ? Math.max(0, hd - Number(size.unit) * keep) : null;
    // 2026-12-22, user: one unit / half a unit of the account's unit size; a sell never exceeds what is held
    const part = { BU: 1, BHU: 0.5, SU: 1, SHU: 0.5 }[act];
    if (part) {
      const u = Number(size.unit) || 0;
      return u > 0 ? (sideOf(act) === 'BUY' ? u * part : Math.min(u * part, hd)) : null;
    }
    const sells = act === 'SS' || act === 'STM' || act === 'SA';
    if (!sells && !(size.max > 0)) return null;
    return _callAmounts(size, row.consolidated_action, Number(size.held) || 0)[act];
  };
  // 2026-12-24, user: buys and sells in their own groups, each from the smallest amount to the largest; trims together above custom
  const actOptions = (acct, chosen) => {
    const rank = o => o.v == null ? Number.MAX_VALUE : o.v;
    const block = o => o.code.startsWith('C') ? 2 : o.label.startsWith('Trim') ? 1 : 0;      // trims together, just above custom
    const all = ACTS.map(([code, label]) => { const v = actAmt(code, acct), side = sideOf(code);
      return { code, label, v, side, usd: v == null ? '' : _planUsd(v), sh: v == null ? '' : shTxt(v, acct, side) }; });
    // 2026-12-24, user: names, shares and amounts in columns, in the card's own font (styles: #rapAct in actionable.html)
    const text = o => '<span>' + o.label + '</span> <span class="rap-on">' + o.sh + '</span> <span class="rap-on">' + o.usd + '</span>';
    return ['BUY', 'SELL'].map(side => '<optgroup label="' + (side === 'BUY' ? 'Buy' : 'Sell') + '" style="color:' + (side === 'BUY' ? '#15803d' : '#b91c1c') + '"><legend>' + (side === 'BUY' ? 'Buy' : 'Sell') + '</legend>'
      + all.filter(o => o.side === side).sort((p, q) => block(p) - block(q) || rank(p) - rank(q))
        .map(o => '<option value="' + o.code + '"' + (o.code === chosen ? ' selected' : '') + '>' + text(o) + '</option>').join('') + '</optgroup>').join('');
  };
  // The amount box is only a starting point: type what you really did. It is held down to the planned amount left and, for a
  // buy, the room the plan leaves. The call's own suggestion is saved with the record.
  const fill = (act, acct) => {
    const side = sideOf(act), size = sizeOf(acct);
    const trim = trimFor(acct);
    const sug = trim && act === trim.act ? trim.amt : size && fc.side === side.toLowerCase() ? _acctTradeAmt(size, fc.side) : 0;
    const planLeft = x && acct === picked ? Number(side === 'BUY' ? x.planned : x.planned_sell) || 0 : 0;
    const own = actAmt(act, acct);
    let amt = own == null ? planLeft : own, why = '', limit = '';
    if (own > 0 && planLeft > 0 && planLeft < amt) { amt = planLeft; why = 'the plan has only ' + _planUsd(planLeft) + ' left'; limit = 'your plan has only ' + _planUsd(planLeft); }
    // 2026-12-16, user: with no room ($500 or less) the box keeps the call's amount, as the grid does, and says so
    let noRoom = '';
    if (own > 0 && side === 'BUY' && x && acct === picked && x.max != null && x.max < amt) {
      const tag = x.binding ? ' (' + x.binding + ')' : '';
      if (x.max <= 500) noRoom = 'Your plan has no room for this buy' + tag + '.';
      else { amt = x.max; why = 'room is ' + _planUsd(x.max) + tag; limit = 'your plan has room for only ' + _planUsd(x.max); }
    }
    return { sug, amt, limit, note: noRoom ? noRoom : why ? 'Filled with ' + _planUsd(amt) + ' because ' + why + '.' : trim && act === trim.act ? "Filled with the sell that Today's actions suggests." : '' };
  };
  const first = fill(act0, defAcct);
  // The session day, which the Snooze button uses as "today".
  const snzToday = () => {
    const sd = row.session_day ? new Date(row.session_day + 'T12:00:00') : new Date();
    return sd.getFullYear() + '-' + String(sd.getMonth() + 1).padStart(2, '0') + '-' + String(sd.getDate()).padStart(2, '0');
  };
  // 2026-12-15, user: one line on what happens to the stock's total in this account: if you hold, and if you do what the boxes say.
  const afterLine = (acct, side, amt) => {
    const sz = sizeOf(acct);
    if (!sz || sz.computed === false) return '';
    const hd = Number(sz.held) || 0, a = Number(amt) || 0;
    if (!(a > 0)) return '';                                              // the header already shows what is held
    return '→ ' + _planUsd(side === 'BUY' ? hd + a : Math.max(0, hd - a));      // 2026-12-22, user: only the total after the trade
  };
  // 2026-12-28, user: the shares left in this account after the trade, small, before the amount left
  const leftSh = (acct, side, n) => {
    n = Number(n);
    if (!acct || !(n > 0)) return '';
    const q = Math.round(heldQty(acct)), left = side === 'BUY' ? q + n : Math.max(0, q - n);
    return '<small class="rap-left">' + _tightSh(Math.round(left).toLocaleString() + ' sh') + '</small>';
  };
  // 2026-12-16, user: what Skip and Snooze do, on hover
  const SKIP_TIP = '• Skip: not today, but keep it in sight\n• Recorded as skipped; dimmed, stays in the grid\n• Drops out of Focus\n• Until the next day\'s data, or sooner if the call changes\n• Applies to the chosen account only';
  const SNZ_TIP = '• Hide: removed from the grid and Focus\n• "Show hidden" brings it back into view\n• Comes back early if the call changes\n• Applies to the chosen account only';
  // 2026-12-14, user: roomier popup. Styles are .rap-* in actionable.html.
  const planLine = planned
    ? '<div class="rap-plan">Plan (' + escapeHtml(picked) + '): <b>' + (planned === 'BUY' ? 'Buy' : 'Sell') + ' ' + _planUsd(planned === 'BUY' ? x.planned : x.planned_sell) + '</b> still to do.</div>'
    : '';      // 2026-12-22, user: no "Nothing is planned" line; the stock bar shows the plan
  const listWord = '';      // 2026-12-15, user: the "List: ADD" line is gone
  // 2026-12-24, user: the Account list shows what each account holds in this stock, shares and amount, in the same columns
  const acctText = a => {
    const n = Math.round(heldQty(a)), sz = sizeOf(a), usd = sz && sz.held != null ? sz.held : n * Number(basePx);
    return '<span>' + escapeHtml(a) + '</span> <span class="rap-on">' + (n > 0 ? n.toLocaleString() + ' sh' : '') + '</span> <span class="rap-on">' + (n > 0 && usd > 0 ? _planUsd(usd) : '') + '</span>';
  };
  const field = (label, control) => '<div class="rap-field"><span class="rap-lbl">' + label + '</span>' + control + '</div>';
  const snzSlot = document.getElementById('fcSnzSlot');
  if (snzSlot) snzSlot.innerHTML = '';          // the last card's row, so its ids are not doubled
  host.innerHTML = '<div class="rap-inline">' + listWord
    + '<div class="rap-callbox" style="border-left-color:' + _rowActColor(row) + ';text-align:center;"><div id="rapCall" class="rap-call">' + callLine(defAcct) + '</div><div id="rapCalls" class="rap-calls"></div><div id="rapActed" class="rap-acted"></div>' + (window.WatchAlerts ? WatchAlerts.line(row.tos_symbol) + WatchAlerts.reminder(row) : '') + _ltCardHtml(row) + _exDivLineHtml(row) + (typeof doneGlanceHtml === 'function' ? doneGlanceHtml(row, fc.side) : '') + '<div id="rapTodo" class="rap-todo">' + todoLine(defAcct) + '</div><div id="rapDone" class="rap-todo"></div><div id="rapWhy" class="rap-why-list">' + whyLines(defAcct) + '</div><div id="rapTrades"></div><div id="rapBars"></div>' + planLine + '</div>'
    + '<div class="rap-snooze"><button type="button" class="fc-btn-skip" id="fcSkipBtn" title="' + SKIP_TIP + '">Skip today</button><button type="button" class="fc-btn-snz" id="fcSnzBtn" title="' + SNZ_TIP + '\n• Today only (Z)">Hide today</button><button type="button" class="rap-snz-icon" id="rapSnzIcon" title="' + SNZ_TIP + '\n• Until the call changes">&#128164;</button><span class="rap-hint">Hide until<br>call changes</span><button type="button" class="rap-reset" id="rapReset" title="Put the account, action, amount, shares, price and snooze date back to the recommendation">&#8634; Reset to<br>recommendation</button></div>'
    + '<div class="rap-grid">'
    + (picked ? '' : field('Account', '<select id="rapAcct">' + (defAcct ? '' : '<option value="" selected>Choose account…</option>') + accts.map(a => '<option value="' + escapeHtml(a) + '"' + (a === defAcct ? ' selected' : '') + '>' + acctText(a) + '</option>').join('') + '</select>'))
    + field('Action', '<select id="rapAct">' + actOptions(defAcct, act0) + '</select>')
    // 2026-12-24, user: Shares x Price = Amount on one line; their links and the "Trim to" box sit under it
    + '<div><div class="rap-eq"><span class="rap-lbl rap-sh-lbl">Shares <a href="#" class="rap-add" id="rapOne" hidden title="' + escapeHtml('• Fills in a sell of everything but 1 share in this account\n• Done then adds a buy-back note\n• The note reminds you on every day the price is down, until you buy back\n• Click again to undo') + '">Trim to 1 Sh</a></span><span></span><span class="rap-lbl">Price ($)</span><span></span><span class="rap-lbl">Amount ($)</span>'
    + '<input type="number" id="rapShares" min="0" step="1" value="' + (_sharesFor(pxRow, first.amt, defAcct, sideOf(act0)) || '') + '" placeholder="shares"><b>&times;</b>'
    + '<input type="number" id="rapPx" min="0" step="0.01" value="' + (Number(row.last_price) > 0 ? Number(row.last_price).toFixed(2) : '') + '" placeholder="price"><b>=</b>'
    + '<input type="text" inputmode="numeric" id="rapAmt" value="' + _commaAmt(first.amt) + '" placeholder="amount"></div>'
    + '<div class="rap-eq-extra"><span class="rap-keep"><a href="#" class="rap-add" id="rapTtmSh" hidden></a></span>'
    + '<span class="rap-keep"><span id="rapKeepRow" hidden><span class="rap-lbl" id="rapKeepLbl">Trim to</span><input type="text" inputmode="numeric" id="rapKeep" value="" placeholder="$ left" title="' + escapeHtml('• Type the amount you want left in this account\n• Amount and Shares fill in for you\n• Uses what you hold in the chosen account') + '"></span><a href="#" class="rap-add" id="rapTtmAmt" hidden></a></span></div></div>'
    + '</div>'
    + '<div id="rapOneRow" class="rap-one-on" hidden><b>Trimming to 1 share.</b> Done will add a buy-back reminder for down days.</div>'
    + '<div id="rapSug" class="rap-sug">' + escapeHtml(first.note) + '</div>'
    + '</div>';
  const acctNow = () => picked || (document.getElementById('rapAcct') ? document.getElementById('rapAcct').value : '');
  const actSel = document.getElementById('rapAct'), amtBox = document.getElementById('rapAmt');
  const sharesBox = document.getElementById('rapShares');
  const amtNum = () => Number(amtBox.value.replace(/,/g, '')) || 0;     // the box shows 15,674
  const pxBox = document.getElementById('rapPx');
  const shHint = () => { const n = _sharesFor(pxRow, amtNum(), acctNow(), sideOf(actSel.value)); sharesBox.value = n || ''; };
  // 2026-12-21, user: "Keep ($)" = what is left in the account after this trade. Type 4,000 to trim (or add) to $4K: Amount, Shares and the action follow.
  const keepBox = document.getElementById('rapKeep');
  const heldNow = () => {
    const sz = sizeOf(acctNow());
    return sz && sz.computed !== false ? (Number(sz.held) || 0) : (heldQty(acctNow()) * Number(pxRow.last_price) || 0);
  };
  // 2026-12-22, user: warn when this stock was already marked Done today in this account on the same side. It never blocks:
  // the first Done press turns the button into "Done again?", the second one saves.
  const doneBefore = (acct, side) => {
    const list = row.done_accounts || [];
    if (!acct || !(list.includes(acct) || list.includes('*'))) return '';
    const d = (row.done_detail || {})[acct] || {};
    const did = d.did ? sideOf(String(d.did).toUpperCase()) : d.side;     // d.side: saved amount without its history row
    if (did && did !== side) return '';
    const what = Number(d.amt) > 0 ? ': ' + (side === 'BUY' ? 'bought ' : 'sold ') + _planUsd(d.amt) + (Number(d.shares) > 0 ? ' \u00b7 ' + Math.round(d.shares).toLocaleString() + ' sh' : '') : '';
    return 'Already done today in ' + acct + what;
  };
  let againArmed = false;
  const doneBtnLabel = again => { const b = $('fcDoneBtn'); if (b) b.innerHTML = again ? 'Done again?' : '&#10003; Done'; };
  // 2026-12-23, user: the amount on the call line and the total after it are always the same trade. When the boxes hold another
  // action than the call's, the line keeps the call's amount and the other trade is written under it.
  const showCallLine = acct => {
    const side = sideOf(actSel.value), typed = amtNum(), sz = sizeOf(acct), trading = fc.side === 'buy' || fc.side === 'sell';
    const asks = trading && sz && sz.computed !== false ? _acctTradeAmt(sz, fc.side) : 0;
    const match = asks > 0 && typed > 0 && (actSel.value === callAct || actSel.value === (fc.side === 'buy' ? 'CBUY' : 'CSELL'));
    const total = !trading || match ? afterLine(acct, side, typed) : '';
    const amtEl = $('rapCallAmt'), afterEl = $('rapAfter'), askEl = $('rapAsk');
    if (amtEl && asks > 0) {
      const n = Number(sharesBox.value), sh = match ? (n > 0 ? n.toLocaleString() + ' sh' : '') : shTxt(asks, acct, fc.side.toUpperCase());
      amtEl.innerHTML = callNums(_tightSh(sh), match ? typed : asks);
    }
    if (afterEl) afterEl.innerHTML = total ? RAP_ARROW + leftSh(acct, side, sharesBox.value) + '<span class="rap-n rap-nto">' + total.slice(2) + '</span>' : '';
    // 2026-12-24, user: the call line always takes one line; a long one gets smaller instead of wrapping
    const hd = afterEl && afterEl.parentElement;
    if (hd) { hd.classList.remove('tight'); if (hd.scrollWidth > hd.clientWidth) hd.classList.add('tight'); }
    requestAnimationFrame(_alignFocusAmts);
    if (!askEl) return;
    // 2026-12-28, user: another action than the call's: the call is struck through and yours takes its own colour
    const over = trading && !match && typed > 0, actEl = hd && hd.querySelector('.rap-act');
    [actEl, ...(amtEl ? amtEl.querySelectorAll('.rap-n') : [])].forEach(el => { if (el) el.style.textDecoration = over ? 'line-through' : ''; });   // shares and amount too
    let ask = '';
    if (match && _planUsd(typed) !== _planUsd(asks)) {
      const f = fill(actSel.value, acct);
      ask = 'Call asks ' + _planUsd(asks) + (f.limit && _planUsd(f.amt) === _planUsd(typed) ? '; ' + f.limit : '');
    } else if (over) {
      const n = Number(sharesBox.value), after = afterLine(acct, side, typed);
      const mine = { CBUY: 'BM', BTX: 'BM', BU: 'BM', BHU: 'BS', CSELL: 'SS', TTX: 'SS', TTU: 'SS', TTH: 'SS', SU: 'SS', SHU: 'SS' }[actSel.value] || actSel.value;
      askEl.innerHTML = '<span><b style="font-size:15px;color:' + _actColor(mine) + '">' + escapeHtml((ACTS.find(o => o[0] === actSel.value) || ['', ''])[1]) + '</b>' + ' ' + (n > 0 ? _tightSh(n.toLocaleString() + ' sh') + ' ' : '') + escapeHtml(_planUsd(typed)) + '</span>'
        // the total after the trade looks and lines up like the call line's (2026-12-28, user)
        + (after ? '<span class="rap-res">' + RAP_ARROW + leftSh(acct, side, n) + '<span class="rap-n rap-nto">' + escapeHtml(after.slice(2)) + '</span></span>' : '');
      requestAnimationFrame(_alignFocusAmts);
      return;
    }
    askEl.textContent = ask;
  };
  // 2026-12-22, user: bars for this stock (Min / Max / planned), its sector and its asset class (web/position_bars.js)
  const showBars = () => {
    const el = document.getElementById('rapBars'); if (!el) return;
    const acct = acctNow(), room = acct ? _moneyRoom(acct) : null;
    // 2026-12-22, user: the stripes take the colour of the action picked on the card (custom / to-Max ones use Buy More / Sell Some)
    el.style.setProperty('--pb-act', _actColor({ CBUY: 'BM', BTX: 'BM', BU: 'BM', BHU: 'BS', CSELL: 'SS', TTX: 'SS', TTU: 'SS', TTH: 'SS', SU: 'SS', SHU: 'SS' }[actSel.value] || actSel.value));
    _renderFocusHead(row, acct);
    const actedEl = document.getElementById('rapActed');
    if (actedEl) actedEl.innerHTML = _cardActedHtml(row, acct);
    const warnEl = document.getElementById('rapDone');
    const warn = doneBefore(acct, sideOf(actSel.value));
    if (warnEl) {
      warnEl.innerHTML = warn ? escapeHtml(warn) + ' &nbsp;<a href="#" class="rap-add" id="rapUndoDone" title="\u2022 Removes today\u2019s Done for this stock in this account\n\u2022 From your history and from the plan\u2019s done amount\n\u2022 If it was done twice, both are removed">Remove it</a>' : '';
      const link = document.getElementById('rapUndoDone');
      if (link) link.onclick = e => { e.preventDefault(); _removeDone(sym, acct); };
    }
    againArmed = false; doneBtnLabel(false);                      // anything changed on the card: ask again
    showCallLine(acct);
    el.innerHTML = positionBarsHtml({ acct, sym, side: sideOf(actSel.value), amt: amtNum(), size: sizeOf(acct), room });
    // 2026-12-26, user: the Plan column's line ("Can buy $X · not planned", "Buy", "Sell", "On hold") under the bars, before this trade
    const planRow = el.innerHTML && room && room.state === 'active' ? (room.rows || {})[sym] : null;
    if (planRow) {
      const hold = planRow.planned > 0 && finalCall(row).side !== 'buy' ? ['needs a Buy call'] : [];
      const own = _ownPlanHtml(planRow, Math.min(500, 0.005 * (room.value || 0)) || 500, hold);
      if (own) el.insertAdjacentHTML('beforeend', '<div style="margin-top:8px;text-align:left;font-size:11px;">' + own + '</div>');
    }
    if (!acct || room || barsAsked.has(acct)) return;                // this account's plan figures are not loaded yet: fetch once
    barsAsked.add(acct);
    fetchJson('/api/builder/acct-room?account=' + encodeURIComponent(acct) + (state.date ? '&date=' + encodeURIComponent(state.date) : ''))
      .then(d => { state.acctRoomAll[acct] = d; if (el.isConnected) showBars(); })
      .catch(e => console.warn('position bars:', e));
  };
  const barsAsked = new Set();
  const showAfter = () => {
    showBars();
    syncKeep();
    showOne();
  };
  // 2026-12-23, user: trim to 1 share, then a buy-back note that reminds on every down day. No amount is fixed now: you decide what to
  // buy on the day, at that day's price.
  let oneOn = false;
  const showOne = () => {
    const link = document.getElementById('rapOne'); if (!link) return;
    link.hidden = !(acctNow() && heldQty(acctNow()) > 1);
    document.getElementById('rapOneRow').hidden = !oneOn;
    link.textContent = oneOn ? '\u2713 Trim to 1 Sh' : 'Trim to 1 Sh';   // 2026-12-23, user: the card shows it is on
    link.classList.toggle('on', oneOn);
    [sharesBox, amtBox].forEach(b => b.classList.toggle('rap-one-box', oneOn));
  };
  const setOne = on => { oneOn = on; showOne(); };
  document.getElementById('rapOne').onclick = e => {
    e.preventDefault();
    if (oneOn) { actSel.value = defaultAct(acctNow()); refill(); return; }     // second click: back to the recommendation
    const n = Math.floor(heldQty(acctNow()) - 1);
    if (!(n > 0)) return;
    sharesBox.value = n;
    sharesBox.oninput();                                      // amount follows, action becomes Sell custom
    setOne(true);
  };
  const addBuyBack = async acct => {
    try {
      const res = await fetchJson('/api/actionable/watch', { method: 'POST', body: JSON.stringify({ tos_symbol: sym, account: acct, down_day: true,
        action: 'BUY', expires_on: null, note: 'Buy back' }) });
      await loadActionable({ preserveState: true });
      showStatus('Buy-back note added for ' + sym + ': reminds you on every down day', 'success', 4000);
      return res.id;
    } catch (e) { showStatus('Done is saved, but the buy-back note was not added: ' + e.message, 'error'); return null; }
  };
  // 2026-12-21, user: no drop-down. A custom sell shows a "Trim to" box, a custom buy a "Fill to" box; type what you want left and Amount / Shares fill in.
  const keepLbl = document.getElementById('rapKeepLbl');
  const clearKeep = () => { keepBox.value = ''; };     // a hand-typed Amount / Shares replaces it
  const syncKeep = () => {
    const row = document.getElementById('rapKeepRow'); if (!row) return;
    const a = actSel.value, want = a === 'CSELL' ? 'Trim to' : a === 'CBUY' ? 'Fill to' : '';
    row.hidden = !want;
    if (want) keepLbl.textContent = want; else clearKeep();
  };
  const applyKeep = () => {
    const digits = keepBox.value.replace(/\D/g, '');
    keepBox.value = digits ? _commaAmt(Number(digits)) : '';
    if (!digits) return;
    const diff = Number(digits) - heldNow();
    amtBox.value = _commaAmt(Math.max(0, actSel.value === 'CSELL' ? -diff : diff));
    document.getElementById('rapSug').textContent = '';
    shHint(); showAfter();
    ttmOn = false; showTtm();
  };
  keepBox.oninput = applyKeep;
  // 2026-12-16, user: an account over its max can add the trim-to-max amount on top of a Sell Some / custom sell.
  let ttmOn = false;
  const ttmAmt = () => ['SS', 'SU', 'SHU', 'CSELL'].includes(actSel.value) ? actAmt('TTX', acctNow()) || 0 : 0;
  const showTtm = () => {
    const v = ttmAmt(), n = v > 0 ? _sharesFor(pxRow, v, acctNow(), 'SELL') : null;
    [['rapTtmAmt', _planUsd(v)], ['rapTtmSh', n == null ? '' : n.toLocaleString() + ' sh']].forEach(([id, what]) => {
      const a = document.getElementById(id);
      if (!a) return;
      a.hidden = !(v > 0) || !what;
      a.textContent = (ttmOn ? '− remove trim to max ' : '+ trim to max ') + what;
    });
  };
  const toggleTtm = e => {
    e.preventDefault();
    const v = ttmAmt(), held = Number((sizeOf(acctNow()) || {}).held) || 0;
    if (!(v > 0)) return;
    const next = ttmOn ? amtNum() - v : amtNum() + v;
    amtBox.value = _commaAmt(Math.max(0, held > 0 ? Math.min(next, held) : next));
    ttmOn = !ttmOn;
    shHint(); showAfter(); showTtm();
  };
  const refill = () => {                                     // another action or account has its own amount
    oneOn = false;
    clearKeep();
    const f = fill(actSel.value, acctNow());
    amtBox.value = _commaAmt(f.amt);
    document.getElementById('rapSug').textContent = f.note;
    shHint();
    showAfter();
    ttmOn = false; showTtm();
  };
  actSel.onchange = refill;
  let lastDef = act0;                                        // an action you have not changed follows the account
  const showWords = acct => {
    document.getElementById('rapTodo').innerHTML = todoLine(acct);
    document.getElementById('rapWhy').innerHTML = whyLines(acct);
  };
  if (isAdd && !defAcct) document.getElementById('rapAcct').classList.add('rap-need');
  if (document.getElementById('rapAcct')) document.getElementById('rapAcct').onchange = () => {
    if (isAdd && acctNow()) { state.newAddAcct = acctNow(); document.getElementById('rapAcct').classList.remove('rap-need'); }
    const next = defaultAct(acctNow());
    actSel.innerHTML = actOptions(acctNow(), actSel.value === lastDef ? next : actSel.value);
    lastDef = next;
    document.getElementById('rapCall').innerHTML = callLine(acctNow());
    showWords(acctNow());
    refill();
    _showCardTrades(row, acctNow());
  };
  amtBox.oninput = () => {                                   // your own amount: a custom buy / sell on the same side
    // commas as you type; the cursor stays after the same digit
    const before = amtBox.value.slice(0, amtBox.selectionStart).replace(/\D/g, '').length;
    amtBox.value = _commaAmt(Number(amtBox.value.replace(/\D/g, '')));
    let at = 0;
    for (let n = 0; at < amtBox.value.length && n < before; at++) if (amtBox.value[at] !== ',') n++;
    amtBox.setSelectionRange(at, at);
    oneOn = false;
    clearKeep();
    actSel.value = sideOf(actSel.value) === 'BUY' ? 'CBUY' : 'CSELL';
    document.getElementById('rapSug').textContent = '';
    shHint();
    showAfter();
    ttmOn = false; showTtm();
  };
  sharesBox.oninput = ev => {                                // shares typed: the dollars follow (shares x last price)
    const px = Number(pxBox.value) || Number(basePx), n = Number(sharesBox.value);
    if (ev) oneOn = false;                                   // typed by hand (not a price change or the 1-share link)
    if (!(px > 0)) return;
    clearKeep();
    amtBox.value = _commaAmt(n * px);
    actSel.value = sideOf(actSel.value) === 'BUY' ? 'CBUY' : 'CSELL';
    document.getElementById('rapSug').textContent = '';
    showAfter();
    ttmOn = false; showTtm();
  };
  // your fill price: shares typed -> dollars = shares x price; otherwise the shares follow the dollars
  pxBox.oninput = () => {
    pxRow.last_price = Number(pxBox.value) > 0 ? Number(pxBox.value) : basePx;
    actSel.innerHTML = actOptions(acctNow(), actSel.value);
    if (Number(sharesBox.value) > 0) sharesBox.oninput(); else shHint();
    showAfter();
  };
  // 2026-12-15, user: clear what was typed and go back to the recommendation and its numbers.
  document.getElementById('rapReset').onclick = () => {
    const ac = document.getElementById('rapAcct');
    if (ac) ac.value = defAcct;
    pxRow.last_price = basePx;
    pxBox.value = Number(row.last_price) > 0 ? Number(row.last_price).toFixed(2) : '';
    actSel.innerHTML = actOptions(defAcct, act0);
    document.getElementById('rapCall').innerHTML = callLine(defAcct);
    showWords(defAcct);
    _showCardTrades(row, acctNow());
    lastDef = act0;
    oneOn = false;
    const f0 = fill(act0, defAcct);
    amtBox.value = _commaAmt(f0.amt);
    document.getElementById('rapSug').textContent = f0.note;
    shHint();
    showAfter();
    ttmOn = false; showTtm();
  };
  ['rapTtmAmt', 'rapTtmSh'].forEach(id => { const a = document.getElementById(id); if (a) a.onclick = toggleTtm; });
  showTtm();
  syncKeep();
  showOne();
  showBars();
  _showCardTrades(row, acctNow());
  const after = () => { if (onDone) onDone(); };
  let busy = false;                                          // one Done / Skip / Snooze per stock, even on a double key press
  const once = fn => async () => { if (busy) return; busy = true; try { await fn(); } finally { busy = false; } };
  const done = once(async () => {
    const amt = amtNum();
    const acct = acctNow();
    const act = actSel.value, side = sideOf(act);
    // 2026-12-16: a custom amount logs the call's code only when it is on the call's side
    const logCode = act.startsWith('C') ? (side === fc.side.toUpperCase() ? row._fc_code : (side === 'SELL' ? 'SS' : 'BS')) : ({ BTX: 'BM', TTX: 'SS', TTU: 'SS', TTH: 'SS', BU: 'BS', BHU: 'BS', SU: 'SS', SHU: 'SS' }[act] || act);
    if (!acct) { showStatus('Pick an account for this Done first', 'error'); const sel = document.getElementById('rapAcct'); if (sel) { sel.classList.add('rap-need'); sel.focus(); } return; }      // 2026-12-15, user: a Done always belongs to an account
    if (!againArmed && doneBefore(acct, side)) { againArmed = true; doneBtnLabel(true); return; }
    const sug = fill(act, acct).sug;
    let _amtAcct = null;
    if (amt > 0 && acct) {                                   // the amount (a part is fine) goes against that account's plan for today
      try {
        await fetchJson('/api/builder/done' + (state.date ? '?date=' + encodeURIComponent(state.date) : ''), { method: 'POST', body: JSON.stringify({ account: acct, symbol: sym, side, amount: amt, suggested: sug > 0 ? sug : null,
          price: Number(pxBox.value) > 0 ? Number(pxBox.value) : null, shares: Number(sharesBox.value) > 0 ? Number(sharesBox.value) : null }) });
        _amtAcct = acct;
        await _fetchAcctRoom();                              // the held figures include this Done at once
      } catch (e) { showStatus('Could not record the amount: ' + e.message, 'error'); return; }
    }
    _pushUndo(sym, _amtAcct, acct);
    await inlineAction(sym, logCode || 'DONE', { noAsk: true, account: acct,     // log what was chosen
      detail: { did: logCode, rec: row._fc_code, amt: amt, sug: sug, shares: Number(sharesBox.value) || null, price: Number(pxBox.value) || null } });
    if (oneOn && side === 'SELL') {
      const id = await addBuyBack(acct);
      const last = state.undoStack[state.undoStack.length - 1];
      if (id && last) last.watchId = id;                      // Undo takes the note back too
    }
    after();
  });
  const needAcct = () => {                                   // Skip / Snooze belong to an account too
    if (acctNow()) return false;
    showStatus('Pick an account first', 'error');
    const sel = document.getElementById('rapAcct'); if (sel) { sel.classList.add('rap-need'); sel.focus(); }
    return true;
  };
  const skip = once(async () => { const acct = acctNow(); if (needAcct()) return; await inlineAction(sym, 'SKIPPED', { noAsk: true, account: acct }); _pushUndo(sym, null, acct); after(); });
  const snooze = d => once(async () => { const acct = acctNow(); if (needAcct()) return; await inlineAction(sym, 'SNOOZED', { noAsk: true, account: acct, snoozeUntil: d }); _pushUndo(sym, null, acct); after(); })();
  document.getElementById('rapSnzIcon').onclick = () => snooze(null);      // until the call changes
  amtBox.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); done(); } };
  // 2026-12-17, user: Skip and Snooze sit on the card above the reset line. Snooze = today only.
  const snoozeToday = () => snooze(snzToday());
  document.getElementById('fcSkipBtn').onclick = skip;
  document.getElementById('fcSnzBtn').onclick = snoozeToday;
  // 2026-12-30, user: on the Focus card the Skip / Hide / Reset row is anchored above Prev / Next, outside the scrolling part
  if (snzSlot && host.id === 'fcForm') snzSlot.appendChild(host.querySelector('.rap-snooze'));
  return { done, skip, snooze: snoozeToday };
}
// 2026-12-15, user: Undo in Focus mode. Takes back the last Done / Skip / Snooze (and the amount booked against the account's plan) so the
// stock is back at its recommendation. Several clicks undo one after another, newest first.
function _pushUndo(sym, acct, doneAcct) {
  state.undoStack.push({ sym, acct, doneAcct: doneAcct || null });
  if (state.undoStack.length > 30) state.undoStack.shift();
  const b = document.getElementById('fcUndoBtn'); if (b) b.disabled = false;
}
async function focusUndo() {
  const u = state.undoStack.pop();
  const b = $('fcUndoBtn'); if (b) b.disabled = !state.undoStack.length;
  if (!u) return;
  try {
    const dq = state.date ? '&date=' + encodeURIComponent(state.date) : '';
    if (u.acct) await fetchJson('/api/builder/done?account=' + encodeURIComponent(u.acct) + '&symbol=' + encodeURIComponent(u.sym) + dq, { method: 'DELETE' });
    await fetchJson('/api/actionable/' + encodeURIComponent(u.sym) + '/action?date=' + encodeURIComponent(state.date) + (u.doneAcct ? '&account=' + encodeURIComponent(u.doneAcct) : ''), { method: 'DELETE' });
    if (u.watchId) await fetchJson('/api/actionable/watch/' + u.watchId, { method: 'DELETE' });
  } catch (e) { showStatus('Undo failed: ' + e.message, 'error'); return; }
  await loadActionable({ preserveState: true });
  const open = $('focusBackdrop').classList.contains('open');
  if (open) {
    const lines = _focusLines(), at = lines.findIndex(l => l.row.tos_symbol === u.sym && l.account === u.doneAcct);
    const i = at >= 0 ? at : lines.findIndex(l => l.row.tos_symbol === u.sym);
    if (i >= 0) state.focusIdx = i;
    _renderFocusCard();
  }
  showStatus('Undid ' + u.sym + ' - back at its recommendation', 'success', 2500);
}
// 2026-12-22, user: "Remove it" on the card's "Already done today" line. Takes back today's Done(s) for one stock in one
// account (history and plan amount) and redraws the card so the right amount can be entered.
async function _removeDone(sym, account) {
  if (state.removingDone) return;
  state.removingDone = true;
  try {
    const acct = encodeURIComponent(account), s = encodeURIComponent(sym);
    await fetchJson('/api/builder/done?account=' + acct + '&symbol=' + s + (state.date ? '&date=' + encodeURIComponent(state.date) : ''), { method: 'DELETE' });
    await fetchJson('/api/actionable/' + s + '/action?date=' + encodeURIComponent(state.date) + '&account=' + acct, { method: 'DELETE' });
    state.undoStack = state.undoStack.filter(u => !(u.sym === sym && u.doneAcct === account));
    await loadActionable({ preserveState: true });
    if ($('focusBackdrop').classList.contains('open')) {
      const fromRow = state.focusFromRow;
      openFocusMode(sym, account);
      state.focusFromRow = fromRow;
    }
    showStatus('Removed today\u2019s Done for ' + sym + ' in ' + account, 'success', 2500);
  } catch (e) { showStatus('Could not remove: ' + e.message, 'error'); }
  finally { state.removingDone = false; }
}
async function _undoPlanDone(sym) {
  const sn = _roomAccountShort();
  if (!sn) return;
  try {
    await fetchJson('/api/builder/done?account=' + encodeURIComponent(sn) + '&symbol=' + encodeURIComponent(sym) + (state.date ? '&date=' + encodeURIComponent(state.date) : ''), { method: 'DELETE' });
    await _fetchAcctRoom();
    renderGrid();
  } catch (e) { showStatus('Could not undo: ' + e.message, 'error'); }
}
document.addEventListener('click', async (e) => {
  const u = e.target.closest && e.target.closest('[data-planundo]');
  if (u) { e.preventDefault(); e.stopPropagation(); await _undoPlanDone(u.dataset.planundo); }
});
async function inlineAction(sym, action, opts) {
  if (!sym || !state.date) return;
  opts = opts || {};
  if (!opts.noAsk && !['SKIPPED', 'SNOOZED', 'OVERRIDDEN'].includes(String(action || '').toUpperCase()) && !(await _recordPlanDone(sym, true))) return;   // Done passes the Final Call code: any action that is not skip / snooze / override is a Done
  const row = state.allRows.find(r => r.tos_symbol === sym);
  const asOf = row ? row.as_of_date : state.date;
  // user_action must be the legacy enum (DONE/SKIPPED/SNOOZED/OVERRIDDEN).
  // The Final Call BuySell code (SA/SS/BM/etc.) goes into action_code.
  const isLegacyAction = ['DONE','SKIPPED','SNOOZED','OVERRIDDEN'].includes((action||'').toUpperCase());
  const userAction = isLegacyAction ? action.toUpperCase() : 'DONE';
  const actionCode = isLegacyAction ? null : action;
  const payload = { as_of_date: asOf, user_action: userAction,
                    action_code: actionCode, user_notes: 'inline' };
  if (opts.snoozeUntil) payload.snooze_until = opts.snoozeUntil;
  if (opts.account && userAction !== 'OVERRIDDEN') payload.account = opts.account;      // 2026-12-15, user: every Done is stored with its account
  try {
    await fetchJson('/api/actionable/' + encodeURIComponent(sym) + '/action', {
      method: 'POST', body: JSON.stringify(payload),
    });
    // Mark row visually acted; keep in grid until next reload.
    // 2026-12-17: a Skip / Snooze for one account marks only that account's line
    const one = !!opts.account && (userAction === 'SKIPPED' || userAction === 'SNOOZED');
    if (row && one) row.acct_state = Object.assign({}, row.acct_state, { [opts.account]: userAction });
    if (row && !one) row._rowActed = true;
    if (row && userAction === 'DONE') {
      row.last_user_action = 'DONE'; row.done_today = true; row.done_account = opts.account || null;
      row.done_accounts = Array.from(new Set((row.done_accounts || []).concat(opts.account || '*')));   // moves it to "actioned" at once
      if (opts.account && opts.detail) row.done_detail = Object.assign({}, row.done_detail, { [opts.account]: opts.detail });
    }
    if (row && !one && userAction === 'SKIPPED') row.last_user_action = 'SKIPPED';
    if (row && !one && userAction === 'SNOOZED') row._snoozed = true;
    // Redraw so the Done row shows dimmed with its Done tag.
    renderGrid();
    showStatus(`${action === 'SNOOZED' ? 'HIDDEN' : action}: ${sym}`, 'success', 2500);
  } catch (e) {
    showStatus(`${action} failed: ${e.message}`, 'error');
  }
}

// ── Pass 3: Focus mode ─────────────────────────────────────────────────────
// 2026-12-15, user: Focus mode only for the ticked accounts: stocks held in at least one of them. Nothing ticked = every account.
// The choice is remembered in the browser.
function _focusAcctSet() {
  try { return new Set(JSON.parse(localStorage.getItem('actFocusAccts') || '[]')); } catch (_) { return new Set(); }
}
function _heldIn(r, set) {
  return (Array.isArray(r.held_by_account) ? r.held_by_account : []).some(h => Number(h.qty) > 0 && set.has(h.name));
}
// 2026-12-15, user: besides stocks held in a ticked account, Focus also shows a stock the Builder plans to buy for a ticked account
// (2026-12-16: New adds with an amount for a ticked account come in too, see _newAddFor).
function _buyFor(r, set) {
  return Array.from(set).some(a => ((state.acctHeader && state.acctHeader[a] && state.acctHeader[a].lines) || [])
    .some(l => l.side === 'BUY' && l.sym === r.tos_symbol));
}
// A Done line has already left these sections for "actioned"; Skipped and Snoozed stocks are passed over.
// 2026-12-16, user: Focus includes the New adds too -- a ticked account that has an amount to buy brings the stock in.
function _newAddFor(r, set) {
  return (r.account_sizes || []).some(a => set.has(a.name) && !_heldIn(r, new Set([a.name])) && _acctTradeAmt(a, 'buy') > 0);
}
function _focusOpen(l) {
  if (l.row._snoozed || l.row.last_user_action === 'SKIPPED') return false;
  const by = l.row.acct_state || {};                     // Skip / Snooze per account
  const names = l.account ? [l.account] : _pickedAccountShort() ? [_pickedAccountShort()] : Array.from(_focusAcctSet());
  return !(names.length ? names : Object.keys(by)).some(n => by[n]);
}
// 2026-12-23, user: two ways in. The Focus button (and a row's Done button): only the actionable stocks. The All button: every
// stock in the grid, top to bottom, whatever the call, planned buys and Done ones too.
function _focusMode() { return state.focusMode === 'all' ? 'all' : 'todo'; }
// The All list is fixed when it starts, so marking a stock Done does not reshuffle it.
function _focusAllLines() {
  if (!state.focusAll) {
    const set = _focusAcctSet(), seen = new Set();
    state.focusAll = (state.lastSections || []).flatMap(x => x.groups.flatMap(g => g.items)).filter(i => {
      if (i.account) { if (set.size && !set.has(i.account)) return false; }
      // 2026-12-30, user: the ✋ stocks (not a new buy) are rows of the grid too, so All steps through them
      // 2026-12-31, user: but not once an account is ticked -- the count is then that account's stocks only
      else if (seen.has(i.row.tos_symbol) || (set.size && !_buyFor(i.row, set) && !_newAddFor(i.row, set))) return false;   // a New add already listed under an account
      seen.add(i.row.tos_symbol);
      return true;
    }).map(i => ({ sym: i.row.tos_symbol, account: i.account || '' }));
  }
  const bySym = new Map(state.allRows.map(r => [r.tos_symbol, r]));
  return state.focusAll.filter(l => bySym.has(l.sym)).map(l => ({ row: bySym.get(l.sym), account: l.account }));
}
function _focusIndexOf(sym, account) { return _focusLines().findIndex(l => l.row.tos_symbol === sym && l.account === account); }
// Point the All list at this stock. One the list does not have (an unticked account's row) is put first.
function _focusAllAt(sym, account) {
  let i = _focusIndexOf(sym, account);
  if (i < 0) i = _focusLines().findIndex(l => l.row.tos_symbol === sym);
  if (i < 0) { state.focusAll.unshift({ sym, account }); i = 0; }
  state.focusIdx = i;
}
function _focusLines() {
  if (_focusMode() === 'all') return _focusAllLines();
  const set = _focusAcctSet(), seen = new Set();
  const at = state.focusStart;                              // the row whose Done button opened the card is always in the list
  return state.gridLines.filter(l => {
    if (at && l.row.tos_symbol === at.sym && l.account === at.acct) { seen.add(l.row); return true; }
    if (!l.act || !_focusOpen(l)) return false;
    if (l.account) { if (set.size && !set.has(l.account)) return false; }
    else if (seen.has(l.row) || (!l.other && set.size && !_buyFor(l.row, set) && !_newAddFor(l.row, set))) return false;     // a New add already listed under an account
    seen.add(l.row);
    return true;
  });
}
function _renderFocusAccts() {
  const el = $('fcAccts');
  if (!el) return;
  const set = _focusAcctSet();
  const names = Array.from(new Set((state.allAccounts || []).map(a => a.short_name).filter(Boolean)));
  el.innerHTML = names.map(n => `<span class="fc-acct-chip${set.has(n) ? ' on' : ''}" data-acct="${escapeHtml(n)}">${escapeHtml(n)}</span>`).join('')
    + `<span class="fc-accts-all">${set.size ? 'only the<br>ticked' : 'all<br>accounts'}</span>`;
}
document.addEventListener('click', (e) => {
  const c = e.target.closest && e.target.closest('#fcAccts .fc-acct-chip');
  if (!c) return;
  const set = _focusAcctSet();
  if (set.has(c.dataset.acct)) set.delete(c.dataset.acct); else set.add(c.dataset.acct);
  try { localStorage.setItem('actFocusAccts', JSON.stringify(Array.from(set))); } catch (_) { /* optional */ }
  state.focusIdx = 0;
  state.focusStart = null;
  state.focusAll = null;
  // 2026-12-31, user: busy cursor while the card redraws (a short wait lets the pointer change first)
  if (window.busyCursor) window.busyCursor.inc();
  setTimeout(() => { try { _renderFocusCard(); } finally { if (window.busyCursor) window.busyCursor.dec(); } }, 50);
});
// 2026-12-24, user: radio buttons on the card switch between the actionable stocks and all of them. 2026-12-30, user: the
// new list continues from the stock on the card. Blurred so the arrow keys keep moving between stocks.
function _focusSpot(lines, order, cur) {
  if (!cur) return 0;
  const same = (a, b) => a.row.tos_symbol === b.row.tos_symbol && (a.account || '') === (b.account || '');
  let i = lines.findIndex(l => same(l, cur));
  if (i < 0) i = lines.findIndex(l => l.row.tos_symbol === cur.row.tos_symbol);
  if (i >= 0) return i;
  let at = order.findIndex(l => same(l, cur));
  if (at < 0) at = order.findIndex(l => l.row.tos_symbol === cur.row.tos_symbol);
  if (at < 0) return 0;
  for (const next of order.slice(at + 1)) {          // not in the new list: the next one below it in the grid
    i = lines.findIndex(l => same(l, next));
    if (i >= 0) return i;
  }
  return lines.length - 1;
}
document.addEventListener('click', (e) => { const i = e.target.closest && e.target.closest('#fcMode input'); if (i) i.blur(); });
document.addEventListener('change', (e) => {
  const i = e.target.closest && e.target.closest('#fcMode input');
  if (!i) return;
  const was = _focusMode(), wasStart = state.focusStart;
  const cur = _focusLines()[state.focusIdx];
  const order = _focusAllLines();             // every grid stock, in grid order
  state.focusMode = i.value;
  state.focusAll = null;
  state.focusStart = null;                    // the row the card was opened on is not forced into the new list
  const lines = _focusLines();
  if (!lines.length) {                        // nothing to show there: stay where we were
    state.focusMode = was;
    state.focusStart = wasStart;
    state.focusAll = null;
    showStatus(i.value === 'all' ? 'No grid stocks for the ticked accounts' : 'No actionable stocks left', 'info', 3000);
    _renderFocusCard();
    return;
  }
  state.focusIdx = _focusSpot(lines, order, cur);
  _renderFocusCard();
});
function openFocusMode(sym, acct) {
  // 2026-12-17, user: from a row's Done button the card starts on that row; from the Focus button, at the top
  state.focusStart = null;
  state.focusIdx = 0;
  state.focusAll = null;
  state.focusFromRow = typeof sym === 'string';          // 2026-12-22, user: no "All done" message for a card opened from a row
  if (typeof sym === 'string') {
    let line = state.gridLines.find(l => l.row.tos_symbol === sym && l.account === (acct || '')) || state.gridLines.find(l => l.row.tos_symbol === sym);
    // some rows with a Done button are not in gridLines ("not a new add" lines): add this one so its own card opens
    const row = line ? null : state.allRows.find(r => r.tos_symbol === sym);
    if (row) {                  // 2026-12-30, user: at its place in the grid, not at the end, so Next goes on to the stock below it
      line = { row, account: acct || '', act: false };
      const order = (state.lastSections || []).flatMap(s => s.groups.flatMap(g => g.items.map(i => i.row.tos_symbol)));
      const spot = order.indexOf(sym);
      const at = spot < 0 ? -1 : state.gridLines.findIndex(l => order.indexOf(l.row.tos_symbol) > spot);
      state.gridLines.splice(at < 0 ? state.gridLines.length : at, 0, line);
    }
    if (line) {
      state.focusStart = { sym, acct: line.account };
      if (_focusMode() === 'all') _focusAllAt(sym, line.account);
      else state.focusIdx = Math.max(0, _focusLines().indexOf(line));
    }
  }
  $('fcUndoBtn').disabled = !state.undoStack.length;
  $('focusBackdrop').classList.add('open');      // open first: the Action panel's charts need a visible size
  _renderFocusCard();
}

// 2026-12-14, user: Focus mode is two panels -- the Done card on the left, the stock's Action popup on the right. The grid's
// own popup box (#sourcePop) is moved into the backdrop, so the popup's chart / money-table loaders find it as usual.
function _showFocusSide(row, into) {
  const pop = $('sourcePop');
  if (!pop) return;
  const back = into || $('focusBackdrop');
  if (pop.parentElement !== back) back.appendChild(pop);
  _popWatchStop();                               // it does not close when the mouse leaves
  pop.classList.add('focus-side');
  pop.style.cssText = 'display:block;';          // drop the position left over from a hover popup
  const v2 = _actionPopV2Enabled();
  pop.innerHTML = v2 ? _buildActionPopHtmlV2(row) : _buildActionPopHtml(row);
  pop.scrollTop = 0;
  if (v2) {
    _actpopLoadNotes(row.tos_symbol);
    if (typeof _actpopAlignStopBanner === 'function') _actpopAlignStopBanner();
  }
}

function closeFocusMode() {
  _clearFocusRow();
  state.focusStart = null;
  state.newAddAcct = '';          // 2026-12-16, user: Focus asks for the new-add account again next time
  $('focusBackdrop').classList.remove('open');
  _releaseSidePop();
  if (state.focusKeys) { state.focusKeys = null; renderGrid(); }
}
function _releaseSidePop() {
  const pop = $('sourcePop');
  if (pop && pop.classList.contains('focus-side')) {
    pop.classList.remove('focus-side');
    pop.innerHTML = '';
    pop.style.cssText = 'display:none;';
    document.body.appendChild(pop);
  }
}

// 2026-12-24, user: the bell is drawn (not the emoji, which sits off-centre in its circle). Takes the text colour.
const _WATCH_BELL = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1a1 1 0 0 1 1 1v.6a4.2 4.2 0 0 1 3.2 4.1v3l1.3 2.1v.7h-11v-.7l1.3-2.1v-3A4.2 4.2 0 0 1 7 2.6V2a1 1 0 0 1 1-1zM6.3 13.4h3.4a1.7 1.7 0 0 1-3.4 0z"/></svg>';

// The long-term note's icons, drawn so they centre like the bell: Hold = telescope, Avoid = no entry, Pipeline = coming up.
const _LT_PATHS = {
  HOLD: 'M1.4 8.1l8.7-4.5 2 3.9-8.7 4.5zM11 3.1l2.3-1.2 2.3 4.4-2.3 1.2zM6.6 10.9l1.5-.8 2.6 4.7H9.2L8 12.7l-1.4 2.1H5.1l2.1-3.3z',
  AVOID: 'M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zm0 2.2c1 0 1.9.3 2.7.8L4 10.7A4.8 4.8 0 0 1 8 3.2zm0 9.6a4.8 4.8 0 0 1-2.7-.8L12 5.3a4.8 4.8 0 0 1-4 7.5z',
  PIPELINE: 'M2 3.5L8 8l-6 4.5zM8 3.5L14 8l-6 4.5z',
};
function _ltSvg(direction) {
  return '<svg viewBox="0 0 16 16" aria-hidden="true"' + (direction === 'AVOID' ? ' class="lt-avoid"' : '') + '><path d="' + (_LT_PATHS[direction] || _LT_PATHS.HOLD) + '"/></svg>';
}
// The "Long-term note" line on the Done / Focus card (2026-12-24, user: like the watch line).
function _ltCardHtml(row) {
  if (!row.conviction_hold) return '';
  const d = row.conviction_direction;
  return '<div class="lt-line" style="display:flex;align-items:center;gap:8px;background:#ede9fe;color:#4c1d95;border-radius:6px;padding:5px 9px;margin:6px 0;font-size:12px;text-align:left;">'
    + '<span class="lt-scope-btn lt-scope-active" style="cursor:default;flex:none;">' + _ltSvg(d) + '</span><span><b>Long-term note:</b> '
    + escapeHtml(_convictionDirLabel(d)) + (row.conviction_note ? ' &middot; ' + escapeHtml(row.conviction_note) : '') + '</span></div>';
}

window.watchBellSvg = _WATCH_BELL;     // the popups' "Your watch" line draws the same bell (web/watch_alerts.js)

// 2026-12-15, user: long-term note and watch buttons on the Focus card. They open the grid's own forms (above the overlay).
function _focusCurrentRow() { const l = _focusLines()[state.focusIdx]; return l ? l.row : null; }
function _renderFocusNotes() {
  const el = $('fcNotes');
  const r = _focusCurrentRow();
  if (!el || !r) return;
  const sym = escapeHtml(r.tos_symbol || '');
  el.innerHTML = `<span class="fc-note-btn lt lt-quick-btn${r.conviction_hold ? ' on' : ''}" data-sym="${sym}" title="Long-term note (analyst-call reminder)">&#128301; LT${r.conviction_hold ? ' &#10003;' : ''}</span>`
    + `<span class="fc-note-btn watch watch-quick-btn${r.watch_id ? ' on' : ''}" data-sym="${sym}" title="Watch this stock: price / level alert or a reminder">&#128276; Watch${r.watch_id ? ' &#10003;' : ''}</span>`;
  // 2026-12-15, user: a stock marked Done / Skipped earlier today comes back only when its Final Call changed; say so.
  const prior = $('fcPrior');
  prior.textContent = '';
  const pa = r.prior_action;
  if (pa) {
    const was = (typeof actionDisplay === 'function' && actionDisplay(pa.call_code).label) || pa.call_code;
    const now = finalCall(r).label || r.final_code || '';
    prior.innerHTML = `${pa.user_action === 'SKIPPED' ? 'Skipped' : pa.user_action === 'SNOOZED' ? 'Hidden' : 'Done'} earlier on ${escapeHtml(was)} &middot; call is now ${escapeHtml(now)}`;
  }
}
document.addEventListener('click', (e) => {
  const b = e.target.closest && e.target.closest('#fcNotes .fc-note-btn');
  if (!b) return;
  if (b.classList.contains('lt')) openConvictionPop(b.dataset.sym, b); else openWatchPop(b.dataset.sym, b);
});

// 2026-12-15, user: the account shown must be the one that really matters. A sell: the account that holds the stock (the one with a sell
// amount first, else the biggest holding). A buy: a holding account that has a buy amount, else any account with a buy amount, else one that holds it.
// 2026-12-16, user: for adds with no account given, F-M or IRA is offered before the others (F-A). Sells are unchanged.
function _acctRank(n) { const i = ['F-M', 'IRA'].indexOf(n); return i < 0 ? 2 : i; }
function _focusAccountFor(r, side) {
  const sizes = (r.account_sizes || []).slice().sort((a, b) => side === 'sell' ? 0 : _acctRank(a.name) - _acctRank(b.name));
  const _fs = _focusAcctSet();
  const heldBy = (Array.isArray(r.held_by_account) ? r.held_by_account : []).filter(h => Number(h.qty) > 0 && (!_fs.size || _fs.has(h.name))).sort((a, b) => Number(b.qty) - Number(a.qty));
  const holds = n => heldBy.some(h => h.name === n);
  if (side === 'sell') {
    const s = sizes.find(z => holds(z.name) && _acctTradeAmt(z, 'sell') > 0);
    return s ? s.name : (heldBy[0] ? heldBy[0].name : '');
  }
  const b = sizes.find(z => holds(z.name) && _acctTradeAmt(z, side) > 0) || sizes.find(z => (!_fs.size || _fs.has(z.name)) && _acctTradeAmt(z, side) > 0);   // adding to a holding comes first; only ticked accounts
  if (b) return b.name;
  return heldBy[0] ? heldBy[0].name : ((sizes[0] && sizes[0].name) || '');
}

// 2026-12-22, user: header of the card. The symbol, then two boxes: the account's holding and today's P/L on it.
// 2026-12-23, user: each box has its main number large on the left, filling the height of two small lines on the right:
// $held | account / shares, and today's P/L | stock price / day %. Today's P/L = shares held x today's price change per
// share. Display only. Redrawn when the card's account changes.
// 2026-12-23, user: how this stock was traded (when, what, how much), under the "last bought" line. From the loaded broker
// transaction files, newest first; about 10 rows show and the rest scroll. Earlier rounds sit behind a link. Only the card's account, once one is chosen.
// 2026-12-24, user: these lines flickered on every stock. The answers are kept (and the next / previous stock's are fetched
// ahead), so the card draws at once; a fresh answer is still asked for and redraws only if something changed.
const _cardCache = new Map();          // symbol -> { acts, pl }
async function _cardData(sym) {
  const q = 'symbol=' + encodeURIComponent(sym);
  const [acts, pl] = await Promise.all([
    fetchJson('/api/portfolio/activity?days=3650&limit=1000&with_positions=true&' + q),
    fetchJson('/api/portfolio/stock-pl?' + q).catch(e => { console.warn('stock P/L:', e); return null; }),
  ]);
  const data = { acts, pl };
  _cardCache.set(sym, data);
  return data;
}
function _prefetchCard(line) {
  const sym = line && line.row.tos_symbol;
  if (sym && !_cardCache.has(sym)) _cardData(sym).catch(e => console.warn('trade history:', e));
}
// 2026-12-31, user: one row under the call -- how the Final Call got here, newest first; as many changes as fit.
const _callCache = new Map();
function _drawCardCalls(el, runs) {
  const md = v => Number(v.slice(5, 7)) + '/' + Number(v.slice(8, 10));
  el.innerHTML = runs.map(r => '<span title="' + escapeHtml('• ' + r.code + ' from ' + md(r.date)
      + (r.price != null ? '\n• Price that day: ' + fmtUsd(r.price) : '') + (r.acted ? '\n• ✅ you marked it Done' : ''))
    + '"><b style="color:' + _actColor(r.code) + ';">' + escapeHtml(r.code) + '</b> ' + md(r.date) + (r.acted ? '✅' : '') + '</span>').join('');
  while (el.scrollWidth > el.clientWidth && el.children.length > 1) el.lastElementChild.remove();      // whole entries only
}
async function _showCardCalls(sym, account) {
  const el = document.getElementById('rapCalls');
  if (!el) return;
  const key = sym + '|' + (account || '') + '|' + (state.date || '');
  el.dataset.key = key;
  const seen = _callCache.get(key);
  if (seen) _drawCardCalls(el, seen);
  try {
    const runs = await fetchJson('/api/actionable/call-history?symbol=' + encodeURIComponent(sym)
      + (account ? '&account=' + encodeURIComponent(account) : '') + (state.date ? '&date=' + encodeURIComponent(state.date) : ''));
    _callCache.set(key, runs);
    if (el.isConnected && el.dataset.key === key) _drawCardCalls(el, runs);     // the card may have moved on
  } catch (e) { console.warn('call history:', e); }
}
async function _showCardTrades(row, account) {
  _showCardCalls(row.tos_symbol, account);
  const sym = row.tos_symbol;
  const el = document.getElementById('rapTrades');
  if (!el) return;
  el.dataset.acct = account || '';
  const seen = _cardCache.get(sym);
  if (seen) _drawCardTrades(el, row, account, seen);
  let data;
  try { data = await _cardData(sym); }
  catch (e) { console.warn('trade history:', e); return; }
  if (!el.isConnected || el.dataset.acct !== (account || '')) return;     // the card moved to another stock or account
  if (!seen || JSON.stringify(seen) !== JSON.stringify(data)) _drawCardTrades(el, row, account, data);
}
function _drawCardTrades(el, row, account, data) {
  let rows = data.acts.filter(t => t.action_kind === 'BUY' || t.action_kind === 'SELL');
  if (account) rows = rows.filter(t => t.account_short === account);
  if (!rows.length) { el.innerHTML = ''; return; }
  // 2026-12-23, user: running total = shares held after each trade. Counted back from what is held now, so a history that
  // does not reach the first purchase still ends on the right number. A count that would go below zero is left blank.
  let left = (Array.isArray(row.held_by_account) ? row.held_by_account : []).filter(h => !account || h.name === account)
    .reduce((n, h) => n + (Number(h.qty) || 0), 0);
  // a Done that no file shows yet is not in the holding either: start the count with it
  left += rows.filter(t => t.from_done).reduce((n, t) => n + (t.action_kind === 'BUY' ? 1 : -1) * Math.abs(Number(t.quantity) || 0), 0);
  const after = new Map();
  rows.forEach(t => {
    after.set(t, left > -0.005 ? Math.max(0, left) : null);
    left -= (t.action_kind === 'BUY' ? 1 : -1) * Math.abs(Number(t.quantity) || 0);
  });
  // 2026-12-23, user: the dollar total = what the holding was worth after the trade (shares held x that trade's price). Money
  // put in was dropped: the loaded files often start after the first buy, which made it wrong.
  const amtOf = t => Math.abs(Number(t.amount) || 0) || Math.abs(Number(t.quantity) || 0) * (Number(t.price) || 0);
  const line = t => {
    const buy = t.action_kind === 'BUY', q = Math.abs(Number(t.quantity) || 0), px = Number(t.price) || 0;
    const amt = amtOf(t), d = String(t.trade_date).split('-');
    const what = /reinvest/i.test(t.action || '') ? 'Reinvest' : (buy ? 'Bought' : 'Sold') + (t.from_positions ? ' *' : t.from_done ? ' \u2713' : '');
    // 2026-12-23, user: a separator where the holding went to zero (newest first, so it sits above the sale that emptied it)
    const out = after.get(t) != null && after.get(t) < 0.005 ? '<tr class="out"><td colspan="7">sold all</td></tr>' : '';
    // 2026-12-24, user: what * and ~ mean is said on hover, on the rows that carry them, not in a line under the list
    const tip = t.from_positions ? ' style="cursor:help" title="&#8226; * from your positions file: not in a transaction file yet&#10;&#8226; ~ = estimated from that day\u2019s price"' : '';
    return out + '<tr' + tip + '><td>' + Number(d[1]) + '/' + Number(d[2]) + '/' + d[0].slice(2) + '</td>' 
      + '<td style="color:' + (buy ? '#15803d' : '#b91c1c') + '">' + what + '</td>'
      + '<td class="n">' + q.toLocaleString(undefined, { maximumFractionDigits: 2 }) + '</td>'
      + '<td class="n">' + (px > 0 ? (t.estimated ? '~' : '') + fmtUsd(px) : '') + '</td><td class="n">' + (amt > 0 ? (t.estimated ? '~' : '') + _planUsd(amt) : '') + '</td>'
      + '<td class="n tot">' + (after.get(t) == null ? '\u2014' : after.get(t).toLocaleString(undefined, { maximumFractionDigits: 2 })) + '</td>'
      + '<td class="n">' + (gains.has(t) ? plSpan(gains.get(t), t.from_positions || t.from_done) : '') + '</td></tr>';
  };
  // 2026-12-23, user: the profit line always shows; under it the graph and the list each open and close on their own, and
  // each stays the way you left it from stock to stock
  const panel = (cls, key, title, inner) => '<details class="rap-sec ' + cls + '" data-key="' + key + '"'
    + (localStorage.getItem(key) === '1' ? ' open' : '') + '><summary>' + title + '</summary>' + inner + '</details>';
  el.innerHTML = '<div class="rap-pl"></div>' + panel('g', 'rapGraphOpen', 'Graph', '<div class="rap-chart"></div>')
    + panel('t', 'rapTradesOpen', 'Transactions (' + rows.length + ')' + (account ? '' : ' \u00b7 all accounts'), '<div class="rap-hist"></div>');
  el.querySelectorAll('details').forEach(d => { d.ontoggle = () => localStorage.setItem(d.dataset.key, d.open ? '1' : '0'); });
  const totals = el.querySelector('.rap-pl'), chart = el.querySelector('.rap-chart'), body = el.querySelector('.rap-hist');
  // 2026-12-23, user: gain / loss. Sales in the transaction files use the first-in-first-out records (a day's gain shared by
  // shares); sales only in the positions files or marked Done carry an estimate against the average cost.
  const gains = new Map();
  const plTxt = (v, about) => (about ? '~' : '') + (v < 0 ? '-' : '+') + '$' + Math.abs(Math.round(v)).toLocaleString();
  const plSpan = (v, about) => '<span style="color:' + (v < 0 ? '#b91c1c' : '#15803d') + '">' + plTxt(v, about) + '</span>';
  let showingAll = false;
  const drawChart = () => { chart.innerHTML = tradeChartSvg(showingAll ? rows : rows.slice(0, cut), after, Number(row.last_price)); };
  // 2026-12-23, user: rounds before the holding last went to zero are hidden until asked for. When it is zero now, the
  // round that was just closed stays in view.
  let cut = rows.findIndex((t, i) => i > 0 && after.get(t) != null && after.get(t) < 0.005);
  if (cut < 0) cut = rows.length;
  const draw = all => {
    showingAll = all;
    drawChart();
    body.innerHTML = '<table class="rap-trades"><tr class="h"><td>Date</td><td></td><td class="n">Shares</td><td class="n">Price</td><td class="n">Amount</td><td class="n">Total sh</td><td class="n" title="&#8226; Gain or loss on each sale&#10;&#8226; First shares bought are the first sold&#10;&#8226; ~ = estimate from the average cost">P/L</td></tr>' + (all ? rows : rows.slice(0, cut)).map(line).join('') + '</table>'
      + (rows.some(t => t.from_done) ? '<div class="rap-note">\u2713 you marked it Done: not in your files yet</div>' : '')
      + (cut < rows.length ? '<a href="#" class="rap-add">' + (all ? 'hide earlier trades' : 'show earlier trades (' + (rows.length - cut) + ')') + '</a>' : '');
    const more = body.querySelector('a');
    if (more) more.onclick = e => { e.preventDefault(); draw(!all); };
  };
  const pl = data.pl;
  if (pl) {
    const mine = x => !account || x.account_short === account;
    const sales = pl.sales.filter(mine), sold = t => t.action_kind === 'SELL' && !t.from_done && !t.from_positions;
    const day = (acct, d) => acct + '|' + String(d).slice(0, 10);
    const gainBy = new Map(), qtyBy = new Map();
    sales.forEach(x => gainBy.set(day(x.account_short, x.d), (gainBy.get(day(x.account_short, x.d)) || 0) + x.gain));
    rows.filter(sold).forEach(t => qtyBy.set(day(t.account_short, t.trade_date), (qtyBy.get(day(t.account_short, t.trade_date)) || 0) + Math.abs(Number(t.quantity) || 0)));
    rows.forEach(t => {
      const k = day(t.account_short, t.trade_date);
      if (sold(t) && gainBy.has(k) && qtyBy.get(k) > 0) gains.set(t, gainBy.get(k) * Math.abs(Number(t.quantity) || 0) / qtyBy.get(k));
      else if (t.action_kind === 'SELL' && t.gain != null) gains.set(t, Number(t.gain));
    });
    const estimated = rows.filter(t => (t.from_positions || t.from_done) && gains.has(t));
    const realized = sales.reduce((n, x) => n + x.gain, 0) + estimated.reduce((n, t) => n + gains.get(t), 0);
    const held = pl.held.filter(mine), px = Number(row.last_price);
    // shares marked sold are still in the positions file: their gain is counted above, not again here
    const open = (px > 0 ? held.reduce((n, h) => n + h.qty * px - h.cost, 0) : 0)
      - estimated.filter(t => t.from_done).reduce((n, t) => n + gains.get(t), 0);
    totals.innerHTML = 'Realized ' + plSpan(realized, estimated.length) + ' &middot; Unrealized ' + plSpan(open) + ' &middot; Total ' + plSpan(realized + open, estimated.length);
  }
  draw(false);
}

// 2026-12-28, user: on the Focus card the shares and amount after the trade sit right under the holding's. Run after either
// line is drawn: both amounts get the wider one's width, then the action line's result moves to the holding's right edge.
function _alignFocusAmts() {
  const lines = Array.from(document.querySelectorAll('#fcForm #rapAfter, #fcForm #rapAsk'));
  const big = document.querySelector('#fcSym .fc-big');
  const tos = lines.map(el => el.querySelector('.rap-nto'));
  lines.forEach(el => { el.style.position = 'relative'; el.style.left = ''; });
  const head = document.querySelector('#fcForm .rap-head');
  if (head) head.style.marginRight = '';
  if (!big || !big.textContent) return;
  big.style.minWidth = '';
  tos.forEach(t => { if (t) t.style.minWidth = ''; });
  const w = Math.ceil(Math.max(...[big, ...tos.filter(Boolean)].map(el => el.getBoundingClientRect().width))) + 'px';
  big.style.minWidth = w;
  lines.forEach((el, i) => {
    if (!tos[i]) return;
    tos[i].style.minWidth = w;
    const off = big.getBoundingClientRect().right - tos[i].getBoundingClientRect().right;
    // 2026-12-29: the call line spreads its parts evenly, so its right end is moved instead (the wrapper has no box of its own there)
    if (head && getComputedStyle(el).display === 'contents') head.style.marginRight = (-off) + 'px';
    else el.style.left = off + 'px';
  });
  // 2026-12-29, user: the holding's shares sit over the shares after the trade; the account name moves left with them
  const mid = document.querySelector('#fcSym .fc-col.mid');
  if (!mid) return;
  mid.style.marginRight = '';
  const top = mid.querySelector('.rap-tight'), bottom = document.querySelector('#fcForm #rapAfter .rap-left .rap-tight')
    || document.querySelector('#fcForm #rapAsk .rap-left .rap-tight');
  if (top && bottom) mid.style.marginRight = Math.max(0, top.getBoundingClientRect().right - bottom.getBoundingClientRect().right) + 'px';
}
function _renderFocusHead(r, account) {
  const el = $('fcSym'); if (!el) return;
  const hb = (Array.isArray(r.held_by_account) ? r.held_by_account : []).filter(h => Number(h.qty) > 0 && (!account || h.name === account));
  const qty = hb.reduce((n, h) => n + Number(h.qty), 0), px = Number(r.last_price);
  const adj = _doneAdj(r.tos_symbol, account).net;
  const qtyNow = Math.max(0, qty + (px > 0 ? Math.round(adj / px) : 0));        // today's Done, shares estimated
  const sz = (r.account_sizes || []).find(z => z.name === account);
  const held = _heldNowUsd(account ? (sz && sz.held != null ? Number(sz.held) : hb.reduce((n, h) => n + (Number(h.amt) || 0), 0)) : r.current_position_dollar, r.tos_symbol, account);
  const has = qtyNow > 0 || held > 0;
  const pl = qty > 0 && r.net_chng != null ? qty * Number(r.net_chng) : NaN;
  const a = Math.abs(pl);
  const plTxt = isFinite(pl) ? (pl < 0 ? '-' : '+') + '$' + (a >= 1000 ? Math.round(a).toLocaleString() : a.toFixed(2)) : '';
  const plAttr = isFinite(pl) ? ' style="color:' + (pl >= 0 ? '#15803d' : '#b91c1c') + '" title="&#8226; Today\u2019s P/L on this holding"' : '';
  const pc = r.pct_change == null ? null : Number(r.pct_change);
  const pctTxt = pc == null || !isFinite(pc) ? '' : '<span style="font-weight:700;color:' + (pc > 0 ? '#15803d' : pc < 0 ? '#b91c1c' : '#64748b') + '">'
    + (pc > 0 ? '+' : '') + pc.toFixed(2) + '%</span>';                           // 2026-12-23, user: the day's change in green / red
  // 2026-12-28, user: holding and today in one box, today's figures in small font
  const box = '<span class="fc-box"><span class="fc-col left"><span class="fc-bot">'
    + (px > 0 ? 'Stk ' + fmtUsd(px) + ' ' : '') + pctTxt + ' <b' + plAttr + '>' + plTxt + '</b></span></span>'
    + '<span class="fc-col mid"><span class="fc-top">' + escapeHtml(account || '') + '</span><span class="fc-bot">'
    + (has ? _tightSh(Math.round(qtyNow).toLocaleString() + ' sh') : '') + _doneMark(r.tos_symbol, account) + '</span></span>'
    + '<span class="fc-big">' + (has ? _planUsd(held) : '') + '</span></span>';
  el.innerHTML = '<span class="fc-head"><span class="fc-name">' + escapeHtml(r.tos_symbol || '') + _listBadgesHtml(r, true) + _rankChipHtml(r) + '</span>' + box + '</span>';
  const head = el.firstElementChild;
  if (Array.from(head.querySelectorAll('.fc-box')).some(b => b.scrollWidth > b.clientWidth)) head.classList.add('tight');   // a number past the fixed box: smaller, same card
  requestAnimationFrame(_alignFocusAmts);
}

function _renderFocusCard() {
  const lines = _focusLines();
  _renderFocusAccts();
  document.querySelectorAll('#fcMode input').forEach(i => { i.checked = i.value === _focusMode(); });
  if (!lines.length) {
    if (_focusMode() === 'all' || (_focusAcctSet().size && state.actionLines.some(_focusOpen))) {      // rows exist, just not for the ticked accounts: stay open so the ticks can change
      $('fcProg').textContent = '0 of 0';
      $('fcSym').textContent = '—';
      $('fcNotes').innerHTML = '';
      $('fcPrior').textContent = '';
      $('fcForm').innerHTML = '<div style="padding:18px 0;color:#64748b;">' + (_focusMode() === 'all' ? 'No grid stocks for' : 'No stocks held in') + ' the ticked accounts.</div>';
      state.focusForm = null;
      $('fcSnzSlot').innerHTML = '';
      const pop = $('sourcePop'); if (pop && pop.classList.contains('focus-side')) pop.style.display = 'none';
      return;
    }
    closeFocusMode();
    if (!state.focusFromRow) showStatus('All done! No more rows.', 'success', 3000);
    return;
  }
  if (state.focusIdx >= lines.length) state.focusIdx = lines.length - 1;
  const line = lines[state.focusIdx], r = line.row;
  $('fcProg').textContent = `${state.focusIdx + 1} of ${lines.length}` + (_focusMode() === 'all' ? ' \u00b7 all stocks' : '');
  _renderFocusNotes();
  // 2026-12-14, user: the card carries the Done popup's own fields (call, action, amount, account), no second popup.
  const side = finalCall(r).side;
  state.focusForm = _openRowActPopup(r.tos_symbol, line.account || (ActLayout.heldAccounts(r).length ? _focusAccountFor(r, side) : ''), () => {
    state.focusStart = null;                        // actioned: it now follows the normal Focus rules
    if (_focusMode() === 'all') {                   // the line stays in the All list, so step past it
      const at = _focusIndexOf(r.tos_symbol, line.account);
      if (at >= 0) state.focusIdx = at + 1;
    }
    state.focusIdx = Math.max(0, Math.min(state.focusIdx, _focusLines().length - 1));
    _renderFocusCard();
  }, $('fcForm'));
  _showFocusSide(r);
  _syncFocusGroups();
  _showFocusRow(r.tos_symbol, line.account || '');
  _prefetchCard(lines[state.focusIdx + 1]);
  _prefetchCard(lines[state.focusIdx - 1]);
}

// 2026-12-30, user: while Focus is open the grid expands only the groups holding Focus stocks. Your own open / closed
// choices are not touched and come back when Focus closes.
function _redrawGridForFocus() {
  const keep = state.gridLines;                  // renderGrid rebuilds it; keep the line a row's Done button added
  renderGrid();
  state.gridLines = keep;
}
function _syncFocusGroups() {
  const want = new Set(_focusLines().map(l => l.row.tos_symbol + '|' + (l.account || '')));
  const keys = (state.lastSections || []).flatMap(s => s.groups)
    .filter(g => g.items.some(i => want.has(i.row.tos_symbol + '|' + (i.account || '')))).map(g => g.key);
  if (state.focusKeys && keys.length === state.focusKeys.size && keys.every(k => state.focusKeys.has(k))) return;
  state.focusKeys = new Set(keys);
  _redrawGridForFocus();
}

// 2026-12-16, user: the grid behind Focus scrolls to the card's row and marks it.
// 2026-12-23, user: the row must be visible, so a closed section holding it is opened.
function _showFocusRow(sym, acct) {
  _clearFocusRow();
  if (!sym) return;
  const find = () => Array.from($('actBody').querySelectorAll('tr[data-sym]')).filter(t => t.dataset.sym === sym);
  let rows = find();
  if (!rows.some(t => (t.dataset.acct || '') === acct)) {
    const closed = (state.lastSections || []).flatMap(s => s.groups.map(g => ({ s, g })))
      .find(x => !_groupOpen(x.g.key, x.s.key) && x.g.items.some(i => i.row.tos_symbol === sym && (i.account || '') === acct));
    if (closed) {
      (state.focusKeys || new Set()).add(closed.g.key);
      _redrawGridForFocus();
      rows = find();
    }
  }
  const tr = rows.find(t => (t.dataset.acct || '') === acct) || rows[0];
  if (!tr) return;
  tr.classList.add('row-focus-now');
  tr.scrollIntoView({ block: 'center', inline: 'nearest' });
}
function _clearFocusRow() { document.querySelectorAll('tr.row-focus-now').forEach(t => t.classList.remove('row-focus-now')); }
function focusAdvance(action) {
  if (!_focusLines().length) return;
  if (action) {                  // the card's own fields do the work (amount, account, snooze date)
    const f = state.focusForm;
    if (f) (action === 'DONE' ? f.done : action === 'SKIPPED' ? f.skip : f.snooze)();
  } else {
    state.focusIdx = Math.min(state.focusIdx + 1, _focusLines().length - 1);
    _renderFocusCard();
  }
}

function focusPrev() {
  if (!_focusLines().length) return;
  state.focusIdx = Math.max(0, state.focusIdx - 1);
  _renderFocusCard();
}

// ---- CSV export (current filtered + sorted view) ----
function otherSourcesText(r) {
  let sources = r.source_actions;
  if (typeof sources === 'string') {
    try { sources = JSON.parse(sources); } catch (_) { sources = []; }
  }
  if (!Array.isArray(sources)) return '';
  const winning = (r.winning_source || '').toString();
  return sources
    .filter(s => (s.source || s.source_code || '') !== winning)
    .map(s => `${(s.action || '').toUpperCase()} (${s.source || s.source_code || '?'})`)
    .join('; ');
}

function exportCsv() {
  // Column-visibility (TASK_105): mirror the grid — a column hidden via the
  // gear menu (or the 'H' column when "show hidden" is off) is excluded here.
  const hidden = new Set(state.hiddenCols);
  if (!state.filters.show_hidden) hidden.add('h');
  const shown = id => !hidden.has(id);

  const cols = [
    ['Symbol',        r => r.tos_symbol],
    ['Change %',      r => r.pct_change != null ? (Number(r.pct_change).toFixed(2) + '%') : ''],
    ['AMT$',          r => r._amt],
    ['Stop Signal',   r => r.stop_signal || ''],
    ['Action',        r => r.consolidated_action ? actionText(actionDisplay(r.consolidated_action)) : ''],
    ['Final Call',    r => { const fc = finalCall(r); return (fc.feasible && fc.confidence !== 'none') ? (fc.label || fc.code || '') : ''; }],
    ['Final Call Confidence', r => { const fc = finalCall(r); return (fc.feasible && fc.confidence !== 'none') ? fc.confidence : ''; }],
    ['TrTnBBRskRng',  r => r.rr_action || ''],
    ['Source',        r => r.winning_source || ''],
    ['Reason',        r => _winningReason(r)],
    ['Other Sources', r => otherSourcesText(r)],
    ['Sector',        r => r.sector || ''],
    ['Real Asset Class', r => r.real_asset_class || ''],
  ];
  // Trig column: trig_action is no longer surfaced anywhere else on this
  // screen (TASK_109) — drop it from the export too.
  if (shown('macro'))
    cols.push(['MACRO', r => r.macro_value ? (r.macro_value + (r.macro_turn ? ' ' + r.macro_turn : '')) : '']);
  if (shown('calc'))
    cols.push(['CALC', r => r.final_action_cal || r.final_code_cal || '']);
  if (shown('bullprob'))
    cols.push(['P(↑ 20d)', r => r.bull_prob != null ? Math.round(Number(r.bull_prob) * 100) + '%' : '']);
  if (shown('agree'))
    cols.push(['Agree', r => r.agreement_class ? (_AGR_LABEL[r.agreement_class] || r.agreement_class) : '']);
  if (shown('rr'))
    cols.push(['RR%', r => {
      const lo = r.lrr != null ? Number(r.lrr) : null;
      const hi = r.trr != null ? Number(r.trr) : null;
      const last = r.last_price != null ? Number(r.last_price) : null;
      if (lo == null || hi == null || last == null || hi === lo) return '';
      return Math.round(Math.max(0, Math.min(100, (last - lo) / (hi - lo) * 100))) + '%';
    }]);
  if (shown('vlm'))
    cols.push(['RVOL', r => r.rvol != null ? Number(r.rvol).toFixed(2) : '']);
  if (shown('iv')) {
    cols.push(['IVP', r => r.iv_percentile != null ? r.iv_percentile : '']);
    cols.push(['IV',  r => r.imp_volatility != null ? (Number(r.imp_volatility) * 100).toFixed(1) + '%' : '']);
    cols.push(['HV',  r => r.hv != null ? (Number(r.hv) * 100).toFixed(1) + '%' : '']);
  }
  if (shown('macd'))
    cols.push(['MACD', r => r.a_macd_brr != null ? Number(r.a_macd_brr).toFixed(2) : '']);
  if (shown('macdh'))
    cols.push(['MACDH', r => r.a_macdh_d_brr != null ? Number(r.a_macdh_d_brr).toFixed(2) : '']);
  if (shown('rsi'))
    cols.push(['RSI', r => r.rsi != null ? Number(r.rsi).toFixed(1) : '']);

  cols.push(
    // kept in CSV even though removed from table
    ['POS$',          r => r.current_position_dollar],
    ['Price',         r => r.last_price],
    ['Change $',      r => r.net_chng],
    ['As Of',         r => fmtAsOfExport(r.export_date, r.export_time, r.loaded_at)],
    ['Held',          r => r.held_today ? 'Y' : 'N'],
    ['In My List',    r => r.in_my_list ? 'Y' : 'N'],
    ['Suppressed',    r => r.suppressed_reason || ''],
  );
  const esc = (v) => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [cols.map(c => esc(c[0])).join(',')];
  for (const r of state.rows) {
    lines.push(cols.map(c => esc(c[1](r))).join(','));
  }
  const csv = '\ufeff' + lines.join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `actionable_${state.date || 'export'}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// Copy the symbols actually on screen right now as a comma-separated list
// (2026-07-05): state.visibleRows (cached by renderGrid) reflects the
// Top-N collapse when active, unlike state.rows (the full filtered set,
// which is what exportCsv still uses -- CSV export intentionally exports
// everything matching the filter, not just what's currently paginated
// into view).
async function copySymbols() {
  // 2026-10-21: the cached list can be empty/stale ([] is truthy, so the old `||` never fell back); the rows actually on screen are the truth.
  let symbols = (state.visibleRows || []).map(r => r.tos_symbol).filter(Boolean);
  if (!symbols.length) {
    symbols = Array.from(document.querySelectorAll('#actBody tr[data-sym]')).map(tr => tr.dataset.sym).filter(Boolean);
  }
  if (!symbols.length) symbols = (state.rows || []).map(r => r.tos_symbol).filter(Boolean);
  if (!symbols.length) { showStatus('No symbols to copy', 'info'); return; }
  const text = symbols.join(',');
  const legacyCopy = () => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  };
  let done = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      done = true;
    }
  } catch (e) {
    // e.g. "Document is not focused" after clicking in a popup/devtools -- fall back below instead of failing.
    console.warn('Clipboard API refused, using fallback:', e);
  }
  if (!done) {
    try { done = legacyCopy(); } catch (e) { console.error('Copy symbols failed:', e); }
  }
  if (done) showStatus(`Copied ${symbols.length} symbols`, 'success');
  else showStatus('Copy symbols failed: the browser blocked clipboard access', 'error');
}

// 2026-12-16, user: copy the symbols of the groups in screen order, closed groups too (the grid skips those). Account picked: that
// account's buys and sells, nothing to do and holds. None picked: every group on screen in order, New adds last. Comma-separated.
async function copyGroupsInOrder() {
  const picked = _pickedAccountShort();
  const groups = (state.lastSections || []).filter(sec => !picked || sec.key !== 'new')
    .flatMap(sec => sec.groups.filter(g => !picked || g.title === picked));
  const symbols = [];
  for (const g of groups) {
    for (const s of g.items.map(i => i.row && i.row.tos_symbol).concat((g.unrated || []).map(u => u.symbol))) {
      if (s && !symbols.includes(s)) symbols.push(s);
    }
  }
  if (!symbols.length) { showStatus('No symbols to copy', 'info'); return; }
  const text = symbols.join(',');
  let done = false;
  try { if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); done = true; } } catch (e) { /* fall back below */ }
  if (!done) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); done = document.execCommand('copy'); document.body.removeChild(ta);
    } catch (e) { done = false; }
  }
  if (done) showStatus(`Copied ${symbols.length} symbols (${picked ? picked + ': ' : ''}${groups.length} group${groups.length === 1 ? '' : 's'}, in order)`, 'success');
  else showStatus('Copy failed: the browser blocked clipboard access', 'error');
}

// Email button: sends the evening daily brief now (etl/daily_brief.py) via
// POST /api/actionable/email-trade-mode, skipping the scheduled job's guards.
async function emailTradeMode() {
  const btn = $('emailTradeModeBtn');
  if (btn) btn.disabled = true;
  showStatus('Sending daily brief email…', 'info');
  try {
    const result = await fetchJson('/api/actionable/email-trade-mode', { method: 'POST' });
    showStatus(
      `Sent: sell ${result.sells}, add ${result.adds}, new ${result.new}`,
      'success'
    );
  } catch (e) {
    console.error('Email daily brief failed:', e);
    showStatus('Email failed: ' + e.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// Map a numeric weight back to an {outlook, modifier} label pair.
// Standard convention: BULLISH=3, BEARISH=-3, NEUTRAL=0; "Bench" modifier
// divides the magnitude by 3 → fractional. We infer from magnitude.
function _weightToOutlook(w) {
  if (w === null || w === undefined || w === '' || Number.isNaN(Number(w))) {
    return { label: 'none', cls: 'ol-none', modifier: '' };
  }
  const n = Number(w);
  if (n > 2)       return { label: 'BULLISH', cls: 'ol-bullish', modifier: '' };
  if (n >= 0.5)    return { label: 'BULLISH', cls: 'ol-bullish', modifier: 'Bench' };
  if (n > -0.5 && n < 0.5) return { label: 'NEUTRAL', cls: 'ol-neutral', modifier: '' };
  if (n >= -2)     return { label: 'BEARISH', cls: 'ol-bearish', modifier: 'Bench' };
  return { label: 'BEARISH', cls: 'ol-bearish', modifier: '' };
}



// Reason text for the winning/consolidated action only. Returns '' when the
// winner is a rule group (no per-source entry) so the grid never shows a
// misleading reason borrowed from a non-winning source.
function _winningReason(row) {
  let sa = row.source_actions;
  if (typeof sa === 'string') {
    try { sa = JSON.parse(sa); } catch (_) { sa = []; }
  }
  if (!Array.isArray(sa) || !sa.length) return '';
  const want = (row.winning_source || '').toString();
  const hit = sa.find(s => (s.source || s.source_code || '') === want);
  return hit ? (hit.reason || hit.action_reason || '') : '';
}

// ---- drilldown TV chart ----
const _DD_TV_MAP = {
  '$SPX':'SP:SPX','SPX':'SP:SPX','$COMP':'NASDAQ:NDX','COMP':'NASDAQ:NDX','COMPQ':'NASDAQ:NDX',
  '$DJI':'DJ:DJI','DJI':'DJ:DJI','INDU':'DJ:DJI','RUT':'TVC:RUT',
  'VIX':'TVC:VIX','VXN':'TVC:VXN','VXD':'TVC:VXD','RVX':'TVC:RVX',
  'OVX':'TVC:OVX','GVZ':'TVC:GVZ','MOVE':'TVC:MOVE',
  'DXY':'TVC:DXY','$DXY':'TVC:DXY',
  '/CL':'TVC:USOIL','/GC':'TVC:GOLD','/ES':'SP:SPX','/NQ':'NASDAQ:NDX','/RTY':'TVC:RUT',
};
let _ddTvSeq = 0;
function _loadDrilldownChart(sym) {
  const dailyEl = $('modalTvChart');
  const intradayEl = $('modalTvChartIntraday');
  if (!dailyEl || !intradayEl) return;
  dailyEl.innerHTML = '';
  intradayEl.innerHTML = '';
  if (!sym || sym.startsWith('$_CASH')) {
    const noChart = '<div style="height:100%;display:flex;align-items:center;justify-content:center;color:#94a3b8;font-size:12px;">No chart</div>';
    dailyEl.innerHTML = noChart;
    intradayEl.innerHTML = noChart;
    return;
  }
  let tvSym = _DD_TV_MAP[sym] || (sym.startsWith('$') ? sym.slice(1) : sym.startsWith('/') ? sym.slice(1)+'1!' : sym);
  const dailyId = 'dd_tv_' + (++_ddTvSeq);
  const intradayId = 'dd_tv_' + (++_ddTvSeq);
  const dailyWrap = document.createElement('div');
  dailyWrap.id = dailyId;
  dailyWrap.style.cssText = 'width:100%;height:100%;';
  dailyEl.appendChild(dailyWrap);
  const intradayWrap = document.createElement('div');
  intradayWrap.id = intradayId;
  intradayWrap.style.cssText = 'width:100%;height:100%;';
  intradayEl.appendChild(intradayWrap);
  const _render = () => {
    new TradingView.widget({
      autosize:true, symbol:tvSym, interval:'D',
      timezone:'America/New_York', theme:'light', style:'1', locale:'en',
      enable_publishing:false, allow_symbol_change:true, save_image:false,
      studies:['BB@tv-basicstudies','RSI@tv-basicstudies'],
      container_id:dailyId,
    });
    new TradingView.widget({
      autosize:true, symbol:tvSym, interval:'5', range:'1D',
      timezone:'America/New_York', theme:'light', style:'1', locale:'en',
      enable_publishing:false, allow_symbol_change:true, save_image:false,
      container_id:intradayId,
    });
  };
  if (window.TradingView) {
    _render();
  } else {
    const s = document.createElement('script');
    s.src = 'https://s3.tradingview.com/tv.js';
    s.onload = _render;
    document.head.appendChild(s);
  }
}

// ---- drilldown ----
// Drilldown "Winning source" line: the source's measured buy-family 20d edge and rank
// (drv_actionable.winning_source_edge / winning_source_rank). Blank when neither is set.
// Restored 2026-10-03: the call in openDrilldown was committed (TASK_140) without this
// function, so opening a row's drilldown threw a ReferenceError.
function _winningSourceEdgeHtml(row) {
  const edge = row.winning_source_edge != null ? Number(row.winning_source_edge) : null;
  const rank = row.winning_source_rank != null ? Number(row.winning_source_rank) : null;
  const parts = [];
  if (edge != null && !isNaN(edge)) parts.push('20d edge ' + (edge >= 0 ? '+' : '') + edge.toFixed(2) + '%');
  if (rank != null && !isNaN(rank)) parts.push('rank ' + rank);
  if (!parts.length) return '';
  const color = edge == null ? '#64748b' : edge >= 0 ? '#15803d' : '#b91c1c';
  return ' <span style="font-size:10px;color:' + color + ';">(' + parts.join(', ') + ')</span>';
}

async function openDrilldown(row) {
  hideSourcePop();
  state.current = row;
  $('modalTitle').textContent = row.tos_symbol;
  $('modalPrice').textContent = row.last_price != null ? '$' + Number(row.last_price).toFixed(2) : '';
  $('modalSector').textContent = row.sector || '';
  const _ac = row.real_asset_class || '';
  $('modalAssetClass').textContent = _ac;
  $('modalAssetClass').style.display = _ac ? '' : 'none';
  const _posDollar = row.current_position_dollar != null ? 'Pos: ' + fmtUsd(row.current_position_dollar) : '';
  $('modalPositionDollar').textContent = _posDollar;
  $('modalPositionDollar').style.display = _posDollar ? '' : 'none';
  const _cname = row.company_name || '';
  $('modalCompanyName').textContent = _cname;
  $('modalCompanyName').style.display = _cname ? '' : 'none';

  const chgEl = $('modalPriceChange');
  if (row.net_chng != null && row.pct_change != null) {
    const nc = Number(row.net_chng), pc = Number(row.pct_change);
    const chgCls = nc >= 0 ? 'act-buy-strong' : 'act-sell-strong';
    const fmtAmt = v => { const a = Math.abs(v); return (v < 0 ? '-' : '+') + '$' + (a >= 1000 ? Math.round(a).toLocaleString() : a.toFixed(2)); };
    chgEl.innerHTML = `<span class="${chgCls}" style="font-weight:700;font-size:15px;">${fmtAmt(nc)} (${pc.toFixed(2)}%)</span>`;
  } else {
    chgEl.innerHTML = '';
  }

  // 2026-09-03: over-max is informational only (see _finalCallHtml's OVER
  // MAX pill) — no longer a "was X" badge override, so the modal's own
  // Action row gets the same pill instead.
  const modalOverMaxPill = _isOverMaxOverlay(row)
    ? ` <span class="overmax-pill" title="${escapeHtml(_overMaxTitle(row))}">${escapeHtml(_overMaxLabel(row))}</span>`
    : '';
  const modalSizingPill = _sizingStagePill(row);
  const kv = $('modalKv');
  kv.innerHTML = `
    <dt>Action</dt><dd><span class="act-badge ${(actionDisplay(_badgeAction(row)).colorCls || 'act-neutral') + '-tint'}">${actionLabel(row)}</span>${modalOverMaxPill}${modalSizingPill}</dd>
    <dt>Winning source</dt><dd>${row.winning_source || '—'}${_winningSourceEdgeHtml(row)}</dd>
    <dt>By account</dt><dd>${_acctTradeLines(row, finalCall(row).side, _pickedAccountShort()).map(a => `<div title="${escapeHtml([a.why, a.plan].filter(Boolean).map(t => '• ' + t).join('\n'))}"><b>${escapeHtml(a.name)}</b> holds ${_amtK(a.held)}${a.act ? ' &middot; ' + _actSpan(escapeHtml(a.act), _rowActColor(row)) : ''} <span style="color:#6b7280;font-size:11px;">(min ${_fmtK(a.min)} / max ${_fmtK(a.max)} / unit ${_fmtK(a.unit)})</span></div>`).join('') || '—'}${row._amt_noroom ? '<div style="color:#dc2626;font-size:11px;font-weight:600;">' + escapeHtml(row._amt_acct_why) + ' in this account</div>' : row._amt_acct != null ? '<div style="color:#6b7280;font-size:11px;">limited to ' + _actSpan('Act $' + _amtK(row._amt_acct), _rowActColor(row)) + ' &middot; ' + escapeHtml(row._amt_acct_why) + '</div>' : ''}</dd>
    <dt>Suppressed</dt><dd>${row.suppressed_reason || '—'}</dd>
  `;

  // Per-source actions table
  const srcTbody = $('modalSources').querySelector('tbody');
  srcTbody.innerHTML = '';
  let sourceList = row.source_actions;
  if (typeof sourceList === 'string') {
    try { sourceList = JSON.parse(sourceList); } catch (_) { sourceList = []; }
  }
  if (Array.isArray(sourceList) && sourceList.length) {
    for (const s of sourceList) {
      const srcCode = s.source || s.source_code || '';
      const tr = document.createElement('tr');
      tr.dataset.cmpsrc = srcCode;
      tr.className = 'cmp-src-row';
      const sa = (s.action || '').toUpperCase();
      const _wfmt = (v) => (v == null || v === '') ? ''
                    : (_isPctSource(srcCode) ? fmtPct(v) : v);
      const todayOl = _weightToOutlook(s.weight ?? s.base_weight);
      const prevOl  = _weightToOutlook(s.prev_weight);
      const todayMod = todayOl.modifier ? ` <span class="ol-mod">${todayOl.modifier}</span>` : '';
      const prevMod  = prevOl.modifier  ? ` <span class="ol-mod">${prevOl.modifier}</span>`  : '';
      tr.innerHTML = `
        <td><span class="cmp-caret">&#9656;</span><strong>${escapeHtml(srcCode)}</strong></td>
        <td>${escapeHtml(s.base_weight_method || s.method || '')}</td>
        <td>${fmtMD(s.snapshot_date)}</td>
        <td class="num">${_wfmt(s.base_weight ?? s.weight)}</td>
        <td class="num">${_wfmt(s.prev_weight)}</td>
        <td class="num">${_wfmt(s.weight_delta)}</td>
        <td>${fmtMD(s.prev_date)}</td>
        <td>${escapeHtml(s.analyst_rank ?? '')}</td>
        <td><span class="${todayOl.cls}" style="font-weight:600;">${todayOl.label}</span>${todayMod}</td>
        <td><span class="${prevOl.cls}">${prevOl.label}</span>${prevMod}</td>
        <td>${s.held_today ? 'Y' : 'N'}</td>
        <td>${sa ? `<span class="act-badge ${(actionDisplay(sa).colorCls || 'act-neutral') + '-tint'}">${actionText(actionDisplay(sa)) || sa}</span>` : ''}</td>
        <td style="font-size:10px;">${escapeHtml(s.reason || s.action_reason || '')}</td>
      `;
      tr.addEventListener('click', () => toggleCmpRow(tr, srcCode));
      srcTbody.appendChild(tr);
    }
  } else {
    srcTbody.innerHTML = '<tr><td colspan="13" style="color:var(--text-2,#666); padding:8px;">No per-source actions recorded.</td></tr>';
  }

  // Rules fires — pills are clickable; clicking one opens the atomic-rule popover
  let fires = row.rules_engine_fires;
  if (typeof fires === 'string') {
    try { fires = JSON.parse(fires); } catch (_) { fires = []; }
  }
  const firesEl = $('modalFires');
  closeAtomicPopover();
  if (Array.isArray(fires) && fires.length) {
    firesEl.innerHTML = '';
    for (const f of fires) {
      const id    = String(f.rule_id || f.id || f);
      const score = (f.score != null) ? ` <span style="opacity:.65;font-size:10px;">${f.score}</span>` : '';
      const span = document.createElement('span');
      span.className = 'act-badge act-badge-sm pill-rule';
      span.innerHTML = `${escapeHtml(id)}${score}${ruleEdgeBadge(id)}`;
      span.dataset.compositeCode = id;
      span.addEventListener('click', (e) => {
        e.stopPropagation();
        openAtomicPopover(row.tos_symbol, row.as_of_date, id, span);
      });
      firesEl.appendChild(span);
      firesEl.appendChild(document.createTextNode(' '));
    }
  } else {
    firesEl.textContent = '—';
  }

  // Pre-fill snooze date
  $('userAction').value = 'DONE';
  $('userTarget').value = '';
  $('snoozeUntil').value = '';
  $('userNotes').value = '';
  $('actionStatus').textContent = '';

  await loadComparison(row.tos_symbol, row.as_of_date);
  await loadHistory(row.tos_symbol);
  await loadConviction(row.tos_symbol);
  loadRRAnalysis(row.tos_symbol, row.as_of_date);
  _loadDrilldownChart(row.tos_symbol);

  $('modalBackdrop').classList.add('open');
}

// ---- inline current-vs-previous record comparison ----
// loadComparison fetches the two source records each rule compared (current
// snapshot vs the prior one) and caches them by source code. Clicking a row in
// the Per-source actions table expands an inline panel showing every column of
// both records side by side. Source-agnostic: whatever columns the API returns
// are rendered, so a new source needs no client change.
const _cmpData = new Map();   // source code -> comparison row from the API

async function loadComparison(symbol, asOf) {
  _cmpData.clear();
  let rows = [];
  try {
    rows = await fetchJson('/api/actionable/comparison?symbol=' +
      encodeURIComponent(symbol) + '&date=' + encodeURIComponent(asOf || ''));
  } catch (_) { rows = []; }
  if (Array.isArray(rows)) {
    for (const r of rows) _cmpData.set(r.source || '', r);
  }
}

// Toggle the inline comparison panel under a per-source row. One open at a time.
function toggleCmpRow(tr, srcCode) {
  const next = tr.nextElementSibling;
  if (next && next.classList.contains('cmp-expand-row')) {
    next.remove();
    tr.classList.remove('expanded');
    return;
  }
  document.querySelectorAll('#modalSources tr.cmp-expand-row')
          .forEach(el => el.remove());
  document.querySelectorAll('#modalSources tr.cmp-src-row.expanded')
          .forEach(el => el.classList.remove('expanded'));
  const exp = document.createElement('tr');
  exp.className = 'cmp-expand-row';
  const td = document.createElement('td');
  td.colSpan = 13;
  td.innerHTML = _comparisonPanelHtml(srcCode);
  exp.appendChild(td);
  tr.after(exp);
  tr.classList.add('expanded');
  if (srcCode === 'CALL' || srcCode === 'II') _loadCallNote(td, srcCode);
}

// CALL and II sources: fetch the analyst write-up for this symbol. II (2026-12-14) is the weekly Investing
// Ideas newsletter -- the latest one on or before each record date. CALL: every paragraph from the CALL email (note_repo) - a symbol can have both a Top-5 blurb and
// a separate fuller write-up in the same email - and fill in the placeholder
// left by _comparisonPanelHtml. Joined on snapshot_date (not message_id -
// hist_call's message_id column is always NULL, since hist_call is populated
// via the file-loader round-trip which drops it). The comparison record's
// current and previous snapshot_date are usually two different CALL emails
// (e.g. this week's vs. last week's) - fetch and show notes for both, since
// showing only "current" hides the previous email's notes entirely.
async function _loadCallNote(container, srcCode) {
  const el = container.querySelector('#cmpCallNote');
  if (!el) return;
  const c = _cmpData.get(srcCode);
  const curD = (c && c.current && !c.current.dropped) ? c.current.snapshot_date : null;
  const prvD = (c && c.previous && !c.previous.dropped) ? c.previous.snapshot_date : null;
  const sym = state.current && state.current.tos_symbol;
  const dateGroups = [];
  if (curD) dateGroups.push({ label: 'Current', date: curD });
  if (prvD && prvD !== curD) dateGroups.push({ label: 'Previous', date: prvD });
  if (!dateGroups.length || !sym) { el.textContent = 'No analyst comment available.'; return; }

  const _label = st => st === 'the_call_top5' ? 'Top 5 idea' : st === 'investing_ideas' ? 'Investing Ideas' : 'Commentary';
  try {
    const groups = await Promise.all(dateGroups.map(async g => {
      const data = await fetchJson('/api/actionable/call-note?symbol=' + encodeURIComponent(sym) +
        '&date=' + encodeURIComponent(g.date) + '&source=' + encodeURIComponent(srcCode));
      const notes = (data && Array.isArray(data.notes)) ? data.notes.filter(n => n && n.note_text) : [];
      return { label: g.label, date: (notes[0] && notes[0].note_date) || g.date, notes };
    }));
    const nonEmpty = groups.filter((g, i) => g.notes.length && groups.findIndex(o => o.date === g.date) === i);
    if (!nonEmpty.length) { el.textContent = 'No analyst comment available.'; return; }
    el.innerHTML = nonEmpty.map(g => {
      const body = g.notes.map(note => {
        const link = note.gmail_link
          ? ` &middot; <a href="${escapeHtml(note.gmail_link)}" target="_blank" rel="noopener">open email</a>` : '';
        return '<div class="cmp-call-note-block">' +
          '<div class="cmp-call-note-head">' + _label(note.source_type) + link + '</div>' +
          '<div class="cmp-call-note-body">' + escapeHtml(note.note_text) + '</div>' +
        '</div>';
      }).join('');
      return '<div class="cmp-call-note-group">' +
        '<div class="cmp-call-note-group-head">' + g.label + ' &middot; ' + fmtMD(g.date) + '</div>' +
        body +
      '</div>';
    }).join('');
  } catch (_) {
    el.textContent = 'No analyst comment available.';
  }
}

// Build the Field / Current / Previous / Delta table for one source.
function _comparisonPanelHtml(srcCode) {
  const c = _cmpData.get(srcCode);
  if (!c) {
    return '<div class="cmp-panel"><div class="cmp-empty">No comparison record available for ' +
           escapeHtml(srcCode) + '.</div></div>';
  }
  const cur = c.current || {}, prv = c.previous || {};
  const cf = cur.fields || {}, pf = prv.fields || {};
  // Only the classifier's decision-driving field(s) get highlighted.
  const drivers = new Set(c.driver_fields || []);
  const keys = [];
  for (const k of Object.keys(cf)) keys.push(k);
  for (const k of Object.keys(pf)) if (!keys.includes(k)) keys.push(k);

  const fmtV = (k, v) => (v === null || v === undefined || v === '')
    ? '' : (k === 'pct_delta' ? fmtPct(v) : escapeHtml(String(v)));
  let body =
    '<tr><td class="cmp-field">snapshot_date</td>' +
    '<td class="cmp-val">' + (cur.dropped ? '' : fmtMD(cur.snapshot_date)) + '</td>' +
    '<td class="cmp-val">' + (prv.dropped ? '' : fmtMD(prv.snapshot_date)) + '</td>' +
    '<td class="cmp-val"><span class="cmp-delta-none">&mdash;</span></td></tr>';
  if (!keys.length) {
    body += '<tr><td colspan="4" class="cmp-empty">No record columns returned.</td></tr>';
  }
  for (const k of keys) {
    const cv = cf[k], pv = pf[k];
    const isPct = (k === 'pct_delta');
    const changed = String(cv ?? '') !== String(pv ?? '');
    let delta = '<span class="cmp-delta-none">&mdash;</span>';
    if (changed) {
      const cn = Number(cv), pn = Number(pv);
      if (cv != null && pv != null && cv !== '' && pv !== '' &&
          isFinite(cn) && isFinite(pn)) {
        const d = cn - pn;
        const cls = d > 0 ? 'cmp-delta-up' : 'cmp-delta-down';
        const arrow = d > 0 ? '&#9650;' : '&#9660;';
        const mag = isPct ? fmtPct(Math.abs(d)) : formatNum(Math.abs(d));
        delta = '<span class="' + cls + '">' + arrow + ' ' + mag + '</span>';
      } else {
        delta = '<span class="cmp-delta-changed">changed</span>';
      }
    }
    body += '<tr class="' + (drivers.has(k) ? 'cmp-changed' : '') + '">' +
            '<td class="cmp-field">' + escapeHtml(k) + '</td>' +
            '<td class="cmp-val">' + fmtV(k, cv) + '</td>' +
            '<td class="cmp-val">' + fmtV(k, pv) + '</td>' +
            '<td class="cmp-val">' + delta + '</td></tr>';
  }
  const sideLabel = (rec, kind) => (rec && rec.dropped)
    ? ('not in ' + kind + ' bundle')
    : ((fmtMD(rec && rec.snapshot_date) || '?') +
       ((rec && rec.weight != null) ? (' &middot; wt ' + formatNum(rec.weight)) : ''));
  const _actCode = (c.action || '').toUpperCase();
  const act = _actCode ? '<span class="act-badge ' +
              escapeHtml((actionDisplay(_actCode).colorCls || 'act-neutral') + '-tint') + '">' +
              escapeHtml(actionText(actionDisplay(_actCode)) || _actCode) + '</span> ' : '';
  const callNoteBlock = (srcCode === 'CALL' || srcCode === 'II')
    ? '<div class="cmp-call-note" id="cmpCallNote">Loading analyst comment&hellip;</div>' : '';
  return '<div class="cmp-panel">' +
    '<div class="cmp-panel-head">' +
      '<span class="cmp-src">' + act + escapeHtml(srcCode) + ' &middot; record comparison</span>' +
      '<span class="cmp-meta">current ' + sideLabel(cur, 'current') +
      '  vs  previous ' + sideLabel(prv, 'previous') + '</span>' +
    '</div>' +
    '<table class="cmp-table">' +
      '<thead><tr><th>Field</th><th>Current</th><th>Previous</th><th>&Delta;</th></tr></thead>' +
      '<tbody>' + body + '</tbody>' +
    '</table>' +
    '<div class="cmp-empty">Highlighted = the field(s) that drive ' + escapeHtml(srcCode) + '&#39;s action. Other rows may differ but are informational.</div>' +
    callNoteBlock +
  '</div>';
}

// ---- atomic-rule popover (composite drill-down) ----
const traceCache = new Map();   // key = symbol + '@' + date  ->  trace payload

async function fetchTrace(symbol, asOf) {
  const key = symbol + '@' + asOf;
  if (traceCache.has(key)) return traceCache.get(key);
  const url = '/api/trace/' + encodeURIComponent(symbol) + '?date=' + encodeURIComponent(asOf);
  const payload = await fetchJson(url);
  traceCache.set(key, payload);
  return payload;
}

function closeAtomicPopover() {
  const pop = $('atomicPopover');
  if (pop) pop.classList.remove('open');
  // Clear any "active" pill highlight
  document.querySelectorAll('#modalFires .pill-rule.active')
          .forEach(el => el.classList.remove('active'));
}

async function openAtomicPopover(symbol, asOf, compositeCode, pillEl) {
  const pop = $('atomicPopover');
  const codeEl = $('popComposite');
  const loadingEl = $('popLoading');
  const contentEl = $('popContent');

  // Toggle off if the same pill is clicked again
  if (pillEl && pillEl.classList.contains('active')) {
    closeAtomicPopover();
    return;
  }
  closeAtomicPopover();
  if (pillEl) pillEl.classList.add('active');

  codeEl.textContent = compositeCode;
  contentEl.innerHTML = '';
  loadingEl.style.display = 'block';
  pop.classList.add('open');

  let trace;
  try {
    trace = await fetchTrace(symbol, asOf);
  } catch (e) {
    loadingEl.style.display = 'none';
    contentEl.innerHTML = `<div style="color:#8c1d1d;">Failed to load trace: ${escapeHtml(e.message)}</div>`;
    return;
  }
  loadingEl.style.display = 'none';

  // Filter atomic rules whose rolls_into contains this composite_code
  const atomics = (trace.atomics || []).filter(a =>
    Array.isArray(a.rolls_into) && a.rolls_into.includes(compositeCode)
  );

  if (!atomics.length) {
    contentEl.innerHTML = `<div style="color:var(--text-2,#666); padding:4px;">No atomic rules map to this composite, or the composite has only data/composite members.</div>`;
    return;
  }

  // Sort: fired first (by absolute weight desc), then unfired
  atomics.sort((x, y) => {
    if ((x.fired ? 1 : 0) !== (y.fired ? 1 : 0)) return (y.fired ? 1 : 0) - (x.fired ? 1 : 0);
    return Math.abs(y.weight || 0) - Math.abs(x.weight || 0);
  });

  const rows = atomics.map(a => {
    const fired = !!a.fired;
    const wt = Number(a.weight) || 0;
    const wtClass = wt > 0 ? 'wt-pos' : (wt < 0 ? 'wt-neg' : '');
    return `
      <tr class="${fired ? 'fired' : ''}">
        <td>${a.id ?? ''}</td>
        <td><strong>${escapeHtml(a.rule_name || '')}</strong></td>
        <td style="font-family:ui-monospace,Menlo,monospace; opacity:.75;">${escapeHtml(a.ma_column || '')}</td>
        <td class="num">${formatNum(a.value)}</td>
        <td class="num">${formatNum(a.brkeout_from)}</td>
        <td class="num">${formatNum(a.brkeout_to)}</td>
        <td class="num ${wtClass}">${formatNum(a.weight)}</td>
        <td>${fired ? '✓' : ''}</td>
      </tr>`;
  }).join('');

  contentEl.innerHTML = `
    <table class="atomic-table">
      <thead>
        <tr>
          <th style="width:30px;">#</th>
          <th>Rule</th>
          <th>MA column</th>
          <th class="num">Value</th>
          <th class="num">Brk From</th>
          <th class="num">Brk To</th>
          <th class="num">Weight</th>
          <th style="width:30px;">Fired</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
    <div style="font-size:10px; color:var(--text-2,#666); padding-top:4px;">
      ${atomics.filter(a => a.fired).length} of ${atomics.length} atomic rules fired for this composite.
    </div>`;
}

function formatNum(v) {
  if (v === null || v === undefined || v === '') return '';
  const n = Number(v);
  if (!isFinite(n)) return '';
  if (Number.isInteger(n)) return String(n);
  return n.toFixed(3).replace(/\.?0+$/, '');
}

async function loadRRAnalysis(symbol, date) {
  const sec = $('rrSection');
  const el  = $('rrChart');
  sec.style.display = 'none';
  el.innerHTML = '<span style="color:#94a3b8;font-size:12px;">Loading…</span>';
  try {
    const data = await fetchJson(`/api/actionable/rr-analysis?symbol=${encodeURIComponent(symbol)}&date=${encodeURIComponent(date)}`);
    if (data && (data.levels.lrr != null || data.levels.trr != null ||
                 data.levels.trend != null || data.levels.trade != null)) {
      sec.style.display = '';
      if (window.td_common && window.td_common.renderRRAnalysis) {
        window.td_common.renderRRAnalysis(data, el, symbol, date);
      }
    }
  } catch(_) {}
}


async function loadHistory(symbol) {
  const tb = $('modalHistory').querySelector('tbody');
  tb.innerHTML = '';
  $('modalHistoryEmpty').style.display = 'none';
  try {
    const rows = await fetchJson('/api/actionable/history?symbol=' + encodeURIComponent(symbol) + '&limit=50');
    if (!rows.length) {
      $('modalHistoryEmpty').style.display = 'block';
      return;
    }
    for (const h of rows) {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${(h.acted_at || '').toString().slice(0, 19).replace('T', ' ')}</td>
        <td>${h.user_id || ''}</td>
        <td>${h.user_action || ''}</td>
        <td>${h.user_action_target || ''}</td>
        <td>${(h.winning_source || '')} / ${h.winning_priority ?? ''}</td>
        <td style="font-size:10px;">${escapeHtml(h.user_notes || '')}</td>
      `;
      tb.appendChild(tr);
    }
  } catch (e) {
    $('modalHistoryEmpty').textContent = 'Failed to load history: ' + e.message;
    $('modalHistoryEmpty').style.display = 'block';
  }
}

async function saveUserAction() {
  if (!state.current) return;
  const payload = {
    as_of_date: state.current.as_of_date,
    user_action: $('userAction').value,
    user_action_target: $('userTarget').value || null,
    snooze_until: $('snoozeUntil').value || null,
    user_notes: $('userNotes').value || null,
  };
  try {
    const r = await fetchJson('/api/actionable/' + encodeURIComponent(state.current.tos_symbol) + '/action', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    $('actionStatus').textContent = 'Saved (log id ' + (r.log_id || '?') + ')';
    await loadHistory(state.current.tos_symbol);
    // Reload grid so the chip updates
    loadActionable();
  } catch (e) {
    $('actionStatus').textContent = 'Save failed: ' + e.message;
  }
}

async function dismissUserAction() {
  // Quick "dismiss this from the actionable list" — log a SKIPPED with no snooze.
  // Notes are preserved if the user typed any; target is forced null because
  // SKIPPED is a no-op-with-rationale, not an override.
  if (!state.current) return;
  const payload = {
    as_of_date: state.current.as_of_date,
    user_action: 'SKIPPED',
    user_action_target: null,
    snooze_until: null,
    user_notes: $('userNotes').value || 'dismissed',
  };
  try {
    const r = await fetchJson('/api/actionable/' + encodeURIComponent(state.current.tos_symbol) + '/action', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    $('actionStatus').textContent = 'Dismissed (log id ' + (r.log_id || '?') + ')';
    await loadHistory(state.current.tos_symbol);
    loadActionable();
  } catch (e) {
    $('actionStatus').textContent = 'Dismiss failed: ' + e.message;
  }
}

// ---- Long-term conviction hold (2026-08-14) -----------------------------------
// Manual tracker for analyst-call (HE Call) picks to accumulate long-term, so
// short-term SELL/REDUCE signals don't get acted on by mistake. Annotation
// only server-side (drv_actionable.conviction_hold/conviction_note) — this
// panel is the add/close UI, keyed to whichever symbol the drilldown modal
// is currently open on. At most one ACTIVE hold per symbol (DB-enforced).
let _convictionActiveId = null;

// 2026-08-15: icon per direction — 🔭 Hold (don't sell), 🚫 Avoid (don't buy).
// Shared by the grid badge, the drilldown modal, and the quick-add popover.
function _convictionDirIcon(direction) {
  return direction === 'AVOID' ? '🚫' : direction === 'PIPELINE' ? '🔜' : '🔭';
}
function _convictionDirLabel(direction) {
  return direction === 'AVOID' ? 'Avoid — don\'t buy' : direction === 'PIPELINE' ? 'Pipeline — plan to buy' : 'Hold — don\'t sell';
}

async function loadConviction(symbol) {
  _convictionActiveId = null;
  $('convictionStatus').textContent = '';
  let rows = [];
  try {
    rows = await fetchJson('/api/actionable/conviction-holds?symbol=' + encodeURIComponent(symbol));
  } catch (_) { rows = []; }
  const active = Array.isArray(rows) ? rows.find(r => r.status === 'ACTIVE') : null;
  if (active) {
    _convictionActiveId = active.id;
    const added = (active.added_at || '').toString().slice(0, 10);
    const tgt = active.target_date ? ' · target ' + active.target_date : '';
    $('convictionActiveText').textContent =
      `${_convictionDirIcon(active.direction)} ${_convictionDirLabel(active.direction)} — added ${added}${tgt} — ${active.thesis_note}`;
    $('convictionActive').style.display = '';
    $('convictionAdd').style.display = 'none';
  } else {
    $('convictionActive').style.display = 'none';
    $('convictionAdd').style.display = '';
    $('convictionDirection').value = 'HOLD';
    $('convictionThesis').value = '';
    $('convictionTargetDate').value = '';
  }
}

async function addConvictionHold() {
  if (!state.current) return;
  const thesis_note = $('convictionThesis').value.trim();
  if (!thesis_note) {
    $('convictionStatus').textContent = 'Thesis note is required.';
    return;
  }
  try {
    await fetchJson('/api/actionable/conviction-holds', {
      method: 'POST',
      body: JSON.stringify({
        tos_symbol: state.current.tos_symbol,
        thesis_note,
        target_date: $('convictionTargetDate').value || null,
        direction: $('convictionDirection').value || 'HOLD',
      }),
    });
    $('convictionStatus').textContent = 'Added.';
    await loadConviction(state.current.tos_symbol);
    loadActionable();  // refresh grid so the LT badge appears
  } catch (e) {
    $('convictionStatus').textContent = 'Add failed: ' + e.message;
  }
}

async function closeConvictionHold() {
  if (!_convictionActiveId) return;
  try {
    await fetchJson('/api/actionable/conviction-holds/' + encodeURIComponent(_convictionActiveId), {
      method: 'PATCH',
      body: JSON.stringify({
        status: $('convictionCloseStatus').value,
        closed_note: $('convictionCloseNote').value || null,
      }),
    });
    $('convictionStatus').textContent = 'Closed.';
    $('convictionCloseNote').value = '';
    await loadConviction(state.current.tos_symbol);
    loadActionable();
  } catch (e) {
    $('convictionStatus').textContent = 'Close failed: ' + e.message;
  }
}

// Hard delete — for cleaning up a mistaken entry, not the normal
// end-of-thesis workflow (that's closeConvictionHold above, which keeps the
// row as history). Not reversible, so confirm first.
async function deleteConvictionHold() {
  if (!_convictionActiveId) return;
  if (!confirm('Delete this conviction hold? This cannot be undone (use Close instead to keep it as history).')) return;
  try {
    await fetchJson('/api/actionable/conviction-holds/' + encodeURIComponent(_convictionActiveId), {
      method: 'DELETE',
    });
    $('convictionStatus').textContent = 'Deleted.';
    await loadConviction(state.current.tos_symbol);
    loadActionable();
  } catch (e) {
    $('convictionStatus').textContent = 'Delete failed: ' + e.message;
  }
}

// ---- Long-term conviction hold: inline quick-add popover -----------------------
// User: "instead of going to a popup, why can't you add a button in SYMBOL
// column below %button so I can add it from there in a editable small form."
// A click-toggled popover anchored to the +LT / 🔭 LT button in the grid's
// SYMBOL cell — no need to open the full drilldown modal just to log a
// thesis. Self-contained (doesn't touch state.current, so it works from any
// row regardless of whether the drilldown modal is open).
let _cpSym = null;
let _cpActiveId = null;

function closeConvictionPop() {
  _cpSym = null;
  const pop = $('convictionPop');
  if (pop) pop.style.display = 'none';
}

function _positionConvictionPop(pop, anchorEl) {
  const rect = anchorEl.getBoundingClientRect();
  let top = rect.bottom + 4;
  if (top + pop.offsetHeight > window.innerHeight - 8) {
    top = Math.max(8, rect.top - pop.offsetHeight - 4);
  }
  let left = rect.left;
  if (left + pop.offsetWidth > window.innerWidth - 8) {
    left = Math.max(8, window.innerWidth - pop.offsetWidth - 8);
  }
  pop.style.top = top + 'px';
  pop.style.left = left + 'px';
}

function _convictionPopHtml(sym, active) {
  if (active) {
    const added = (active.added_at || '').toString().slice(0, 10);
    const tgt = active.target_date ? ' &middot; target ' + escapeHtml(active.target_date) : '';
    const dirIcon = _convictionDirIcon(active.direction);
    const dirLabel = _convictionDirLabel(active.direction);
    return `
      <div class="cp-title">${dirIcon} ${escapeHtml(sym)} &mdash; ${escapeHtml(dirLabel)}</div>
      <div style="margin-bottom:7px;">Added ${escapeHtml(added)}${tgt}<br>${escapeHtml(active.thesis_note)}</div>
      <select id="cpCloseStatus" style="width:100%;font:inherit;padding:4px;border:1px solid #e2e8f0;border-radius:5px;margin-bottom:6px;">
        <option value="CLOSED_WIN">Close as: Won — thesis played out</option>
        <option value="CLOSED_LOSS">Close as: Lost — thesis broke</option>
        <option value="EXPIRED">Close as: Expired / no longer tracking</option>
      </select>
      <input type="text" id="cpCloseNote" placeholder="close note (optional)…">
      <div class="cp-actions">
        <button class="btn" id="cpDeleteBtn" title="Hard-delete this entry (not reversible) — use Close instead to keep it as history" style="color:#dc2626;border-color:#dc2626;">Delete</button>
        <button class="btn" id="cpCloseBtn">Close</button>
      </div>
      <div class="cp-status" id="cpStatus"></div>`;
  }
  return `
    <div class="cp-title">&#128301; ${escapeHtml(sym)} &mdash; Add Long-Term Note</div>
    <select id="cpDirection" style="width:100%;font:inherit;padding:4px;border:1px solid #e2e8f0;border-radius:5px;margin-bottom:6px;" title="Hold: don't sell on short-term noise, badges SELL/REDUCE. Avoid: don't chase a BUY signal, badges BUY/ADD/INCREASE.">
      <option value="HOLD">🔭 Hold — don't sell</option>
      <option value="AVOID">🚫 Avoid — don't buy</option>
      <option value="PIPELINE">🔜 Pipeline — plan to buy</option>
    </select>
    <textarea id="cpThesis" placeholder="e.g. HE Call: strong Q3 setup, accumulate on weakness…"></textarea>
    <label style="display:flex;align-items:center;gap:6px;color:#64748b;margin-bottom:6px;">Target date
      <input type="date" id="cpTargetDate">
    </label>
    <div class="cp-actions">
      <button class="btn" id="cpAddBtn">Add note</button>
    </div>
    <div class="cp-status" id="cpStatus"></div>`;
}

function _wireConvictionPop(sym) {
  const addBtn = document.getElementById('cpAddBtn');
  if (addBtn) addBtn.addEventListener('click', async () => {
    const statusEl = document.getElementById('cpStatus');
    const thesis = document.getElementById('cpThesis').value.trim();
    if (!thesis) { statusEl.textContent = 'Thesis note is required.'; return; }
    try {
      await fetchJson('/api/actionable/conviction-holds', {
        method: 'POST',
        body: JSON.stringify({
          tos_symbol: sym,
          thesis_note: thesis,
          target_date: document.getElementById('cpTargetDate').value || null,
          direction: document.getElementById('cpDirection').value || 'HOLD',
        }),
      });
      closeConvictionPop();
      loadActionable();  // refresh grid so the LT badge appears
    } catch (e) {
      statusEl.textContent = 'Add failed: ' + e.message;
    }
  });
  const closeBtn = document.getElementById('cpCloseBtn');
  if (closeBtn) closeBtn.addEventListener('click', async () => {
    const statusEl = document.getElementById('cpStatus');
    if (!_cpActiveId) return;
    try {
      await fetchJson('/api/actionable/conviction-holds/' + encodeURIComponent(_cpActiveId), {
        method: 'PATCH',
        body: JSON.stringify({
          status: document.getElementById('cpCloseStatus').value,
          closed_note: document.getElementById('cpCloseNote').value || null,
        }),
      });
      closeConvictionPop();
      loadActionable();
    } catch (e) {
      statusEl.textContent = 'Close failed: ' + e.message;
    }
  });
  const deleteBtn = document.getElementById('cpDeleteBtn');
  if (deleteBtn) deleteBtn.addEventListener('click', async () => {
    const statusEl = document.getElementById('cpStatus');
    if (!_cpActiveId) return;
    if (!confirm('Delete this conviction hold? This cannot be undone (use Close instead to keep it as history).')) return;
    try {
      await fetchJson('/api/actionable/conviction-holds/' + encodeURIComponent(_cpActiveId), {
        method: 'DELETE',
      });
      closeConvictionPop();
      loadActionable();
    } catch (e) {
      statusEl.textContent = 'Delete failed: ' + e.message;
    }
  });
}

async function openConvictionPop(sym, anchorEl) {
  const pop = $('convictionPop');
  if (!pop) return;
  if (_cpSym === sym && pop.style.display === 'block') {
    closeConvictionPop();  // clicking the same button again toggles it off
    return;
  }
  _cpSym = sym;
  pop.innerHTML = `<div class="cp-title">&#128301; ${escapeHtml(sym)} &mdash; Long-Term Note</div><div class="cp-status">Loading&hellip;</div>`;
  pop.style.display = 'block';
  _positionConvictionPop(pop, anchorEl);

  let rows = [];
  try {
    rows = await fetchJson('/api/actionable/conviction-holds?symbol=' + encodeURIComponent(sym));
  } catch (_) { rows = []; }
  if (_cpSym !== sym) return;  // closed or reopened on a different symbol while this was loading
  const active = Array.isArray(rows) ? rows.find(r => r.status === 'ACTIVE') : null;
  _cpActiveId = active ? active.id : null;
  pop.innerHTML = _convictionPopHtml(sym, active);
  _positionConvictionPop(pop, anchorEl);
  _wireConvictionPop(sym);
}

// ---- Long-term note for many stocks at once (2026-12-09) ---------------------
// One shared note / direction / date for a pasted list of symbols. Stocks that already
// have an active note, or are not on the grid, are skipped and listed -- never overwritten.
function initLtBulk() {
  const btn = $('ltBulkBtn'), pop = $('ltBulkPop');
  if (!btn || !pop) return;
  const close = () => { pop.style.display = 'none'; };
  const names = a => a.length ? a.join(', ') : 'none';
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (pop.style.display === 'block') { return; }
    pop.innerHTML = `<div class="cp-title">&#128301; Add a long-term note to many stocks</div>
      <textarea id="ltbSyms" placeholder="Stocks: DHI, RCL, HD ... (commas, spaces or one per line)"></textarea>
      <div style="display:flex;gap:6px;margin:6px 0;">
        <select id="ltbDir" title="Hold: don't sell on short-term noise. Avoid: don't chase a buy signal."><option value="HOLD">&#128301; Hold</option><option value="AVOID">&#128683; Avoid</option><option value="PIPELINE">&#128284; Pipeline (plan to buy)</option></select>
        <input type="date" id="ltbDate" title="Target date (optional)">
      </div>
      <input type="text" id="ltbNote" placeholder="One note for all, e.g. 2027 favorite: rates falling" style="width:100%;box-sizing:border-box;">
      <div class="cp-actions" style="margin-top:6px;"><button class="btn" id="ltbAdd">Add all</button></div>
      <div class="cp-status" id="ltbStatus"></div>`;
    pop.style.display = 'block';
    const r = btn.getBoundingClientRect();
    pop.style.top = (r.bottom + 4) + 'px';
    pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - pop.offsetWidth - 8)) + 'px';
    $('ltbAdd').addEventListener('click', async () => {
      const st = $('ltbStatus'), syms = $('ltbSyms').value.trim(), note = $('ltbNote').value.trim();
      if (!syms || !note) { st.textContent = 'List the stocks and write a note.'; return; }
      st.textContent = 'Adding\u2026';
      try {
        const res = await fetchJson('/api/actionable/conviction-holds/bulk', {
          method: 'POST',
          body: JSON.stringify({ symbols: syms, thesis_note: note, direction: $('ltbDir').value, target_date: $('ltbDate').value || null }),
        });
        st.innerHTML = 'Added ' + res.added.length + ': ' + escapeHtml(names(res.added)) +
          '<br>Already had a note: ' + escapeHtml(names(res.already_has_note)) +
          '<br>Not on the grid: ' + escapeHtml(names(res.not_found));
        if (res.added.length) loadActionable();
      } catch (err) {
        st.textContent = 'Add failed: ' + err.message;
      }
    });
  });
  document.addEventListener('click', (e) => {
    if (pop.style.display === 'block' && !pop.contains(e.target) && e.target !== btn) close();
  });
}

function initConvictionQuickBtn() {
  const body = $('actBody');
  if (!body) return;
  body.addEventListener('click', (e) => {
    const btn = e.target.closest('.lt-quick-btn');
    if (!btn) return;
    openConvictionPop(btn.dataset.sym, btn);
  });
  // Outside click closes the popover (mirrors modalBackdrop's dismiss pattern).
  document.addEventListener('click', (e) => {
    if (!_cpSym) return;
    const pop = $('convictionPop');
    if (pop && (pop.contains(e.target) || e.target.closest('.lt-quick-btn'))) return;
    closeConvictionPop();
  });
}

// ---- Watch popover (2026-09-02) -- same shape as the conviction popover
// just above, adapted for watch's richer trigger config. See ref_watch's
// own comment in db/baseline.sql for the full feature design. -----------
let _wpSym = null;
let _wpActiveId = null;

function closeWatchPop() {
  _wpSym = null;
  const pop = $('watchPop');
  if (pop) pop.style.display = 'none';
}

function _positionWatchPop(pop, anchorEl) {
  // 2026-12-25, user: placed as if 'More ways to trigger' were open, so opening it does not move the popup
  const more = pop.querySelector('#wpMore'), wasOpen = !!(more && more.open);
  if (more) more.open = true;
  const rect = anchorEl.getBoundingClientRect();
  let top = rect.bottom + 4;
  if (top + pop.offsetHeight > window.innerHeight - 8) {
    top = Math.max(8, rect.top - pop.offsetHeight - 4);
  }
  let left = rect.left;
  if (left + pop.offsetWidth > window.innerWidth - 8) {
    left = Math.max(8, window.innerWidth - pop.offsetWidth - 8);
  }
  pop.style.top = top + 'px';
  pop.style.left = left + 'px';
  if (more) more.open = wasOpen;
}

// active: the ACTIVE ref_watch row (or null). row: the grid's own row data
// for this symbol (state.allRows), used only to show current LRR/TRR/
// Trade/Trend values next to each checkbox so you know what you're
// setting before you set it.
function _wpToday(row) {
  const sd = row && row.session_day ? new Date(row.session_day + 'T12:00:00') : new Date();
  return sd.getFullYear() + '-' + String(sd.getMonth() + 1).padStart(2, '0') + '-' + String(sd.getDate()).padStart(2, '0');
}
function _watchPopHtml(sym, active, row) {
  const fmt = v => v == null ? '—' : '$' + Number(v).toFixed(2);
  if (active) {
    const added = (active.added_at || '').toString().slice(0, 16).replace('T', ' ');
    if (active.triggered_at) {
      return `
        <div class="wp-title">🔔 ${escapeHtml(sym)} — Triggered</div>
        <div style="margin-bottom:7px;">${escapeHtml(active.triggered_reason || '')}${active.note ? '<br>' + escapeHtml(active.note) : ''}</div>
        <div class="wp-actions">
          <button class="btn" id="wpDeleteBtn" title="Hard-delete (not reversible)" style="color:#dc2626;border-color:#dc2626;">Stop</button>
          ${active.reviewed_at ? '' : '<button class="btn" id="wpReviewBtn">Mark reviewed</button>'}
        </div>
        <div class="wp-status" id="wpStatus">${active.reviewed_at ? 'Reviewed — won\'t appear in the close-time digest.' : ''}</div>`;
    }
    return `
      <div class="wp-title">🔔 ${escapeHtml(sym)} — Watching</div>
      <div style="margin-bottom:7px;color:#64748b;">Since ${escapeHtml(added)}${active.note ? '<br>' + escapeHtml(active.note) : ''}<br>${escapeHtml(_watchConfigSummary({
        watch_trigger_pct: active.trigger_pct, watch_trigger_pct_dir: active.trigger_pct_dir, watch_trigger_lrr: active.trigger_lrr, watch_trigger_trr: active.trigger_trr,
        watch_trigger_trade: active.trigger_trade, watch_trigger_trend: active.trigger_trend, watch_trigger_price: active.trigger_price, watch_trigger_call: active.trigger_call, watch_action: active.action, watch_action_amount: active.action_amount, watch_start_mode: active.start_mode, watch_started_at: active.started_at, watch_expires_on: active.expires_on, watch_down_day: active.down_day,
      }))}</div>
      <div class="wp-actions">
        <button class="btn" id="wpDeleteBtn" title="Stop watching (not reversible)" style="color:#dc2626;border-color:#dc2626;">Stop watching</button>
      </div>
      <div class="wp-status" id="wpStatus"></div>`;
  }
  // 2026-12-18, user: "redesign, user friendly -- I should figure it out from what I see". Two plain steps (when / then), a live
  // sentence that says what will happen, and everything else under "More ways".
  const px = row && row.last_price != null ? Number(row.last_price) : null;
  // 2026-12-25, user: say which way each line can be crossed from the price now (same test as derive_watch._crossed)
  const way = v => (px == null || v == null ? '' : px >= Number(v) ? ': falls below' : ': rises above');
  const seg = (grp, val, label, on) => `<button type="button" class="wp-seg${on ? ' wp-on' : ''}" data-grp="${grp}" data-val="${val}">${label}</button>`;
  return `
    <div class="wp-title">🔔 ${escapeHtml(sym)} — Watch${px ? ' <span class="wp-now">now ' + fmt(px) + '</span>' : ''}</div>
    <div class="wp-step">1. Tell me when the price…</div>
    <div class="wp-row">${seg('dir', 'DOWN', '↓ Drops', true)}${seg('dir', 'UP', '↑ Rises', false)}${seg('dir', 'DAY', '↓ Every down day', false)}</div>
    <div class="wp-step">2. By how much <span class="wp-from" id="wpByLbl"></span><span class="wp-to" id="wpPctTo"></span></div>
    <div class="wp-row" id="wpPctRow">${[0, 1, 2, 3, 5, 10].map(n => '<button type="button" class="wp-chip" data-pct="' + n + '">' + n + '%</button>').join('')}<input type="number" id="wpPct" step="0.5" min="0" placeholder="other %"></div>
    <div class="wp-row" id="wpFromRow"><span class="wp-lbl">From</span>${seg('start', 'NOW', 'Current price', true)}${seg('start', 'CLOSE', "Today's close", false)}</div>
    <input type="hidden" id="wpStart" value="NOW">
    <div class="wp-step">3. Then tell me to…</div>
    <div class="wp-row">${seg('act', '', 'Just remind me', true)}${seg('act', 'BUY', 'Buy', false)}${seg('act', 'SELL', 'Sell', false)}<input type="number" id="wpActAmt" step="100" min="0" placeholder="$ amount" style="visibility:hidden;"></div>
    <div class="wp-row wp-end"><span class="wp-lbl">Ends</span><input type="date" id="wpEnd" value="${_wpToday(row)}" style="width:128px;"><span class="wp-from" id="wpEndHint"></span></div>
    <input type="hidden" id="wpPctDir" value="DOWN"><input type="hidden" id="wpAction" value="">
    <details class="wp-more" id="wpMore"><summary>More ways to trigger</summary>
      <div class="wp-more-lbl">When the price crosses:</div>
      <label class="wp-trig"><input type="checkbox" id="wpLrr"> LRR <span class="wp-trig-val">(${fmt(row && row.lrr)})${way(row && row.lrr)}</span></label>
      <label class="wp-trig"><input type="checkbox" id="wpTrr"> TRR <span class="wp-trig-val">(${fmt(row && row.trr)})${way(row && row.trr)}</span></label>
      <label class="wp-trig"><input type="checkbox" id="wpTrade"> Trade line <span class="wp-trig-val">(${fmt(row && row.trade_line_value)})${way(row && row.trade_line_value)}</span></label>
      <label class="wp-trig"><input type="checkbox" id="wpTrend"> Trend line <span class="wp-trig-val">(${fmt(row && row.trend_line_value)})${way(row && row.trend_line_value)}</span></label>
      <div class="wp-more-lbl">Or when it crosses an exact price:</div>
      <div class="wp-pctrow">$ <input type="number" id="wpPrice" step="0.01" min="0" placeholder="price"></div>
      <div class="wp-more-lbl" title="With the choices above, both must be true.">Or when the Final Call turns (now: ${escapeHtml((row && row.final_action) || '—')}):</div>
      <div class="wp-pctrow"><select id="wpCall" style="flex:0 0 auto;margin-bottom:0;"><option value="">(off)</option><option value="BUY">Buy</option><option value="SELL">Sell</option></select></div>
    </details>
    <textarea id="wpNote" placeholder="note (optional)…"></textarea>
    <div class="wp-sum" id="wpSum"></div>
    <div class="wp-acct" id="wpAcctNote"></div>
    <div class="wp-actions">
      <button class="btn wp-go" id="wpAddBtn">Start watching</button>
    </div>
    <div class="wp-status" id="wpStatus">It only tells you; nothing is traded. It stays open across days until it fires or you stop it.</div>`;
}

function _wireWatchPop(sym) {
  const $w = id => document.getElementById(id);
  if ($w('wpSum')) {
    const row = (state.allRows || []).find(r => r.tos_symbol === sym), px = row && row.last_price != null ? Number(row.last_price) : null;
    const acctW = _roomAccountShort() || '';
    $w('wpAcctNote').textContent = 'This watch ends by itself if ' + (acctW ? acctW : 'any account') + ' buys or sells ' + sym + ', or you add it to the planner.';
    let pctTouched = false;                                             // 2026-12-25, user: 0% is picked unless you choose
    const refresh = () => {
      const day = $w('wpPctDir').value === 'DAY';                     // 2026-12-23: repeats every down day; works on its own
      // 2026-12-25, user: nothing hides or jumps on a pick -- what does not apply to every down day is greyed out
      ['wpFromRow', 'wpMore'].forEach(i => { const el = $w(i); el.style.opacity = day ? '.4' : ''; el.style.pointerEvents = day ? 'none' : ''; });
      $w('wpFromRow').querySelectorAll('button').forEach(x => { x.disabled = day; });
      if (day) $w('wpMore').open = false;
      $w('wpByLbl').textContent = day ? 'down that day (0% = any drop)' : '';
      // 2026-12-25, user: only the lines the chosen button can cross -- Drops those under the price now, Rises those over it
      const up = $w('wpPctDir').value === 'UP';
      [['wpLrr', 'lrr'], ['wpTrr', 'trr'], ['wpTrade', 'trade_line_value'], ['wpTrend', 'trend_line_value']].forEach(([id, f]) => {
        const v = row && row[f], box = $w(id);
        box.disabled = day || px == null || v == null || (px >= Number(v)) === up;
        if (box.disabled) box.checked = false;
        box.closest('label').style.opacity = box.disabled ? '.4' : '';
      });
      $w('wpPrice').placeholder = px == null ? 'price' : (up ? 'over ' : 'under ') + px.toFixed(2);
      $w('wpEndHint').textContent = 'blank = stops if it leaves your Hedgeye and My lists';   // 2026-12-25, user: always shown
      // a ticked line / price / call turns the default off: with 0% it would fire on any move first
      if (!pctTouched) $w('wpPct').value = !day && (['wpLrr', 'wpTrr', 'wpTrade', 'wpTrend'].some(i => $w(i).checked) || $w('wpPrice').value || $w('wpCall').value) ? '' : '0';
      const dir = $w('wpPctDir').value, act = $w('wpAction').value, hasPct = $w('wpPct').value !== '', pct = Number($w('wpPct').value) || 0, amt = Number($w('wpActAmt').value) || 0;
      $w('wpActAmt').style.visibility = act ? '' : 'hidden';   // 2026-12-25, user: nothing moves on a pick
      const target = px && hasPct ? px * (1 + (dir === 'DOWN' ? -1 : 1) * pct / 100) : null;
      $w('wpPctTo').textContent = target && !day ? '→ ' + '$' + target.toFixed(2) : '';
      document.querySelectorAll('.wp-chip').forEach(c => c.classList.toggle('wp-on', hasPct && Number(c.dataset.pct) === pct));
      // 2026-12-25, user: name the triggers. The %, the lines and the price are any-of; the Final Call must hold as well
      const cross = [['wpLrr', 'LRR', 'lrr'], ['wpTrr', 'TRR', 'trr'], ['wpTrade', 'the Trade line', 'trade_line_value'], ['wpTrend', 'the Trend line', 'trend_line_value']]
        .filter(([id]) => $w(id).checked).map(([, name, f]) => `${name} ($${Number(row[f]).toFixed(2)})`);
      if ($w('wpPrice').value) cross.push('$' + Number($w('wpPrice').value).toFixed(2));
      const parts = [];
      if (hasPct) parts.push(`${dir === 'DOWN' ? 'goes below' : 'goes above'} where it is now by ${pct}%${target ? ' (to $' + target.toFixed(2) + ')' : ''}`);
      if (cross.length) parts.push((dir === 'DOWN' ? 'falls below ' : 'rises above ') + cross.join(' or '));
      const call = $w('wpCall').value ? `the Final Call turns ${$w('wpCall').value === 'BUY' ? 'Buy' : 'Sell'}` : '';
      const when = parts.length ? `${sym} ${parts.join(', or ')}${call ? ', and ' + call : ''}` : (call ? `${sym}: ${call}` : '');
      const then = act ? `${act === 'BUY' ? 'Buy' : 'Sell'}${amt ? ' $' + amt.toLocaleString() : ''}` : 'remind me';
      const from = $w('wpStart').value === 'CLOSE' ? " (from today's closing price)" : '';
      if (day) { $w('wpSum').innerHTML = `<b>On every day</b> ${escapeHtml(sym)} is ${pct ? 'down ' + pct + '% or more from' : 'below'} the previous close, from the next trading day <b>→</b> ${escapeHtml(then)}${$w('wpEnd').value ? ' <span style="color:#64748b">· until ' + escapeHtml($w('wpEnd').value) + '</span>' : ''}`; return; }
      $w('wpSum').innerHTML = when ? `<b>When</b> ${escapeHtml(when + from)} <b>→</b> ${escapeHtml(then)}${$w('wpEnd').value ? ' <span style="color:#64748b">· until ' + escapeHtml($w('wpEnd').value) + '</span>' : ''}` : 'Pick a % above, or open "More ways to trigger". With nothing picked this is a plain reminder at the close.';
    };
    document.querySelectorAll('.wp-seg').forEach(b => b.addEventListener('click', () => {
      document.querySelectorAll('.wp-seg[data-grp="' + b.dataset.grp + '"]').forEach(x => x.classList.toggle('wp-on', x === b));
      $w({ dir: 'wpPctDir', act: 'wpAction', start: 'wpStart' }[b.dataset.grp]).value = b.dataset.val;
      if (b.dataset.grp === 'dir') $w('wpEnd').value = b.dataset.val === 'DAY' || $w('wpStart').value === 'CLOSE' ? '' : _wpToday(row);      // every down day: no end date
      if (b.dataset.grp === 'start') $w('wpEnd').value = b.dataset.val === 'NOW' ? _wpToday(row) : '';      // current price: ends today; today's close: no end date
      refresh();
    }));
    document.querySelectorAll('.wp-chip').forEach(b => b.addEventListener('click', () => { $w('wpPct').value = b.dataset.pct; pctTouched = true; refresh(); }));
    $w('wpPct').addEventListener('input', () => { pctTouched = true; });
    ['wpEnd', 'wpPct', 'wpActAmt', 'wpPrice', 'wpLrr', 'wpTrr', 'wpTrade', 'wpTrend', 'wpCall'].forEach(i => { $w(i).addEventListener('input', refresh); $w(i).addEventListener('change', refresh); });
    refresh();
  }
  const addBtn = document.getElementById('wpAddBtn');
  if (addBtn) addBtn.addEventListener('click', async () => {
    const statusEl = document.getElementById('wpStatus');
    const pct = document.getElementById('wpPct').value;
    const price = document.getElementById('wpPrice').value;
    const day = document.getElementById('wpPctDir').value === 'DAY';
    const now = Number(((state.allRows || []).find(r => r.tos_symbol === sym) || {}).last_price), up = document.getElementById('wpPctDir').value === 'UP';
    if (!day && price && now && (Number(price) > now) !== up) {
      statusEl.textContent = 'Price must be ' + (up ? 'over ' : 'under ') + now.toFixed(2) + ' for ' + (up ? 'Rises' : 'Drops');
      return;
    }
    try {
      await fetchJson('/api/actionable/watch', {
        method: 'POST',
        body: JSON.stringify(Object.assign({
          tos_symbol: sym,
          note: document.getElementById('wpNote').value || null,
          trigger_pct: pct !== '' ? Number(pct) : null,
          trigger_pct_dir: day ? null : document.getElementById('wpPctDir').value,
          trigger_lrr: document.getElementById('wpLrr').checked,
          trigger_trr: document.getElementById('wpTrr').checked,
          trigger_trade: document.getElementById('wpTrade').checked,
          trigger_trend: document.getElementById('wpTrend').checked,
          trigger_price: price ? Number(price) : null,
          trigger_call: document.getElementById('wpCall').value || null,
          action: document.getElementById('wpAction').value || null,
          start_mode: document.getElementById('wpStart').value || 'NOW',
          expires_on: document.getElementById('wpEnd').value || null,
          account: _roomAccountShort() || null,
          action_amount: document.getElementById('wpActAmt').value ? Number(document.getElementById('wpActAmt').value) : null,
        }, day ? { down_day: true, start_mode: 'NOW', trigger_pct: Number(pct) > 0 ? Number(pct) : null, trigger_pct_dir: Number(pct) > 0 ? 'DOWN' : null, trigger_lrr: false, trigger_trr: false,
          trigger_trade: false, trigger_trend: false, trigger_price: null, trigger_call: null } : {})),
      });
      closeWatchPop();
      loadActionable();  // refresh grid so the 🔔 badge appears
    } catch (e) {
      statusEl.textContent = 'Watch failed: ' + e.message;
    }
  });
  const reviewBtn = document.getElementById('wpReviewBtn');
  if (reviewBtn) reviewBtn.addEventListener('click', async () => {
    const statusEl = document.getElementById('wpStatus');
    if (!_wpActiveId) return;
    try {
      await fetchJson('/api/actionable/watch/' + encodeURIComponent(_wpActiveId), {
        method: 'PATCH', body: JSON.stringify({ reviewed: true }),
      });
      closeWatchPop();
      loadActionable();
    } catch (e) {
      statusEl.textContent = 'Review failed: ' + e.message;
    }
  });
  const deleteBtn = document.getElementById('wpDeleteBtn');
  if (deleteBtn) deleteBtn.addEventListener('click', async () => {
    const statusEl = document.getElementById('wpStatus');
    if (!_wpActiveId) return;
    if (!confirm('Stop watching ' + sym + '? This cannot be undone.')) return;
    try {
      await fetchJson('/api/actionable/watch/' + encodeURIComponent(_wpActiveId), { method: 'DELETE' });
      closeWatchPop();
      loadActionable();
    } catch (e) {
      statusEl.textContent = 'Stop failed: ' + e.message;
    }
  });
}

async function openWatchPop(sym, anchorEl) {
  const pop = $('watchPop');
  if (!pop) return;
  if (_wpSym === sym && pop.style.display === 'block') {
    closeWatchPop();  // clicking the same button again toggles it off
    return;
  }
  _wpSym = sym;
  pop.innerHTML = `<div class="wp-title">🔔 ${escapeHtml(sym)} — Watch</div><div class="wp-status">Loading…</div>`;
  pop.style.display = 'block';
  _positionWatchPop(pop, anchorEl);

  let rows = [];
  try {
    rows = await fetchJson('/api/actionable/watch?symbol=' + encodeURIComponent(sym));
  } catch (_) { rows = []; }
  if (_wpSym !== sym) return;  // closed or reopened on a different symbol while this was loading
  const active = Array.isArray(rows) ? rows.find(r => r.status === 'ACTIVE') : null;
  _wpActiveId = active ? active.id : null;
  const row = (state.allRows || []).find(r => r.tos_symbol === sym);
  pop.innerHTML = _watchPopHtml(sym, active, row);
  _positionWatchPop(pop, anchorEl);
  _wireWatchPop(sym);
}

function initWatchQuickBtn() {
  const body = $('actBody');
  if (!body) return;
  body.addEventListener('click', (e) => {
    const btn = e.target.closest('.watch-quick-btn');
    if (!btn) return;
    openWatchPop(btn.dataset.sym, btn);
  });
  // 2026-12-23: the bell in the Action popup's header
  $('sourcePop')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.watch-quick-btn:not(.fc-note-btn)');
    if (btn) openWatchPop(btn.dataset.sym, btn);
  });
  document.addEventListener('click', (e) => {
    if (!_wpSym) return;
    const pop = $('watchPop');
    if (pop && (pop.contains(e.target) || e.target.closest('.watch-quick-btn'))) return;
    closeWatchPop();
  });
}

// ---- "My" list quick-add popover (2026-09-13) -- toolbar-level, not a
// per-row grid button like conviction/watch above: anchored to the "+" next
// to the My seg-ctrl button. Manages ref_my_stocks via the existing generic
// /api/ref/{table} CRUD (no dedicated endpoint needed) -- PUT upserts so
// re-adding a previously-removed symbol reactivates its existing row
// (notes/sticky_tier1 preserved) instead of hitting the PK conflict a plain
// POST would. Removing sets active='N' rather than hard-deleting, same
// reasoning as the /ref screen's own `active` column.
let _myPopOpen = false;

function closeMyPop() {
  _myPopOpen = false;
  const pop = $('myPop');
  if (pop) pop.style.display = 'none';
}

function _positionMyPop(pop, anchorEl) {
  const rect = anchorEl.getBoundingClientRect();
  let top = rect.bottom + 4;
  if (top + pop.offsetHeight > window.innerHeight - 8) {
    top = Math.max(8, rect.top - pop.offsetHeight - 4);
  }
  let left = rect.left;
  if (left + pop.offsetWidth > window.innerWidth - 8) {
    left = Math.max(8, window.innerWidth - pop.offsetWidth - 8);
  }
  pop.style.top = top + 'px';
  pop.style.left = left + 'px';
}

function _myPopHtml() {
  const syms = Array.from(state.mySymbols || []).sort();
  const list = syms.length
    ? syms.map(s => `<span class="my-chip">${escapeHtml(s)}<button class="my-chip-x" data-my-remove="${escapeHtml(s)}" title="Unpin">&times;</button></span>`).join('')
    : `<div style="color:#94a3b8;">No symbols yet.</div>`;
  return `
    <div class="mp-title">My list (pinned)</div>
    <div class="mp-addrow">
      <input type="text" id="mpSymInput" placeholder="Symbol…" maxlength="12" autocomplete="off">
      <button class="btn" id="mpAddBtn">Add</button>
    </div>
    <div class="mp-list">${list}</div>
    <div class="mp-status" id="mpStatus"></div>`;
}

async function _addMySymbol(sym) {
  const statusEl = document.getElementById('mpStatus');
  const s = (sym || '').toUpperCase().trim();
  if (!s) { if (statusEl) statusEl.textContent = 'Enter a symbol.'; return; }
  try {
    // active='Y' too: a brand-new symbol (not yet anywhere in ref_my_stocks)
    // needs to join the tracking universe, not just get pinned within it.
    // For a symbol already active, this is a harmless no-op re-set.
    await fetchJson('/api/builder/my-stocks/' + encodeURIComponent(s) + '?date=' + encodeURIComponent(state.date || ''), {
      method: 'PUT',
      body: JSON.stringify({ note: null }),
    });
    // keeps the old behaviour: a newly pinned symbol also joins the daily download tier
    await fetchJson('/api/ref/ref_my_stocks', {
      method: 'PUT',
      body: JSON.stringify({ tos_symbol: s, active: 'Y', sticky_tier1: 'Y' }),
    });
    state.mySymbols.add(s);
    const pop = $('myPop');
    if (pop) { pop.innerHTML = _myPopHtml(); _wireMyPop(); }
    applyClientFilter();
  } catch (e) {
    if (statusEl) statusEl.textContent = 'Add failed: ' + e.message;
  }
}

async function _removeMySymbol(sym) {
  const statusEl = document.getElementById('mpStatus');
  try {
    // Unpin only -- leave active alone so the symbol stays in the general
    // tracking universe exactly as it was before it got pinned.
    await fetchJson('/api/builder/my-stocks/' + encodeURIComponent(sym) + '?date=' + encodeURIComponent(state.date || ''), { method: 'DELETE' });
    await fetchJson('/api/ref/ref_my_stocks', {
      method: 'PUT',
      body: JSON.stringify({ tos_symbol: sym, sticky_tier1: 'N' }),
    });
    state.mySymbols.delete(sym);
    const pop = $('myPop');
    if (pop) { pop.innerHTML = _myPopHtml(); _wireMyPop(); }
    applyClientFilter();
  } catch (e) {
    if (statusEl) statusEl.textContent = 'Remove failed: ' + e.message;
  }
}

function _wireMyPop() {
  const addBtn = document.getElementById('mpAddBtn');
  const input = document.getElementById('mpSymInput');
  if (addBtn && input) {
    addBtn.addEventListener('click', () => _addMySymbol(input.value));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); _addMySymbol(input.value); }
    });
  }
  const pop = $('myPop');
  if (pop) {
    pop.querySelectorAll('[data-my-remove]').forEach(el => {
      el.addEventListener('click', () => _removeMySymbol(el.dataset.myRemove));
    });
  }
}

function openMyPop(anchorEl) {
  const pop = $('myPop');
  if (!pop) return;
  if (_myPopOpen && pop.style.display === 'block') {
    closeMyPop();  // clicking the + again toggles it off
    return;
  }
  _myPopOpen = true;
  pop.innerHTML = _myPopHtml();
  pop.style.display = 'block';
  _positionMyPop(pop, anchorEl);
  _wireMyPop();
  const input = document.getElementById('mpSymInput');
  if (input) input.focus();
}

function initMyPop() {
  document.addEventListener('click', (e) => {
    if (!_myPopOpen) return;
    const pop = $('myPop');
    if (pop && (pop.contains(e.target) || e.target.closest('#myManageBtn'))) return;
    closeMyPop();
  });
}

// ---- Old toolbar "Watching" summary panel REMOVED 2026-09-02 -- user:
// "move watchlist from filter bar to the panels above." Its content
// (every watched symbol's status) now lives in a Hedgeye panel tile
// (web/hedgeye_panel.js's "Watching" card, next to Movers) instead;
// review/stop a watch from the grid's own per-symbol 🔔 popover above,
// which is unaffected by this removal. ------------------------------

// ---- TradingView tape toggle --------------------------------------------------
const _TV_LS_KEY = 'act_tv_tape';

// Regular session (Mon–Fri 9:30–16:00 ET): cash index symbols
const _TV_SYMS_REGULAR = [
  {proName:'FOREXCOM:SPXUSD',  title:'S&P 500'},
  {proName:'FOREXCOM:NSXUSD',  title:'Nasdaq 100'},
  {proName:'FOREXCOM:DJI',     title:'Dow Jones'},
  {proName:'FOREXCOM:US2000',  title:'Russell 2K'},
  {proName:'CAPITALCOM:VIX',   title:'VIX'},
  {proName:'CAPITALCOM:DXY',   title:'Dollar'},
  {proName:'TVC:GOLD',         title:'Gold'},
  {proName:'TVC:SILVER',       title:'Silver'},
  {proName:'TVC:USOIL',        title:'WTI Crude'},
  {proName:'TVC:UKOIL',        title:'Brent'},
  {proName:'CAPITALCOM:NATURALGAS', title:'Nat Gas'},
  {proName:'BITSTAMP:BTCUSD',  title:'Bitcoin'},
  {proName:'FX:EURUSD',        title:'EUR/USD'},
  {proName:'FX:USDJPY',        title:'USD/JPY'},
  {proName:'FX:GBPUSD',        title:'GBP/USD'},
];

// Futures session: FOREXCOM/OANDA CFD equivalents — these track the futures
// overnight and work in the free TradingView embed (CME contracts require a
// paid CME data subscription and show "No Data" in free embeds).
const _TV_SYMS_FUTURES = [
  {proName:'FOREXCOM:SPXUSD',  title:'S&P Fut'},
  {proName:'FOREXCOM:NSXUSD',  title:'Nasdaq Fut'},
  {proName:'FOREXCOM:DJI',     title:'Dow Fut'},
  {proName:'FOREXCOM:US2000',  title:'Russell Fut'},
  {proName:'CAPITALCOM:VIX',   title:'VIX'},
  {proName:'CAPITALCOM:DXY',   title:'Dollar'},
  {proName:'TVC:GOLD',         title:'Gold'},
  {proName:'TVC:SILVER',       title:'Silver'},
  {proName:'TVC:USOIL',        title:'WTI Crude'},
  {proName:'TVC:UKOIL',        title:'Brent'},
  {proName:'CAPITALCOM:NATURALGAS', title:'Nat Gas'},
  {proName:'BITSTAMP:BTCUSD',  title:'Bitcoin'},
  {proName:'FX:EURUSD',        title:'EUR/USD'},
  {proName:'FX:USDJPY',        title:'USD/JPY'},
  {proName:'FX:GBPUSD',        title:'GBP/USD'},
];

// Returns 'regular' | 'futures' | 'none'
// Regular:  trading days 09:30 ET to the close (session = GET /api/market-session;
//           without it, Mon–Fri to 16:00)
// Futures:  Sun 18:00 ET through Fri 17:00 ET, outside regular hours
//           (US equity futures run Sun 18:00 – Fri 17:00 ET with daily ~5–5:15 PM break)
// None:     Fri 17:00 ET – Sun 18:00 ET (weekend, futures closed)
function _tvMode(session) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short', hour: 'numeric', minute: 'numeric', hour12: false,
  }).formatToParts(new Date());
  const get = t => (parts.find(p => p.type === t) || {}).value || '';
  const day  = get('weekday');
  const mins = parseInt(get('hour'), 10) * 60 + parseInt(get('minute'), 10);

  if (day === 'Sat') return 'none';
  if (day === 'Sun' && mins < 1080) return 'none';   // before 18:00 ET Sunday
  if (day === 'Fri' && mins >= 1020) return 'none';  // Fri 17:00 ET and later
  // Regular trading window
  const trading = session ? session.trading_day : ['Mon','Tue','Wed','Thu','Fri'].includes(day);
  const close = (session && session.close_min) || 960;   // close-ok: only if the calendar call failed
  if (trading && mins >= 570 && mins < close) return 'regular';
  return 'futures';
}

function _buildTvWidget(symbols) {
  const wrapper = $('tv-tape-wrapper');
  if (!wrapper) return;
  wrapper.innerHTML = '';
  const container = document.createElement('div');
  container.className = 'tradingview-widget-container';
  const wd = document.createElement('div');
  wd.className = 'tradingview-widget-container__widget';
  container.appendChild(wd);
  const sc = document.createElement('script');
  sc.type = 'text/javascript';
  sc.src = 'https://s3.tradingview.com/external-embedding/embed-widget-ticker-tape.js';
  sc.async = true;
  sc.textContent = JSON.stringify({
    symbols, showSymbolLogo: false, isTransparent: false,
    displayMode: 'adaptive', colorTheme: 'light', locale: 'en',
  });
  container.appendChild(sc);
  wrapper.appendChild(container);
}

function _setTvTape(visible) {
  const wrapper = $('tv-tape-wrapper');
  if (wrapper) wrapper.style.display = visible ? '' : 'none';
  const btn = $('tvToggleBtn');
  if (btn) {
    btn.title = visible ? 'Hide TradingView tape' : 'Show TradingView tape';
    btn.classList.toggle('active', visible);
    btn.disabled = false;
  }
  try { localStorage.setItem(_TV_LS_KEY, visible ? '1' : '0'); } catch (_) {}
}

async function _initTvToggle() {
  let session = null;
  try {
    const r = await fetch('/api/market-session');
    if (r.ok) session = await r.json();
  } catch (_) {}
  const mode = _tvMode(session);
  const btn = $('tvToggleBtn');

  if (mode === 'none') {
    // Futures closed — hide tape, disable button
    const wrapper = $('tv-tape-wrapper');
    if (wrapper) wrapper.style.display = 'none';
    if (btn) {
      btn.innerHTML = 'TV &#9660;';
      btn.title = 'TradingView tape (market closed)';
      btn.disabled = true;
      btn.classList.remove('active');
    }
    return;
  }

  // Load the correct symbol set for the current session
  _buildTvWidget(mode === 'regular' ? _TV_SYMS_REGULAR : _TV_SYMS_FUTURES);

  // Visibility: respect user's localStorage preference, default to visible
  let show = true;
  try {
    const stored = localStorage.getItem(_TV_LS_KEY);
    if (stored !== null) show = stored === '1';
  } catch (_) {}
  _setTvTape(show);

  if (btn) btn.addEventListener('click', () => {
    const wrapper = $('tv-tape-wrapper');
    _setTvTape(!wrapper || wrapper.style.display === 'none');
  });
}

// ---- wire up ----
document.addEventListener('DOMContentLoaded', async () => {
  // initSorting must run before loadDates/renderGrid so th.dataset.label is
  // captured from the clean header text (before sort indicators are injected).
  initSorting();
  initConvictionQuickBtn();
  initLtBulk();
  initWatchQuickBtn();
  initMyPop();
  initEcoBarClick();
  _initColMenu();
  _initColumnFilters();
  _initMultiSymPop();
  _initLegendPopover();
  applyColumnVisibility();
  document.addEventListener('click', () => _closeClickPops());
  // ── Global keyboard handling: Esc layering (atomic popover → modal →
  // focus card → click-popovers) + focus-mode rapid-triage keys (U8). A
  // single delegated listener — no per-open/close attach/detach.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (e.target && e.target.tagName === 'OPTION') return;      // closes the open Action list, not Focus mode
      if (_cpSym || _wpSym) { closeConvictionPop(); closeWatchPop(); return; }   // the note / watch form closes first, not Focus mode
      _closeClickPops();
      const atomicPop = $('atomicPopover');
      const modalBackdrop = $('modalBackdrop');
      const focusBackdrop = $('focusBackdrop');
      // Topmost layer only: atomic popover → modal → focus card.
      if (atomicPop && atomicPop.classList.contains('open')) {
        closeAtomicPopover();
      } else if (modalBackdrop && modalBackdrop.classList.contains('open')) {
        _closeModal();
      } else if (focusBackdrop && focusBackdrop.classList.contains('open')) {
        closeFocusMode();
      }
      return;
    }

    // Focus-mode rapid-triage keys — active only while the focus card is
    // open, and ignored while typing in a filter/input field.
    const focusBackdrop = $('focusBackdrop');
    if (!focusBackdrop || !focusBackdrop.classList.contains('open')) return;
    const tag = e.target && e.target.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'OPTION' || tag === 'TEXTAREA') return;      // OPTION: the open Action list

    if (e.key === 'Enter' || e.key === 'd' || e.key === 'D') {
      e.preventDefault();
      focusAdvance('DONE');
    } else if (e.key === 'u' || e.key === 'U') {
      e.preventDefault();
      focusUndo();
    } else if (e.key === 's' || e.key === 'S') {
      e.preventDefault();
      focusAdvance('SKIPPED');
    } else if (e.key === 'z' || e.key === 'Z') {
      e.preventDefault();
      focusAdvance('SNOOZED');
    } else if (e.key === 'ArrowRight' || e.key === 'n' || e.key === 'N') {
      e.preventDefault();
      focusAdvance(null);
    } else if (e.key === 'ArrowLeft' || e.key === 'p' || e.key === 'P') {
      e.preventDefault();
      focusPrev();
    }
  });
  const emptyStateEl = $('emptyState');
  if (emptyStateEl) emptyStateEl.addEventListener('click', (e) => {
    if (e.target.closest('#emptyClearFiltersBtn')) clearAllFilters();
  });

  state.filters.watchlist_only = false;
  state.filters.my_only = false;
  state.filters.pref_only = false;

  state.sourcesReady = loadSources();         // 2026-12-15: the scorecards load together with the dates and the grid, not before them
  await Promise.all([state.sourcesReady, loadDates()]);
  checkFreshness();

  // Sync UI to restored state
  syncFilterUi();

  // 2026-08-30 -- ?symbol=XYZ deep link (web/universe.js's drilldown jumps
  // here after a symbol tile click: `/actionable?symbol=XYZ`). Same lookup
  // path the manual #symbolSearch input already uses, just applied once on
  // load instead of on keystroke -- takes precedence over restored/
  // persisted filter state, which is why it runs after syncFilterUi().
  const _deepLinkSymbol = new URLSearchParams(window.location.search).get('symbol');
  if (_deepLinkSymbol) {
    const symEl = $('symbolSearch');
    if (symEl) symEl.value = _deepLinkSymbol;
    state.filters.symbol_search = _deepLinkSymbol;
    _resetToggleFiltersForLookup();
    loadActionable();
  }

  // busy cursor for date / dropdown / checkbox changes and the filter buttons (web/_common.js)
  if (window.busyCursor) window.busyCursor.watch({ buttons: ['showHidden', 'watchOnlyBtn', 'actionableOnlyBtn', 'watchlistOnlyBtn',
    'myOnlyBtn', 'prefOnlyBtn', 'quadClearBtn', 'quadQ1Btn', 'quadQ2Btn', 'quadQ3Btn', 'quadQ4Btn', 'clearFiltersBtn',
    'focusModeBtn', 'focusAllBtn'] });
  $('datePicker').addEventListener('change', (e) => {
    state.date = e.target.value;
    loadActionable();
    checkFreshness();
    checkEodFeed();
  });
  $('refreshBtn').addEventListener('click', () => {
    loadActionable();
    if (window._reloadMarketBar) window._reloadMarketBar();  // 2026-10-09: bar + time label refresh with the grid
    checkFreshness();
    checkEodFeed();
  });
  $('staleRederiveBtn').addEventListener('click', rederiveStale);
  $('exportCsvBtn').addEventListener('click', exportCsv);
  $('emailTradeModeBtn').addEventListener('click', emailTradeMode);
  $('copySymbolsBtn').addEventListener('click', copySymbols);
  $('copyGroupsBtn').addEventListener('click', copyGroupsInOrder);
  initSourcePopover();
  initTodayPanel();   // TASK_153: "Today's actions" panel (click a line, show-all link, hide/show)
  // Row-check (bulk-select) — the per-row inline Act/Skip/Snooze buttons
  // (ACT column) were removed 2026-08-15: user "don't need it, I can use
  // the checkbox [+ bulk action buttons] for now." inlineAction() itself is
  // kept — Focus Mode (focusAdvance) still calls it.
  $('actBody').addEventListener('click', (e) => {
    const rab = e.target.closest('.row-act-btn');
    if (!rab) return;
    e.stopPropagation();
    state.focusMode = 'todo';
    // 2026-12-31, user: busy cursor while the card opens (the short wait lets the pointer change first)
    if (window.busyCursor) window.busyCursor.inc();
    setTimeout(() => { try { openFocusMode(rab.dataset.sym, rab.dataset.acct); } finally { if (window.busyCursor) window.busyCursor.dec(); } }, 50);
  });

  // Focus mode
  const openFocusAs = mode => { state.focusMode = mode; openFocusMode(); };   // Focus = actionable only, All = every grid stock
  $('focusModeBtn').addEventListener('click', () => openFocusAs('todo'));
  $('focusAllBtn').addEventListener('click', () => openFocusAs('all'));
  $('fcX').addEventListener('click', closeFocusMode);
  $('fcDoneBtn').addEventListener('click', () => focusAdvance('DONE'));
  $('fcUndoBtn').addEventListener('click', focusUndo);
  $('fcNextBtn').addEventListener('click', () => focusAdvance(null));
  $('fcPrevBtn').addEventListener('click', focusPrev);

  // ── Filter zone wire-ups ────────────────────────────────────────────────────
  const sideEl = $('sideFilter');
  if (sideEl) sideEl.addEventListener('change', (e) => {
    state.filters.side = (e.target && e.target.value) || '';
    applyClientFilter();
  });
  $('sourceFilter').addEventListener('change', (e) => {
    state.filters.source = e.target.value;
    state.filters.side = '';
    _syncTriggerSourcePills();
    if (state.filters.source) { _resetToggleFiltersForLookup(); loadActionable(); return; }
    applyClientFilter();
  });
  const triggerSourcePillsEl = $('triggerSourcePills');
  if (triggerSourcePillsEl) {
    triggerSourcePillsEl.addEventListener('click', (e) => {
      const flagEl = e.target.closest('[data-flag-pill]');
      if (flagEl) {
        // EC/IC: purely client-side, no server round-trip -- the
        // etfchg_date/iichg_date lookback flag is already in every loaded row.
        const key = flagEl.dataset.flagPill;
        state.filters[key] = !state.filters[key];
        _syncTriggerSourcePills();
        // TASK_153: Act (N) needs suppressed rows from the server (see loadActionable).
        if (key === 'act_only' || key === 'plan_only') { loadActionable({ preserveState: true }); return; }
        applyClientFilter();
        return;
      }
      const el = e.target.closest('[data-src-pill]');
      if (!el) return;
      const src = el.dataset.srcPill;
      state.filters.source = (state.filters.source === src) ? '' : src;
      state.filters.side = '';
      _syncTriggerSourcePills();
      const selEl = $('sourceFilter');
      if (selEl) selEl.value = state.filters.source;
      if (state.filters.source) { _resetToggleFiltersForLookup(); loadActionable(); return; }
      applyClientFilter();
    });
  }
  $('accountFilter').addEventListener('change', async (e) => {
    // 2026-10-22, user: account is applied on top of the existing filters (no toggle reset).
    state.filters.account = e.target.value;
    _resetHoldToggles();
    // busy cursor: web/_common.js busyCursor (the change is deferred one paint; the fetch below shows it too)
    if (window.busyCursor) window.busyCursor.inc();
    try {
      await _fetchAcctRoom();           // 2026-11-20: the account's Held / Max / Bucket / Planned columns
      applyClientFilter();
      await new Promise(r => setTimeout(r, 0));
    } finally { if (window.busyCursor) window.busyCursor.dec(); }
  });
  for (const [id, key] of Object.entries(_VIEW_CHECKS)) {
    const c = $(id);
    if (c) c.addEventListener('change', (e) => { state.filters[key] = e.target.checked; _syncShowMenu(); applyClientFilter(); });
  }
  $('showHidden').addEventListener('click', () => {
    const f = state.filters;
    f.show_hidden = !f.show_hidden;
    if (f.show_hidden) f.actionable_only = false;     // 2026-11-20, user: Hidden does not switch Actionable on (it would drop the rows Hidden is meant to show)
    syncFilterUi();
    // H column (U4) only renders when show_hidden is on.
    applyColumnVisibility();
    // show_hidden also controls whether acted/suppressed rows are fetched from the API
    loadActionable();
  });
  $('watchOnlyBtn').addEventListener('click', () => {
    state.filters.watch_only = !state.filters.watch_only;
    $('watchOnlyBtn').classList.toggle('active', state.filters.watch_only);
    _refreshToolbarTips();
    applyClientFilter();
  });
  // Quad filter -- multi-select toggle group (unlike My/showHidden
  // above, which are independent booleans on DIFFERENT buttons; Q1-Q4
  // here share ONE array, state.filters.quads). "Quad" clears the whole
  // selection. See matchesBaseFilters' own AND-semantics comment. User:
  // "Actionable screen -> Add quad radio buttons similiar to the ones in
  // Universe screen" -- 2026-09-09.
  function _syncQuadButtons() {
    const active = state.filters.quads || [];
    $('quadClearBtn').classList.toggle('active', active.length === 0);
    ['1', '2', '3', '4'].forEach(n => $('quadQ' + n + 'Btn').classList.toggle('active', active.includes(n)));
  }
  $('quadClearBtn').addEventListener('click', () => {
    state.filters.quads = [];
    _syncQuadButtons();
    applyClientFilter();
  });
  ['1', '2', '3', '4'].forEach(n => {
    $('quadQ' + n + 'Btn').addEventListener('click', () => {
      const cur = state.filters.quads || (state.filters.quads = []);
      const i = cur.indexOf(n);
      if (i === -1) cur.push(n); else cur.splice(i, 1);
      _syncQuadButtons();
      applyClientFilter();
    });
  });
  _syncQuadButtons();
  // 2026-09-10: "WL" button -- same seg-ctrl group as Trade/Trade2, exposes
  // the collapsed "Watchlist (n)" band's own gate (_buyNoiseGated) as its
  // own toggle so it can be combined with Trade/Trade2 instead of only
  // reachable by manually expanding the band. Client-side only (unlike
  // Trade/Trade2, watchlist-band rows are ordinary, unsuppressed rows
  // already present in the normal fetch) -- applyClientFilter() suffices,
  // no loadActionable() reload needed.
  const watchlistOnlyBtn = $('watchlistOnlyBtn');
  if (watchlistOnlyBtn) {
    watchlistOnlyBtn.addEventListener('click', () => {
      state.filters.watchlist_only = !state.filters.watchlist_only;
      _syncViewButtons();
      applyClientFilter();
    });
  }
  // "My" button -- since 2026-10-03 a plain narrowing filter (like watch): keeps only
  // ref_my_stocks symbols from whatever the other buttons show. Client-side only.
  const myOnlyBtn = $('myOnlyBtn');
  if (myOnlyBtn) {
    myOnlyBtn.addEventListener('click', () => {
      state.filters.my_only = !state.filters.my_only;
      _syncViewButtons();
      applyClientFilter();
    });
  }
  const prefOnlyBtn = $('prefOnlyBtn');
  if (prefOnlyBtn) {
    prefOnlyBtn.addEventListener('click', () => {
      state.filters.pref_only = !state.filters.pref_only;
      _syncViewButtons();
      applyClientFilter();
    });
  }
  const myManageBtn = $('myManageBtn');
  if (myManageBtn) myManageBtn.addEventListener('click', () => openMyPop(myManageBtn));
  // Debounced ~150ms trailing: typing a symbol shouldn't re-render the full grid + tape on every keystroke.
  let _symbolSearchTimer = null;
  $('symbolSearch').addEventListener('input', (e) => {
    const val = e.target.value;
    clearTimeout(_symbolSearchTimer);
    _symbolSearchTimer = setTimeout(() => {
      state.filters.symbol_search = val;
      if (val) { _resetToggleFiltersForLookup(); loadActionable(); return; }
      applyClientFilter();
    }, 150);
  });

  // TASK_66: Bull Prob minimum filter
  const bullProbFilterEl = $('bullProbFilter');
  if (bullProbFilterEl) {
    bullProbFilterEl.addEventListener('input', (e) => {
      state.filters.bull_prob_min = parseFloat(e.target.value) || 0;
      if (state.filters.bull_prob_min > 0) { _resetToggleFiltersForLookup(); loadActionable(); return; }
      applyClientFilter();
    });
  }

  // TASK_69: Agreement class filter
  const agreementFilterEl = $('agreementFilter');
  if (agreementFilterEl) {
    agreementFilterEl.addEventListener('change', (e) => {
      state.filters.agreement_class = e.target.value || '';
      applyClientFilter();
    });
  }

  // 2026-08-31 -- Sector/Asset class/Style dropdowns (all values, not just
  // held) -- same change-listener pattern as Agree above.
  const sectorFilterEl = $('sectorFilter');
  if (sectorFilterEl) {
    sectorFilterEl.addEventListener('change', (e) => {
      state.filters.sector = e.target.value || '';
      // Sector changed -- Industry's option list cascades off it, so drop
      // whatever Industry was selected before applying the new filter set.
      state.filters.industry = '';
      applyClientFilter();
    });
  }
  const analystFilterEl = $('analystFilter');
  if (analystFilterEl) {
    analystFilterEl.addEventListener('change', (e) => {
      state.filters.analyst = e.target.value || '';
      applyClientFilter();
    });
  }
  const industryFilterEl = $('industryFilter');
  if (industryFilterEl) {
    industryFilterEl.addEventListener('change', (e) => {
      state.filters.industry = e.target.value || '';
      applyClientFilter();
    });
  }
  const assetClassFilterEl = $('assetClassFilter');
  if (assetClassFilterEl) {
    assetClassFilterEl.addEventListener('change', (e) => {
      state.filters.asset_class = e.target.value || '';
      applyClientFilter();
    });
  }
  const styleFilterEl = $('styleFilter');
  if (styleFilterEl) {
    styleFilterEl.addEventListener('change', (e) => {
      state.filters.style = e.target.value || '';
      applyClientFilter();
    });
  }

  // RR (Risk Range %) dual-thumb slider — thumb-crossing prevention mirrors
  // Universe's wireRrSlider() (web/universe.js).
  const actRrMinEl = $('actRrMin'), actRrMaxEl = $('actRrMax');
  if (actRrMinEl && actRrMaxEl) {
    const updateRr = () => {
      let lo = parseInt(actRrMinEl.value, 10), hi = parseInt(actRrMaxEl.value, 10);
      if (lo > hi) {
        if (document.activeElement === actRrMaxEl) { lo = hi; actRrMinEl.value = String(lo); }
        else { hi = lo; actRrMaxEl.value = String(hi); }
      }
      state.filters.rr_min = lo; state.filters.rr_max = hi;
      _syncRrSliderUi();
      applyClientFilter();
    };
    actRrMinEl.addEventListener('input', updateRr);
    actRrMaxEl.addEventListener('input', updateRr);
  }

  // Conviction segmented control
  $('convictionCtrl').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-conv]');
    if (!btn) return;
    state.filters.conviction = btn.dataset.conv;
    document.querySelectorAll('#convictionCtrl button').forEach(b =>
      b.classList.toggle('seg-active', b === btn));
    applyClientFilter();
  });

  // Actionable-only toggle
  $('actionableOnlyBtn').addEventListener('click', () => {
    const f = state.filters;
    f.actionable_only = !f.actionable_only;
    syncFilterUi();
    applyClientFilter();
  });

  // TradingView tape toggle
  _initTvToggle();

  // Clear all filters
  $('clearFiltersBtn').addEventListener('click', clearAllFilters);
  $('colFilterChip')?.addEventListener('click', () => { state.colFilters = {}; applyClientFilter(); });

  // More filters panel (Conv / P(↑20d) / Agree) — collapsed by default,
  // toggle state persisted in localStorage.
  const moreFiltersBtn = $('moreFiltersBtn');
  const moreFiltersPanel = $('moreFiltersPanel');
  if (moreFiltersBtn && moreFiltersPanel) {
    const _MORE_FILTERS_KEY = 'actMoreFiltersOpen';
    const _setMoreFiltersOpen = (open) => {
      moreFiltersPanel.style.display = open ? 'flex' : 'none';
      moreFiltersBtn.classList.toggle('active', open);
      moreFiltersBtn.textContent = open ? 'More ▴' : 'More ▾';
    };
    _setMoreFiltersOpen(localStorage.getItem(_MORE_FILTERS_KEY) === '1');
    moreFiltersBtn.addEventListener('click', () => {
      const open = moreFiltersPanel.style.display === 'none';
      _setMoreFiltersOpen(open);
      try { localStorage.setItem(_MORE_FILTERS_KEY, open ? '1' : '0'); } catch (_) {}
    });
  }

const _closeModal = () => {
    $('modalBackdrop').classList.remove('open');
    const tc = $('modalTvChart'); if (tc) tc.innerHTML = '';
  };
  $('modalClose').addEventListener('click', _closeModal);
  $('modalBackdrop').addEventListener('click', (e) => {
    if (e.target === $('modalBackdrop')) _closeModal();
  });
  $('saveActionBtn').addEventListener('click', saveUserAction);
  $('dismissActionBtn').addEventListener('click', dismissUserAction);
  // Click a "Done <date> ✎" tag in the grid to undo that Done.
  document.addEventListener('click', async (e) => {
    const t = e.target.closest && e.target.closest('[data-done-undo]');
    if (!t) return;
    e.stopPropagation();
    const sym = t.getAttribute('data-done-undo');
    // 2026-12-31, user: a second click within 3 seconds, so one stray click undoes nothing
    if (!t.dataset.armed) {
      const was = t.innerHTML;
      t.dataset.armed = '1';
      t.innerHTML = 'Click again to undo';
      setTimeout(() => { delete t.dataset.armed; t.innerHTML = was; }, 3000);
      return;
    }
    try {
      const ua = t.getAttribute('data-done-acct');       // undo only this account's Done
      // the saved amount goes with the history, for every account being undone
      const row = state.allRows.find(r => r.tos_symbol === sym);
      for (const a of (ua ? [ua] : ((row && row.done_accounts) || []).filter(a => a !== '*'))) {
        await fetchJson('/api/builder/done?account=' + encodeURIComponent(a) + '&symbol=' + encodeURIComponent(sym) + '&date=' + encodeURIComponent(state.date), { method: 'DELETE' });
      }
      await fetchJson(`/api/actionable/${encodeURIComponent(sym)}/action?date=${encodeURIComponent(state.date)}` + (ua ? '&account=' + encodeURIComponent(ua) : ''), { method: 'DELETE' });
      await _fetchAcctRoom();
      showStatus(`Undid Done: ${sym}`, 'success', 2500);
    } catch (err) {
      showStatus(`Undo failed: ${err.message}`, 'error');
    }
    await loadActionable({ preserveState: true });
  }, true);
  $('convictionAddBtn').addEventListener('click', addConvictionHold);
  $('convictionCloseBtn').addEventListener('click', closeConvictionHold);
  $('convictionDeleteBtn').addEventListener('click', deleteConvictionHold);
  $('closePop').addEventListener('click', () => closeAtomicPopover());

  // Side panel toggle REMOVED (2026-09-01, user request: "remove the side
  // panel from actionable screen altogether") -- #actSidePanel/#sidePanelBtn
  // no longer exist.

  // ── Action column hover popup ──────────────────────────────────────────────
  setupActionCol();
  // ── TrTnBBRskRng column: lazy-load action + hover tooltip ─────────────────
  setupRRActionCol();
});

// ── Action-cell hover popup ────────────────────────────────────────────────
// Builds a glance-level "why" popup from fields already on the row.
// Reuses the same fixed-position tooltip pattern as the TrTnBBRskRng popup.

function _actionPopHtml(sym) {
  const r = state.rows.find(row => row.tos_symbol === sym);
  if (!r) return '';

  // Winning source entry
  const winEntry = _winningSourceEntry(r);
  const winSrc   = r.winning_source || (winEntry && (winEntry.source || winEntry.source_code)) || '';
  const winMethod = (winEntry && (winEntry.base_weight_method || winEntry.method)) || '';
  const winReason = _winningReason(r);

  // Section helpers
  const sec = label =>
    `<div style="font-size:9px;text-transform:uppercase;letter-spacing:0.5px;color:#94a3b8;margin:6px 0 2px;">${label}</div>`;
  const kv = (k, v) =>
    `<div style="display:flex;justify-content:space-between;gap:10px;margin-bottom:2px;">
       <span style="color:#475569;white-space:nowrap;">${k}</span>
       <span style="font-weight:600;color:#0f172a;text-align:right;">${v}</span>
     </div>`;

  // ── Header ────────────────────────────────────────────────────────────────
  const _hIc = actionIcon(_badgeAction(r));
  const _hPrice = r.last_price != null ? fmtUsd(r.last_price) : '';
  let html = `<div style="font-weight:700;color:#0f172a;margin-bottom:6px;border-bottom:1px solid #e2e8f0;padding-bottom:4px;display:flex;align-items:baseline;gap:6px;">` +
    `<span>${escapeHtml(sym)}</span>` +
    `<span class="act-badge ${(actionDisplay(_badgeAction(r)).colorCls || 'act-neutral') + '-tint'}">${escapeHtml(actionLabel(r))}</span>` +
    `<span style="font-size:10px;font-weight:400;color:#475569;">${escapeHtml(_hIc.label)}</span>` +
    (_hPrice ? `<span style="margin-left:auto;font-size:12px;font-weight:700;color:#0f172a;">${escapeHtml(_hPrice)}</span>` : '') +
    `</div>`;

  // ── Suppression ────────────────────────────────────────────────────────────
  if (r.suppressed_reason) {
    html += `<div style="background:#fef2f2;border:1px solid #fecaca;border-radius:4px;padding:4px 8px;margin-bottom:6px;font-size:10px;color:#991b1b;font-weight:600;">` +
      `Suppressed: ${escapeHtml(r.suppressed_reason)}</div>`;
  }

  // ── Winning source ─────────────────────────────────────────────────────────
  if (winSrc) {
    html += sec('Winning Source');
    html += kv('Source', escapeHtml(winSrc));
    if (winMethod) html += kv('Method/Metric', escapeHtml(winMethod));
    if (winReason) {
      html += `<div style="font-size:10px;color:#475569;margin-top:3px;white-space:normal;line-height:1.4;">` +
        `${escapeHtml(winReason)}</div>`;
    }
  }

  // ── Other sources ──────────────────────────────────────────────────────────
  let sources = r.source_actions;
  if (typeof sources === 'string') { try { sources = JSON.parse(sources); } catch (_) { sources = []; } }
  if (Array.isArray(sources) && sources.length) {
    // Winning first, then others sorted by action severity
    const winFirst = sources.filter(s => (s.source || s.source_code || '') === winSrc);
    const others = sources.filter(s => (s.source || s.source_code || '') !== winSrc);
    others.sort((a, b) =>
      (ACTION_RANK[(b.action || '').toUpperCase()] || 0) -
      (ACTION_RANK[(a.action || '').toUpperCase()] || 0));
    const ordered = [...winFirst, ...others];

    html += sec('All Sources');
    for (const s of ordered) {
      const srcCode = s.source || s.source_code || '?';
      const srcAct  = (s.action || '').toUpperCase() || '?';
      const isWin   = srcCode === winSrc;
      const ic      = actionIcon(srcAct);
      const actText = actionText(actionDisplay(srcAct)) || srcAct;
      const dt      = fmtMD(s.snapshot_date) || '—';
      const rsn     = s.reason || '';
      html += `<div style="display:flex;align-items:baseline;gap:5px;margin-bottom:3px;font-size:10px;">` +
        `<span style="min-width:10px;color:#16a34a;font-weight:700;">${isWin ? '✓' : ''}</span>` +
        `<span style="min-width:32px;color:#475569;font-weight:600;">${escapeHtml(srcCode)}</span>` +
        `<span style="font-family:ui-monospace,monospace;font-size:12px;font-weight:700;color:${ic.color};min-width:14px;text-align:center;" title="${escapeHtml(ic.title)}">${ic.glyph}</span>` +
        `<span style="min-width:46px;color:#0f172a;font-weight:600;">${escapeHtml(actText)}</span>` +
        `<span style="min-width:30px;color:#94a3b8;">${escapeHtml(dt)}</span>` +
        `<span style="color:#475569;white-space:normal;line-height:1.3;">${escapeHtml(rsn)}</span>` +
        `</div>`;
    }
  }

  // ── Sizing ─────────────────────────────────────────────────────────────────
  const _lines = _acctTradeLines(r, finalCall(r).side, _pickedAccountShort());
  if (r.current_position_dollar != null || _lines.length) {
    html += sec('Sizing');
    if (r.current_position_dollar != null)  html += kv('Current Pos $', _amtK(r.current_position_dollar));
    for (const a of _lines) html += kv(a.name, `holds ${_amtK(a.held)}${a.act ? ' · ' + _actSpan(a.act, _rowActColor(r)) : ''}${a.why ? ' (' + a.why + ')' : ''} (min ${_fmtK(a.min)} / max ${_fmtK(a.max)} / unit ${_fmtK(a.unit)})`);
  }

  return html;
}

function setupActionCol() {
  let tip = document.getElementById('actDetailTip');
  if (!tip) {
    tip = document.createElement('div');
    tip.id = 'actDetailTip';
    tip.style.cssText = 'position:fixed;z-index:9999;display:none;background:#fff;color:#1e293b;' +
      'border:1px solid #e2e8f0;border-radius:8px;padding:10px 14px;font-size:11px;line-height:1.6;max-width:300px;' +
      'box-shadow:0 4px 16px rgba(0,0,0,0.12);pointer-events:none;';
    document.body.appendChild(tip);
  }

  const body = $('actBody');
  if (!body) return;

  // 2026-08-20: was .act-main-ic (the big final-outcome glyph, removed from
  // the Sources cell) -- reattached to the 'D' (drove-it) pill instead,
  // same detail popup (_actionPopHtml) on the same hover mechanism.
  body.addEventListener('mouseover', (e) => {
    const ic = e.target.closest('.drove-it-pill');
    if (!ic) return;
    const cell = ic.closest('.act-action-cell');
    if (!cell) return;
    const sym = cell.dataset.sym;
    if (!sym) return;
    tip.innerHTML = _actionPopHtml(sym);
    const rect = ic.getBoundingClientRect();
    tip.style.display = 'block';
    const tipW = tip.offsetWidth;
    let left = rect.right + 8;
    if (left + tipW > window.innerWidth - 4) left = rect.left - tipW - 8;
    tip.style.left = Math.max(4, left) + 'px';
    tip.style.top  = Math.min(rect.top, window.innerHeight - tip.offsetHeight - 8) + 'px';
  });

  body.addEventListener('mouseout', (e) => {
    if (e.relatedTarget && e.relatedTarget.closest('.drove-it-pill')) return;
    tip.style.display = 'none';
  });
}

// Cache keyed by "sym@date"
const _rrDetailCache = new Map();

async function _fetchRRDetail(sym, date) {
  const key = sym + '@' + date;
  if (_rrDetailCache.has(key)) return _rrDetailCache.get(key);
  try {
    const d = await fetchJson(`/api/actionable/rr-detail?symbol=${encodeURIComponent(sym)}&date=${encodeURIComponent(date)}`);
    _rrDetailCache.set(key, d);
    return d;
  } catch(_) { return null; }
}

function setupRRActionCol() {
  let tip = document.getElementById('rrDetailTip');
  if (!tip) {
    tip = document.createElement('div');
    tip.id = 'rrDetailTip';
    tip.style.cssText = 'position:fixed;z-index:9999;display:none;background:#fff;color:#1e293b;' +
      'border:1px solid #e2e8f0;border-radius:8px;padding:10px 14px;font-size:11px;line-height:1.6;max-width:320px;' +
      'box-shadow:0 4px 16px rgba(0,0,0,0.12);pointer-events:none;';
    document.body.appendChild(tip);
  }

  const fmt2 = v => v == null ? '—' : Number(v).toFixed(2);
  const scoreCol = v => v == null ? '#94a3b8' : v > 0 ? '#16a34a' : v < 0 ? '#dc2626' : '#94a3b8';

  const body = $('actBody');
  if (!body) return;

  body.addEventListener('mouseover', async (e) => {
    const ic = e.target.closest('.rr-main-ic');
    if (!ic) return;
    const cell = ic.closest('.rr-action-cell');
    if (!cell) return;
    const sym = cell.dataset.sym, date = cell.dataset.date;
    if (!sym || !date) return;

    const d = await _fetchRRDetail(sym, date);
    if (!d) return;

    // Update sub-line in the cell with the Trend/Trade · BB · RR component triplet.
    const subLine = cell.querySelector('.rr-sub-line');
    if (subLine && !subLine.dataset.filled) {
      const _sc = v => v == null ? '—' : String(v);
      const _scColor = v => v == null ? '#94a3b8' : v > 0 ? '#16a34a' : v < 0 ? '#dc2626' : '#64748b';
      subLine.innerHTML =
        `<span style="color:${_scColor(d.tn_td_action)}">${_sc(d.tn_td_action)}</span>` +
        `<span style="color:#cbd5e1;margin:0 1px;">·</span>` +
        `<span style="color:${_scColor(d.bb_action)}">${_sc(d.bb_action)}</span>` +
        `<span style="color:#cbd5e1;margin:0 1px;">·</span>` +
        `<span style="color:${_scColor(d.rr_action)}">${_sc(d.rr_action)}</span>`;
      subLine.dataset.filled = '1';
    }

    // Look up row price for the tooltip header.
    const rowData = state.rows.find(r => r.tos_symbol === sym);
    const lastPrice = rowData && rowData.last_price != null ? rowData.last_price : null;
    const priceHtml = lastPrice != null
      ? `<span style="margin-left:auto;font-size:12px;font-weight:700;color:#0f172a;">${fmtUsd(lastPrice)}</span>`
      : '';
    const _rrHDisp = actionDisplay(d.action || rowData?.rr_action || '');
    const _rrHCode = actionText(_rrHDisp);
    const _rrHDesc = _rrHDisp.label || '';

    const row = (label, val, color) =>
      `<div style="display:flex;justify-content:space-between;gap:12px;">
         <span style="color:#475569;white-space:nowrap;">${label}</span>
         <span style="font-weight:600;color:${color || '#0f172a'};text-align:right;">${val}</span>
       </div>`;
    const rowScore = (label, score, desc) => {
      const sc = score != null ? score : null;
      const scCol = sc == null ? '#94a3b8' : sc > 0 ? '#16a34a' : sc < 0 ? '#dc2626' : '#64748b';
      const scBg  = sc == null ? '#f8fafc' : sc > 0 ? '#f0fdf4' : sc < 0 ? '#fef2f2' : '#f8fafc';
      const scBdr = sc == null ? '#e2e8f0' : sc > 0 ? '#bbf7d0' : sc < 0 ? '#fecaca' : '#e2e8f0';
      return `<div style="display:flex;align-items:baseline;gap:6px;margin-bottom:5px;">
        <span style="font-size:9px;font-weight:700;color:#475569;text-transform:uppercase;letter-spacing:0.04em;white-space:nowrap;">${label}</span>
        <span style="font-size:11px;color:${scCol};line-height:1.3;text-align:right;margin-left:auto;">${desc || '—'}</span>
      </div>`;
    };
    const sec = label =>
      `<div style="font-size:9px;text-transform:uppercase;letter-spacing:0.5px;color:#94a3b8;margin:5px 0 2px;">${label}</div>`;
    const shortDesc = (short, desc) => {
      const sHtml = short ? `<span style="font-weight:700;">${escapeHtml(short)}</span>` : '';
      const dPart = (desc && desc !== short) ? escapeHtml(desc) : '';
      return [sHtml, dPart].filter(Boolean).join(': ') || escapeHtml(desc) || '—';
    };

    // ── QR decision path ─────────────────────────────────────────────────────
    // qf/qk/qo are the stored seq values (QF/QK/QO from PARM_LOOKUP_SQL).
    // qr is the ground-truth stored score (QR from Pass 2, which uses the
    // atomic-input QE — potentially a different source than PARM_LOOKUP_SQL QF).
    // Drive the path display from qr (ground truth) with qf/qk/qo as context.
    const qf = d.tn_td_action, qk = d.bb_action, qo = d.rr_action, qr = d.final_score;
    const step = (indent, label, val, note, active) => {
      const pad = '&nbsp;'.repeat(indent * 3);
      const col = active ? '#0f172a' : '#94a3b8';
      const valCol = val < 0 ? '#dc2626' : val > 0 ? '#16a34a' : '#64748b';
      const arrow = active ? '<span style="color:#4338ca;font-weight:700;">→</span>' : '<span style="color:#cbd5e1;">→</span>';
      return `<div style="font-family:monospace;font-size:10px;color:${col};line-height:1.7;">
        ${pad}${label} <span style="font-weight:700;color:${valCol};">${val != null ? val : '—'}</span>
        ${arrow} <span style="color:${active?'#475569':'#cbd5e1'};font-style:italic;">${note}</span>
      </div>`;
    };

    let decisionHtml = '';
    if (qr != null) {
      // Determine which driver caused qr, using qr as ground truth.
      // qf < 0 means Trend/Trade was bearish and should have driven qr = qf.
      // qk < 0 (with qf > 0) means BB was bearish and should have driven qr = qk.
      // Otherwise qr should equal qo (RR signal).
      if (qf != null && qf < 0 && qr < 0) {
        // Trend/Trade bearish wins — consistent with qr.
        decisionHtml = step(0, 'Trend/Trade (QF)', qf, 'bearish → wins', true);
      } else if (qf != null && qf > 0 && qk != null && qk < 0 && qr < 0) {
        // BB bearish wins over bullish Trend/Trade — consistent with qr.
        decisionHtml = step(0, 'Trend/Trade (QF)', qf, 'bullish → check BB', true);
        decisionHtml += step(1, 'BB Range Streak (QK)', qk, 'bearish → wins', true);
      } else if (qf != null && qf > 0 && (qk == null || qk >= 0)) {
        // Should be RR path.  Show it, but flag if qr diverges from qo
        // (can happen when the Pass-2 QE source differs from PARM_LOOKUP_SQL QF).
        const rrNote = (qo != null && qr != null && qo !== qr)
          ? 'QO=' + qo + ' but score overridden (see Score)'
          : '→ Score';
        decisionHtml = step(0, 'Trend/Trade (QF)', qf, 'bullish → check BB', true);
        decisionHtml += step(1, 'BB Range Streak (QK)', qk != null ? qk : 0, 'not bearish → use RR', true);
        decisionHtml += step(2, 'RR (QO)', qo, rrNote, true);
      } else if (qr < 0) {
        // qr is negative but QF path doesn't clearly explain it — show QF as context.
        decisionHtml = step(0, 'Trend/Trade (QF)', qf, qf != null && qf < 0 ? 'bearish → wins' : 'see score', true);
      } else {
        // Neutral / no path
        if (qf != null) decisionHtml = step(0, 'Trend/Trade (QF)', qf, 'neutral → null', true);
      }
    } else if (qf != null) {
      // No stored score yet — reconstruct from qf/qk/qo as before.
      if (qf < 0) {
        decisionHtml = step(0, 'Trend/Trade (QF)', qf, 'bearish → wins', true);
      } else if (qf > 0) {
        decisionHtml = step(0, 'Trend/Trade (QF)', qf, 'bullish → check BB', true);
        if (qk != null) {
          if (qk < 0) {
            decisionHtml += step(1, 'BB Range Streak (QK)', qk, 'bearish → wins', true);
          } else {
            decisionHtml += step(1, 'BB Range Streak (QK)', qk, 'not bearish → use RR', true);
            decisionHtml += step(2, 'RR (QO)', qo, '→ Score', true);
          }
        }
      } else {
        decisionHtml = step(0, 'Trend/Trade (QF)', qf, 'neutral → null', true);
      }
    }

    tip.innerHTML = `
      <div style="font-weight:700;color:#0f172a;margin-bottom:6px;border-bottom:1px solid #e2e8f0;padding-bottom:4px;display:flex;align-items:baseline;gap:6px;">
        <span>${escapeHtml(sym)}</span>
        ${_rrHCode && _rrHCode !== '--' ? `<span class="act-badge ${(_rrHDisp.colorCls || 'act-neutral') + '-tint'}">${escapeHtml(_rrHCode)}</span>` : ''}
        ${_rrHDesc ? `<span style="font-size:10px;font-weight:400;color:#475569;">${escapeHtml(_rrHDesc)}</span>` : ''}
        ${priceHtml}
      </div>
      ${rowData?.rr_why ? `${sec('Why this signal')}<div style="font-size:11px;color:#0f172a;line-height:1.4;margin-bottom:4px;max-width:280px;">${_whyHtml(rowData.rr_why)}${_techCostNote(rowData) ? `<div style="margin-top:3px;color:#475569;">${escapeHtml(_techCostNote(rowData))}</div>` : ''}</div>` : ''}
      ${rowScore('Trend/Trade',    d.trend_trade, shortDesc(null, rowData?.tn_td_desc || d.tn_td_desc))}
      ${rowScore('BB Range Streak', d.bb_streak,  shortDesc(null, rowData?.bb_desc   || d.bb_desc))}
      ${(()=>{ const _z=rowData?.rr_bull_bear?(rowData.rr_bull_bear==='B'?'Bull Up':'Bull Side Ways'):''; const _zc=rowData?.rr_bull_bear==='B'?'#16a34a':'#f59e0b'; return rowScore(`RR${_z?` <span style="font-size:8px;font-weight:400;text-transform:none;color:${_zc};">${_z}</span>`:''}`,d.rr_action,shortDesc(null,d.rr_desc)); })()}
      ${sec('Decision Path')}
      ${decisionHtml}
      <div style="margin-top:3px;font-size:11px;font-weight:700;color:${scoreCol(qr)};">Score = ${qr != null ? qr : '—'} → ${d.action || '—'}</div>
      ${sec('Levels' + (lastPrice != null ? ' · Price ' + fmtUsd(lastPrice) : ''))}
      ${row('Trade',   fmt2(d.trade), '#ea580c')}
      ${row('Trend',   fmt2(d.trend), '#6366f1')}
      ${row('TRR',     fmt2(d.trr),   '#16a34a')}
      ${row('LRR',     fmt2(d.lrr),   '#16a34a')}
      ${sec('Indices')}
      ${row('TRR Idx', d.trr_idx != null ? String(d.trr_idx) : '—', scoreCol(d.trr_idx))}
      ${row('MRR Idx', d.mrr_idx != null ? String(d.mrr_idx) : '—', scoreCol(d.mrr_idx))}
      ${row('LRR Idx', d.lrr_idx != null ? String(d.lrr_idx) : '—', scoreCol(d.lrr_idx))}`;

    const rect = ic.getBoundingClientRect();
    tip.style.display = 'block';
    const tipW = tip.offsetWidth;
    let left = rect.left - tipW - 8;
    if (left < 4) left = rect.right + 8;
    tip.style.left = left + 'px';
    tip.style.top  = Math.min(rect.top, window.innerHeight - tip.offsetHeight - 8) + 'px';
  });

  body.addEventListener('mouseout', (e) => {
    if (e.relatedTarget && e.relatedTarget.closest('.rr-main-ic')) return;
    tip.style.display = 'none';
  });
}
