/* Portfolio page logic */

const state = {
  date: null,
  rows: [],
  filtered: [],
  accountMap: {},
  accountList: [],
  accountExpanded: false,
  graphsExpanded: true,   // #trendsPanel is visible by default (no inline display:none in HTML)
  summary: null,  // Cache summary response so filters can re-render tiles without re-fetching
  groups: {},     // { groupName: [accountTag, ...] } from /api/portfolio/groups
  groupDescriptions: {},  // { groupName: group_desc } — display label wherever a group code is shown
  filters: {
    group: '',
    source: '',
    account: '',
    consolidated: false,
    latestPrices: false,
    search: '',
    limitStatus: '',
    catAxis: 'sector',
    catValue: '',
  },
  sort: {
    column: 'symbol',
    direction: 'asc',
  },
  chart: null,
  // TASK_139 -- Set of symbols qualifying for the current Category filter
  // (catAxis/catValue), or null when no category filter is active. Symbol-
  // only (not symbol+account) because a symbol's sector/asset_class/style is
  // the same across every account that holds it -- and because /api/portfolio
  // formats Fidelity account strings with a " (short_name)" suffix that the
  // exposure-detail endpoint's raw hist_f.account_name does not, so an exact
  // symbol+account match would silently miss every Fidelity row.
  categorySymbols: null,
};
const $ = (id) => document.getElementById(id);

// Chart.js instances for the Trends panel (destroyed before re-render)
const _trendCharts = { value: null, daily: null, cum: null };
const _sparkCharts = {};   // keyed by account name

// Day Change bar color for a still-pending CST/FT estimate (etl/mark_sales.py
// -> drv_realized_gain_estimate) -- deliberately NOT green/red-by-sign like
// every other bar, so a provisional figure reads as visually distinct at a
// glance instead of blending in as a confirmed gain/loss. Matches .pill-est.
const ESTIMATE_BAR_COLOR = 'rgba(90,62,168,0.85)';

// Applies the same "today" override to a /api/portfolio/trends response's
// day_change/cumulative_pl arrays that both the compact Trends panel
// (renderTrendCharts) and its expanded modal (openTrendModal) need:
//   1. Real+estimate fallback (getEffectiveSummaryEntry() -- same filtered
//      "today" figure the KPI tiles show; /api/portfolio/summary's
//      today_gain_dollar already blends real cs_sold_move with the
//      etl/mark_sales.py provisional estimate when no CST/FT is loaded yet).
//   2. Live-intraday re-pricing on top when "Use latest prices" is on
//      (supersedes the estimate flag -- it's a different, more current
//      "not final" number with its own 🔴 indicator).
// Never mutates `data` -- returns fresh arrays. estBarIdx is the index of
// the rightmost bar when it's still a pending CST/FT estimate, else -1.
function _applyTodayOverride(data) {
    const dayArr = (data.day_change || []).slice();
    const cum    = (data.cumulative_pl || []).slice();
    let dates    = (data.dates || []).slice();
    let estBarIdx = -1, liveIdx = -1;
    // 2026-10-19, user-directed: when "Use latest prices" is on and quotes are newer than the last CS/F snapshot,
    // the live day is its OWN provisional bar (dated the quote day); the snapshot day's bar is left as it is.
    // 2026-10-10, user-directed: otherwise the rightmost bar is Today's CHANGE (account
    // value change, same number as the header / account table), with its
    // breakdown in the hover. Earlier bars stay profit-only (the trends
    // endpoint has no per-day flow data), so the cum line = history of profit
    // + today's full value change.
    let tipLines = null;
    if (cum.length && data.dates && data.dates.length === cum.length) {
        const lastIdx = cum.length - 1;
        const lastTrendsDate = data.dates[lastIdx];
        // Skip entirely when the user has selected a Portfolio snapshot date
        // older than this trends series -- examining history, not "today".
        const userInPast = state.date && lastTrendsDate && state.date < lastTrendsDate;
        const live = (state.filters && state.filters.latestPrices && state.latestSummary && state.latestSummary.live_date)
            ? { date: state.latestSummary.live_date, today: Number(state.latestSummary.today_gain_dollar || 0) }
            : (state.liveTrend || null);
        if (!userInPast && live) {
            const newDay = live.today;
            dates.push(live.date);
            dayArr.push(newDay);
            cum.push((cum[lastIdx] || 0) + newDay);
            liveIdx = dayArr.length - 1;
            estBarIdx = liveIdx;
            tipLines = ['Live: shares held at the last CS/F snapshot x (current price minus that snapshot close)',
                        'Sold shares and dividends for this day are not included until the transaction files load.'];
        } else if (!userInPast) {
            const entry = getEffectiveSummaryEntry();
            if (entry && entry.today_gain_dollar != null) {
                const _t = todayChange(entry);
                const newDay = _t.val;
                if (_t.has) tipLines = todayTip(entry).split(String.fromCharCode(10)).concat(['Earlier bars show profit only (no deposits/trades).']);
                const origDay = Number(dayArr[lastIdx] || 0);
                dayArr[lastIdx] = newDay;
                cum[lastIdx] = (cum[lastIdx] || 0) - origDay + newDay;
                if (Number(entry.today_gain_estimate_dollar || 0) !== 0) estBarIdx = lastIdx;
            }
        }
    }
    return { dayArr, cum, estBarIdx, tipLines, dates, liveIdx };
}

let _lastTrendData = null;

// 2026-10-19, user-directed: the P/L graph shows today's live P/L whenever quotes are newer than the last CS/F snapshot,
// whether or not "Use latest prices" is on (the Dashboard widget works the same way). Uses /api/portfolio/summary's
// live layer, narrowed to the Account / Source / Group filters; skipped under a Category filter (the summary cannot split by symbol).
async function computeLiveTrend() {
    try {
        if (state.filters.catValue || (state.categorySymbols && state.categorySymbols.size)) return null;
        const sm = await fetchJson('/api/portfolio/summary?latest_prices=true' + (state.date ? '&date=' + encodeURIComponent(state.date) : ''));
        if (!sm || sm.pricing !== 'live' || !sm.live_date) return null;
        let rows = sm.by_account || [];
        const f = state.filters;
        if (f.account) rows = rows.filter(a => a.account === f.account);
        if (f.source)  rows = rows.filter(a => a.source === f.source);
        if (f.group && !f.account) { const tags = state.groups[f.group] || []; rows = rows.filter(a => tags.includes(a.account_tag)); }
        if (!rows.length) return null;
        return { date: sm.live_date, today: rows.reduce((t, a) => t + Number(a.today_gain_dollar || 0), 0) };
    } catch (e) { return null; }
}

async function loadTrends() {
    const periodEl = $('trendsPeriod');
    const period = (periodEl && periodEl.value) || 'mtd';
    const params = new URLSearchParams({ period });
    if (state.filters.account) params.set('account', state.filters.account);
    if (state.filters.source)  params.set('source',  state.filters.source);
    // TASK_139 -- Category filter narrows the Trends charts too, not just
    // the grid: /api/portfolio/trends?symbols=... restricts every series
    // (account_value/day_change/cumulative_pl/per_account) to just these
    // symbols' positions, and drops the cashflow-injection step server-side
    // (a deposit isn't attributable to one category).
    if (state.categorySymbols && state.categorySymbols.size) {
      params.set('symbols', Array.from(state.categorySymbols).join(','));
    }
    if (state.filters.group && !state.filters.account) params.set('group', state.filters.group);
    let data;
    try {
        data = await fetchJson('/api/portfolio/trends?' + params.toString());
    } catch (e) {
        console.warn('loadTrends failed:', e);
        return;
    }
    _lastTrendData = data;
    state.liveTrend = await computeLiveTrend();
    renderTrendCharts(data);
    renderSparklines(data);
    const rngEl = $('trendsRange');
    if (rngEl && data && data.dates && data.dates.length) {
        rngEl.textContent = data.dates[0] + ' → ' + data.dates[data.dates.length - 1];
    } else if (rngEl) {
        rngEl.textContent = '(no data in period)';
    }
}

// 2026-10-24, user-directed: mark the highest and lowest point on the Account Value line (dot + "Peak $1,056k" / "Low $1,028k").
function peakLowPlugin(values, fontPx) {
    return {
        id: 'peakLow',
        afterDatasetsDraw(chart) {
            let hi = -1, lo = -1;
            (values || []).forEach((v, i) => {
                if (v == null || !isFinite(Number(v))) return;
                if (hi < 0 || v > values[hi]) hi = i;
                if (lo < 0 || v < values[lo]) lo = i;
            });
            if (hi < 0 || hi === lo) return;
            let cur = values.length - 1;
            while (cur >= 0 && (values[cur] == null || !isFinite(Number(values[cur])))) cur--;
            const pts = chart.getDatasetMeta(0).data;
            const area = chart.chartArea;
            const ctx = chart.ctx;
            const fmtK = v => '$' + Math.round(v / 1000).toLocaleString() + 'k';
            ctx.save();
            ctx.font = 'bold ' + fontPx + 'px sans-serif';
            // "Now" = the latest point; when it IS the peak/low, that label just says so instead of drawing a second one.
            const marks = [[hi, 'Peak', '#1c6c30', 'bottom', -6], [lo, 'Low', '#b21f1f', 'top', 6]];
            const curMark = marks.find(m => m[0] === cur);
            if (curMark) curMark[1] += ' (now)';
            else if (cur >= 0) marks.push([cur, 'Now', '#7F77DD', 'bottom', -6]);
            marks.forEach(([i, name, col, base, dy]) => {
                const p = pts[i];
                if (!p) return;
                const text = name + ' ' + fmtK(values[i]);
                const w = ctx.measureText(text).width;
                const x = Math.min(Math.max(p.x, area.left + w / 2), area.right - w / 2);
                ctx.fillStyle = col;
                ctx.beginPath(); ctx.arc(p.x, p.y, 3.5, 0, Math.PI * 2); ctx.fill();
                ctx.textAlign = 'center'; ctx.textBaseline = base;
                ctx.fillText(text, x, p.y + dy);
            });
            ctx.restore();
        },
    };
}

// Hover note: accounts with no snapshot that day, shown at their previous value.
function carriedNote(items) {
    const lab = items && items[0] ? String(items[0].label || '') : '';
    const cf = (_lastTrendData && _lastTrendData.carried_forward) || {};
    const a = cf[lab.slice(0, 10)];
    return a && a.length ? ['', '⚠ No data this day for:'].concat(a.map(x => '• ' + x + ' (previous value carried forward)')) : [];
}

function renderTrendCharts(data) {
    if (typeof Chart === 'undefined') return;
    const labels = data.dates || [];
    const colorPos = '#1c6c30', colorNeg = '#b21f1f', colorAcc = '#7F77DD';
    const yTick = (v) => Math.abs(v) >= 1000
        ? '$' + (Math.round(v / 100) / 10).toFixed(1) + 'k'
        : '$' + Math.round(v);
    // After Chart.js lays out the chart, copy the right Y-axis gutter width
    // onto a header div so the last value in the header lines up with the
    // plot-area's right edge (instead of running past it to the canvas edge).
    function syncHeaderPadding(headerId) {
        return {
            afterLayout(chart) {
                const el = document.getElementById(headerId);
                if (!el) return;
                // For right-positioned axes, chart.chartArea.right is where
                // the data plot ends. chart.width is canvas total width.
                const pad = Math.max(0, chart.width - chart.chartArea.right);
                el.style.paddingRight = pad + 'px';
            }
        };
    }
    // Compact charts show dates as mm/dd (labels arrive as YYYY-MM-DD); tooltips and the expanded popup keep the full date.
    const mmdd = function (val) {
        const l = String(this.getLabelForValue(val));
        return /^\d{4}-\d{2}-\d{2}/.test(l) ? l.slice(5, 7) + '/' + l.slice(8, 10) : l;
    };
    // Account Value chart options: NO legend, x-axis ticks visible, Y on right
    const baseOpts = {
        responsive: true, maintainAspectRatio: false,
        layout: { padding: { top: 16, bottom: 16 } },
        plugins: {
            legend:  { display: false },
            tooltip: { enabled: true, mode: 'index', intersect: false, callbacks: { afterBody: carriedNote } },
        },
        scales: {
            x: { display: true,
                 ticks: { font: { size: 9 }, color: '#666',
                          maxRotation: 0, autoSkip: true, maxTicksLimit: 6, callback: mmdd },
                 grid:  { display: false } },
            y: { type: 'linear', position: 'right', display: true,
                 ticks: { font: { size: 9 }, color: '#666', callback: yTick },
                 grid:  { color: 'rgba(0,0,0,0.06)' } },
        },
        elements: { point: { radius: 0 } },
    };
    if (_trendCharts.value) _trendCharts.value.destroy();
    _trendCharts.value = new Chart($('chTrendValue'), {
        type: 'line',
        data: { labels, datasets: [{
            label: 'Account Value',
            data: data.account_value || [], borderColor: colorAcc,
            backgroundColor: 'rgba(127,119,221,0.12)', fill: true,
            borderWidth: 2, tension: 0.25,
        }] },
        options: baseOpts,
        plugins: [syncHeaderPadding('ovValueHeader'), peakLowPlugin(data.account_value, 9)],
    });
    // Combined Cumulative P&L (line) + Day Change (thin bars overlay)
    if (_trendCharts.daily) _trendCharts.daily.destroy();
    if (_trendCharts.cum)   _trendCharts.cum.destroy();
    const { dayArr, cum, estBarIdx, tipLines, dates: ovDates, liveIdx } = _applyTodayOverride(data);
    const ovCumEstFlag = estBarIdx >= 0;
    // lastCum / cumColor computed AFTER the override so the line color and
    // overlay label both reflect the new rightmost value.
    const lastCum  = cum.length ? cum[cum.length - 1] : 0;
    const cumColor = lastCum >= 0 ? colorPos : colorNeg;
    const _lastCum = lastCum;  // kept for compatibility with _finalCum below
    const combinedOpts = {
        responsive: true, maintainAspectRatio: false,
        layout: { padding: { top: 12, bottom: 12 } },
        plugins: {
            legend:  { display: false },
            tooltip: { enabled: true, mode: 'index', intersect: false,
                callbacks: { label(ctx) {
                    const v = fmtUsd(ctx.parsed.y);
                    const isEst = estBarIdx >= 0 && ctx.dataIndex === estBarIdx
                        && ctx.dataset.label === 'Day Change';
                    return ctx.dataset.label + ': ' + v + (isEst ? (liveIdx >= 0 ? ' (live, provisional)' : ' (pending CST/FT estimate)') : '');
                },
                afterBody(items) {
                    const i = items && items[0] ? items[0].dataIndex : -1;
                    return (tipLines && i === dayArr.length - 1) ? [''].concat(tipLines) : [];
                } } },
        },
        scales: {
            x:  { display: true,
                  ticks: { font: { size: 9 }, color: '#666',
                           maxRotation: 0, autoSkip: true, maxTicksLimit: 6, callback: mmdd },
                  grid:  { display: false } },
            y:  { type: 'linear', position: 'right', display: true,
                  ticks: { font: { size: 9 }, color: '#666', callback: yTick },
                  grid:  { color: 'rgba(0,0,0,0.06)' } },
            y1: { type: 'linear', position: 'left', display: true,
                  ticks: { font: { size: 9 }, color: '#888', callback: yTick },
                  grid:  { drawOnChartArea: false } },
        },
        elements: { point: { radius: 0 } },
    };
    _trendCharts.cum = new Chart($('chTrendCum'), {
        type: 'bar',
        data: { labels: ovDates, datasets: [
            // Thin Day Change bars on the secondary axis (left).
            // order:0 puts bars on top so they're never hidden by the line stroke.
            { type: 'bar', label: 'Day Change', data: dayArr,
              backgroundColor: dayArr.map((v, i) => i === estBarIdx
                  ? ESTIMATE_BAR_COLOR
                  : (v >= 0 ? 'rgba(28,108,48,0.85)' : 'rgba(178,31,31,0.85)')),
              borderWidth: 0,
              barPercentage: 0.45, categoryPercentage: 0.7,
              yAxisID: 'y1', order: 0 },
            // Cumulative P&L line on the primary axis (right). fill:false so
            // the line's translucent area doesn't cover the bars underneath.
            { type: 'line', label: 'Cumulative P&L', data: cum,
              borderColor: cumColor,
              backgroundColor: lastCum >= 0 ? 'rgba(28,108,48,0.10)' : 'rgba(178,31,31,0.10)',
              fill: false, borderWidth: 2, tension: 0.25,
              yAxisID: 'y', order: 1 },
        ] },
        options: combinedOpts,
        plugins: [syncHeaderPadding('ovCumHeader'), {
            // 2026-10-24, user-directed: Day Change bars labelled in whole $K (9k, -3k, 0k); skipped when too many bars to read.
            id: 'barKLabels',
            afterDatasetsDraw(chart) {
                const bars = chart.getDatasetMeta(0).data;
                if (bars.length > 31) return;
                const ctx = chart.ctx;
                ctx.save();
                ctx.font = '9px sans-serif'; ctx.textAlign = 'center';
                bars.forEach((bar, i) => {
                    const v = Number(dayArr[i]);
                    if (!isFinite(v)) return;
                    // 2026-10-28, user: under $1k shows the dollar amount ($99, -$461) instead of rounding to 0k.
                    const txt = Math.abs(v) < 1000 ? (v < 0 ? '-$' : '$') + Math.round(Math.abs(v)) : Math.round(v / 1000) + 'k';
                    ctx.fillStyle = v >= 0 ? colorPos : colorNeg;
                    ctx.textBaseline = v >= 0 ? 'bottom' : 'top';
                    ctx.fillText(txt, bar.x, v >= 0 ? bar.y - 2 : bar.y + 2);
                });
                ctx.restore();
            },
        }],
    });
    // Update the Cum overlay label in the chart header
    // Prefer the post-override cumulative if present (latest-prices toggle).
    const _finalCum = (typeof _lastCum === 'number') ? _lastCum : lastCum;
    const ovCumEl = $('ovCum');
    if (ovCumEl) {
        ovCumEl.innerHTML = escapeHtml((_finalCum >= 0 ? '+' : '') + fmtUsd(_finalCum))
            + (ovCumEstFlag ? ' <span class="pill pill-est" title="Includes a pending CST/FT estimate for today">*</span>' : '');
        ovCumEl.className   = gainClass(_finalCum);
    }
}

