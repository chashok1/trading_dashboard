// Row icons for the Actionable screen (2026-12-26, user-approved set; sample page docs/icon_sample.html).
// Display only: words became icons, and the words moved to the hover text.
const _RI_COLOUR = {
  min: '<path d="M7 3H17Q19 3 19 5V19Q19 21 17 21H7Q5 21 5 19V5Q5 3 7 3Z" fill="#e0f2fe" stroke="#0369a1" stroke-width="1.4"/><path d="M6.500 15.5H17.500V19.500H6.500Z" fill="#38bdf8" stroke="none"/>',
  half: '<path d="M7 3H17Q19 3 19 5V19Q19 21 17 21H7Q5 21 5 19V5Q5 3 7 3Z" fill="#e0f2fe" stroke="#0369a1" stroke-width="1.4"/><path d="M6.500 12H17.500V19.500H6.500Z" fill="#22c55e" stroke="none"/>',
  near: '<path d="M7 3H17Q19 3 19 5V19Q19 21 17 21H7Q5 21 5 19V5Q5 3 7 3Z" fill="#e0f2fe" stroke="#0369a1" stroke-width="1.4"/><path d="M6.500 7.5H17.500V19.500H6.500Z" fill="#f59e0b" stroke="none"/>',
  max: '<path d="M7 3H17Q19 3 19 5V19Q19 21 17 21H7Q5 21 5 19V5Q5 3 7 3Z" fill="#e0f2fe" stroke="#0369a1" stroke-width="1.4"/><path d="M6.500 4.5H17.500V19.500H6.500Z" fill="#7c3aed" stroke="none"/>',
  over: '<path d="M7 3H17Q19 3 19 5V19Q19 21 17 21H7Q5 21 5 19V5Q5 3 7 3Z" fill="#e0f2fe" stroke="#0369a1" stroke-width="1.4"/><path d="M6.500 4.5H17.500V19.500H6.500Z" fill="#ef4444" stroke="none"/><path d="M19 1 22 4M22 1 19 4" stroke="#ef4444" stroke-width="2" fill="none"/>',
  plan: '<path d="M5 4H19V22H5Z" fill="#fde68a" stroke="#a16207" stroke-width="1.4"/><path d="M7 7H17V20H7Z" fill="#ffffff" stroke="#ffffff" stroke-width="1.4"/><path d="M9 2H15V6.500H9Z" fill="#94a3b8" stroke="#334155" stroke-width="1.4"/><path d="M8.500 13.500 11 16 16 10.500" stroke="#16a34a" stroke-width="2.8" fill="none"/>',
  zero: '<circle cx="12" cy="12" r="9.5" fill="#fee2e2" stroke="#ef4444" stroke-width="1.4"/><path d="M6 18 18 6" stroke="#ef4444" stroke-width="3" fill="none"/>',
  newdata: '<path d="M2 6H22V18H2Z" fill="#2563eb" stroke="#1d4ed8" stroke-width="1.4"/><path d="M5 15V9L8 15V9M13 9H10.500V15H13M10.500 12H12.500M15 9 16.500 15 17.500 11 18.500 15 20 9" stroke="#ffffff" stroke-width="1.5" fill="none"/>',
  bought: '<path d="M5 8H19L18 21.500H6Z" fill="#f9a8d4" stroke="#be185d" stroke-width="1.4"/><path d="M9 11V6C9 2 15 2 15 6V11" stroke="#be185d" stroke-width="2.2" fill="none"/>',
  step: '<path d="M3 16H9V21H3Z" fill="#16a34a" stroke="#166534" stroke-width="1.4"/><path d="M9 11H15V21H9Z" fill="#ffffff" stroke="#166534" stroke-width="1.4"/><path d="M15 5H21V21H15Z" fill="#ffffff" stroke="#166534" stroke-width="1.4"/>',
};
// Reason icons: one colour each -- green backs the call, red argues against it.
const _RI_MONO = {
  top: '<path fill="currentColor" fill-opacity=".18" stroke="none" d="M3 4H21V20H3Z"/><path d="M3 4H21M3 20H21"/><circle fill="currentColor" stroke="none" cx="12" cy="8.5" r="3"/><path d="M12 17V14"/>',
  overbought: '<path fill="currentColor" fill-opacity=".18" stroke="none" d="M8.500 10 12 3 15.500 10Z"/><path stroke-dasharray="2 3" d="M3 10H21"/><path d="M3 20 8 12 12 3 16 12 21 17"/>',
  oversold: '<path fill="currentColor" fill-opacity=".18" stroke="none" d="M8.500 14 12 21 15.500 14Z"/><path stroke-dasharray="2 3" d="M3 14H21"/><path d="M3 4 8 12 12 21 16 12 21 7"/>',
  deep: '<path stroke-dasharray="2 3" d="M3 8H21M3 13H21"/><path d="M4 3 16 19"/><path fill="currentColor" stroke="none" d="M19 22 11.500 20 17 15Z"/>',
  band: '<path fill="currentColor" fill-opacity=".18" stroke="none" d="M3 7 9 4 15 11 21 11V18L15 18 9 11 3 14Z"/><path d="M3 7 9 4 15 11 21 11M3 14 9 11 15 18 21 18"/>',
  pv: '<path d="M3 10 9 5 14 8 21 3"/><path fill="currentColor" stroke="none" d="M4 15H7V21H4ZM10.500 13H13.500V21H10.500ZM17 16H20V21H17Z"/>',
  spike: '<path fill="currentColor" fill-opacity=".18" stroke="none" d="M8 18 12 3 16 18Z"/><path d="M2 18H8L12 3 16 18H22"/>',
  mktvol: '<path d="M2 12 5 5 8 18 11 4 13 13"/><circle fill="currentColor" fill-opacity=".18" stroke="none" cx="17" cy="17" r="5"/><circle cx="17" cy="17" r="5"/><path d="M13.500 20.500 20.500 13.500"/>',
  bear: '<path fill="currentColor" fill-opacity=".18" stroke="none" d="M3 21V8L10 4V21Z"/><path d="M2 21H13M3 21V8L10 4V21M6 11H7M6 15H7"/><path d="M18 4V18M14.500 14.500 18 18 21.500 14.500"/>',
  curve: '<path d="M3 5C10 6 14 17 21 19"/><path d="M3 19C10 18 14 7 21 5" stroke-dasharray="3.5 3"/>',
  source: '<path fill="currentColor" fill-opacity=".18" stroke="none" d="M3 3H14V21H3Z"/><path d="M3 3H14V21H3ZM6 8H11M6 12H11M6 16H9"/><path d="M19 6V18M16.500 15.500 19 18 21.500 15.500"/>',
  sectorrec: '<path d="M3 4V20H21M5 8 10 13 13 11 19 17M19 12V17H14"/><circle fill="currentColor" fill-opacity=".18" stroke="none" cx="16" cy="6" r="4"/><circle cx="16" cy="6" r="4"/><path d="M16 4V6L17.500 7"/>',
  proven: '<path fill="currentColor" fill-opacity=".18" stroke="none" d="M12 2.5 20 5.5V11C20 16.500 16.500 20 12 21.500 7.500 20 4 16.500 4 11V5.500Z"/><path d="M12 2.5 20 5.5V11C20 16.500 16.500 20 12 21.500 7.500 20 4 16.500 4 11V5.500Z"/><path d="M8 11.500 11 14.500 16.500 8.500"/>',
  again: '<path d="M4.500 10A8 8 0 0 1 18.500 7M19 3V8H14M19.500 14A8 8 0 0 1 5.500 17M5 21V16H10"/><circle fill="currentColor" stroke="none" cx="12" cy="12" r="2.5"/>',
  weight: '<path fill="currentColor" fill-opacity=".18" stroke="none" d="M5 10H13L16 21H2Z"/><path d="M5 10H13L16 21H2Z"/><circle cx="9" cy="6.5" r="3"/><path d="M20 5V18M18 15.500 20 18 22.500 15.500"/>',
  note: '<path fill="currentColor" fill-opacity=".18" stroke="none" d="M5 3H15L19 7V21H5Z"/><path d="M5 3H15L19 7V21H5ZM15 3V7H19M9 14H15"/>',
  ivlow: '<path d="M3 7C7 2 10 12 14 7S19 4 21 7M3 17H21"/><path d="M12 10V15M9.500 12.500 12 15 14.500 12.500"/>',
  sellsome: '<circle cx="12" cy="12" r="9"/><path d="M7.500 12H16.500"/>',
  run: '<path d="M3 5H9V10H15V15H21V20"/>',
  bottom: '<path fill="currentColor" fill-opacity=".18" stroke="none" d="M3 4H21V20H3Z"/><path d="M3 4H21M3 20H21"/><circle fill="currentColor" stroke="none" cx="12" cy="15.5" r="3"/><path d="M12 7V10"/>',
  runup: '<path d="M3 20H9V15H15V10H21V5"/>',
  weak: '<path d="M4 3 12 11 20 3M4 9 12 17 20 9"/>',
  trend_up: '<path d="M2 18H22M12 14V3M7 8 12 3 17 8"/>',
  trend_down: '<path d="M2 6H22M12 10V21M7 16 12 21 17 16"/>',
  avg_up: '<path stroke-dasharray="3 3" d="M2 18H22"/><path d="M3 13 8 8 12 11 16 5 21 4"/>',
  avg_down: '<path stroke-dasharray="3 3" d="M2 6H22"/><path d="M3 11 8 16 12 13 16 19 21 20"/>',
  heavy_up: '<path fill="currentColor" stroke="none" d="M2 17H5V21H2ZM7 13H10V21H7ZM12 9H15V21H12Z"/><path d="M20 15V3M17 6 20 3 23 6"/>',
  heavy_down: '<path fill="currentColor" stroke="none" d="M2 17H5V21H2ZM7 13H10V21H7ZM12 9H15V21H12Z"/><path d="M20 3V15M17 12 20 15 23 12"/>',
  wind_up: '<path d="M2 9H10A2.500 2.500 0 1 0 8 5M2 14H12M2 19H8M19 21V6M15.500 9.500 19 6 22.500 9.500"/>',
  wind_down: '<path d="M2 9H10A2.500 2.500 0 1 0 8 5M2 14H12M2 19H8M19 6V21M15.500 17.500 19 21 22.500 17.500"/>',
  provenbad: '<path fill="currentColor" fill-opacity=".18" stroke="none" d="M12 2.5 20 5.5V11C20 16.500 16.500 20 12 21.500 7.500 20 4 16.500 4 11V5.500Z"/><path d="M12 2.5 20 5.5V11C20 16.500 16.500 20 12 21.500 7.500 20 4 16.500 4 11V5.500Z"/><path d="M9 8.500 15 14.500M15 8.500 9 14.500"/>',
  strong: '<path d="M4 15 12 7 20 15M4 21 12 13 20 21"/>',
};
const _riEsc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// key = the icon's row in icon_help.html (right-click opens it)
const _riSpan = (tip, inner, style, key) => '<span class="ri" title="' + _riEsc(tip) + '"' + (key ? ' data-ri="' + key + '"' : '') + (style ? ' style="' + style + '"' : '') + '>' + inner + '</span>';
const _riSvg = (body, w, h, box, extra) => '<svg width="' + w + '" height="' + h + '" viewBox="' + box + '" overflow="visible"' + (extra || '') + '>' + body + '</svg>';
const _riTail = (text, colour) => text ? '<span style="font-size:7px;font-weight:700;vertical-align:middle;color:' + colour + ';">' + _riEsc(text) + '</span>' : '';

