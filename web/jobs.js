// Jobs screen: every background job, its health and its recent runs. Data: GET /api/jobs (docs/jobs_logic.md).
(function () {
  'use strict';
  const REFRESH_MS = 30000;
  const LABEL = { ok: 'Healthy', running: 'Running', late: 'Late', failed: 'Failed', stopped: 'Not running',
                  off: 'Off', waiting: 'Waiting' };
  const TILES = [
    ['all', 'All jobs', () => true],
    ['attention', 'Need attention', j => ['failed', 'late', 'stopped'].includes(j.status)],
    ['ok', 'Healthy', j => j.status === 'ok' || j.status === 'running'],
    ['idle', 'Waiting or off', j => j.status === 'waiting' || j.status === 'off'],
  ];
  let data = null, filter = 'all';
  let shown = null;          // job whose details window is open

  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // Server times are ET with no zone: read the parts, never let the browser shift them.
  function when(iso) {
    if (!iso) return '&mdash;';
    const d = new Date(iso.slice(0, 19));
    const today = new Date((data.now || '').slice(0, 10) + 'T00:00:00');
    const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - today) / 86400000);
    const day = days === 0 ? 'Today' : days === -1 ? 'Yesterday' : days === 1 ? 'Tomorrow'
      : d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
    return day + ' ' + d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  }
  function took(s) {
    if (s == null) return '';
    if (s < 1) return 'under 1 sec';
    if (s < 90) return Math.round(s) + ' sec';
    return Math.round(s / 60) + ' min';
  }
  const pill = st => '<span class="jb-pill jb-' + st + '">' + LABEL[st] + '</span>';

  function row(j) {
    return '<tr class="jb-row' + (j.parent ? ' jb-step' : '') + '" tabindex="0" data-key="' + esc(j.key) + '" title="Show details">'
      + '<td><div class="jb-name">' + esc(j.name) + '</div><div class="jb-what">' + esc(j.what) + '</div></td>'
      + '<td>' + pill(j.status) + (j.reason ? '<div class="jb-sub">' + esc(j.reason) + '</div>' : '') + '</td>'
      + '<td>' + esc(j.when) + '</td>'
      + '<td>' + when(j.last_run) + '</td>'
      + '<td>' + when(j.next_run) + '</td></tr>';
  }

  // Details window: everything about one job, so nobody has to read the code.
  function details(j) {
    const i = j.info;
    const fact = (label, value) => value ? '<dt>' + label + '</dt><dd>' + value + '</dd>' : '';
    const parent = j.parent && data.jobs.find(x => x.key === j.parent);
    return '<button type="button" class="jb-x" aria-label="Close">&times;</button>'
      + '<h2 id="jbTitle">' + esc(j.name) + '</h2><div class="jb-sub">' + esc(j.group) + (parent ? ' &middot; step of ' + esc(parent.name) : '') + '</div>'
      + '<dl class="jb-facts">'
      + fact('Health', pill(j.status) + ' ' + esc(j.reason))
      + fact('Schedule', esc(j.when))
      + fact('Runs in', j.host === 'app' ? 'The app' : 'The scheduler')
      + fact('Last run', when(j.last_run) + (j.seconds != null && !j.from_data ? ' &middot; took ' + took(j.seconds) : '')
             + (j.from_data ? ' <span class="jb-sub">(worked out from saved data)</span>' : ''))
      + fact('Last success', j.last_ok ? when(j.last_ok) : '')
      + fact('Next run', j.next_run ? when(j.next_run) : '')
      + fact('Last result', j.detail ? '<span class="' + (j.status === 'failed' ? 'jb-error' : '') + '">' + esc(j.detail) + '</span>' : '')
      + fact('Failures in a row', j.fail_streak ? String(j.fail_streak) : '')
      + '</dl>'
      + '<h3>What it does</h3><ul>' + i.does.map(t => '<li>' + esc(t) + '</li>').join('') + '</ul>'
      + '<h3>Gets its information from</h3>' + esc(i.uses)
      + '<h3>Where you see the result</h3>' + esc(i.shows)
      + '<h3>If it does not run</h3>' + esc(i.missed)
      + '<h3>What to do</h3>' + esc(i.fix)
      + '<h3>Recent runs</h3><div class="jb-hist" id="jbHist">Loading&hellip;</div>';
  }

  async function show(key, focus) {
    const j = data.jobs.find(x => x.key === key);
    if (!j) return close();
    shown = key;
    const top = $('jbBack').hidden ? 0 : $('jbPanel').scrollTop;
    $('jbPanel').innerHTML = details(j);
    $('jbBack').hidden = false;
    const html = await history(key);
    if (shown !== key) return;
    $('jbHist').innerHTML = html;
    $('jbPanel').scrollTop = top;
    if (focus) $('jbPanel').querySelector('.jb-x').focus();
  }

  function close() {
    shown = null;
    $('jbBack').hidden = true;
    if (location.hash) window.history.replaceState(null, '', location.pathname);
  }

  function render() {
    const s = data.scheduler;
    const note = !s.running ? 'The scheduler is not running, so scheduled jobs will not happen. Start it on the <a href="/file-monitor">File Monitor</a> screen.'
      : !s.recording ? 'The scheduler is running but not yet recording its jobs. Restart it once to start.' : '';
    $('jbNote').hidden = !note;
    $('jbNote').innerHTML = note;
    $('jbTiles').innerHTML = TILES.map(([k, label, test]) =>
      '<button type="button" class="jb-tile' + (filter === k ? ' on' : '') + '" data-filter="' + k + '"><b>'
      + data.jobs.filter(test).length + '</b><span>' + label + '</span></button>').join('');
    const test = TILES.find(t => t[0] === filter)[2];
    const head = '<colgroup><col style="width:40%"><col style="width:16%"><col style="width:22%"><col style="width:11%">'
      + '<col style="width:11%"></colgroup><thead><tr><th>Job</th><th>Health</th><th>Schedule</th>'
      + '<th>Last run</th><th>Next run</th></tr></thead>';
    const html = data.groups.map(g => {
      const rows = data.jobs.filter(j => j.group === g && test(j));
      return rows.length ? '<section class="jb-card"><h2>' + esc(g) + '</h2><table class="jb">' + head + '<tbody>'
        + rows.map(row).join('') + '</tbody></table></section>' : '';
    }).join('<div style="height:10px"></div>');
    $('jbGroups').innerHTML = html || '<div class="jb-note">Nothing here.</div>';
    $('jbUpdated').textContent = 'Updated ' + new Date(data.now.slice(0, 19)).toLocaleTimeString('en-US') + ' ET';
  }

  async function history(key) {
    const r = await fetch('/api/jobs/' + encodeURIComponent(key) + '/runs?limit=15');
    const runs = r.ok ? await r.json() : [];
    if (!runs.length) return '<div class="jb-sub">No runs recorded yet. Frequent checks are only recorded here when they fail.</div>';
    return '<table><tbody>' + runs.map(x => '<tr><td style="width:170px">' + when(x.started_at) + '</td><td style="width:90px">'
      + pill(x.status) + '</td><td style="width:80px">' + took(x.seconds) + '</td><td class="' + (x.status === 'failed' ? 'jb-error' : '')
      + '">' + esc(x.detail) + '</td></tr>').join('') + '</tbody></table>';
  }

  async function load() {
    try {
      const r = await fetch('/api/jobs');
      if (!r.ok) throw new Error('HTTP ' + r.status);
      data = await r.json();
      render();
      const wanted = shown || decodeURIComponent(location.hash.slice(1));
      if (wanted) show(wanted, !shown);
    } catch (e) {
      $('jbNote').hidden = false;
      $('jbNote').textContent = 'Could not load the jobs (' + e.message + '). If the app was just updated, restart it.';
    }
  }

  $('jbRefresh').addEventListener('click', load);
  $('jbTiles').addEventListener('click', e => {
    const t = e.target.closest('[data-filter]');
    if (t) { filter = t.dataset.filter; render(); }
  });
  const pick = e => {
    const tr = e.target.closest('tr.jb-row');
    if (tr) show(tr.dataset.key, true);
  };
  $('jbGroups').addEventListener('click', pick);
  $('jbGroups').addEventListener('keydown', e => { if (e.key === 'Enter') pick(e); });
  $('jbBack').addEventListener('click', e => { if (e.target === $('jbBack') || e.target.closest('.jb-x')) close(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && shown) close(); });
  window.addEventListener('hashchange', () => { if (data && location.hash) show(decodeURIComponent(location.hash.slice(1)), true); });

  load();
  setInterval(() => { if (document.visibilityState === 'visible') load(); }, REFRESH_MS);
})();