function renderSparklines(data) {
    if (typeof Chart === 'undefined') return;
    const colorPos = '#1c6c30', colorNeg = '#b21f1f';
    // Walk every spark-canvas-{acct} created by the by-account renderer
    Object.keys(_sparkCharts).forEach(k => { try { _sparkCharts[k].destroy(); } catch (e) {} });
    document.querySelectorAll('canvas[data-spark-acct]').forEach(c => {
        const acct = c.getAttribute('data-spark-acct');
        const series = (data.per_account || {})[acct] || [];
        const nonNullCount = series.filter(v => v != null).length;
        // A line needs 2+ points to draw a segment. An account newly added
        // to tracking (e.g. one snapshot ever) has 0-1 real points in most
        // date ranges — Chart.js silently renders nothing, which reads as a
        // bug rather than "not enough history yet". Show an explicit
        // placeholder instead of a blank canvas.
        const wrap = c.closest('div');
        if (nonNullCount < 2) {
            c.style.display = 'none';
            if (wrap && !wrap.querySelector('.spark-no-data')) {
                const note = document.createElement('span');
                note.className = 'spark-no-data';
                note.title = 'Not enough tracked history yet to chart a trend for this account';
                note.style.cssText = 'font-size:10px; color:var(--text-3,#999); cursor:help;';
                note.textContent = 'too new';
                wrap.appendChild(note);
            }
            return;
        } else {
            c.style.display = '';
            const note = wrap && wrap.querySelector('.spark-no-data');
            if (note) note.remove();
        }
        const last = series.length ? series[series.length - 1] : null;
        const first = series.length ? series[0] : null;
        const trendUp = (last != null && first != null) ? (last >= first) : true;
        const color = trendUp ? colorPos : colorNeg;
        _sparkCharts[acct] = new Chart(c, {
            type: 'line',
            data: { labels: series.map((_, i) => i),
                    datasets: [{ data: series, borderColor: color,
                                 backgroundColor: color + '22',
                                 fill: true, borderWidth: 1.5, tension: 0.25,
                                 pointRadius: 0 }] },
            options: { responsive: true, maintainAspectRatio: false,
                       plugins: { legend: { display: false }, tooltip: { enabled: false } },
                       scales: { x: { display: false }, y: { display: false } } },
        });
    });
}



let _trendModalChart = null;

function openTrendModal(key, title) {
    if (!_lastTrendData) return;
    const colorPos = '#1c6c30', colorNeg = '#b21f1f', colorAcc = '#7F77DD';
    const labels = _lastTrendData.dates || [];

    let modalLabels = null, modalLiveIdx = -1, dataset, type, yPos = 'right', combined = null, modalEstBarIdx = -1, modalTip = null, modalLastIdx = -1;
    if (key === 'value') {
        dataset = { type: 'line',
                    data: _lastTrendData.account_value || [], borderColor: colorAcc,
                    backgroundColor: 'rgba(127,119,221,0.15)', fill: true,
                    borderWidth: 2, tension: 0.25, pointRadius: 0 };
        type = 'line';
    } else if (key === 'cum' || key === 'daily') {
        // Cumulative P&L (line, right axis) + Day Change (thin bars, left axis)
        // Same real+estimate/latest-prices override as the compact Trends
        // panel (_applyTodayOverride) -- _lastTrendData itself is always the
        // raw, un-overridden trends response (renderTrendCharts never
        // mutates it), so without this the expanded view silently reverted
        // to the plain broker-only figure.
        const _ov = _applyTodayOverride(_lastTrendData);
        const arr = _ov.dayArr, cum = _ov.cum;
        modalEstBarIdx = _ov.estBarIdx;
        modalLiveIdx = _ov.liveIdx;
        modalLabels = _ov.dates;
        modalTip = _ov.tipLines;
        modalLastIdx = arr.length - 1;
        const lastCum = cum.length ? cum[cum.length - 1] : 0;
        const cumColor = lastCum >= 0 ? colorPos : colorNeg;
        combined = [
            { type: 'bar', label: 'Day Change', data: arr,
              backgroundColor: arr.map((v, i) => i === modalEstBarIdx
                  ? ESTIMATE_BAR_COLOR
                  : (v >= 0 ? 'rgba(28,108,48,0.85)' : 'rgba(178,31,31,0.85)')),
              borderWidth: 0,
              barPercentage: 0.45, categoryPercentage: 0.7,
              yAxisID: 'y1', order: 0 },
            { type: 'line', label: 'Cumulative P&L', data: cum,
              borderColor: cumColor,
              backgroundColor: lastCum >= 0 ? 'rgba(28,108,48,0.10)' : 'rgba(178,31,31,0.10)',
              fill: false, borderWidth: 2, tension: 0.25, pointRadius: 0,
              yAxisID: 'y', order: 1 },
        ];
        type = 'bar';
    } else if (key === 'account') {
        // title is "Account Name — Market Value"; recover account from the prefix
        const acct = (title || '').split(' — ')[0];
        const series = (_lastTrendData.per_account || {})[acct] || [];
        const first = series.length ? series[0]  : null;
        const last  = series.length ? series[series.length - 1] : null;
        const up = (last != null && first != null) ? (last >= first) : true;
        const c = up ? colorPos : colorNeg;
        dataset = { type: 'line', data: series, borderColor: c,
                    backgroundColor: (up ? 'rgba(28,108,48,0.15)' : 'rgba(178,31,31,0.15)'),
                    fill: true, borderWidth: 2, tension: 0.25, pointRadius: 0 };
        type = 'line';
    } else {
        return;
    }

    const sub = _lastTrendData.start && _lastTrendData.end
        ? _lastTrendData.start + ' → ' + _lastTrendData.end
        : '';
    $('trendModalTitle').textContent = title;
    $('trendModalSub').textContent   = sub
        + (modalEstBarIdx >= 0 ? '  •  purple bar = pending CST/FT estimate, not yet confirmed' : '');
    // Same header numbers as the compact chart (Total/Cash/Market/Cost, or Today's Change/Realized/Cum), copied live from it.
    const statsEl = $('trendModalStats');
    const statsSrc = $(key === 'value' ? 'ovValueHeader' : (key === 'cum' || key === 'daily') ? 'ovCumHeader' : '');
    if (statsEl) {
        statsEl.innerHTML = '';
        if (statsSrc) {
            const c = statsSrc.cloneNode(true);
            c.removeAttribute('id'); c.style.paddingRight = '0';
            c.querySelectorAll('[id]').forEach(e => e.removeAttribute('id'));
            statsEl.appendChild(c);
        }
        statsEl.style.display = statsSrc ? '' : 'none';
    }
    $('trendModalBackdrop').style.display = 'flex';

    if (_trendModalChart) { _trendModalChart.destroy(); _trendModalChart = null; }
    const yTick = (v) => Math.abs(v) >= 1000
        ? '$' + (Math.round(v / 100) / 10).toFixed(1) + 'k'
        : '$' + Math.round(v);
    const modalScales = combined
        ? {
            x:  { display: true,
                  ticks: { font: { size: 10 }, color: '#666',
                           maxRotation: 0, autoSkip: true, maxTicksLimit: 12 },
                  grid: { display: false } },
            y:  { type: 'linear', position: 'right', display: true,
                  ticks: { font: { size: 10 }, color: '#666', callback: yTick },
                  grid: { color: 'rgba(0,0,0,0.06)' } },
            y1: { type: 'linear', position: 'left',  display: true,
                  ticks: { font: { size: 10 }, color: '#888', callback: yTick },
                  grid: { drawOnChartArea: false } },
          }
        : {
            x: { display: true,
                 ticks: { font: { size: 10 }, color: '#666',
                          maxRotation: 0, autoSkip: true, maxTicksLimit: 12 },
                 grid: { display: false } },
            y: { type: 'linear', position: yPos, display: true,
                 ticks: { font: { size: 10 }, color: '#666', callback: yTick },
                 grid: { color: 'rgba(0,0,0,0.06)' } },
          };
    const modalBarVals = combined ? combined[0].data : [];
    _trendModalChart = new Chart($('trendModalCanvas'), {
        type,
        plugins: key === 'value' ? [peakLowPlugin(_lastTrendData.account_value, 11)] : combined ? [{
            // Day Change bars labelled in whole $K (same as the compact chart); wider chart allows more bars.
            id: 'barKLabels',
            afterDatasetsDraw(chart) {
                const bars = chart.getDatasetMeta(0).data;
                if (bars.length > 60) return;
                const ctx = chart.ctx;
                ctx.save();
                ctx.font = '10px sans-serif'; ctx.textAlign = 'center';
                bars.forEach((bar, i) => {
                    const v = Number(modalBarVals[i]);
                    if (!isFinite(v)) return;
                    // 2026-10-28, user: under $1k shows the dollar amount ($99, -$461) instead of rounding to 0k.
                    const txt = Math.abs(v) < 1000 ? (v < 0 ? '-$' : '$') + Math.round(Math.abs(v)) : Math.round(v / 1000) + 'k';
                    ctx.fillStyle = v >= 0 ? colorPos : colorNeg;
                    ctx.textBaseline = v >= 0 ? 'bottom' : 'top';
                    ctx.fillText(txt, bar.x, v >= 0 ? bar.y - 2 : bar.y + 2);
                });
                ctx.restore();
            },
        }] : [],
        data: { labels: modalLabels || labels, datasets: combined ? combined : [dataset] },
        options: {
            responsive: true, maintainAspectRatio: false,
            layout: { padding: { top: 18, bottom: 18 } },
            plugins: {
                legend:  { display: false },
                tooltip: { enabled: true, mode: combined ? 'index' : 'nearest', intersect: false,
                    callbacks: (modalEstBarIdx >= 0 || modalTip) ? { label(ctx) {
                        const v = fmtUsd(ctx.parsed.y);
                        const isEst = ctx.dataIndex === modalEstBarIdx && ctx.dataset.label === 'Day Change';
                        return ctx.dataset.label + ': ' + v + (isEst ? (modalLiveIdx >= 0 ? ' (live, provisional)' : ' (pending CST/FT estimate)') : '');
                    },
                    afterBody(items) {
                        const i = items && items[0] ? items[0].dataIndex : -1;
                        return ((modalTip && i === modalLastIdx) ? [''].concat(modalTip) : []).concat(key === 'value' ? carriedNote(items) : []);
                    } } : (key === 'value' ? { afterBody: carriedNote } : undefined) },
            },
            scales: modalScales,
        },
    });
}

function closeTrendModal() {
    if (_trendModalChart) { _trendModalChart.destroy(); _trendModalChart = null; }
    const bd = $('trendModalBackdrop');
    if (bd) bd.style.display = 'none';
}

// fetchJson is provided by _common.js (window.fetchJson).