function riDrawn(id, tip, size) { return _riSpan(tip, _riSvg(_RI_COLOUR[id], size || 14, size || 14, '0 0 24 24'), '', id); }
const _RI_EMOJI = { '✋': 'notnew', '⏰💰': 'today', '⏰🛒': 'today', '✅': 'done', '📝': 'wish', '📅': 'earn', '💸': 'div', '⏳': 'why' };
function riEmoji(ch, tip, tail, colour) { return _riSpan(tip, '<span style="font-size:13px;vertical-align:middle;">' + ch + '</span>' + _riTail(tail, colour), '', _RI_EMOJI[ch]); }
function riBought(date, tip) { return _riSpan(tip, _riSvg(_RI_COLOUR.bought, 13, 13, '0 0 24 24', ' style="vertical-align:middle"') + _riTail(date, '#7c3aed'), '', 'bought'); }

// A list with a line through it: the stock is on no Hedgeye list (2026-12-28, user).
function riNoList(tip, size) {
  return _riSpan(tip, _riSvg('<path d="M5 3H19V21H5ZM8 8H16M8 12H16M8 16H13" fill="none" stroke="#64748b" stroke-width="2"/><path d="M2 22 22 2" stroke="#dc2626" stroke-width="2.4"/>',
    size, size, '0 0 24 24', ' style="vertical-align:middle"'), '', 'nolist');
}

