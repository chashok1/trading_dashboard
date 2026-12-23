"""Share changes a positions file shows that no loaded transaction explains (trade files run behind positions files).

2026-12-23, user: the trade history must not skip them. Only changes AFTER the account's last loaded trade are added, so an
ordinary day's timing difference between the two files cannot create phantom trades. Display only.
"""
from __future__ import annotations

from sqlalchemy import text

_EPS = 1e-6

# broker: (positions table, its account column, transactions table, its account column, cost-basis column, price column)
_BROKERS = (("CS", "hist_cs", "account", "hist_cst", "account", "cost_basis", "price"),
            ("F", "hist_f", "account_number", "hist_ft", "account_number", "cost_basis_total", "last_price"))


def gap_changes(snapshots: list, last_trade_date, last_trade_shares: float = 0.0) -> list:
    """snapshots = [(date, shares)] oldest first for one stock in one account (0 when the file does not list it).
    Returns [(date, signed shares)] for the changes after `last_trade_date`. `last_trade_shares` = that day's net traded
    shares: if the positions file of that day did not include them yet, the next file's matching change is not a new trade."""
    if last_trade_date is None or not snapshots:
        return []
    seen = [i for i, (d, _) in enumerate(snapshots) if d <= last_trade_date]
    if not seen:
        return []                       # no positions file that old: nothing to compare against
    at = seen[-1]
    lagging = (abs(last_trade_shares) > _EPS and at > 0 and snapshots[at][0] == last_trade_date
               and abs(snapshots[at][1] - snapshots[at - 1][1]) < _EPS)
    out, prev = [], snapshots[at][1]
    for i, (d, qty) in enumerate(snapshots[at + 1:]):
        change = qty - prev
        prev = qty
        if abs(change) < _EPS or (i == 0 and lagging and abs(change - last_trade_shares) < _EPS):
            continue
        out.append((d, change))
    return out


def money_for(change: float, cost_before, cost_after, file_price):
    """(price per share, amount, estimated?) for one change. A buy: the rise in cost basis is what was paid. A sale (or a
    cost basis that does not fit the price, e.g. a wash-sale adjustment): that day's file price, marked as an estimate."""
    if change > 0 and cost_before is not None and cost_after is not None and cost_after > cost_before:
        paid = cost_after - cost_before
        if not file_price or abs(paid / change - file_price) <= 0.15 * file_price:
            return paid / change, paid, False
    if file_price:
        return file_price, abs(change) * file_price, True
    return None, None, False


def position_rows(session, sym: str) -> list:
    """The missing changes for one stock, shaped like /api/portfolio/activity rows."""
    rows = []
    for source, pos, pos_acct, txn, txn_acct, cost_col, price_col in _BROKERS:
        accounts = [r[0] for r in session.execute(text(
            f"SELECT DISTINCT {pos_acct} FROM {pos} WHERE tos_symbol = :s"), {"s": sym})]
        kind = "UPPER(action)" if source == "CS" else "action_kind"
        trade_filter = f"{kind} IN ('BUY', 'SELL', 'REINVEST SHARES')"
        for acct in accounts:
            last = session.execute(text(
                f"SELECT MAX(trade_date) FROM {txn} WHERE {txn_acct} = :a AND UPPER(symbol) = :s AND {trade_filter}"),
                {"a": acct, "s": sym}).scalar()
            shares = 0.0
            if last is not None:
                shares = float(session.execute(text(
                    f"SELECT COALESCE(SUM(CASE WHEN {kind} = 'SELL' THEN -ABS(quantity) ELSE ABS(quantity) END), 0) FROM {txn} "
                    f"WHERE {txn_acct} = :a AND UPPER(symbol) = :s AND trade_date = :d AND {trade_filter}"),
                    {"a": acct, "s": sym, "d": last}).scalar())
            else:           # never traded in the loaded files: compare from the account's last loaded trade of any stock
                last = session.execute(text(f"SELECT MAX(trade_date) FROM {txn} WHERE {txn_acct} = :a"), {"a": acct}).scalar()
            snaps = session.execute(text(f"""
                SELECT d.snapshot_date, COALESCE(SUM(p.qty), 0), SUM(p.{cost_col}),
                       COALESCE(MAX(p.{price_col}), (SELECT MAX(x.{price_col}) FROM {pos} x
                                WHERE x.snapshot_date = d.snapshot_date AND x.tos_symbol = :s))
                FROM (SELECT DISTINCT snapshot_date FROM {pos} WHERE {pos_acct} = :a) d
                LEFT JOIN {pos} p ON p.snapshot_date = d.snapshot_date AND p.{pos_acct} = :a AND p.tos_symbol = :s
                GROUP BY d.snapshot_date ORDER BY d.snapshot_date"""), {"a": acct, "s": sym}).all()
            days = [r[0] for r in snaps]
            for day, change in gap_changes([(r[0], float(r[1])) for r in snaps], last, shares):
                i = days.index(day)
                before, now = snaps[i - 1], snaps[i]
                # nothing held before = a cost of zero; a file without a cost basis stays unknown
                cost_before = 0.0 if float(before[1]) == 0 else (None if before[2] is None else float(before[2]))
                price, amount, estimated = money_for(change, cost_before, None if now[2] is None else float(now[2]),
                                                     None if now[3] is None else float(now[3]))
                gain = None
                if change < 0 and amount is not None and before[2] is not None and float(before[1]) > 0:
                    gain = amount - abs(change) * float(before[2]) / float(before[1])
                rows.append({"gain": gain, "source": source, "account": acct, "account_number": acct, "symbol": sym, "trade_date": day,
                             "action_kind": "BUY" if change > 0 else "SELL", "action": "From positions file",
                             "quantity": abs(change), "price": price, "amount": amount, "fees": None, "description": None,
                             "from_positions": True, "estimated": estimated})
    return rows