function fmtUsd(v, opts = {}) {
  if (v === null || v === undefined || v === '' || !isFinite(Number(v))) return '';
  const n = Number(v);
  const abs = Math.abs(n);
  let s;
  if (opts.compact && abs >= 1e6) {
    s = Math.abs(n / 1e6).toLocaleString(undefined,
        { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + 'M';
  } else if (opts.compact && abs >= 1e3) {
    s = Math.abs(n / 1e3).toLocaleString(undefined,
        { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + 'K';
  } else {
    s = abs.toLocaleString(undefined,
        { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  return (n < 0 ? '-$' : '$') + s;
}
function fmtPct(v, d = 2) {
  if (v === null || v === undefined || v === '' || !isFinite(Number(v))) return '';
  return (Number(v) >= 0 ? '+' : '') + Number(v).toFixed(d) + '%';
}
function fmtNum(v, d = 2) {
  if (v === null || v === undefined || v === '' || !isFinite(Number(v))) return '';
  return Number(v).toLocaleString(undefined, { maximumFractionDigits: d });
}
function gainClass(v) {
  if (v === null || v === undefined || v === '' || !isFinite(Number(v))) return 'gain-zero';
  const n = Number(v);
  if (n > 0) return 'gain-pos';
  if (n < 0) return 'gain-neg';
  return 'gain-zero';
}
// ---- Export current Positions view to CSV --------------------------------
// Copy the tickers in the current (filtered) view, de-duplicated, comma-separated.
async function copyTickers() {
  const seen = new Set(), syms = [];
  for (const r of (state.filtered || [])) {
    const t = r.symbol;
    if (t && !seen.has(t)) { seen.add(t); syms.push(t); }
  }
  if (!syms.length) { showStatus('No tickers to copy', 'info'); return; }
  const text = syms.join(',');
  let ok = false;
  try { if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); ok = true; } } catch (e) { /* fall back below */ }
  if (!ok) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      ok = document.execCommand('copy');
      document.body.removeChild(ta);
    } catch (e) { ok = false; }
  }
  if (ok) showStatus('Copied ' + syms.length + ' tickers', 'success');
  else showStatus('Copy failed: the browser blocked clipboard access', 'error');
}

function exportPositionsCsv() {
  const rows = state.filtered || [];
  // Match the column order shown in the on-screen grid.
  const headers = [
    'Account','Source','Symbol','Description','Qty',
    'AvgCost','LastPrice','MarketValue','CostBasis',
    'TodayGain$','TodayGain%','TotalGain$','TotalGain%',
    'PctOfAccount','PctOfTP','Sector','Action','LimitStatus','InMyList',
    'YTDGain$','MTDGain$',
  ];
  const fields = [
    'account','source','symbol','description','qty',
    'avg_cost','last_price','market_value','cost_basis',
    'today_gain_dollar','today_gain_pct','total_gain_dollar','total_gain_pct',
    'pct_of_account','pct_of_tp','sector','consolidated_action','limit_status','in_my_list',
    'ytd_gain_dollar','mtd_gain_dollar',
  ];
  // RFC 4180-style CSV escape: wrap every field in double quotes and
  // double any internal quotes. Handles commas, newlines, quotes safely.
  const esc = v => {
    if (v === null || v === undefined) return '""';
    return '"' + String(v).replace(/"/g, '""') + '"';
  };
  const lines = [headers.map(esc).join(',')];
  for (const r of rows) {
    lines.push(fields.map(f => esc(r[f])).join(','));
  }
  const csv = lines.join('\r\n');
  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  const date = state.date || new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `portfolio_${date}.csv`;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// escapeHtml is provided by _common.js (window.escapeHtml).

// ---- account groups (Group filter) ----
// Fetches once on load: which accounts (by short_name/tag) belong to each
// group, and which group should be pre-selected. Filtering itself happens
// client-side against the tag, same as every other filter on this screen —
// no backend query changes needed since account_tag is already on every row.
async function loadGroups() {
  try {
    const resp = await fetchJson('/api/portfolio/groups');
    state.groups = resp.groups || {};
    state.groupDescriptions = resp.descriptions || {};  // group_name -> group_desc, for display anywhere the group code shows
    const sel = $('groupFilter');
    if (!sel) return;
    sel.innerHTML = '<option value="">All Groups</option>';
    for (const g of Object.keys(state.groups).sort()) {
      const o = document.createElement('option');
      o.value = g; o.textContent = state.groupDescriptions[g] || g;
      sel.appendChild(o);
    }
    // 2026-10-24, user-directed: always open on "All Groups" (the server's saved default group is no longer pre-selected).
    state.filters.group = '';
    sel.value = '';
  } catch (e) {
    console.warn('loadGroups failed:', e);
  }
}

// ---- date picker ----
async function loadDates() {
  try {
    const dates = await fetchJson('/api/dates');
    console.log('Dates loaded:', dates);
    const sel = $('datePicker');
    sel.innerHTML = '';
    for (const d of dates) {
      const o = document.createElement('option');
      o.value = d; o.textContent = d;
      sel.appendChild(o);
    }
    state.date = dates[0] || null;
    console.log('State date set to:', state.date);
    if (state.date) {
      sel.value = state.date;
      await loadSummary();
      await loadPortfolio();
    }
  } catch (e) {
    console.error('Failed to load dates:', e);
    showStatus('Failed to load dates: ' + e.message, 'error');
  }
}

// ---- KPI tiles renderer ----

// ---- Cash-row detection -----------------------------------------------
// TASK_54: reads server-emitted is_cash flag (computed by the DB function
// is_cash() in baseline.sql). Falls back to client-side rules for rows
// that predate the migration or come from other endpoints.
function isCashRow(r) {
  if (!r) return false;
  // Prefer server-computed flag when present.
  if (r.is_cash !== undefined && r.is_cash !== null) return r.is_cash === true;
  // Fallback: reproduce the rules for older data / non-portfolio endpoints.
  const sym  = (r.symbol || '');
  const desc = (r.description || '').toUpperCase();
  const stype = (r.security_type || '');
  const src  = (r.source || '').toUpperCase();
  if (src === 'F') {
    return sym === 'SPAXX**' || desc.indexOf('HELD IN MONEY MARKET') >= 0;
  }
  if (src === 'CS') {
    return sym === 'Cash & Cash Investments' || stype === 'Cash and Money Market';
  }
  return false;
}

// ---- Latest-prices client-side aggregate override ----------------------
// When the "Use latest prices" toggle is on, /api/portfolio returns rows whose
// last_price / market_value / today_gain_dollar have been re-priced from
// drv_quote. We re-aggregate them here so the chart-header tiles (Market,
// Cost, Today's Gain, Cash, Total) reflect the same view as the per-row grid.
//
// Cash rows are split out so Market = sum(non-cash market_value) and
// Cash = sum(cash row market_value). Without that split, Market would
// double-count cash (it'd include SPAXX/Schwab cash) and the global
// cash tile would still add cash again on top — inflating Total.
function recomputeLatestSummary() {
  if (!state.filters.latestPrices) { state.latestSummary = null; return; }
  let mv = 0, tg = 0, cb = 0, cash = 0, liveDate = null;
  // Sum from state.filtered (what the grid is actually showing) so the
  // tile and the grid always match. Fall back to state.rows for the
  // brief moment before applyClientFilter() has populated filtered.
  const src = (state.filtered && state.filtered.length) ? state.filtered : state.rows;
  for (const r of src || []) {
    if (isCashRow(r)) {
      if (r.market_value != null) cash += Number(r.market_value);
      continue;
    }
    if (r.market_value     != null) mv += Number(r.market_value);
    if (r.today_gain_dollar!= null) tg += Number(r.today_gain_dollar);
    if (r.cost_basis       != null) cb += Number(r.cost_basis);
    if (r.live_date && (!liveDate || r.live_date > liveDate)) liveDate = r.live_date;
  }
  state.latestSummary = {
    live_date:         liveDate,
    market_value:      mv,
    today_gain_dollar: tg,
    cost_basis:        cb,
    cash_value:        cash,
    total_gain_dollar: mv - cb,
    total_gain_pct:    cb !== 0 ? ((mv - cb) / cb) * 100 : null,
  };
}

// Returns the summary entry to render, layering latestSummary overrides if on.
function effectiveSummary(base) {
  if (!base) return base;
  if (!state.filters.latestPrices || !state.latestSummary) return base;
  return Object.assign({}, base, state.latestSummary);
}

// ── 2026-10-09, user-directed: "Today's change" = account VALUE change
// (value now minus the previous snapshot) -- the broker's own day change only
// covers shares still held at the close, so it misses the move on shares sold
// during the day. Deposits/withdrawals are removed on the server
// (deposit_dollar); the leftover shows as a small "Δ" next to the
// number and as the last bullet of its tooltip. Entries without
// value_change_dollar (filtered category aggregates, live grid re-pricing)
// fall back to the old today_gain_dollar. The P&L trend chart keeps using
// today_gain_dollar (profit), not this.
function todayChange(e) {
  const has = e && e.value_change_dollar != null;
  return {
    has,
    val:  has ? Number(e.value_change_dollar) : Number((e && e.today_gain_dollar) || 0),
    pct:  has ? (e.value_change_pct != null ? Number(e.value_change_pct) : null)
              : (e && e.today_gain_pct != null ? Number(e.today_gain_pct) : null),
    diff: has && e.flow_diff_dollar != null ? Number(e.flow_diff_dollar) : null,
  };
}
function _sgnUsd(v) { return (v >= 0 ? '+' : '-') + fmtUsd(Math.abs(v)); }
function todayDiffHtml(e) {
  const t = todayChange(e);
  if (!t.has || t.diff == null || Math.abs(t.diff) < 0.5) return '';
  const lbl = e.txn_loaded ? 'unexplained' : 'trades/cash, txns pending';
  return ` <span style="font-size:10px; font-weight:400; color:#777;" title="${escapeHtml(todayTip(e))}">Δ ${_sgnUsd(t.diff)} ${lbl}</span>`;
}
function todayTip(e) {
  const t = todayChange(e);
  if (!t.has) return "Today's gain from the broker's day change (previous snapshot not available).";
  const est = Number(e.today_gain_estimate_dollar || 0) !== 0 ? ' (estimate)' : '';
  const L = ["Today's change = account value now − previous snapshot: " + _sgnUsd(t.val)];
  L.push('• Day gain on shares still held: ' + _sgnUsd(Number(e.held_gain_dollar || 0)));
  L.push('• Gain/loss on shares sold today: ' + _sgnUsd(Number(e.sold_move_dollar || 0)) + est);
  L.push('• Dividends / interest: ' + _sgnUsd(Number(e.div_int_dollar || 0)));
  const dep = Number(e.deposit_dollar || 0);
  if (Math.abs(dep) >= 0.5) L.splice(1, 0, '• Deposits / withdrawals left out: ' + _sgnUsd(dep));
  if (e.txn_loaded) {
    L.push('• Not explained (fees, price gaps, deposits not yet recorded): ' + _sgnUsd(Number(t.diff || 0)));
    L.push('Transactions loaded through ' + (e.txn_through || '?') + '.');
  } else {
    L.push('• Trades and cash flow not separated yet: ' + _sgnUsd(Number(t.diff || 0)));
    L.push('Transactions are loaded only through ' + (e.txn_through || '?') + ' — load the latest file to split this.');
  }
  return L.join('\n');
}

function renderKpiTiles(data) {
  // Render KPI tiles from a data object that may be the global summary or a by_account entry.
  // Both have the same shape: market_value, today_gain_dollar, today_gain_pct, ytd_gain_dollar, mtd_gain_dollar, cost_basis, positions.
  const safeSet = (id, text) => {
    const el = $(id);
    if (el) el.textContent = text;
    else console.warn('Missing element:', id);
  };
  const safeSetHtml = (id, html) => {
    const el = $(id);
    if (el) el.innerHTML = html;
    else console.warn('Missing element:', id);
  };
  const safeClass = (id, cls) => {
    const el = $(id);
    if (el) el.className = cls;
    else console.warn('Missing element:', id);
  };

  const mv  = data.market_value      || 0;
  const _tc = todayChange(data);
  const tg  = _tc.val;
  const cb  = data.cost_basis        || 0;
  const ytd = data.ytd_gain_dollar != null ? Number(data.ytd_gain_dollar) : null;
  const mtd = data.mtd_gain_dollar != null ? Number(data.mtd_gain_dollar) : null;

  // Total's "(%)" is % of TP (Total Portfolio) — measured against the
  // *global* unfiltered total (state.summary, unaffected by the current
  // account/source filter), e.g. filtering to one account shows that
  // account's share of the whole portfolio.
  const globalTotal = state.summary
    ? Number(state.summary.market_value || 0) + Number(state.summary.cash_value || 0)
    : 0;
  const pctOfTp = (v) => (globalTotal > 0) ? ` (${(v / globalTotal * 100).toFixed(1)}%)` : '';
  // Cash/Market's "(%)" is the local composition of what's currently shown —
  // % of *this filter's* Total (cash + market), not the global portfolio.
  const filteredTotal = mv + Number(data.cash_value || 0);
  const pctOfFiltered = (v) => (filteredTotal > 0) ? ` (${(v / filteredTotal * 100).toFixed(1)}%)` : '';

  safeSet('kpiMV', fmtUsd(mv));
  safeSet('kpiMVsub', cb ? 'cost ' + fmtUsd(cb, { compact: true }) : '');

  // Provisional-estimate markers (etl/mark_sales.py -> drv_realized_gain_estimate):
  // when part of Today's Gain / Realized Today is still a pending estimate
  // (no CST/FT loaded yet for a sale), flag it with a "*" + tooltip instead
  // of silently blending it in unmarked. Zero once the real number lands.
  const tgEst = Number(data.today_gain_estimate_dollar || 0);
  // 2026-12-15: trades marked Done that the positions file does not show yet are counted as an estimate (etl/done_overlay.py)
  const doneN = Number(data.done_trades_pending || 0);
  const doneTxt = doneN ? `Includes an estimate from ${doneN} trade${doneN === 1 ? '' : 's'} you marked Done (not in the positions file yet)` : '';
  const tgEstMark = (tgEst !== 0 || doneN)
    ? ` <span class="pill pill-est" title="${doneTxt || 'Includes ' + fmtUsd(tgEst) + ' pending CST/FT estimate'}">*</span>` : '';
  const rtEst = Number(data.realized_today_estimate_dollar || 0);
  const rtEstMark = (rtEst !== 0 || doneN)
    ? ` <span class="pill pill-est" title="${doneTxt || 'Includes ' + fmtUsd(rtEst) + ' pending CST/FT estimate'}">*</span>` : '';

  safeSetHtml('kpiToday', escapeHtml((tg >= 0 ? '+' : '') + fmtUsd(tg)) + tgEstMark);
  safeClass('kpiToday', 'kpi-value ' + gainClass(tg));
  safeClass('kpiTodayPct', 'kpi-sub ' + gainClass(_tc.pct));
  safeSet('kpiTodayPct', _tc.pct != null ? fmtPct(_tc.pct) : '');

  // Day Change: Schwab-style day change (currently held positions only,
  // excludes realized P&L from today's sales). Will equal Today's Gain
  // for F (Fidelity reports just day change) and differ for CS when there
  // were sales today.
  // Realized Today: FIFO realized P&L (for tax tracking). Today's Gain above
  // already matches Schwab via the API formula (day_chng + intraday-on-sold + DIV/INT),
  // so we no longer display a separate Day Change tile.
  const rt = data.realized_today_dollar != null ? Number(data.realized_today_dollar) : null;
  safeSetHtml('kpiRealizedToday', escapeHtml(rt != null ? (rt >= 0 ? '+' : '') + fmtUsd(rt) : '—') + rtEstMark);
  safeClass('kpiRealizedToday', 'kpi-value ' + gainClass(rt));

  safeSet('kpiCost', fmtUsd(cb));

  // ── Mirror the KPI numbers into the trend chart headers (Account Value
  //     and Daily Day Change). The old standalone tiles for these are
  //     hidden; we keep the IDs (safeSet above) for any other callers.
  const ovMarket = $('ovMarket');
  if (ovMarket) {
    ovMarket.textContent = fmtUsd(mv) + pctOfFiltered(mv);
    ovMarket.className   = gainClass(mv);
  }
  const ovCost = $('ovCost');
  if (ovCost) {
    ovCost.textContent = fmtUsd(cb);
    ovCost.className   = 'gain-zero';
  }
  const ovTG = $('ovTodayGain');
  if (ovTG) {
    ovTG.innerHTML = escapeHtml((tg >= 0 ? '+' : '') + fmtUsd(tg)) + tgEstMark + todayDiffHtml(data);
    ovTG.className   = gainClass(tg);
    ovTG.title       = todayTip(data);
  }
  // Realized Today reuses `rt` computed above (data.realized_today_dollar).
  const ovR = $('ovRealized');
  if (ovR) {
    ovR.innerHTML = escapeHtml(rt != null ? (rt >= 0 ? '+' : '') + fmtUsd(rt) : '—') + rtEstMark;
    ovR.className   = rt != null ? gainClass(rt) : 'gain-zero';
  }
  // `cash_value` and `accounts` only exist on the global summary object, not on by_account entries
  const cash = Number(data.cash_value || 0);
  safeSet('kpiCash', fmtUsd(cash));
  // Total = Market Value (investments ex-cash) + Cash
  const total = mv + cash;
  safeSet('kpiTotal', fmtUsd(total));
  safeSet('kpiPos', data.positions || 0);
  safeSet('kpiAccts', data.accounts
    ? data.accounts + ' account' + (data.accounts === 1 ? '' : 's')
    : '');

  // Mirror Cash + Total into the Account Value chart header
  const ovCashEl = $('ovCash');
  if (ovCashEl) {
    ovCashEl.textContent = fmtUsd(cash) + pctOfFiltered(cash);
    ovCashEl.className   = 'gain-zero';
  }
  const ovTotalEl = $('ovTotal');
  if (ovTotalEl) {
    ovTotalEl.textContent = fmtUsd(total) + pctOfTp(total);
    ovTotalEl.className   = 'gain-zero';
  }
}

// TASK_139 -- Sums state.filtered directly (mirrors recomputeLatestSummary's
// aggregation). Used only when the Category filter is active: none of the
// account/source/group dispatch paths below know about categorySymbols
// (they all aggregate from state.summary.by_account, which has no concept
// of category), but state.filtered already reflects every active filter
// combined -- category plus whatever else -- so summing it directly is
// correct regardless of what other filters are simultaneously set.
function computeFilteredAggregate() {
  let mv = 0, tg = 0, cb = 0, cash = 0;
  for (const r of state.filtered || []) {
    if (isCashRow(r)) {
      if (r.market_value != null) cash += Number(r.market_value);
      continue;
    }
    if (r.market_value      != null) mv += Number(r.market_value);
    if (r.today_gain_dollar != null) tg += Number(r.today_gain_dollar);
    if (r.cost_basis        != null) cb += Number(r.cost_basis);
  }
  return {
    market_value: mv, today_gain_dollar: tg, cost_basis: cb, cash_value: cash,
    total_gain_dollar: mv - cb,
    total_gain_pct: cb !== 0 ? ((mv - cb) / cb) * 100 : null,
  };
}

// Resolves "the summary object representing the current filter selection" --
// same object shape as state.summary / a by_account entry (today_gain_dollar,
// realized_today_dollar, today_gain_estimate_dollar, etc). Shared by
// updateKpiTiles() (KPI tiles) and renderTrendCharts() (Trends panel's
// rightmost bar), so both reflect the same filtered "today" figure --
// including the etl/mark_sales.py provisional estimate baked into
// today_gain_dollar/realized_today_dollar by the API.
function getEffectiveSummaryEntry() {
  const s = state.summary;
  if (!s) return null;

  // Category filter takes priority over every branch below -- see
  // computeFilteredAggregate()'s comment.
  if (state.filters.catValue) {
    return computeFilteredAggregate();
  }

  const selectedAcct = state.filters.account;
  const selectedSrc  = state.filters.source;
  const selectedGroup = state.filters.group;
  const groupTags = selectedGroup ? (state.groups[selectedGroup] || []) : null;

  // Apply latestSummary override to the global before dispatching
  const s_eff = effectiveSummary(s);

  // When Latest is on, state.latestSummary already represents the
  // currently-displayed grid (per recomputeLatestSummary using
  // state.filtered). Use that directly; don't reach into the
  // un-overridden by_account or source-aggregate values.
  if (state.filters && state.filters.latestPrices) {
    return s_eff;
  }

  if (selectedAcct) {
    // Specific account selected: find its by_account entry.
    // Same account name can exist in both F and CS (e.g. cross-broker
    // accounts), so when a source filter is also active, match on
    // (source, account) — otherwise the first matching entry could
    // be from the wrong side (CS sorts before F, so an F-only filter
    // would silently get the CS row with $0 cost_basis).
    const matchAcct = (a) => {
      if (a.account !== selectedAcct) return false;
      if (!selectedSrc) return true;
      return (a.source || '').toUpperCase() === selectedSrc.toUpperCase();
    };
    const entry = (s.by_account || []).find(matchAcct);
    return entry || s;
  } else if (selectedGroup || selectedSrc) {
    // Group and/or source selected (no specific account): aggregate every
    // by_account entry matching BOTH active filters.
    const matching = (s.by_account || []).filter(a => {
      if (groupTags && !groupTags.includes(a.account_tag)) return false;
      if (selectedSrc && (a.source || '').toUpperCase() !== selectedSrc.toUpperCase()) return false;
      return true;
    });
    if (matching.length) {
      // Compute aggregate from by_account entries
      const agg = matching.reduce((acc, a) => {
        acc.market_value          += Number(a.market_value          || 0);
        acc.today_gain_dollar     += Number(a.today_gain_dollar     || 0);
        acc.day_change_dollar     += Number(a.day_change_dollar     || 0);
        acc.realized_today_dollar += Number(a.realized_today_dollar || 0);
        acc.today_gain_estimate_dollar     += Number(a.today_gain_estimate_dollar     || 0);
        acc.realized_today_estimate_dollar += Number(a.realized_today_estimate_dollar || 0);
        acc.ytd_gain_dollar       += Number(a.ytd_gain_dollar       || 0);
        acc.mtd_gain_dollar       += Number(a.mtd_gain_dollar       || 0);
        acc.cost_basis            += Number(a.cost_basis            || 0);
        acc.cash_value            += Number(a.cash_value            || 0);
        acc.positions             += Number(a.positions             || 0);
        // Today's change (value change) pieces -- null if any account lacks them
        if (a.value_change_dollar == null) acc._vcMissing = true;
        acc.value_change_dollar   += Number(a.value_change_dollar   || 0);
        acc.prev_total_value      += Number(a.prev_total_value      || 0);
        acc.held_gain_dollar      += Number(a.held_gain_dollar      || 0);
        acc.sold_move_dollar      += Number(a.sold_move_dollar      || 0);
        acc.div_int_dollar        += Number(a.div_int_dollar        || 0);
        acc.flow_diff_dollar      += Number(a.flow_diff_dollar      || 0);
        acc.deposit_dollar        += Number(a.deposit_dollar        || 0);
        if (!a.txn_loaded) acc.txn_loaded = false;
        if (a.txn_through && (!acc.txn_through || a.txn_through < acc.txn_through)) acc.txn_through = a.txn_through;
        return acc;
      }, {
        value_change_dollar: 0,
        prev_total_value: 0,
        held_gain_dollar: 0,
        sold_move_dollar: 0,
        div_int_dollar: 0,
        flow_diff_dollar: 0,
        deposit_dollar: 0,
        txn_loaded: true,
        txn_through: null,
        market_value: 0,
        today_gain_dollar: 0,
        day_change_dollar: 0,
        realized_today_dollar: 0,
        today_gain_estimate_dollar: 0,
        realized_today_estimate_dollar: 0,
        ytd_gain_dollar: 0,
        mtd_gain_dollar: 0,
        cost_basis: 0,
        cash_value: 0,
        positions: 0,
      });

      // Recompute today_gain_pct from aggregated values (avoid averaging percentages incorrectly)
      const denom = agg.market_value - agg.today_gain_dollar;
      agg.today_gain_pct = denom ? (agg.today_gain_dollar / denom * 100) : null;
      if (agg._vcMissing) {
        agg.value_change_dollar = null;   // fall back to profit-style number
      } else {
        agg.value_change_pct = agg.prev_total_value ? (agg.value_change_dollar / agg.prev_total_value * 100) : null;
      }

      return agg;
    }
    return s_eff;
  }
  // All accounts, all sources: use global summary totals
  // (s_eff layers latestSummary overrides on top of s when toggle is on)
  return s_eff;
}

function updateKpiTiles() {
  const entry = getEffectiveSummaryEntry();
  if (entry) renderKpiTiles(entry);
}

// ---- KPI summary ----
async function loadSummary() {
  try {
    const s = await fetchJson('/api/portfolio/summary?date=' + state.date);
    state.summary = s;  // Cache for filter updates

    // Update snapshot label
    const safeSet = (id, text) => {
      const el = $(id);
      if (el) el.textContent = text;
    };
    safeSet('snapshotLabel', 'snapshot ' + (s.as_of_date || state.date));

    // Render KPI tiles using current filter state
    updateKpiTiles();

    // Render limit chips and warnings
    renderLimitChips(s);
    window.warnBadge?.clearPage();

    renderByAccountTable(s);
  } catch (e) {
    showStatus('Failed to load summary: ' + e.message, 'error');
  }
}

// Renders the By-Account breakdown table from a cached/fresh summary object.
// Split out from loadSummary() so the Group filter can re-render it without
// an unnecessary re-fetch (nothing server-side changes when only the group
// filter changes — state.summary already has every account's data).
function renderByAccountTable(s) {
    // Shows all accounts, except respects the Group filter (source/account
    // filters are intentionally ignored here — this table's whole purpose
    // is comparing across accounts).
    const groupTagsForTable = state.filters.group ? (state.groups[state.filters.group] || []) : null;
    const byAcct = (Array.isArray(s.by_account) ? s.by_account : [])
      .filter(a => !groupTagsForTable || groupTagsForTable.includes(a.account_tag));
    const acctWrap = $('kpiByAccount');
    const acctBody = $('kpiByAccountBody');
    const acctToggle = $('acctToggle');
    if (byAcct.length) {
      // Total's "(%)" is % of TP (whole portfolio); Cash/Market's "(%)" is
      // the local composition of that account's own Total — same convention
      // as the Account Value header above.
      const globalTotal = Number(s.market_value || 0) + Number(s.cash_value || 0);
      acctBody.innerHTML = byAcct.map(a => {
        const gainA = Number(a.total_gain_dollar || 0);
        const gainPct = a.total_gain_pct != null ? Number(a.total_gain_pct) : null;
        const ytdA = a.ytd_gain_dollar != null ? Number(a.ytd_gain_dollar) : null;
        const ytdPct = a.ytd_gain_pct != null ? Number(a.ytd_gain_pct) : null;
        const mtdA = a.mtd_gain_dollar != null ? Number(a.mtd_gain_dollar) : null;
        const mtdPct = a.mtd_gain_pct != null ? Number(a.mtd_gain_pct) : null;
        const _tcA = todayChange(a);
        const tdA = _tcA.val;
        const tdPct = _tcA.pct != null ? _tcA.pct : 0;
        const mv = Number(a.market_value || 0);
        const cash = Number(a.cash_value || 0);
        const tot = mv + cash;
        const tpPct  = globalTotal > 0 ? ` (${(tot / globalTotal * 100).toFixed(1)}%)` : '';
        const cashPct = tot > 0 ? ` (${(cash / tot * 100).toFixed(1)}%)` : '';
        const mvPct   = tot > 0 ? ` (${(mv / tot * 100).toFixed(1)}%)` : '';
        const acctTag = getAccountTag(a.account_tag || state.accountMap[a.account]);
        return `<tr style="border-top:1px solid #eee;">
          <td style="padding:4px 8px;"><span style="display:inline-block; padding:4px 8px; border-radius:4px; background:${acctTag.bgColor}; color:${acctTag.fgColor}; font-weight:600; font-size:11px;">${acctTag.tag}</span> ${escapeHtml(a.account || '').slice(0, 35)}</td>
          <td style="padding:4px 8px; text-align:center;"><div style="height:24px; width:80px; display:inline-block; position:relative;"><canvas data-spark-acct="${escapeHtml(a.account || '')}"></canvas></div></td>
          <td style="padding:4px 8px; text-align:right;">${fmtUsd(tot)}${tpPct}</td>
          <td style="padding:4px 8px; text-align:right;">${fmtUsd(cash)}${cashPct}</td>
          <td style="padding:4px 8px; text-align:right;">${fmtUsd(mv)}${mvPct}</td>
          <td style="padding:4px 8px; text-align:right;" class="${gainClass(tdA)}" title="${escapeHtml(todayTip(a))}">${tdA >= 0 ? '+$' : '-$'}${Math.abs(tdA).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${(() => { const dh = todayDiffHtml(a); return dh ? '<div style="font-size:10px; font-weight:400; color:#777;">Δ ' + _sgnUsd(_tcA.diff) + (a.txn_loaded ? ' unexplained' : ' trades/cash') + '</div>' : ''; })()}</td>
          <td style="padding:4px 8px; text-align:right;" class="${gainClass(tdPct)}">${tdPct != null ? fmtPct(tdPct) : ''}</td>
          <td style="padding:4px 8px; text-align:right;" class="${gainClass(gainA)}">${gainA >= 0 ? '+' : ''}${fmtUsd(gainA)}</td>
          <td style="padding:4px 8px; text-align:right;" class="${gainClass(gainPct)}">${gainPct != null ? fmtPct(gainPct) : ''}</td>
          <td style="padding:4px 8px; text-align:right;" class="${gainClass(ytdA)}">${ytdA != null ? (ytdA >= 0 ? '+' : '') + fmtUsd(ytdA) : ''}</td>
          <td style="padding:4px 8px; text-align:right;" class="${gainClass(ytdPct)}">${ytdPct != null ? fmtPct(ytdPct) : ''}</td>
          <td style="padding:4px 8px; text-align:right;" class="${gainClass(mtdA)}">${mtdA != null ? (mtdA >= 0 ? '+' : '') + fmtUsd(mtdA) : ''}</td>
          <td style="padding:4px 8px; text-align:right;" class="${gainClass(mtdPct)}">${mtdPct != null ? fmtPct(mtdPct) : ''}</td>
          <td style="padding:4px 8px; text-align:right;">${fmtUsd(a.cost_basis)}</td>
          <td style="padding:4px 8px; text-align:right;">${a.positions || 0}</td>
        </tr>`;
      }).join('');
      acctWrap.style.display = state.accountExpanded ? 'block' : 'none';
      acctToggle.style.display = 'block';
    } else {
      acctWrap.style.display = 'none';
      acctToggle.style.display = 'none';
    }
}

// ---- TASK_139: Category filter + Exposure-by-account panel ----

// Populates #catValueFilter from the same /api/cockpit/factor-scorecard the
// Dashboard's Factor Scorecard band reads, for whichever axis is selected.
// Categories are already sorted by weight_pct desc server-side; 'Unmapped'
// is excluded from `rows` by that endpoint already.
async function populateCategoryValues() {
  const sel = $('catValueFilter');
  const prev = sel.value;
  sel.innerHTML = '<option value="">All categories</option>';
  try {
    const r = await fetchJson(`/api/cockpit/factor-scorecard?axis=${encodeURIComponent(state.filters.catAxis)}`);
    (r.rows || []).forEach(row => {
      const opt = document.createElement('option');
      opt.value = row.category;
      const wt = row.weight_pct != null ? ` (${Number(row.weight_pct).toFixed(1)}%)` : '';
      opt.textContent = row.category + wt;
      sel.appendChild(opt);
    });
    // Axis change invalidates the previous value (categories don't carry
    // across sector/asset_class/style) -- only restore it if still present.
    if ([...sel.options].some(o => o.value === prev)) sel.value = prev;
    else state.filters.catValue = '';
  } catch (e) {
    console.error('category list failed:', e);
  }
}

// Fetches the exposure-detail for the selected (catAxis, catValue), builds
// state.categorySymbols for applyClientFilter, and renders the account panel.
async function loadCategoryExposure() {
  const panel = $('acctExposurePanel');
  if (!state.filters.catValue) {
    state.categorySymbols = null;
    panel.style.display = 'none';
    applyClientFilter();
    updateKpiTiles();
    loadTrends();
    return;
  }
  try {
    const params = new URLSearchParams();
    if (state.date) params.set('date', state.date);
    const url = `/api/cockpit/factor-scorecard/${encodeURIComponent(state.filters.catAxis)}/` +
      `${encodeURIComponent(state.filters.catValue)}/exposure-detail?${params.toString()}`;
    const data = await fetchJson(url);
    state.categorySymbols = new Set((data.positions || []).map(p => p.symbol));
    renderAcctExposurePanel(data);
    panel.style.display = '';
    applyClientFilter();
    updateKpiTiles();
    loadTrends();
  } catch (e) {
    console.error('category exposure failed:', e);
    panel.style.display = 'none';
  }
}

function renderAcctExposurePanel(data) {
  const axisLabel = state.filters.catAxis === 'asset_class' ? 'Asset class'
    : state.filters.catAxis === 'style' ? 'Style' : 'Sector';
  $('aepTitle').textContent = `Exposure by account — ${axisLabel}: ${data.category}`;
  $('aepTotal').innerHTML = data.dollar != null
    ? `${fmtUsd(data.dollar)}<span class="pct">${data.pct != null ? data.pct.toFixed(1) + '% of portfolio' : ''}</span>`
    : '&mdash;';

  const byAcct = {};
  (data.positions || []).forEach(p => {
    if (!byAcct[p.account]) byAcct[p.account] = { total: 0, rows: [] };
    byAcct[p.account].total += p.dollar;
    byAcct[p.account].rows.push(p);
  });
  const accounts = Object.keys(byAcct).map(a => ({ account: a, ...byAcct[a] }))
    .sort((a, b) => b.total - a.total);
  const maxAcct = Math.max(1, ...accounts.map(a => a.total));
  const total = data.dollar || accounts.reduce((s, a) => s + a.total, 0);

  const list = $('acctExpList');
  list.innerHTML = accounts.map((a, i) => {
    const rowsHtml = a.rows.sort((x, y) => y.dollar - x.dollar).map(p =>
      `<tr><td class="sym">${window.symbolLink ? window.symbolLink(escapeHtml(p.symbol), p.symbol) : escapeHtml(p.symbol)}</td><td class="d">${fmtUsd(p.dollar)}</td></tr>`
    ).join('');
    const pct = total > 0 ? (a.total / total * 100).toFixed(1) : '0.0';
    return `<div class="acct-row${i === 0 ? ' open' : ''}">
      <div class="acct-row-head">
        <span class="chev">&#8250;</span>
        <span class="name">${escapeHtml(a.account)}</span>
        <span class="bar"><span class="bar-fill" style="width:${a.total / maxAcct * 100}%"></span></span>
        <span class="d tabular">${fmtUsd(a.total)}</span>
        <span class="p">${pct}%</span>
      </div>
      <div class="acct-detail"><table>${rowsHtml}</table></div>
    </div>`;
  }).join('') || '<div style="padding:12px 16px; color:var(--text-3); font-size:11.5px;">No positions match.</div>';

  list.querySelectorAll('.acct-row-head').forEach(head => {
    head.addEventListener('click', () => head.closest('.acct-row').classList.toggle('open'));
  });
}

// ---- main portfolio load ----
async function loadPortfolio() {
  if (!state.date) return;
  const params = new URLSearchParams({ date: state.date });
  if (state.filters.source) params.append('source', state.filters.source);
  if (state.filters.consolidated) params.append('consolidated', 'true');
  if (state.filters.latestPrices) params.append('latest_prices', 'true');
  // Period column: only for Today / Yesterday / This week / Last week.
  const perSel = ($('trendsPeriod') || {}).value;
  const perOn = ['today', 'yesterday', 'week', 'lastweek'].includes(perSel);
  if (perOn) params.append('period', perSel);
  const pfGridEl = $('pfGrid');
  if (pfGridEl) pfGridEl.classList.toggle('no-period', !perOn);
  try {
    const rows = await fetchJson('/api/portfolio?' + params.toString());
    state.rows = Array.isArray(rows) ? rows : [];
    buildAccountMap();
    refreshAccountFilter();
    applyClientFilter();
    // recomputeLatestSummary must run AFTER applyClientFilter so it
    // sees the freshly-filtered rows (the grid's actual contents).
    recomputeLatestSummary();
  } catch (e) {
    showStatus('Failed to load portfolio: ' + e.message, 'error');
  }
}

function refreshAccountFilter() {
  const sel = $('acctFilter');
  const cur = sel.value;
  const groupTags = state.filters.group ? (state.groups[state.filters.group] || []) : null;
  const opts = new Set();
  for (const r of state.rows) {
    if (groupTags && !groupTags.includes(r.account_tag)) continue;
    if (r.account && r.account !== 'ALL') opts.add(r.account);
  }
  sel.innerHTML = '<option value="">All</option>';
  for (const a of Array.from(opts).sort()) {
    const o = document.createElement('option');
    o.value = a; o.textContent = a;
    if (a === cur) o.selected = true;
    sel.appendChild(o);
  }
}

function renderLimitChips(summary) {
  const wrap = document.getElementById('limitChips');
  if (!wrap) return;
  const above = summary.above_max || 0;
  const below = summary.below_min || 0;
  const floor = summary.at_floor  || 0;
  const totalFlagged = above + below + floor;
  if (!totalFlagged) { wrap.innerHTML = ''; return; }
  const cur = state.filters.limitStatus;
  const chip = (kind, label, count, cls) =>
    `<span class="kpi-chip ${cls} ${cur === kind ? 'active' : ''}" data-kind="${kind}">
       <span>${label}</span><span class="ct">${count}</span>
     </span>`;
  wrap.innerHTML =
    `<span class="kpi-chip ${!cur ? 'active' : ''}" data-kind="all">
       <span>Show all</span>
     </span>` +
    chip('ABOVE_MAX', 'Above max', above, 'above-max') +
    chip('BELOW_MIN', 'Below min', below, 'below-min') +
    chip('AT_FLOOR',  'At floor',  floor, 'at-floor');
  wrap.querySelectorAll('.kpi-chip').forEach(el => {
    el.onclick = () => {
      const k = el.dataset.kind;
      if (k === 'all') {
        state.filters.limitStatus = '';
      } else {
        state.filters.limitStatus = (state.filters.limitStatus === k) ? '' : k;
      }
      renderLimitChips(summary);
      applyClientFilter();
    };
  });
}

function buildAccountMap() {
  const seen = new Set();
  const list = [];
  for (const r of state.rows) {
    if (r.account && !seen.has(r.account)) {
      seen.add(r.account);
      list.push(r.account);
    }
  }
  list.sort();
  state.accountList = list;
  state.accountMap = {};

  // Prefer the canonical tag from the server (ref_accounts.short_name, e.g.
  // "F2", "C3") so tags stay consistent with the Actionable screen. Fall
  // back to alphabetical per-source numbering only for accounts not yet
  // registered in ref_accounts.
  const csList = [];
  const fList = [];
  for (const acc of list) {
    const row = state.rows.find(r => r.account === acc);
    if (!row) continue;
    if (row.account_tag) {
      state.accountMap[acc] = row.account_tag;
      continue;
    }
    const src = (row.source || '').toUpperCase();
    if (src === 'CS' || src.includes('SCHWAB') || src.includes('CHARLES')) {
      csList.push(acc);
    } else if (src === 'F' || src.includes('FIDELITY')) {
      fList.push(acc);
    }
  }
  for (let i = 0; i < csList.length; i++) {
    state.accountMap[csList[i]] = 'C' + (i + 1);
  }
  for (let i = 0; i < fList.length; i++) {
    state.accountMap[fList[i]] = 'F' + (i + 1);
  }
}

// 2026-10-24, user-directed: Portfolio Mix pies (Asset Allocation + Beta bar, Sector, Concentration) next to the two trend charts.
// Same engine as the Dashboard (web/portfolio_mix.js, idPrefix 'ppm'); positions = the rows currently shown (Group / Account / Source /
// search filters), classification maps fetched once per date.
async function ensurePieMaps() {
    if (state.pmMaps && state.pmMaps.date === state.date) return state.pmMaps;
    const dq = state.date ? `?date=${encodeURIComponent(state.date)}` : '';
    const [beta, ac, sec] = await Promise.all([
        fetchJson('/api/portfolio/beta-map' + dq).catch(() => ({})),
        fetchJson('/api/portfolio/asset-class-map' + dq).catch(() => ({})),
        fetchJson('/api/portfolio/sector-map' + dq).catch(() => ({})),
    ]);
    state.pmMaps = { date: state.date, beta: beta || {}, ac: ac || {}, sec: sec || {} };
    return state.pmMaps;
}
async function renderPortfolioPies() {
    if (typeof Chart === 'undefined' || typeof pmRenderCoreMix !== 'function' || !$('ppmPanel')) return;
    try {
        const maps = await ensurePieMaps();
        const bySym = {};
        let cash = 0;
        for (const r of (state.pieBase || state.filtered || [])) {
            const mv = Number(r.market_value) || 0;
            if (isCashRow(r)) { cash += mv; continue; }
            if (!r.symbol) continue;
            const row = bySym[r.symbol] || (bySym[r.symbol] = {
                tos_symbol: r.symbol, current_position_dollar: 0,
                _pmAssetClass: maps.ac[r.symbol] || 'Unmapped',
                _pmSector: maps.sec[r.symbol] || 'Unmapped',
            });
            row.current_position_dollar += mv;
        }
        const held = Object.values(bySym).filter(r => r.current_position_dollar > 0);
        pmRenderCoreMix('ppm', held, cash, maps.beta);
        updatePieSelUi();
    } catch (e) {
        console.warn('portfolio pies failed:', e);
    }
}

// Pie filter: click a legend row / slice on the Portfolio Mix pies -> the grid shows only those holdings. Click again (or the chip) clears.
// The pies themselves keep drawing from every other filter (state.pieBase) so they don't collapse to the selection.
function onPieSelect(key, label, symbols) {
  const pie = String(key).replace(/^ppm/, '');
  const cur = state.pieSel;
  if (cur && cur.pie === pie && cur.label === label) state.pieSel = null;
  else state.pieSel = { pie, label, symbols: new Set(symbols || []), cash: pie === 'Asset' && label === 'Cash' };
  applyClientFilter();
}
window.onPieSelect = onPieSelect;
function updatePieSelUi() {
  const sel = state.pieSel;
  const chip = $('pieSelChip');
  if (chip) {
    chip.style.display = sel ? '' : 'none';
    if (sel) chip.innerHTML = `${escapeHtml(sel.pie === 'Conc' ? 'Concentration' : sel.pie)}: <b>${escapeHtml(sel.label)}</b> <span style="font-size:13px;line-height:1;">&times;</span>`;
  }
  document.querySelectorAll('#ppmPanel [data-pm-label]').forEach(el => {
    const pie = (el.closest('[id^="ppm"][id$="Card"]') || {}).id;
    const on = !!sel && pie === 'ppm' + sel.pie + 'Card' && el.getAttribute('data-pm-label') === sel.label;
    el.style.background = on ? '#e8f0fe' : '';
    el.style.fontWeight = on ? '700' : '';
  });
}

function applyClientFilter() {
  const q = (state.filters.search || '').toLowerCase().trim();
  const groupTags = state.filters.group ? (state.groups[state.filters.group] || []) : null;
  const base = state.rows.filter(r => {
    if (q && !(`${r.symbol || ''} ${r.description || ''}`).toLowerCase().includes(q)) return false;
    if (groupTags && !groupTags.includes(r.account_tag)) return false;
    if (state.filters.account && r.account !== state.filters.account) return false;
    if (state.filters.limitStatus && r.limit_status !== state.filters.limitStatus) return false;
    if (state.categorySymbols && !state.categorySymbols.has(r.symbol)) return false;
    return true;
  });
  state.pieBase = base;
  const ps = state.pieSel;
  state.filtered = ps ? base.filter(r => isCashRow(r) ? ps.cash : ps.symbols.has(r.symbol)) : base;
  applySort();              // apply current sort so the visible order matches the indicator
  renderGrid();
  updateSortIndicators();   // initial load needs this so the default ▲ appears on Symbol
  renderPortfolioPies();
  updatePieSelUi();

  // Latest-prices override depends on what is currently shown.
  if (state.filters && state.filters.latestPrices) {
    recomputeLatestSummary();
    if (typeof updateKpiTiles === 'function') updateKpiTiles();
  }
}

function getAccountTag(tag) {
  const tagColors = {
    'C1-bg': '#d9e8f5',
    'C2-bg': '#e8d9f5',
    'C3-bg': '#f5f0d9',
    'C4-bg': '#f5d9e8',
    'F1-bg': '#d9f0f5',
    'F2-bg': '#d9f5e0',
    'F3-bg': '#f5e8d9',
  };
  tag = tag || '?';
  const bgColor = tagColors[tag + '-bg'] || '#e8e8e8';
  const fgColor = '#333';
  return { tag, bgColor, fgColor };
}

function applySort() {
  // Sort state.filtered in place using state.sort.{column,direction}.
  // Called from both applyClientFilter (initial load + filter change)
  // and sortRows (user clicked a header).
  const col = state.sort.column;
  const dir = state.sort.direction;
  state.filtered.sort((a, b) => {
    let aVal = a[col];
    let bVal = b[col];
    if (aVal == null && bVal == null) return 0;
    if (aVal == null) return dir === 'asc' ? 1 : -1;
    if (bVal == null) return dir === 'asc' ? -1 : 1;
    if (typeof aVal === 'string' && !isNaN(aVal)) aVal = Number(aVal);
    if (typeof bVal === 'string' && !isNaN(bVal)) bVal = Number(bVal);
    let cmp = 0;
    if (typeof aVal === 'number' && typeof bVal === 'number') {
      cmp = aVal - bVal;
    } else {
      cmp = String(aVal).localeCompare(String(bVal));
    }
    return dir === 'asc' ? cmp : -cmp;
  });
}

function sortRows(column) {
  // Toggle direction if clicking same column, otherwise set to asc
  if (state.sort.column === column) {
    state.sort.direction = state.sort.direction === 'asc' ? 'desc' : 'asc';
  } else {
    state.sort.column = column;
    state.sort.direction = 'asc';
  }
  applySort();
  renderGrid();
  updateSortIndicators();
}

function updateSortIndicators() {
  // Update all header indicators
  document.querySelectorAll('[data-sort-col]').forEach(th => {
    const col = th.getAttribute('data-sort-col');
    const indicator = th.querySelector('.sort-indicator');
    if (!indicator) return;

    if (col === state.sort.column) {
      indicator.textContent = state.sort.direction === 'asc' ? ' ▲' : ' ▼';
      indicator.style.opacity = '1';
    } else {
      indicator.textContent = '';
      indicator.style.opacity = '0.3';
    }
  });
}

function renderGrid() {
  const tb = $('pfBody');
  tb.innerHTML = '';
  $('rowCount').textContent = `${state.filtered.length} of ${state.rows.length}`;
  $('emptyState').style.display = state.filtered.length === 0 ? 'block' : 'none';

  // Find max abs pct for bar scaling
  const pctVals = state.filtered.map(r => Math.abs(Number(r.total_gain_pct) || 0));
  const maxPct = Math.max(20, Math.max.apply(null, pctVals.length ? pctVals : [20]));

  for (const r of state.filtered) {
    const tr = document.createElement('tr');
    const action = (r.consolidated_action || '').toUpperCase();
    const todayCls = gainClass(r.today_gain_dollar);
    const totalCls = gainClass(r.total_gain_dollar);
    const totalPct = Number(r.total_gain_pct) || 0;
    const barW = Math.min(100, (Math.abs(totalPct) / maxPct) * 100);

    const ytdCls  = gainClass(r.ytd_gain_dollar);
    const mtdCls  = gainClass(r.mtd_gain_dollar);
    const acctTag = getAccountTag(r.account ? state.accountMap[r.account] : null);
    tr.innerHTML = `
      <td style="text-align:center; padding:8px 4px;"><span style="display:inline-block; padding:4px 8px; border-radius:4px; background:${acctTag.bgColor}; color:${acctTag.fgColor}; font-weight:600; font-size:12px;">${acctTag.tag}</span></td>
      <td>${typeof yahooLink === 'function' ? yahooLink(r.symbol) : ''}<strong><span class="tv-sym-link" data-sym="${escapeHtml(r.symbol)}" data-desc="${(r.description||'').replace(/"/g,'&quot;')}" onclick="event.stopPropagation(); _portSymClick(this)">${escapeHtml(r.symbol)}</span></strong> <button onclick="event.stopPropagation(); openPortfolioModal('${r.symbol}')" style="background:none; border:none; color:var(--text-3); cursor:pointer; font-size:11px; padding:0 2px;" title="Detail">☰</button></td>
      <td title="${escapeHtml(r.description || '')}">${escapeHtml((r.description || '').slice(0, 32))}</td>
      <td class="num">${fmtNum(r.qty, 2)}</td>
      <td class="num">${r.avg_cost != null ? '$' + Number(r.avg_cost).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : ''}</td>
      <td class="num">${r.last_price != null ? '$' + Number(r.last_price).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : ''}</td>
      <td class="num"><strong>${fmtUsd(r.market_value)}</strong></td>
      <td class="num">${fmtUsd(r.cost_basis)}</td>
      <td class="num ${todayCls}">${r.today_gain_dollar != null ? (Number(r.today_gain_dollar) >= 0 ? '+$' : '-$') + Math.abs(Number(r.today_gain_dollar)).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : ''}</td>
      <td class="num ${todayCls}">${fmtPct(r.today_gain_pct)}</td>
      <td class="num ${totalCls}">${r.total_gain_dollar != null ? (Number(r.total_gain_dollar) >= 0 ? '+' : '') + fmtUsd(r.total_gain_dollar) : ''}</td>
      <td class="num gain-cell ${totalCls === 'gain-pos' ? 'pos' : (totalCls === 'gain-neg' ? 'neg' : '')}">
        <div class="pct-bar" style="width:${barW}%"></div>
        <span class="val ${totalCls}">${fmtPct(r.total_gain_pct)}</span>
      </td>
      <td class="num col-period ${gainClass(r.period_gain_dollar)}">${r.period_gain_dollar != null ? (Number(r.period_gain_dollar) >= 0 ? '+$' : '-$') + Math.abs(Number(r.period_gain_dollar)).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : ''}</td>
      <td class="num col-period ${gainClass(r.period_gain_dollar)}">${fmtPct(r.period_gain_pct)}</td>
      <td class="num">${r.pct_of_account != null ? Number(r.pct_of_account).toFixed(1) + '%' : ''}</td>
      <td class="num">${r.pct_of_tp != null ? Number(r.pct_of_tp).toFixed(1) + '%' : ''}</td>
      <td>${escapeHtml(r.sector || '')}</td>
      <td>${action ? `<span class="badge-action badge-action-${action}">${action}</span>` : ''}</td>
      <td class="num" style="border-left: 4px solid ${(() => {
        const ls = r.limit_status || 'NO_LIMIT';
        const colors = {
          'WITHIN': '#2f9e2f',
          'BELOW_MIN': '#e07c1a',
          'ABOVE_MAX': '#d83a3a',
          'AT_FLOOR': '#1f7af2',
          'NO_LIMIT': '#aaa'
        };
        return colors[ls] || '#aaa';
      })()};">${(r.limit_min != null || r.limit_max != null) ? fmtUsd(r.limit_min) + '–' + fmtUsd(r.limit_max) : ''}</td>
    `;
    tr.onclick = () => openDrilldown(r);
    tb.appendChild(tr);
  }

  // Update sort indicators after rendering
  updateSortIndicators();
}

function showStatus(msg, kind = 'info', timeout = 4000) {
  const el = $('statusBar');
  el.className = 'status-bar ' + kind;
  el.textContent = msg;
  if (timeout) setTimeout(() => { el.style.display = 'none'; }, timeout);
}

// ---- drilldown ----
async function openDrilldown(row) {
  $('modalTitle').textContent = row.symbol;
  $('modalName').textContent = row.description || '';
  $('modalSub').textContent = [`as of ${row.snapshot_date || state.date}`, row.account, row.sector].filter(Boolean).join(' · ');

  // Mini KPIs from current row
  const kpis = [
    ['Qty',           fmtNum(row.qty, 2)],
    ['Avg Cost',      row.avg_cost != null ? '$' + Number(row.avg_cost).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—'],
    ['Last Price',    row.last_price != null ? '$' + Number(row.last_price).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—'],
    ['Market Value',  fmtUsd(row.market_value)],
    ['Today',         (row.today_gain_dollar != null ? (row.today_gain_dollar >= 0 ? '+' : '') + fmtUsd(row.today_gain_dollar) : '—') + ' ' + (fmtPct(row.today_gain_pct) || '')],
    ['Total',         (row.total_gain_dollar != null ? (row.total_gain_dollar >= 0 ? '+' : '') + fmtUsd(row.total_gain_dollar) : '—') + ' ' + (fmtPct(row.total_gain_pct) || '')],
    ['Cost Basis',    fmtUsd(row.cost_basis)],
  ];
  $('modalKpis').innerHTML = kpis.map(([l, v]) =>
    `<div class="mini-kpi"><div class="lbl">${l}</div><div class="val ${gainClass(v.startsWith('+') ? 1 : v.startsWith('-') ? -1 : 0)}">${escapeHtml(v)}</div></div>`
  ).join('');
  // Append a Position Limits summary block
  if (row.applied_category || row.limit_min != null || row.limit_max != null) {
    const ls = row.limit_status || 'NO_LIMIT';
    const limitHTML = `
      <div class="mini-kpi"><div class="lbl">Category</div><div class="val">${escapeHtml(row.applied_category || '—')}</div></div>
      <div class="mini-kpi"><div class="lbl">Min</div><div class="val">${fmtUsd(row.limit_min) || '—'}</div></div>
      <div class="mini-kpi"><div class="lbl">Max</div><div class="val">${fmtUsd(row.limit_max) || '—'}</div></div>
      <div class="mini-kpi"><div class="lbl">Units</div><div class="val">${fmtUsd(row.limit_units) || '—'}</div></div>
      <div class="mini-kpi"><div class="lbl">Status</div><div class="val"><span class="badge-limit badge-limit-${ls}">${ls.replace('_',' ')}</span></div></div>
    `;
    $('modalKpis').innerHTML += limitHTML;
  }


  $('modalBackdrop').classList.add('open');

  // Fetch detail bundle
  let detail = null;
  try {
    detail = await fetchJson(`/api/portfolio/${encodeURIComponent(row.symbol)}`);
  } catch (e) {
    showStatus('Failed to load detail: ' + e.message, 'error');
    return;
  }

  renderChart(detail.timeseries || []);
  renderTimeline(detail.legs || [], detail.user_actions || [], detail.recommendation_history || []);
}

function renderChart(ts) {
  const ctx = document.getElementById('pfChart').getContext('2d');
  if (state.chart) { state.chart.destroy(); state.chart = null; }
  const labels = ts.map(p => (p.snapshot_date || '').toString().slice(0, 10));
  const mv     = ts.map(p => Number(p.market_value) || 0);
  const tg     = ts.map(p => Number(p.total_gain_dollar) || 0);
  state.chart = new Chart(ctx, {
    type: 'line',
    data: {
      labels: labels,
      datasets: [
        { label: 'Market Value', data: mv, borderColor: '#1f7af2', backgroundColor: 'rgba(31,122,242,0.10)', borderWidth: 2, tension: 0.25, fill: true, yAxisID: 'y' },
        { label: 'Total Gain $', data: tg, borderColor: '#2f9e2f', backgroundColor: 'rgba(47,158,47,0.06)', borderWidth: 2, tension: 0.25, fill: false, yAxisID: 'y1' },
      ],
    },
    options: {
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      stacked: false,
      scales: {
        y:  { type: 'linear', position: 'left',  title: { display: true, text: 'Market Value ($)' } },
        y1: { type: 'linear', position: 'right', grid: { drawOnChartArea: false }, title: { display: true, text: 'Total Gain ($)' } },
      },
      plugins: { legend: { display: false } },
    },
  });
}


function renderTimeline(legs, actions, recs) {
  const events = [];
  for (const l of legs) {
    if (!l.qty_diff) continue;
    const closed = (l.final_status || '').toUpperCase() === 'CLOSED';
    const action = Number(l.qty_diff) > 0 ? 'Added' : 'Reduced';
    events.push({
      when: (l.snapshot_date || '').toString().slice(0,10),
      kind: 'leg' + (closed ? ' close' : ''),
      title: `${action} ${Math.abs(Number(l.qty_diff)).toFixed(2)} sh (${l.source}/${l.account})`,
      meta: `leg ${l.leg_id ?? '?'} • ${l.leg_status || ''}${l.leg_pl ? ' • leg P/L ' + fmtUsd(l.leg_pl) : ''}`,
    });
  }
  for (const a of actions) {
    events.push({
      when: (a.acted_at || a.as_of_date || '').toString().slice(0,19).replace('T',' '),
      kind: 'user',
      title: `You: ${a.user_action || ''}${a.user_action_target ? ' → ' + a.user_action_target : ''}`,
      meta:  `system said ${a.consolidated_action || '—'} (src ${a.winning_source || '—'})${a.user_notes ? ' • ' + a.user_notes : ''}`,
    });
  }
  // sort newest first
  events.sort((x, y) => (y.when || '').localeCompare(x.when || ''));
  const wrap = $('modalTimeline');
  if (!wrap) return;
  if (!events.length) {
    wrap.innerHTML = '<div class="empty-mini">No leg events or decisions yet.</div>';
    return;
  }
  wrap.innerHTML = events.slice(0, 80).map(e => `
    <div class="timeline-item ${e.kind}">
      <div><span class="timeline-when">${escapeHtml(e.when)}</span> · ${escapeHtml(e.title)}</div>
      <div class="timeline-meta">${escapeHtml(e.meta)}</div>
    </div>
  `).join('');
}

// Shared by the manual Refresh button, the date-picker change handler, and
// the auto-refresh poll below -- re-fetches for state.date/current filters
// without resetting them.
async function refreshAll() {
  await Promise.all([loadSummary(), loadPortfolio()]);
  loadTrends();
  if (state.filters.catValue) loadCategoryExposure();
}

// ---- Auto-refresh once when any source file finishes processing ----------
// Mirrors actionable.js's checkForNewData: poll a lightweight shared signal
// (any file_type in meta_file_processed) and reload only when it changes,
// so the screen picks up new data without waiting for a manual Refresh
// click, and without refreshing on every poll. 2026-09-09.
let _lastDataSignal = null;
async function checkForNewData() {
  try {
    const status = await fetchJson('/api/data-status');
    const sig = (status && status.last_at) || '';
    if (_lastDataSignal !== null && sig !== _lastDataSignal) {
      refreshAll();
    }
    _lastDataSignal = sig;
  } catch (_) { /* non-critical, ignore */ }
}

// ---- wire up ----
console.log('Portfolio.js loaded');
document.addEventListener('DOMContentLoaded', async () => {
  console.log('DOMContentLoaded fired');
  await loadGroups();   // sets state.filters.group to the default BEFORE the first load
  await loadDates();
  populateCategoryValues();   // independent of positions data -- no await needed

  $('datePicker').addEventListener('change', async (e) => {
    state.date = e.target.value;
    await refreshAll();
  });
  $('refreshBtn').addEventListener('click', async () => {
    await refreshAll();
  });
  checkForNewData();
  setInterval(checkForNewData, 30000);

  $('pieSelChip')?.addEventListener('click', () => { state.pieSel = null; applyClientFilter(); });
  $('groupFilter').addEventListener('change', e => {
    state.filters.group = e.target.value;
    state.filters.account = '';  // Reset account selection when group changes
    refreshAccountFilter();
    updateKpiTiles();
    applyClientFilter();
    if (state.summary) renderByAccountTable(state.summary);  // re-render, no re-fetch
    loadTrends();
  });
  $('srcFilter').addEventListener('change', e => {
    state.filters.source = e.target.value;
    state.filters.account = '';  // Reset account selection when source changes
    updateKpiTiles();
    loadPortfolio();
    loadTrends();
  });
  $('acctFilter').addEventListener('change', e => {
    state.filters.account = e.target.value;
    updateKpiTiles();
    applyClientFilter();
    loadTrends();
  });
  $('catAxisFilter').addEventListener('change', async e => {
    state.filters.catAxis = e.target.value;
    state.filters.catValue = '';
    await populateCategoryValues();
    loadCategoryExposure();
  });
  $('catValueFilter').addEventListener('change', e => {
    state.filters.catValue = e.target.value;
    loadCategoryExposure();
  });
  $('consolidated').addEventListener('change', e => { state.filters.consolidated = e.target.checked; loadPortfolio(); });
  $('exportCsvBtn')?.addEventListener('click', exportPositionsCsv);
  $('copyTickersBtn')?.addEventListener('click', copyTickers);
  $('latestPrices').addEventListener('change', e => {
    state.filters.latestPrices = e.target.checked;
    try { localStorage.setItem('pf_latest_prices', e.target.checked ? '1' : '0'); } catch (_) {}
    loadPortfolio().then(() => {
      updateKpiTiles();
      // Re-render the Trends panel so the Cum overlay + rightmost bar pick
      // up the new state.latestSummary (or revert if toggle just turned off).
      if (_lastTrendData) {
        try { renderTrendCharts(_lastTrendData); } catch (_) {}
      }
    });
  });
  $('symSearch').addEventListener('input', e => { state.filters.search = e.target.value; applyClientFilter(); });

  $('acctToggle').addEventListener('click', () => {
    state.accountExpanded = !state.accountExpanded;
    $('kpiByAccount').style.display = state.accountExpanded ? 'block' : 'none';
    $('acctToggle').classList.toggle('active', state.accountExpanded);
  });

  $('graphsToggle').addEventListener('click', () => {
    state.graphsExpanded = !state.graphsExpanded;
    $('trendsPanel').style.display = state.graphsExpanded ? '' : 'none';
    $('graphsToggle').classList.toggle('active', state.graphsExpanded);
  });

  $('modalClose').addEventListener('click', () => $('modalBackdrop').classList.remove('open'));
  $('modalBackdrop').addEventListener('click', (e) => {
    if (e.target === $('modalBackdrop')) $('modalBackdrop').classList.remove('open');
  });

  // Add sort listeners to table headers
  document.querySelectorAll('table.pf-grid [data-sort-col]').forEach(th => {
    th.addEventListener('click', () => {
      const col = th.getAttribute('data-sort-col');
      sortRows(col);
    });
  });

  // Restore Use-latest-prices preference
  try {
    const stored = localStorage.getItem('pf_latest_prices') === '1';
    state.filters.latestPrices = stored;
    const cb = $('latestPrices'); if (cb) cb.checked = stored;
  } catch (_) {}

  await Promise.all([loadSummary(), loadPortfolio(), loadSnapshotStatus()]);
  loadTrends();
  $('trendsPeriod')?.addEventListener('change', () => { loadTrends(); loadPortfolio(); });

  // Trend card clicks → popup modal
  document.querySelectorAll('.trend-card').forEach(card => {
    card.addEventListener('click', () => {
      const key   = card.getAttribute('data-trend-key');
      const title = card.getAttribute('data-trend-title') || 'Chart';
      openTrendModal(key, title);
    });
  });

  // Sparkline clicks (delegated — rows render after init) → popup modal for that account
  document.addEventListener('click', (ev) => {
    const c = ev.target.closest('canvas[data-spark-acct]');
    if (!c) return;
    ev.stopPropagation();
    const acct = c.getAttribute('data-spark-acct');
    openTrendModal('account', acct + ' — Market Value');
  });

  // Modal close handlers
  $('trendModalClose')?.addEventListener('click', closeTrendModal);
  $('trendModalBackdrop')?.addEventListener('click', (ev) => {
    if (ev.target.id === 'trendModalBackdrop') closeTrendModal();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') closeTrendModal();
  });

  // Pre-populate the Realized account dropdown on page load so it's already
  // filled before the user clicks into the tab. (Tab-activation also calls
  // this, but pre-loading covers the case where the user lands directly on
  // Realized via hash, or where the auto-load on click hits an error.)
  loadRealizedAccounts().catch(e => console.warn('preload accounts:', e));

  // -------- Tab switching (Positions / Activity / Realized / Dividends) --------
  // Activity + Realized + Dividends panes load lazily on first activation
  // so the Positions tab opens fast.
  const _loadedTabs = new Set(['positions']);
  document.querySelectorAll('.pf-tab-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const tab = btn.getAttribute('data-pf-tab');
      document.querySelectorAll('.pf-tab-btn').forEach(b => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.pf-tab-pane').forEach(p => p.classList.toggle('active', p.id === `pf-pane-${tab}`));
      $('pfTabHint').textContent = ({
        positions: 'Snapshot positions (hist_cs / hist_f)',
        realized:  'Realized gains + transactions feed',
        dividends: 'Dividend income (cash + reinvested)',
        lifetime:  'Lifetime P/L per stock: realized + unrealized + dividends',
      })[tab] || '';
      if (tab === 'realized' && !_loadedTabs.has('realized')) {
        _loadedTabs.add('realized');
        await loadRealizedAccounts();
        await loadRealized();
        await loadActivity();
      }
      if (tab === 'lifetime' && window.loadLifetime) await window.loadLifetime();
      if (tab === 'dividends' && !_loadedTabs.has('dividends')) {
        _loadedTabs.add('dividends');
        await loadDividendAccounts();
        await loadDividends();
      }
    });
  });

  // Shared (Realized + Activity) filter wiring.
  // Any change to a Realized filter refreshes both grids; Group-by only
  // affects the Realized grid; Kind only affects the Activity grid.
  const _reloadBoth = () => { loadRealized(); loadActivity(); };
  ['realSrcFilter','realAccountFilter','realDatePreset','realFromDate','realToDate']
    .forEach(id => { const el = $(id); if (el) el.addEventListener('change', _reloadBoth); });
  $('realGroupBy')?.addEventListener('change', loadRealized);
  $('realSymFilter')?.addEventListener('change', _reloadBoth);
  $('realSymFilter')?.addEventListener('input', _debounce(_reloadBoth, 300));
  $('actKindFilter')?.addEventListener('change', loadActivity);

  // Dividends tab filter wiring -- same shape as the Realized block above.
  ['divSrcFilter','divAccountFilter','divDatePreset','divFromDate','divToDate','divGroupBy']
    .forEach(id => { const el = $(id); if (el) el.addEventListener('change', loadDividends); });
  $('divSymFilter')?.addEventListener('change', loadDividends);
  $('divSymFilter')?.addEventListener('input', _debounce(loadDividends, 300));
});

// ---- helpers shared by new tabs ----
function _debounce(fn, ms) {
  let t = null;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

// ---- snapshot staleness banner ----
async function loadSnapshotStatus() {
  const banner = $('snapshotStatusBanner');
  if (!banner) return;
  try {
    const resp = await fetchJson('/api/portfolio/snapshot-status');
    // API now returns { rows, last_activity_date, activity_today,
    //                   last_realized_date, realized_today }.
    // Tolerate the older array-only shape for forward-compat.
    const rows = Array.isArray(resp) ? resp : (resp && resp.rows) || [];
    const meta = Array.isArray(resp) ? {} : (resp || {});

    // ─── Per-tab default period (Activity & Realized) ─────────────────
    // Each tab checks its own data source. If today has rows there, leave
    // the dropdown at Today. Otherwise switch to Custom with from/to set
    // to the latest available date for THAT tab's data.
    try {
        // Activity tab → hist_cst (transactions)
        if (!meta.activity_today && meta.last_activity_date) {
            const aw = $('actWindow');
            if (aw) aw.value = 'custom';
            const af = $('actFromDate'); if (af) af.value = meta.last_activity_date;
            const at = $('actToDate');   if (at) at.value = meta.last_activity_date;
            const acw = $('actCustomDateWrap');
            if (acw) acw.style.display = 'inline-flex';
        }
        // Realized tab → drv_cs_realized_gain
        if (!meta.realized_today && meta.last_realized_date) {
            const rp = $('realDatePreset');
            if (rp) rp.value = 'custom';
            const rf = $('realFromDate'); if (rf) rf.value = meta.last_realized_date;
            const rt = $('realToDate');   if (rt) rt.value = meta.last_realized_date;
            const rcw = $('realCustomDateWrap');
            if (rcw) rcw.style.display = 'inline-flex';
        }
    } catch (_) { /* default-period setup is best-effort; never break stale banner */ }
    const stale = (rows || []).filter(r => Number(r.days_stale) >= 2);
    if (stale.length === 0) {
      banner.style.display = 'none';
      return;
    }
    const items = stale.map(r =>
      `<span style="margin-right:10px;">
         <strong>${escapeHtml(r.source)} ${escapeHtml(r.account)}:</strong>
         last snapshot ${escapeHtml(r.last_snapshot)} (${r.days_stale} days stale)
       </span>`).join('');
    banner.innerHTML =
      `<strong style="color:#5b4400;">Stale snapshots:</strong> ${items}` +
      `<span style="color:#666;"> &mdash; Activity / Realized tabs use transactions and are unaffected.</span>`;
    banner.style.display = 'block';
  } catch (e) {
    console.warn('snapshot-status failed', e);
    banner.style.display = 'none';
  }
}

// ---- Activity tab ----
async function loadActivity() {
  // Now sourced from the shared (Realized) filter bar — there is no
  // dedicated Activity filter bar anymore. Kind filter sits on its own
  // sub-bar between the two grids.
  const body = $('actBody');
  const empty = $('actEmpty');
  if (!body) return;
  const params = new URLSearchParams();
  // Date window: read the Realized preset + custom inputs.
  const preset = $('realDatePreset')?.value || 'today';
  const range = _realPresetRange(preset);
  if (range.from) params.set('from', range.from);
  if (range.to)   params.set('to',   range.to);
  if ($('realSrcFilter')?.value)     params.set('source',  $('realSrcFilter').value);
  if ($('realAccountFilter')?.value) params.set('account', $('realAccountFilter').value);
  if ($('realSymFilter')?.value)     params.set('symbol',  $('realSymFilter').value.trim().toUpperCase());
  if ($('actKindFilter')?.value)     params.set('kind',    $('actKindFilter').value);
  params.set('limit', '1000');

  body.innerHTML = '<tr><td colspan="10" style="padding:20px;text-align:center;color:#888;">Loading…</td></tr>';
  empty.style.display = 'none';
  let rows;
  try {
    rows = await fetchJson('/api/portfolio/activity?' + params.toString());
  } catch (e) {
    body.innerHTML = `<tr><td colspan="10" style="padding:20px;text-align:center;color:#b21f1f;">Error: ${escapeHtml(e.message)}</td></tr>`;
    return;
  }
  _actRows = rows || [];
  _renderActivity();
}

// Activity grid: click a header to sort (again to reverse); All / Buys / Sells buttons drive the Kind dropdown.
let _actRows = [];
let _actSort = { col: 'trade_date', dir: -1 };
function _renderActivity() {
  const body = $('actBody');
  const empty = $('actEmpty');
  const rows = _actRows.slice();
  const { col, dir } = _actSort;
  const num = ['quantity', 'price', 'amount', 'fees'].includes(col);
  rows.sort((a, b) => {
    let x = a[col], y = b[col];
    if (num) { x = x == null ? -Infinity : Number(x); y = y == null ? -Infinity : Number(y); return (x - y) * dir; }
    return String(x ?? '').localeCompare(String(y ?? '')) * dir;
  });
  document.querySelectorAll('#actGrid [data-act-sort]').forEach(th => {
    const s = th.querySelector('.sort-indicator');
    if (s) s.textContent = th.getAttribute('data-act-sort') === col ? (dir > 0 ? '▲' : '▼') : '';
  });
  const kind = $('actKindFilter')?.value || '';
  document.querySelectorAll('#actKindBtns [data-actkind]').forEach(b => {
    const on = b.getAttribute('data-actkind') === kind;
    b.style.fontWeight = on ? '700' : '400';
    b.style.outline = on ? '2px solid #2563eb' : '';
  });
  $('actRowCount').textContent = `${rows.length} rows`;
  if (rows.length === 0) {
    body.innerHTML = '';
    empty.style.display = 'block';
    return;
  }
  const kindColors = {
    BUY: '#dcfce7', SELL: '#fee2e2', DIV: '#dbeafe',
    INT: '#e0e7ff', CASH: '#f3f4f6', OTHER: '#fef3c7',
  };
  body.innerHTML = rows.map(r => {
    const kc = kindColors[r.action_kind] || '#fff';
    return `<tr>
      <td><span class="pill pill-${(r.source||'').toLowerCase()}">${escapeHtml(r.source||'')}</span></td>
      <td>${escapeHtml(r.trade_date||'')}</td>
      <td title="${escapeHtml(r.account||'')}">${escapeHtml((r.account||'').slice(0,30))}</td>
      <td><strong>${escapeHtml(r.symbol||'')}</strong></td>
      <td><span style="background:${kc};padding:1px 6px;border-radius:3px;font-weight:600;font-size:10px;">${escapeHtml(r.action_kind||'')}</span></td>
      <td title="${escapeHtml(r.action||'')}" style="max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml((r.action||'').slice(0,60))}</td>
      <td class="num">${fmtNum(r.quantity, 4)}</td>
      <td class="num">${fmtUsd(r.price)}</td>
      <td class="num ${gainClass(r.amount)}">${fmtUsd(r.amount)}</td>
      <td class="num">${fmtUsd(r.fees)}</td>
    </tr>`;
  }).join('');
}
document.addEventListener('click', ev => {
  const th = ev.target.closest('#actGrid [data-act-sort]');
  if (th) {
    const c = th.getAttribute('data-act-sort');
    _actSort = { col: c, dir: _actSort.col === c ? -_actSort.dir : (['trade_date', 'quantity', 'price', 'amount', 'fees'].includes(c) ? -1 : 1) };
    _renderActivity();
    return;
  }
  const b = ev.target.closest('#actKindBtns [data-actkind]');
  if (b && $('actKindFilter')) { $('actKindFilter').value = b.getAttribute('data-actkind'); loadActivity(); }
});

// ---- Realized tab ----
// Compute YYYY-MM-DD from a preset key.  Returns {from, to} (each may be null).
function _realPresetRange(preset) {
  const today = new Date();
  const ymd = (d) => d.toISOString().slice(0, 10);
  const tEnd = ymd(today);
  if (preset === 'today') {
    return { from: tEnd, to: tEnd };
  }
  if (preset === 'ytd') {
    return { from: `${today.getFullYear()}-01-01`, to: tEnd };
  }
  if (preset === 'mtd') {
    const m = String(today.getMonth() + 1).padStart(2, '0');
    return { from: `${today.getFullYear()}-${m}-01`, to: tEnd };
  }
  // Rolling windows: last30 / last90 / last180 / last365 / last1825.
  // Parse the number after 'last' so adding new options doesn't need code.
  if (preset.startsWith('last')) {
    const n = Number(preset.slice(4));
    if (Number.isFinite(n) && n > 0) {
      const d = new Date(today);
      d.setDate(d.getDate() - n);
      return { from: ymd(d), to: tEnd };
    }
  }
  if (preset === 'custom') {
    return { from: $('realFromDate')?.value || null, to: $('realToDate')?.value || null };
  }
  // 'all' or unrecognized
  return { from: null, to: null };
}

// Populate the Account dropdown.  Tries /api/portfolio/accounts?has_realized=true
// first; if that returns nothing (e.g. drv_realized_gain is empty for this DB),
// falls back to the union of all known accounts so the picker is never empty
// when accounts exist somewhere.
async function loadRealizedAccounts() {
  const sel = $('realAccountFilter');
  if (!sel) return;
  const prior = sel.value;
  const buildOpts = (rows) =>
    (rows || []).map(r => {
      const acct = r.account || '';
      const src  = r.source  || '';
      const label = src ? `[${src}] ${acct}` : acct;
      return `<option value="${escapeHtml(acct)}">${escapeHtml(label)}</option>`;
    }).join('');

  let rows = [];
  try {
    rows = await fetchJson('/api/portfolio/accounts?has_realized=true');
    if (!Array.isArray(rows) || rows.length === 0) {
      // Fall back to full account universe
      rows = await fetchJson('/api/portfolio/accounts?has_realized=false');
    }
  } catch (e) {
    console.error('loadRealizedAccounts failed:', e);
    try {
      rows = await fetchJson('/api/portfolio/accounts?has_realized=false');
    } catch (e2) {
      console.error('account-fallback also failed:', e2);
      rows = [];
    }
  }
  sel.innerHTML = '<option value="">All accounts</option>' + buildOpts(rows);
  if (prior) sel.value = prior;
  console.log(`[portfolio] loaded ${rows.length} accounts into Realized filter`);
}

async function loadRealized() {
  const groupBy = $('realGroupBy').value || 'symbol';
  const params = new URLSearchParams();
  params.set('group_by', groupBy);
  if ($('realSrcFilter').value) params.set('source', $('realSrcFilter').value);
  if ($('realSymFilter').value) params.set('symbol', $('realSymFilter').value.trim().toUpperCase());
  if ($('realAccountFilter')?.value) params.set('account', $('realAccountFilter').value);

  // Date preset → from/to.  Show/hide custom date inputs based on selection.
  const preset = $('realDatePreset')?.value || 'today';
  const wrap = $('realCustomDateWrap');
  if (wrap) wrap.style.display = (preset === 'custom') ? 'inline-flex' : 'none';
  const { from, to } = _realPresetRange(preset);
  if (from) params.set('from', from);
  if (to)   params.set('to',   to);

  // Build the table header based on groupBy
  const theadEl = $('realThead');
  const body    = $('realBody');
  const empty   = $('realEmpty');
  body.innerHTML = '<tr><td colspan="9" style="padding:20px;text-align:center;color:#888;">Loading…</td></tr>';
  empty.style.display = 'none';

  let rows;
  try {
    rows = await fetchJson('/api/portfolio/realized?' + params.toString());
  } catch (e) {
    body.innerHTML = `<tr><td colspan="9" style="padding:20px;text-align:center;color:#b21f1f;">Error: ${escapeHtml(e.message)}</td></tr>`;
    return;
  }

  // Roll up KPI tiles from the filtered response.  Works for both grouped
  // (symbol/account) and raw (sell-event) modes — schemas differ.
  // YTD/MTD always use the calendar boundaries vs today, regardless of the
  // date-range filter.
  const today = new Date();
  const ytdCut = `${today.getFullYear()}-01-01`;
  const mtdCut = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2,'0')}-01`;

  let totals;
  let nEstimatePending = 0;
  if (groupBy === 'none') {
    // Each row is a single sell event. Aggregate the realized_gain column.
    // Estimate rows (is_estimate, from drv_realized_gain_estimate — provisional,
    // pending the real CST/FT transaction) are shown in the table but excluded
    // from the KPI totals so they never inflate the confirmed numbers.
    totals = (rows||[]).reduce((m, r) => {
      if (r.is_estimate) { nEstimatePending++; return m; }
      const g = Number(r.realized_gain || 0);
      m.all += g;
      if (r.is_long_term) m.lt += g; else m.st += g;
      const sd = r.sell_date || '';
      if (sd >= ytdCut) m.ytd += g;
      if (sd >= mtdCut) m.mtd += g;
      m.n   += 1;
      return m;
    }, {ytd:0,mtd:0,all:0,lt:0,st:0,n:0});
  } else {
    totals = (rows||[]).reduce((m, r) => {
      m.ytd += Number(r.ytd_realized||0);
      m.mtd += Number(r.mtd_realized||0);
      m.all += Number(r.total_realized||0);
      m.lt  += Number(r.long_term_gain||0);
      m.st  += Number(r.short_term_gain||0);
      m.n   += Number(r.n_sells||0);
      return m;
    }, {ytd:0,mtd:0,all:0,lt:0,st:0,n:0});
  }
  $('realKpiYtd').textContent = fmtUsd(totals.ytd);
  $('realKpiYtd').className   = 'kpi-value ' + gainClass(totals.ytd);
  $('realKpiMtd').textContent = fmtUsd(totals.mtd);
  $('realKpiMtd').className   = 'kpi-value ' + gainClass(totals.mtd);
  $('realKpiAll').textContent = fmtUsd(totals.all);
  $('realKpiAll').className   = 'kpi-value ' + gainClass(totals.all);
  $('realKpiLT').textContent  = fmtUsd(totals.lt);
  $('realKpiLT').className    = 'kpi-value ' + gainClass(totals.lt);
  $('realKpiST').textContent  = fmtUsd(totals.st);
  $('realKpiST').className    = 'kpi-value ' + gainClass(totals.st);
  $('realKpiN').textContent   = String(totals.n);

  // Sub-line under "Total Realized" describes the active filter scope so the
  // user knows what these numbers reflect.
  const sub = [];
  if ($('realSrcFilter').value)      sub.push($('realSrcFilter').value);
  if ($('realAccountFilter')?.value) sub.push($('realAccountFilter').value);
  if ($('realSymFilter').value)      sub.push($('realSymFilter').value.trim().toUpperCase());
  if (from || to) sub.push(`${from || '…'} → ${to || 'today'}`);
  if (nEstimatePending > 0) sub.push(`${nEstimatePending} pending estimate${nEstimatePending===1?'':'s'} (excluded)`);
  const subEl = $('realKpiAllSub');
  if (subEl) subEl.textContent = sub.length ? sub.join(' • ') : 'all accounts • all time';

  $('realRowCount').textContent = `${(rows||[]).length} rows`;
  if (!rows || rows.length === 0) {
    body.innerHTML = '';
    theadEl.innerHTML = '';
    empty.style.display = 'block';
    return;
  }

  if (groupBy === 'none') {
    theadEl.innerHTML = `<tr>
      <th>Sell Date</th><th>Src</th><th>Account</th><th>Symbol</th>
      <th class="num">Shares</th><th class="num">Proceeds</th>
      <th class="num">Cost</th>
      <th class="num">Realized</th>
      <th class="num">%</th><th class="num">Hold (d)</th><th>LT?</th>
    </tr>`;
    body.innerHTML = rows.map(r => `<tr${r.is_estimate ? ' class="real-est-row" title="Estimated: qty-diff vs. prior snapshot x that day\'s last price — provisional until the CST/FT transaction file confirms the real sale."' : ''}>
      <td>${escapeHtml(r.sell_date||'')}${r.is_estimate ? ' <span class="pill pill-est">est.</span>' : ''}</td>
      <td><span class="pill pill-${(r.source||'').toLowerCase()}">${escapeHtml(r.source||'')}</span></td>
      <td title="${escapeHtml(r.account||'')}">${escapeHtml((r.account||'').slice(0,28))}</td>
      <td><strong>${escapeHtml(r.symbol||'')}</strong></td>
      <td class="num">${fmtNum(r.shares_sold, 4)}</td>
      <td class="num">${fmtUsd(r.sell_proceeds)}</td>
      <td class="num">${fmtUsd(r.cost_basis)}</td>
      <td class="num ${gainClass(r.realized_gain)}">${fmtUsd(r.realized_gain)}</td>
      <td class="num ${gainClass(r.realized_gain_pct)}">${fmtPct(r.realized_gain_pct)}</td>
      <td class="num">${fmtNum(r.holding_days_avg, 0)}</td>
      <td>${r.is_long_term ? '✓' : ''}</td>
    </tr>`).join('');
  } else {
    const label = groupBy === 'symbol' ? 'Symbol' : 'Account';
    theadEl.innerHTML = `<tr>
      <th>${label}</th>
      <th class="num">Sells</th>
      <th class="num">Shares</th>
      <th class="num">Proceeds</th>
      <th class="num">Cost</th>
      <th class="num">Realized</th>
      <th class="num">YTD</th>
      <th class="num">MTD</th>
      <th class="num">LT $</th>
      <th class="num">ST $</th>
      <th>First → Last</th>
    </tr>`;
    body.innerHTML = rows.map(r => `<tr>
      <td><strong>${escapeHtml(r.bucket||'')}</strong></td>
      <td class="num">${r.n_sells||0}</td>
      <td class="num">${fmtNum(r.total_shares, 4)}</td>
      <td class="num">${fmtUsd(r.total_proceeds)}</td>
      <td class="num">${fmtUsd(r.total_cost)}</td>
      <td class="num ${gainClass(r.total_realized)}">${fmtUsd(r.total_realized)}</td>
      <td class="num ${gainClass(r.ytd_realized)}">${fmtUsd(r.ytd_realized)}</td>
      <td class="num ${gainClass(r.mtd_realized)}">${fmtUsd(r.mtd_realized)}</td>
      <td class="num ${gainClass(r.long_term_gain)}">${fmtUsd(r.long_term_gain)}</td>
      <td class="num ${gainClass(r.short_term_gain)}">${fmtUsd(r.short_term_gain)}</td>
      <td>${escapeHtml(r.first_sell||'')} → ${escapeHtml(r.last_sell||'')}</td>
    </tr>`).join('');
  }
}

// ---- Dividends tab -- same shape as the Realized block above, on
// purpose, so the two behave identically. Default preset is YTD (not
// Today, unlike Realized) since dividend payments are sparse events --
// "Today" would show empty almost always. ----
function _divPresetRange(preset) {
  const today = new Date();
  const ymd = (d) => d.toISOString().slice(0, 10);
  const tEnd = ymd(today);
  if (preset === 'today') return { from: tEnd, to: tEnd };
  if (preset === 'ytd') return { from: `${today.getFullYear()}-01-01`, to: tEnd };
  if (preset === 'mtd') {
    const m = String(today.getMonth() + 1).padStart(2, '0');
    return { from: `${today.getFullYear()}-${m}-01`, to: tEnd };
  }
  if (preset.startsWith('last')) {
    const n = Number(preset.slice(4));
    if (Number.isFinite(n) && n > 0) {
      const d = new Date(today);
      d.setDate(d.getDate() - n);
      return { from: ymd(d), to: tEnd };
    }
  }
  if (preset === 'custom') {
    return { from: $('divFromDate')?.value || null, to: $('divToDate')?.value || null };
  }
  return { from: null, to: null };
}

// Populate the Dividends tab's Account dropdown. Uses has_dividends=true
// (matches drv_dividend_income.account's own convention, unlike the
// has_realized=false fallback which returns a friendly display label that
// wouldn't actually match either table -- see api/routers/dash.py's
// get_portfolio_accounts comment).
async function loadDividendAccounts() {
  const sel = $('divAccountFilter');
  if (!sel) return;
  const prior = sel.value;
  const buildOpts = (rows) =>
    (rows || []).map(r => {
      const acct = r.account || '';
      const src  = r.source  || '';
      const label = src ? `[${src}] ${acct}` : acct;
      return `<option value="${escapeHtml(acct)}">${escapeHtml(label)}</option>`;
    }).join('');

  let rows = [];
  try {
    rows = await fetchJson('/api/portfolio/accounts?has_dividends=true');
  } catch (e) {
    console.error('loadDividendAccounts failed:', e);
  }
  sel.innerHTML = '<option value="">All accounts</option>' + buildOpts(rows);
  if (prior) sel.value = prior;
}

async function loadDividends() {
  const groupBy = $('divGroupBy').value || 'symbol';
  const params = new URLSearchParams();
  params.set('group_by', groupBy);
  if ($('divSrcFilter').value) params.set('source', $('divSrcFilter').value);
  if ($('divSymFilter').value) params.set('symbol', $('divSymFilter').value.trim().toUpperCase());
  if ($('divAccountFilter')?.value) params.set('account', $('divAccountFilter').value);

  const preset = $('divDatePreset')?.value || 'ytd';
  const wrap = $('divCustomDateWrap');
  if (wrap) wrap.style.display = (preset === 'custom') ? 'inline-flex' : 'none';
  const { from, to } = _divPresetRange(preset);
  if (from) params.set('from', from);
  if (to)   params.set('to',   to);

  const theadEl = $('divThead');
  const body    = $('divBody');
  const empty   = $('divEmpty');
  body.innerHTML = '<tr><td colspan="8" style="padding:20px;text-align:center;color:#888;">Loading…</td></tr>';
  empty.style.display = 'none';

  let rows;
  try {
    rows = await fetchJson('/api/portfolio/dividends?' + params.toString());
  } catch (e) {
    body.innerHTML = `<tr><td colspan="8" style="padding:20px;text-align:center;color:#b21f1f;">Error: ${escapeHtml(e.message)}</td></tr>`;
    return;
  }

  // KPI tiles. YTD/MTD always use calendar boundaries vs today, regardless
  // of the date-range filter -- same convention loadRealized() uses.
  const today = new Date();
  const ytdCut = `${today.getFullYear()}-01-01`;
  const mtdCut = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2,'0')}-01`;

  let totals;
  if (groupBy === 'none') {
    totals = (rows||[]).reduce((m, r) => {
      const amt = Number(r.amount || 0);
      m.all += amt;
      if (r.is_reinvested) m.reinvested += amt; else m.cash += amt;
      const pd = r.pay_date || '';
      if (pd >= ytdCut) m.ytd += amt;
      if (pd >= mtdCut) m.mtd += amt;
      m.n += 1;
      return m;
    }, {ytd:0, mtd:0, all:0, cash:0, reinvested:0, n:0});
  } else {
    totals = (rows||[]).reduce((m, r) => {
      m.ytd += Number(r.ytd_amount||0);
      m.mtd += Number(r.mtd_amount||0);
      m.all += Number(r.total_amount||0);
      m.cash += Number(r.cash_amount||0);
      m.reinvested += Number(r.reinvested_amount||0);
      m.n += Number(r.n_payments||0);
      return m;
    }, {ytd:0, mtd:0, all:0, cash:0, reinvested:0, n:0});
  }
  $('divKpiYtd').textContent = fmtUsd(totals.ytd);
  $('divKpiMtd').textContent = fmtUsd(totals.mtd);
  $('divKpiAll').textContent = fmtUsd(totals.all);
  $('divKpiCash').textContent = fmtUsd(totals.cash);
  $('divKpiReinvest').textContent = fmtUsd(totals.reinvested);
  $('divKpiN').textContent = String(totals.n);

  const sub = [];
  if ($('divSrcFilter').value)      sub.push($('divSrcFilter').value);
  if ($('divAccountFilter')?.value) sub.push($('divAccountFilter').value);
  if ($('divSymFilter').value)      sub.push($('divSymFilter').value.trim().toUpperCase());
  if (from || to) sub.push(`${from || '…'} → ${to || 'today'}`);
  const subEl = $('divKpiAllSub');
  if (subEl) subEl.textContent = sub.length ? sub.join(' • ') : 'all accounts • all time';

  $('divRowCount').textContent = `${(rows||[]).length} rows`;
  if (!rows || rows.length === 0) {
    body.innerHTML = '';
    theadEl.innerHTML = '';
    empty.style.display = 'block';
    return;
  }

  if (groupBy === 'none') {
    theadEl.innerHTML = `<tr>
      <th>Pay Date</th><th>Src</th><th>Account</th><th>Symbol</th>
      <th class="num">Amount</th><th>Leg</th><th>Action</th>
    </tr>`;
    body.innerHTML = rows.map(r => `<tr>
      <td>${escapeHtml(r.pay_date||'')}</td>
      <td><span class="pill pill-${(r.source||'').toLowerCase()}">${escapeHtml(r.source||'')}</span></td>
      <td title="${escapeHtml(r.account||'')}">${escapeHtml((r.account||'').slice(0,28))}</td>
      <td><strong>${escapeHtml(r.symbol||'')}</strong></td>
      <td class="num">${fmtUsd(r.amount)}</td>
      <td>${r.is_reinvested ? 'Reinvested' : 'Cash'}</td>
      <td title="${escapeHtml(r.raw_action||'')}">${escapeHtml((r.raw_action||'').slice(0,40))}</td>
    </tr>`).join('');
  } else {
    const label = groupBy === 'symbol' ? 'Symbol' : 'Account';
    theadEl.innerHTML = `<tr>
      <th>${label}</th>
      <th class="num">Payments</th>
      <th class="num">Total</th>
      <th class="num">Cash</th>
      <th class="num">Reinvested</th>
      <th class="num">YTD</th>
      <th class="num">MTD</th>
      <th class="num" title="${label === 'Account' ? 'Current total cost basis across every symbol held in the account, right now' : 'Position size (cost basis) actually held at the time of the MOST RECENT dividend payment -- from the hist_f/hist_cs snapshot history, not a lifetime sum of every buy (which badly overstates an actively-traded position -- e.g. a symbol bought/sold dozens of times a year)'}">Investment</th>
      <th class="num" title="Average of each individual payment's own yield (that payment's $ ÷ what was actually held right then) -- correct for a position whose size changes over time, not total income ÷ one snapshot">Yield on Cost</th>
      <th>First → Last</th>
    </tr>`;
    body.innerHTML = rows.map(r => {
      const isApprox = r.investment_basis === 'point_in_time_approx';
      const isAcctTotal = r.investment_basis === 'current_account_total';
      const invTitle = r.cost_basis == null ? 'No position snapshot found within 30 days of the most recent payment (e.g. a pure cash-sweep fund, a position built entirely via dividend reinvestment, or bought before the loaded transaction history begins)'
        : isAcctTotal ? 'Current total cost basis across every symbol held in this account, right now'
        : isApprox ? 'No snapshot on or before the most recent payment date -- using the nearest snapshot within 30 days AFTER it instead (position was likely just opened around then)'
        : 'Position size as of the most recent payment date, summed across every account that pays this symbol a dividend (exact snapshot on or before that date)';
      return `<tr>
      <td><strong>${escapeHtml(r.bucket||'')}</strong></td>
      <td class="num">${r.n_payments||0}</td>
      <td class="num">${fmtUsd(r.total_amount)}</td>
      <td class="num">${fmtUsd(r.cash_amount)}</td>
      <td class="num">${fmtUsd(r.reinvested_amount)}</td>
      <td class="num">${fmtUsd(r.ytd_amount)}</td>
      <td class="num">${fmtUsd(r.mtd_amount)}</td>
      <td class="num" title="${invTitle}">${r.cost_basis!=null ? fmtUsd(r.cost_basis) + (isApprox ? ' ~' : '') : '—'}</td>
      <td class="num">${fmtPct(r.yield_on_cost_pct, 1) || '—'}</td>
      <td>${escapeHtml(r.first_payment||'')} → ${escapeHtml(r.last_payment||'')}</td>
    </tr>`;
    }).join('');
  }
}

function _portSymClick(el) {
  openChartModal(el.dataset.sym, {
    description: el.dataset.desc,
  });
}
window._portSymClick = _portSymClick;