// Source's past record: a ring filled to the percentage, coloured by tier.
function riRing(pct, tip) {
  const c = pct < 45 ? '#b45309' : pct > 55 ? '#15803d' : '#64748b';
  const ring = '<circle cx="12" cy="12" r="10.5" fill="#fff" stroke="#e2e8f0" stroke-width="2.6"/>'
    + '<circle cx="12" cy="12" r="10.5" fill="none" stroke="' + c + '" stroke-width="2.6" pathLength="100" stroke-dasharray="' + pct + ' 100" transform="rotate(-90 12 12)"/>'
    + '<text x="12" y="15.2" text-anchor="middle" font-size="9.5" font-weight="700" fill="' + c + '">' + pct + '</text>';
  return _riSpan(tip, _riSvg(ring, 19, 19, '0 0 24 24'), '', 'ring');
}
// The source that drives the row says the opposite of the call.
function riOpposite(tip, colour) {
  return _riSpan(tip, _riSvg('<path d="M4 9H20M4 15H20M17 3 7 21" fill="none" stroke="' + (colour || '#e8590c') + '" stroke-width="3.6"/>', 13, 13, '0 0 24 24'), '', 'opposite');
}

// A mark centred just above a green cart: wrench = Technical sees a buy, bars = Buy More that starts at Min.
const _RI_CART = '<path d="M6 6H22L19 15H8.500Z" fill="#16a34a"/><path d="M2 3H5.500L9 17H19" fill="none" stroke="#16a34a" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/><circle cx="10" cy="20.500" r="2" fill="#16a34a"/><circle cx="18" cy="20.500" r="2" fill="#16a34a"/>';
const _riOverCart = (mark, tip, key) => _riSpan(tip, _riSvg('<g transform="translate(11 3)">' + mark + '</g><g transform="translate(0 12)">' + _RI_CART + '</g>', 13, 19, '0 0 24 35'), '', key);
function riTechBuy(tip) {
  return _riOverCart('<text x="6" y="11.500" text-anchor="middle" font-size="14" style="filter:brightness(.45) contrast(1.4)" transform="rotate(90 6 6)">\uD83D\uDD27</text>', tip, 'techbuy');
}
function riStartMin(tip) {
  return _riOverCart('<path d="M0 8H3.500V12H0Z" fill="#16a34a" stroke="#166534" stroke-width=".8"/><path d="M4 4.500H7.500V12H4ZM8 1H11.500V12H8Z" fill="#fff" stroke="#166534" stroke-width=".8"/>', tip, 'startmin');
}

