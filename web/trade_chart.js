/* 2026-12-23, user: how the position changed, on the Done card's trade history: shares held as steps (buy dots green, sale
 * dots red). Plain inline SVG; display only. */

// rows = the listed trades, newest first; after = Map(trade -> shares held after it, null when unknown).
function tradeChartSvg(rows, after, price) {
  const t0 = d => Date.parse(String(d).slice(0, 10) + 'T00:00:00Z');
  const trades = rows.slice().reverse().filter(t => after.get(t) != null);
  if (!trades.length) return '';
  const signed = t => (t.action_kind === 'BUY' ? 1 : -1) * Math.abs(Number(t.quantity) || 0);
  const before = Math.max(0, after.get(trades[0]) - signed(trades[0]));
  const start = t0(trades[0].trade_date) - 5 * 86400000;
  const end = Math.max(t0(trades[trades.length - 1].trade_date), Date.now() - 86400000) + 86400000;
  const W = 340, H = 104, L = 32, R = 36, T = 8, B = 16;
  const X = x => L + (W - L - R) * (x - start) / Math.max(1, end - start);
  const top = Math.max(before, ...trades.map(t => after.get(t)), 1);
  const Y = q => T + (H - T - B) * (1 - q / top);
  const f = n => n.toFixed(1);

  let step = 'M' + f(X(start)) + ',' + f(Y(before));
  trades.forEach(t => { step += ' H' + f(X(t0(t.trade_date))) + ' V' + f(Y(after.get(t))); });
  step += ' H' + f(X(end));
  const area = step + ' V' + f(Y(0)) + ' H' + f(X(start)) + ' Z';

  const dots = trades.map(t => {
    const buy = t.action_kind === 'BUY', q = Math.abs(Number(t.quantity) || 0), px = Number(t.price) || 0;
    const about = t.estimated ? '~' : '';
    const tip = ['• ' + String(t.trade_date).slice(0, 10) + ' ' + (buy ? 'Bought ' : 'Sold ') + q.toLocaleString() + ' sh',
      px > 0 ? '• at ' + about + '$' + px.toFixed(2) : '', '• Then held ' + after.get(t).toLocaleString() + ' sh'].filter(Boolean).join('\n');
    return '<circle cx="' + f(X(t0(t.trade_date))) + '" cy="' + f(Y(after.get(t))) + '" r="3" fill="' + (buy ? '#15803d' : '#b91c1c') + '"><title>'
      + escapeHtml(tip) + '</title></circle>';
  }).join('');

  const text = (x, y, s, anchor, colour) => '<text x="' + x + '" y="' + y + '" font-size="9" text-anchor="' + anchor + '" fill="' + colour + '">' + s + '</text>';
  // 2026-12-30, user: dollars on the left (shares at today's price), shares on the right: one line, two scales
  const usd = v => v >= 999500 ? '$' + (v / 1e6).toFixed(1) + 'M' : v >= 1000 ? '$' + (v / 1000).toFixed(v < 10000 ? 1 : 0) + 'K' : '$' + Math.round(v);
  const amounts = price > 0 ? text(L - 3, T + 4, usd(top * price), 'end', '#2563eb') + text(L - 3, Y(0), '$0', 'end', '#2563eb') : '';
  const md = ms => { const d = new Date(ms); return (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + '/' + String(d.getUTCFullYear()).slice(2); };
  return '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img" aria-label="Shares held over time, with their value at today\'s price">'
    + '<path d="' + area + '" fill="#2563eb" fill-opacity="0.08"/>'
    + '<path d="' + step + '" fill="none" stroke="#2563eb" stroke-width="1.6"/>' + dots
    + amounts + text(W - R + 3, T + 4, Math.round(top).toLocaleString() + 'sh', 'start', '#2563eb') + text(W - R + 3, Y(0), '0sh', 'start', '#2563eb')
    + text(L, H - 4, md(start), 'start', '#6b7280') + text(W - R, H - 4, md(end - 86400000), 'end', '#6b7280')
    + '</svg>';
}