def not_yet_in_files(shares: float, side: str, qty_at_done: float, qty_now: float, traded_since: float) -> float:
    """Shares of a Done that neither the positions file (holding moved from what it was at the Done) nor a loaded
    transaction on / after that day shows yet."""
    moved = (qty_now - qty_at_done) if side == "BUY" else (qty_at_done - qty_now)
    return max(0.0, shares - max(0.0, moved, traded_since))


def holding(session, sym: str) -> list:
    """Shares and cost basis of one stock in each account's latest positions file."""
    out = []
    for _source, pos, pos_acct, _txn, _txn_acct, cost_col, _price in _BROKERS:
        for r in session.execute(text(f"""
                SELECT p.{pos_acct} AS account_number, SUM(p.qty) AS qty, SUM(p.{cost_col}) AS cost
                FROM {pos} p
                WHERE p.tos_symbol = :s AND p.snapshot_date =
                      (SELECT MAX(snapshot_date) FROM {pos} x WHERE x.{pos_acct} = p.{pos_acct})
                GROUP BY p.{pos_acct}"""), {"s": sym}).mappings():
            if r["qty"] and r["cost"] is not None:
                out.append({"account_number": r["account_number"], "qty": float(r["qty"]), "cost": float(r["cost"])})
    return out


def done_rows(session, sym: str) -> list:
    """2026-12-23, user: what was marked Done (popup / Focus) in the last 5 days and is not in the broker files yet, shaped
    like /api/portfolio/activity rows."""
    marks = session.execute(text("""
        SELECT account_short, side, (created_at AT TIME ZONE 'America/New_York')::date AS day,
               SUM(COALESCE(shares, amount_usd / NULLIF(price, 0))) AS shares, SUM(amount_usd) AS amount,
               (ARRAY_AGG(qty_at_done ORDER BY id))[1] AS q0
        FROM user_plan_done WHERE tos_symbol = :s AND created_at > now() - INTERVAL '5 days'
        GROUP BY 1, 2, 3"""), {"s": sym}).mappings().all()
    rows = []
    for m in marks:
        if not m["shares"]:
            continue                    # no share count and no price: nothing to list
        qty_now, traded = 0.0, 0.0
        for _source, pos, pos_acct, txn, txn_acct, _cost, _price in _BROKERS:
            accounts = [r[0] for r in session.execute(text(
                f"SELECT account_number FROM ref_accounts WHERE short_name = :n AND account_number IN (SELECT {pos_acct} FROM {pos})"),
                {"n": m["account_short"]})]
            kind = "UPPER(action)" if pos == "hist_cs" else "action_kind"
            for acct in accounts:
                qty_now += float(session.execute(text(
                    f"SELECT COALESCE(SUM(qty), 0) FROM {pos} WHERE {pos_acct} = :a AND tos_symbol = :s "
                    f"AND snapshot_date = (SELECT MAX(snapshot_date) FROM {pos} WHERE {pos_acct} = :a)"), {"a": acct, "s": sym}).scalar())
                traded += float(session.execute(text(
                    f"SELECT COALESCE(SUM(ABS(quantity)), 0) FROM {txn} WHERE {txn_acct} = :a AND UPPER(symbol) = :s "
                    f"AND trade_date >= :d AND {kind} = :side"),
                    {"a": acct, "s": sym, "d": m["day"], "side": m["side"]}).scalar())
        left = not_yet_in_files(float(m["shares"]), m["side"], float(m["q0"] or 0), qty_now, traded)
        if left < 0.005:
            continue
        price = float(m["amount"]) / float(m["shares"])
        gain = None
        if m["side"] == "SELL":
            numbers = {r[0] for r in session.execute(text("SELECT account_number FROM ref_accounts WHERE short_name = :n"),
                                                      {"n": m["account_short"]})}
            mine = [h for h in holding(session, sym) if h["account_number"] in numbers]
            qty = sum(h["qty"] for h in mine)
            if qty > 0:
                gain = left * (price - sum(h["cost"] for h in mine) / qty)
        rows.append({"source": "DONE", "account": m["account_short"], "account_number": None, "account_short": m["account_short"],
                     "symbol": sym, "trade_date": m["day"], "action_kind": m["side"], "action": "Done", "quantity": left,
                     "price": price, "amount": left * price, "fees": None, "description": None, "from_done": True, "gain": gain})
    return rows