// Items come from reasonItems (web/done_glance.js): one icon per item, its lines in the hover. sup / opp = the colours.
function riReasons(items, sup, opp) {
  let html = '';
  for (const good of [false, true]) {     // against first, as in the Watch box
    for (const it of items.filter(x => x.good === good)) {
      const tip = (good ? 'Supporting' : 'Opposing') + '\n' + it.lines.map(l => '\u2022 ' + l).join('\n');
      const body = _riSvg(_RI_MONO[it.id] || _RI_MONO.note, 14, 14, '0 0 24 24', ' fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"');
      html += _riSpan(tip, body, 'color:' + (good ? sup || '#15803d' : opp || '#dc2626') + ';', it.id);
    }
  }
  return html;
}

// 2026-12-28, user: right-click any of these icons for a small menu with a link to the help page at that icon.
if (typeof document !== 'undefined' && document.addEventListener) {
  let menu = null;
  const close = () => { if (menu) menu.remove(); menu = null; };
  document.addEventListener('contextmenu', e => {
    close();
    const el = e.target.closest && e.target.closest('[data-ri]');
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
    menu = document.createElement('div');
    menu.style.cssText = 'position:fixed;z-index:100000;background:#fff;border:1px solid #cbd5e1;border-radius:6px;box-shadow:0 4px 14px rgba(15,23,42,.18);padding:4px 0;';
    menu.innerHTML = '<a target="icon_help" href="/static/icon_help.html#ri-' + el.dataset.ri + '" style="display:block;padding:5px 14px;font-size:12px;color:#1d4ed8;text-decoration:none;white-space:nowrap;">What does this icon mean?</a>';
    document.body.appendChild(menu);
    menu.style.left = Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 4) + 'px';
    menu.style.top = Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 4) + 'px';
  }, true);
  // any click (the link included, after it opens), Escape or scrolling closes it
  document.addEventListener('click', () => setTimeout(close, 0), true);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') close(); }, true);
  document.addEventListener('scroll', close, true);
}
