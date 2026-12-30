// Done popup / Focus card: three bars showing where this trade leaves the stock, its sector and its asset class (2026-12-22).
// Display only. Stock: the account's Min / Max (row.account_sizes) and the planned buy / sell; sector and class: the
// acct-room "levels" (plan target, held, other stocks' planned buys). Styles: .pb-* in actionable.html.
//   positionBarsHtml({ acct, side: 'BUY'|'SELL', amt, size, room })
//     size = the account's entry in row.account_sizes; room = the acct-room answer ({state, rows}) plus sym; null = still loading
function positionBarsHtml(o) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const usd = n => (n < 0 ? '-' : '') + (Math.abs(n) >= 1e3 ? '$' + (Math.abs(n) / 1e3).toFixed(1) + 'K' : '$' + Math.round(Math.abs(n)));
  const size = o.size;
  if (!o.acct || !size || size.computed === false) return '';
  const held = Number(size.held) || 0, mn = Number(size.min) || 0, mx = Number(size.max) || 0, unit = Number(size.unit) || 0;
  const buy = o.side === 'BUY';
  const amt = Math.max(0, buy ? Number(o.amt) || 0 : Math.min(Number(o.amt) || 0, held));
  const after = buy ? held + amt : held - amt;
  const d = o.room, x = d && d.state === 'active' ? (d.rows || {})[o.sym] || null : null;
  const plannedBuy = Number(x && x.planned) || 0, plannedSell = Number(x && x.planned_sell) || 0;
  const planAt = plannedSell > 0 ? Math.max(0, held - plannedSell) : plannedBuy > 0 ? held + plannedBuy : null;

  const seg = (from, to, cls, scale) => to - from > 0
    ? '<i class="' + cls + '" style="left:' + (from / scale * 100).toFixed(2) + '%;width:' + ((to - from) / scale * 100).toFixed(2) + '%"></i>' : '';
  const tick = (at, cls, scale) => '<b class="pb-tick ' + cls + '" style="left:' + (at / scale * 100).toFixed(2) + '%"></b>';
  const row = (title, right, bar, under, tone) => '<div class="pb-row ' + tone + '"><div class="pb-head"><span class="pb-name">' + esc(title)
    + '</span>' + right + '</div>' + bar + (under || '') + '</div>';

  // ---- this stock ----
  const tone = mx > 0 && after > mx + 0.5 ? 'pb-over' : mn > 0 && after < mn - 0.5 && after > 0 ? 'pb-low' : 'pb-ok';
  const scale = Math.max(mx, held, after, planAt || 0, 1) * 1.1;
  const planText = !d ? '…' : d.state !== 'active' ? 'no active plan'
    : plannedSell > 0 ? 'plan: sell ' + usd(plannedSell) + ' more'
    : plannedBuy > 0 ? 'plan: buy ' + usd(plannedBuy) + ' more' + (x.planned_group ? ' (shared with its group)' : '')
    : x && x.in_plan ? 'in plan, nothing to buy' : 'not planned';
  const state = tone === 'pb-over' ? 'over Max by ' + usd(after - mx) + ' · ' : tone === 'pb-low' ? 'below Min · ' : '';
  // hover text: bulleted, only the parts that are on this bar
  const tip = lines => ' title="' + esc(lines.filter(Boolean).map(t => '• ' + t).join('\n')) + '"';
  const striped = amt > 0 ? 'Stripes: ' + (buy ? 'this buy adds ' : 'this sell takes away ') + usd(amt) + ' (colour of the action)' : '';
  // 2026-12-30, user: a small ruler mark under the bar at every Unit (not on Min / Max)
  let marks = '';
  if (unit > 0 && scale / unit <= 40) {
    for (let at = unit; at < scale; at += unit) {
      if (Math.abs(at - mn) > unit / 8 && Math.abs(at - mx) > unit / 8) marks += tick(at, 'pb-unit', scale);
    }
  }
  const stockTip = tip(['Solid: what you hold and keep, ' + usd(Math.min(held, after)), striped,
    mx > 0 ? 'Dark lines: Min ' + usd(mn) + ' and Max ' + usd(mx) : '',
    planAt == null ? '' : '▼: where the whole planned trade ends, ' + usd(planAt),
    marks ? 'Small marks: every Unit, ' + usd(unit) : '',
    'Solid colour is after this trade: green = in range, amber = below Min, red = over Max']);
  const stockBar = '<div class="pb-wrap"' + stockTip + '>' + (planAt == null ? '' : '<span class="pb-plan' + (mx > 0 && planAt > mx + 0.5 ? ' pb-planover' : '')
      + '" style="left:' + (planAt / scale * 100).toFixed(2) + '%" title="' + esc('Where the whole planned trade ends: ' + usd(planAt)) + '">▼</span>')
    + '<div class="pb-bar">' + seg(0, Math.min(held, after), 'pb-held', scale) + seg(Math.min(held, after), Math.max(held, after), buy ? 'pb-add' : 'pb-cut', scale)
    + (mn > 0 ? tick(mn, 'pb-min', scale) : '') + (mx > 0 ? tick(mx, 'pb-max', scale) : '') + marks + '</div></div>';
  const lbl = (at, text) => '<span style="left:' + Math.min(92, Math.max(8, at / scale * 100)).toFixed(2) + '%">' + text + '</span>';
  let under;
  if (!(mx > 0)) under = '<div class="pb-sub">No Min / Max for this stock</div>';
  else if ((mx - mn) / scale < 0.18) under = '<div class="pb-sub">Min ' + usd(mn) + ' · Max ' + usd(mx) + '</div>';
  else under = '<div class="pb-labels">' + (mn > 0 ? lbl(mn, 'Min ' + usd(mn)) : '') + lbl(mx, 'Max ' + usd(mx)) + '</div>';
  // 2026-12-26, user: the room left to Max, after this trade (as the bar and the sector / class lines count it)
  const left = mx > 0 && tone !== 'pb-over' ? '<strong>' + usd(Math.max(0, mx - after)) + ' left</strong> · ' : '';
  let html = row(unit > 0 ? 'Unit ' + usd(unit) : 'This stock', '<span class="pb-note">' + left + state + planText + '</span>', stockBar, under, tone);

  // ---- sector and asset class ----
  if (!d) return '<div class="pb">' + html + '<div class="pb-sub">Loading sector and asset class…</div></div>';
  if (d.state !== 'active') return '<div class="pb">' + html + '<div class="pb-sub">No sector / asset class bars: ' + esc(o.acct) + ' has no active plan.</div></div>';
  const levels = (x && x.levels) || [];
  const find = k => levels.find(l => l.kind === k);
  const cls = find('cls'), sector = find('sector');
  const doneBuy = Number(x && x.done_buy) || 0;      // marked Done today: not in the positions file yet, so it still uses room
  const change = buy ? amt : -amt;
  const free = l => (l.kind === 'cash' ? l.plan : l.plan - l.held) - (l.planned || 0) - doneBuy - change;
  const level = (l, right) => {
    const used = l.held + doneBuy, other = l.planned || 0, left = free(l);
    const base = buy ? used : Math.max(0, used - amt), top = buy ? used + amt : used;
    const sc = Math.max(l.plan, top + other, 1) * 1.02;
    const note = usd(l.held) + ' held' + (doneBuy > 0 ? ' + ' + usd(doneBuy) + ' done today' : '') + (other > 0 ? ' + ' + usd(other) + ' other plans' : '')
      + ', of ' + usd(l.plan) + ' target · <strong>' + (left < 0 ? 'over by ' + usd(-left) : usd(left) + ' free') + '</strong>';
    const levelTip = tip(['Solid: ' + (buy || !(amt > 0) ? 'held now, ' : 'left after this sale, ') + usd(base) + (doneBuy > 0 ? ' (includes done today)' : ''), striped,
      other > 0 ? 'Grey: planned for your other stocks, ' + usd(other) : '',
      'Dark line: your plan target, ' + usd(l.plan),
      left < 0 ? 'Over the target by ' + usd(-left) : 'Still free: ' + usd(left),
      'Solid colour: green = within target, red = over']);
    const bar = '<div class="pb-wrap"' + levelTip + '><div class="pb-bar pb-thin">' + seg(0, base, 'pb-held', sc) + seg(base, top, buy ? 'pb-add' : 'pb-cut', sc)
      + seg(top, top + other, 'pb-other', sc) + tick(l.plan, 'pb-max', sc) + '</div></div>';
    // 2026-12-24, user: name (and cash) above the bar, the figures under it
    return row(l.name, right, bar, '<div class="pb-note pb-below">' + note + '</div>', left < 0 ? 'pb-over' : 'pb-ok');
  };
  // cash: always shown, at the right of the last bar's title line (2026-12-24, user); short of cash reads red.
  const cash = find('cash');
  let cashNote = '';
  if (cash) {
    const left = free(cash);
    cashNote = '<span class="pb-cash' + (left < 0 ? ' pb-short' : '') + '" title="' + esc('• Cash your plan lets you use in this account\n• After the buys planned for your other stocks, and this trade') + '">'
      + (left < 0 ? 'Short of cash by ' + usd(-left) : 'Free cash: ' + usd(left)) + '</span>';
  }
  if (sector) html += level(sector, cls ? '' : cashNote);
  if (cls) html += level(cls, cashNote);
  if (!cls && !sector) html += '<div class="pb-sub">No sector / asset class figures for this stock in ' + esc(o.acct) + '.</div>' + (cashNote ? '<div class="pb-sub">' + cashNote + '</div>' : '');
  // Another limit (style, beta, Quad) only when it is tighter than the two bars shown.
  const shown = Math.min(...[cls, sector].filter(Boolean).map(free), Infinity);
  const tight = levels.filter(l => l !== cls && l !== sector && l !== cash).sort((a, b) => free(a) - free(b))[0];
  if (tight && free(tight) < shown && (cls || sector)) {
    const left = free(tight);
    html += '<div class="pb-warn">Tighter limit: ' + esc(tight.name) + ', ' + (left < 0 ? 'over by ' + usd(-left) : usd(left) + ' free') + '</div>';
  }
  return '<div class="pb">' + html + '</div>';
}
if (typeof module !== 'undefined') module.exports = positionBarsHtml;
