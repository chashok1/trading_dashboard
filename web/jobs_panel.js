// Dashboard "Background jobs" panel: the same live list as the Jobs screen (GET /api/jobs), short form.
(function () {
  'use strict';
  const body = document.getElementById('jobsPanelBody');
  const head = document.getElementById('jobsPanelSummary');
  if (!body || !head) return;
  const COLOR = { ok: '#16a34a', running: '#2563eb', late: '#d97706', failed: '#dc2626', stopped: '#dc2626',
                  off: '#a8a29e', waiting: '#a8a29e' };
  const LABEL = { ok: 'healthy', running: 'running', late: 'late', failed: 'failed', stopped: 'not running',
                  off: 'off', waiting: 'waiting' };
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const short = iso => iso ? new Date(iso.slice(0, 19)).toLocaleString('en-US',
    { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'not yet';

  async function load() {
    try {
      const r = await fetch('/api/jobs');
      if (!r.ok) return;
      const d = await r.json();
      const jobs = d.jobs.filter(j => !j.parent);
      const bad = d.jobs.filter(j => ['failed', 'late', 'stopped'].includes(j.status)).length;
      head.innerHTML = 'Background jobs' + (bad ? ' <span style="color:#dc2626;font-weight:700;">&middot; ' + bad
        + (bad === 1 ? ' needs' : ' need') + ' attention</span>' : ' <span style="color:#16a34a;">&middot; all healthy</span>');
      body.innerHTML = '<ul>' + jobs.map(j => '<li title="' + esc(j.what + (j.reason ? ' — ' + j.reason : '')) + '">'
        + '<a href="/jobs#' + encodeURIComponent(j.key) + '" style="text-decoration:none;color:inherit;">'
        + '<span style="display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;background:' + COLOR[j.status] + '"></span>'
        + '<strong>' + esc(j.name) + '</strong> — ' + LABEL[j.status]
        + '<span class="job-schedule">Last run ' + short(j.last_run) + '</span></a></li>').join('')
        + '</ul><a href="/jobs">Open the Jobs screen &rarr;</a>';
    } catch (e) { /* the panel stays as it was */ }
  }

  load();
  setInterval(() => { if (document.visibilityState === 'visible') load(); }, 60000);
})();
