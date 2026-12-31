/* Actionable grid order (2026-11-29): each account's sells and buys, its "nothing to do" ($0) rows, then new adds (followed by the other stocks
 * nobody holds, marked other), then each account's holds. Pure functions (no DOM) so they can be tested with node. The daily brief email uses the
 * same order (etl/daily_brief.py) -- keep the two in step. See docs/actionable_logic.md. */
(function (root) {
  'use strict';

  const SELL = ['SA', 'SS', 'STM'];
  const BUY = ['BM', 'BS', 'BMN'];
  const NEW_ORDER = { BM: 0, BS: 1, BMN: 2 };

  const WATCH_GROUPS = [['he_low', 'Hedgeye - Below Trend'], ['out_tech', 'Outside Hedgeye - Technical Buy'],
    ['out_low', 'Outside Hedgeye - Below Trend']];

  function sideOf(code) {
    const c = String(code || '').toUpperCase();
    return SELL.includes(c) ? 'sell' : BUY.includes(c) ? 'buy' : 'hold';
  }

  function heldAccounts(r) {
    return (r.held_by_account || []).filter(h => Number(h.qty) > 0).map(h => h.name);
  }

  // symbol -> {text, lines, listedOn} for the "Today's actions" Do today / Consider lists (the live payload)
  function todaysEntries(live) {
    const today = (live && live.today) || {};
    const stocks = (live && live.stocks) || {};
    const out = {};
    for (const e of (today.must || []).concat(today.consider || [])) {
      const lines = ((stocks[e.symbol] || {}).lines || [])
        .filter(l => !l.small && (l.tier === 'MUST' || l.tier === 'CONSIDER'));
      out[e.symbol] = { text: e.text || '', lines: lines, listedOn: (live && live.plan_date) || '' };
    }
    return out;
  }

  // The Today's-actions line for this account when it says something else than the Final Call, else null.
  function warnFor(entry, account, code) {
    const c = String(code || '').toUpperCase();
    for (const l of (entry && entry.lines) || []) {
      if (l.account !== account) continue;
      const sellAllDiffers = l.side === 'sell' && (l.signal === 'SELL_ALL') !== (c === 'SA');
      if (l.side !== sideOf(c) || sellAllDiffers) return { side: l.side, text: entry.text, listedOn: entry.listedOn };
    }
    return null;
  }

  // 2026-12-16, user: with an account picked, "not held" means not held in THAT account -- other accounts are not looked at.
  function ownedIn(r, picked) {
    const a = heldAccounts(r);
    return picked ? (a.includes(picked) ? [picked] : []) : a;
  }

  // A stock nobody (or, with an account picked, that account does not) hold that passes the shared buy tests (o.qualifies); no futures.
  function isNewAdd(r, o) {
    return !ownedIn(r, o.picked).length && (!!o.picked || !r.held_today) && !String(r.tos_symbol || '').startsWith('/') && !!o.qualifies(r);
  }

  // 2026-12-02, user: Preferred buys go first INSIDE the same action (all Buy More rows, all Buy Some rows ...). Each preferred item
  // takes the earliest place held by its own action, so the order between actions (and the column sort) is unchanged.
  function prefFirst(items, keyOf, isPref) {
    const out = items.slice(), places = {};
    items.forEach((it, i) => { (places[keyOf(it)] = places[keyOf(it)] || []).push(i); });
    for (const k of Object.keys(places)) {
      const idx = places[k], group = idx.map(i => items[i]);
      const ordered = group.filter(isPref).concat(group.filter(it => !isPref(it)));
      idx.forEach((pos, n) => { out[pos] = ordered[n]; });
    }
    return out;
  }

  /* rows: already filtered and sorted. o: {codeOf(r), qualifies(r), picked: account short name or '',
   * doneIn(r, account): true when the stock was marked Done today for that account (optional; such rows go in a closed 'done' (actioned) section of that account),
   * inline(account): true to keep that account's Done rows in the main list (the 'done' section stays, empty, with its count),
   * noRoom(r, account, side): true when this account's amount is $0 (optional; such rows go in a closed 'zero' section),
   * watch: {rows, place(r) -> {key, rank} or null} for the Watch box's three extra sections at the bottom (2026-12-29),
   * planned: {account: [symbols with a planned buy]}, show: {sell, buy, neu, hold} (a part shows unless false), entries: todaysEntries(), unrated: [{account, symbol, value}]}.
   * Returns [{key, groups: [{key, title, items: [{row, account, warn, side, other}], unrated: []}]}]. */
  function build(rows, o) {
    const show = k => (o.show || {})[k] !== false;
    const top = {}, holds = {}, adds = [], rest = [];
    const bucket = (map, acct) => map[acct] || (map[acct] = []);
    const planned = o.planned || {};
    const prefs = new Set(Array.from(o.pref || []));
    const isPref = i => prefs.has(i.row.tos_symbol);
    for (const r of rows) {
      const accts = ownedIn(r, o.picked);
      // a planned buy of a stock the account does not own: a buy once the call is a buy, else it waits with that account's holds
      const buying = Object.keys(planned).filter(a => planned[a].includes(r.tos_symbol) && !accts.includes(a)
        && (!o.picked || a === o.picked) && !(o.snoozed && o.snoozed(r, a)));
      // 2026-12-16, user: once the call is a buy, the planned buy is a buy for that account; until then it waits with the holds
      const doneAt = a => !!o.doneIn && o.doneIn(r, a);
      // 2026-12-30, user: a fired Buy watch naming an account lists the stock under it too, held there or not
      for (const a of (o.watchBuys ? o.watchBuys(r) : [])) {
        if (accts.includes(a) || buying.includes(a) || (o.picked && a !== o.picked) || (o.snoozed && o.snoozed(r, a))) continue;
        buying.push(a);
        bucket(top, a).push({ row: r, account: a, warn: null, side: 'buy', watched: true, done: doneAt(a) });
      }
      const buyCall = sideOf(String(o.codeOf(r) || '').toUpperCase()) === 'buy';
      for (const a of buying) {
        if (top[a] && top[a].some(i => i.row === r && i.watched)) continue;      // already listed by the watch
        if (buyCall) bucket(top, a).push({ row: r, account: a, warn: null, side: 'buy', planned: true, done: doneAt(a) });
        else bucket(holds, a).push({ row: r, account: a, warn: null, side: 'hold', planned: true });
      }
      if (!accts.length) {
        if (o.picked && o.snoozed && o.snoozed(r, o.picked)) continue;    // snoozed for the picked account
        // a new add marked Done for an account is listed in that account's "actioned" section
        const doneNamed = o.doneIn ? (o.doneAccounts ? o.doneAccounts(r) : []).filter(a => a !== '*' && !buying.includes(a) && (!o.picked || a === o.picked)) : [];
        if (doneNamed.length) { for (const a of doneNamed) bucket(top, a).push({ row: r, account: a, warn: null, side: 'buy', done: true }); continue; }
        // held only elsewhere: it comes in only when THIS account has an amount to buy (and is not already a planned line)
        const elsewhere = !!o.picked && heldAccounts(r).length > 0;
        if (isNewAdd(r, o) && !(elsewhere && (buying.length || (!!o.noRoom && o.noRoom(r, o.picked, 'buy'))))) adds.push({ row: r, account: '', warn: null, side: 'buy' });
        // 2026-12-16, user: a stock held only in other accounts comes in only as a buy
        else if (!buying.length && !heldAccounts(r).length) rest.push({ row: r, account: '', warn: null, side: '', other: true });
        continue;
      }
      const code = String(o.codeOf(r) || '').toUpperCase();
      for (const acct of accts) {
        if (o.picked && acct !== o.picked) continue;
        if (o.snoozed && o.snoozed(r, acct)) continue;      // 2026-12-17: Snooze is per account
        const warn = warnFor((o.entries || {})[r.tos_symbol], acct, code);
        let side = sideOf(code);
        if (side === 'hold' && warn) side = warn.side;      // a hold with a warning stays with the sells and buys
        const item = { row: r, account: acct, warn: warn, side: side, done: doneAt(acct) };
        if (r.is_cash_like || side === 'hold') bucket(holds, acct).push(item);
        else bucket(top, acct).push(item);
      }
    }
    const unrated = {};
    for (const u of o.unrated || []) {
      if (!o.picked || u.account === o.picked) bucket(unrated, u.account).push(u);
    }

    const sections = [];
    const section = (key, groups) => { if (groups.length) sections.push({ key: key, groups: groups }); };
    // 2026-12-10, user: account by account -- each account's sells and buys, then its own holds -- and New adds last.
    // (Section keys repeat: one 'act' and one 'hold' section per account; every consumer goes by key, never by position.)
    // 2026-12-13, user: a sell or buy this account has $0 to do on goes in its own closed section. A row that Today's
    // actions disagrees with stays in the main list.
    // 2026-12-16, user: a stock marked Done for this account has its own closed "actioned" section, above the $0 one
    const inline = a => !!o.inline && !!o.inline(a);
    const away = (a, i) => !!i.done && !inline(a);                 // moved out to "actioned"
    const idle = (a, i) => !i.done && !!o.noRoom && !i.warn && !i.watched && o.noRoom(i.row, a, i.side);
    const actionedFor = a => {
      const items = (top[a] || []).filter(i => i.done && show(i.side)).concat((holds[a] || []).filter(i => i.done));   // a call that turned Hold stays listed
      return items.length ? [{ key: 'done:' + a, title: a, items: inline(a) ? [] : items, all: items, inline: inline(a), unrated: [] }] : [];
    };
    const actFor = (a, wantIdle) => {
      const g = {
        key: (wantIdle ? 'zero:' : 'act:') + a, title: a, unrated: [],
        items: ['sell', 'buy'].filter(show).reduce((all, s) => {
          const part = (top[a] || []).filter(i => i.side === s && !away(a, i) && idle(a, i) === wantIdle);
          return all.concat(s === 'buy' ? prefFirst(part, i => String(o.codeOf(i.row) || '').toUpperCase(), isPref) : part);
        }, []),
      };
      return g.items.length ? [g] : [];
    };
    const names = Array.from(new Set(Object.keys(top).concat(Object.keys(holds), Object.keys(unrated)))).sort();
    for (const a of names) {
      section('act', actFor(a, false));
      section('done', actionedFor(a));
      section('zero', actFor(a, true));
      const held = (holds[a] || []).filter(i => !away(a, i));
      if (show('hold') && (held.length || unrated[a])) section('hold', [{ key: 'hold:' + a, title: a, items: held, unrated: unrated[a] || [] }]);
    }
    if (show('neu')) {
      const rank = i => { const n = NEW_ORDER[String(o.codeOf(i.row) || '').toUpperCase()]; return n === undefined ? 9 : n; };
      const sorted = prefFirst(adds.slice().sort((a, b) => rank(a) - rank(b)), rank, isPref);     // stable: the column sort holds inside a call; Preferred first inside each call
      const items = sorted.concat(o.noOthers ? [] : rest);                        // other unowned stocks follow the new adds
      section('new', items.length ? [{ key: 'new', title: 'New adds', items: items, unrated: [] }] : []);
    }
    // 2026-12-29, user: the Watch sections (display only), after everything else
    if (o.watch) {
      const found = o.watch.rows.map(r => ({ row: r, at: o.watch.place(r) })).filter(x => x.at);
      for (const w of WATCH_GROUPS) {
        const items = found.filter(x => x.at.key === w[0]).sort((a, b) => a.at.rank - b.at.rank)
          .map(x => ({ row: x.row, account: '', warn: null, side: '' }));
        section('watch', items.length ? [{ key: 'watch:' + w[0], title: w[1], items: items, unrated: [] }] : []);
      }
    }
    return sections;
  }

  // Unique rows in the sections, in screen order. keys / keep (optional) limit it to those sections / items.
  function rowsIn(sections, keys, keep) {
    const seen = new Set(), out = [];
    for (const s of sections) {
      if (keys && !keys.includes(s.key)) continue;
      for (const g of s.groups) {
        for (const i of g.items) {
          if ((!keep || keep(i)) && !seen.has(i.row)) { seen.add(i.row); out.push(i.row); }
        }
      }
    }
    return out;
  }

  const api = { sideOf, heldAccounts, todaysEntries, warnFor, isNewAdd, ownedIn, build, rowsIn };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ActLayout = api;
})(typeof window !== 'undefined' ? window : this);
