/* 2026-12-23, user: how the position changed, on the Done card's trade history: shares held as steps (buy dots green, sale
 * dots red). Plain inline SVG; display only. */

// rows = the listed trades, newest first; after = Map(trade -> shares held after it, null when unknown).
function tradeChartSvg(rows, after, price) {
  const t0 = d => Date.parse(String(d).slice(0, 10) + 'T00:00:00Z');
  const all = rows.slice().reverse().filter(t => after.get(t) != null);
  if (!all.length) return '';
  const signed = t => (t.action_kind === 'BUY' ? 1 : -1) * Math.abs(Number(t.quantity) || 0);
  // 2026-12-30, user: the graph shows the last 3 months; earlier trades only set where its lines start
  const from = new Date();
  from.setUTCMonth(from.getUTCMonth() - 3);
  const trades = all.filter(t => t0(t.trade_date) >= from.getTime());
  const older = all.slice(0, all.length - trades.length);
  const opening = Math.max(0, after.get(all[0]) - signed(all[0]));      // held before the first trade there is
  const before = older.length ? after.get(older[older.length - 1]) : opening;
  const start = older.length ? from.getTime() : t0(all[0].trade_date) - 5 * 86400000;
  const end = Math.max(t0(all[all.length - 1].trade_date), Date.now() - 86400000) + 86400000;
  const W = 340, H = 122, L = 32, R = 36, T = 14, B = 28;
  const X = x => L + (W - L - R) * (x - start) / Math.max(1, end - start);
  const top = Math.max(before, ...trades.map(t => after.get(t)), 1);
  const Y = q => T + (H - T - B) * (1 - q / top);
  const f = n => n.toFixed(1);

  let step = 'M' + f(X(start)) + ',' + f(Y(before));
  trades.forEach(t => { step += ' H' + f(X(t0(t.trade_date))) + ' V' + f(Y(after.get(t))); });
  step += ' H' + f(X(end));
  const area = step + ' V' + f(Y(0)) + ' H' + f(X(start)) + ' Z';

  // 2026-12-30, user: a second line, what the holding was worth at each trade's price (dollars on the left, shares on the
  // right). It moves only on a trade; a trade with no price keeps the last known one.
  let last = Number((older.slice().reverse().find(t => Number(t.price) > 0) || trades.find(t => Number(t.price) > 0) || {}).price) || 0;
  const priced = last > 0, first = before * last;
  const worth = new Map(trades.map(t => { last = Number(t.price) || last; return [t, after.get(t) * last]; }));
  const most = Math.max(first, ...worth.values(), 1);
  const V = v => T + (H - T - B) * (1 - v / most);
  let vstep = 'M' + f(X(start)) + ',' + f(V(first));
  trades.forEach(t => { vstep += ' H' + f(X(t0(t.trade_date))) + ' V' + f(V(worth.get(t))); });
  vstep += ' H' + f(X(end));

  const usd = v => v >= 999500 ? '$' + (v / 1e6).toFixed(1) + 'M' : v >= 1000 ? '$' + (v / 1000).toFixed(v < 10000 ? 1 : 0) + 'K' : '$' + Math.round(v);
  // 2026-12-30, user: a buy's hover says what was spent and how its shares still held stand today (first in, first out)
  const lots = opening > 0 ? [{ left: opening }] : [];
  all.forEach(t => {
    let q = Math.abs(Number(t.quantity) || 0);
    if (t.action_kind === 'BUY') { lots.push({ t, left: q }); return; }
    for (const l of lots) { const used = Math.min(l.left, q); l.left -= used; q -= used; }
  });
  const held = new Map(lots.filter(l => l.t).map(l => [l.t, l.left]));
  const money = v => '$' + Math.abs(Math.round(v)).toLocaleString();
  const buyLines = t => {
    const q = Math.abs(Number(t.quantity) || 0), spent = Math.abs(Number(t.amount) || 0) || q * (Number(t.price) || 0);
    if (!(spent > 0) || !(q > 0)) return [];
    const left = held.get(t) || 0, about = t.estimated ? '~' : '', out = ['• Spent ' + about + money(spent)];
    if (left < 0.005) return out.concat('• Those shares are all sold');
    if (!(price > 0)) return out;
    const now = left * price;
    const which = left < q - 0.005 ? 'Still held ' + left.toLocaleString(undefined, { maximumFractionDigits: 2 }) + ' sh, worth ' : 'Worth ';
    return out.concat('• ' + which + 'today ' + money(now));
  };
  const tipOf = new Map();

  const dots = trades.map(t => {
    const buy = t.action_kind === 'BUY', q = Math.abs(Number(t.quantity) || 0), px = Number(t.price) || 0;
    const about = t.estimated ? '~' : '';
    const tip = ['• ' + String(t.trade_date).slice(0, 10) + ' ' + (buy ? 'Bought ' : 'Sold ') + q.toLocaleString() + ' sh',
      px > 0 ? '• at ' + about + '$' + px.toFixed(2) : '', '• Then held ' + after.get(t).toLocaleString() + ' sh', priced ? '• Holding worth then ' + usd(worth.get(t)) : '', ...(buy ? buyLines(t) : [])].filter(Boolean).join('\n');
    tipOf.set(t, tip);
    return '<circle cx="' + f(X(t0(t.trade_date))) + '" cy="' + f(Y(after.get(t))) + '" r="3" fill="' + (buy ? '#15803d' : '#b91c1c') + '"><title>'
      + escapeHtml(tip) + '</title></circle>';
  }).join('');

  const text = (x, y, s, anchor, colour) => '<text x="' + x + '" y="' + y + '" font-size="9" text-anchor="' + anchor + '" fill="' + colour + '">' + s + '</text>';
  const amounts = priced ? text(L - 3, T + 4, usd(most), 'end', '#b45309') + text(L - 3, Y(0), '$0', 'end', '#b45309') : '';
  const md = ms => { const d = new Date(ms); return (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + '/' + String(d.getUTCFullYear()).slice(2); };
  // 2026-12-30, user: each buy and sale shows what the whole holding was worth after it (dollar axis on the left); a label too close to another is left out
  // (newest first, so the latest ones stay).
  const placed = [];
  const marks = !priced ? '' : trades.slice().reverse().map(t => {
    const x = X(t0(t.trade_date)), y = V(worth.get(t));
    const sale = t.action_kind !== 'BUY', ink = sale ? '#b91c1c' : '#b45309';   // sales: red, figure under the dot
    const dot = '<circle cx="' + f(x) + '" cy="' + f(y) + '" r="2.5" fill="' + ink + '"><title>' + escapeHtml(tipOf.get(t)) + '</title></circle>';
    const s = usd(worth.get(t)), half = s.length * 2.6, lx = Math.min(W - R - half, Math.max(L + half, x)), ly = sale ? y + 12 : y - 4;
    if (placed.some(p => Math.abs(p.x - lx) < p.half + half + 3 && Math.abs(p.y - ly) < 10)) return dot;
    placed.push({ x: lx, y: ly, half });
    return dot + '<text x="' + f(lx) + '" y="' + f(ly) + '" font-size="9" text-anchor="middle" fill="' + ink + '">' + s + '</text>';
  }).join('');

  return '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img" aria-label="Shares held over time, and their value at each trade\'s price">'
    + '<path d="' + area + '" fill="#2563eb" fill-opacity="0.08"/>'
    + '<path d="' + step + '" fill="none" stroke="#2563eb" stroke-width="1.6"><title>Shares held (right scale)</title></path>'
    + (priced ? '<path d="' + vstep + '" fill="none" stroke="#b45309" stroke-width="1.4" stroke-dasharray="4 2"><title>Value at the price of each trade (left scale)</title></path>' : '') + marks + dots
    + amounts + text(W - R + 3, T + 4, Math.round(top).toLocaleString() + 'sh', 'start', '#2563eb') + text(W - R + 3, Y(0), '0sh', 'start', '#2563eb')
    + text(L, H - 4, md(start), 'start', '#6b7280') + text(W - R, H - 4, md(end - 86400000), 'end', '#6b7280')
    + '</svg>';
}
