"""Money moved into or out of an account (deposits / withdrawals), so no gain figure counts it.

Sources: transaction files (hist_cst, hist_ft, hist_401k_contrib) and hand-saved rows
(ref_account_cashflow). See docs/cashflow_logic.md.
"""
from __future__ import annotations

import re
from collections import Counter, defaultdict
from datetime import date

from sqlalchemy import text

_MONEY_MOVE = re.compile(
    r"DEPOSIT|WITHDRAW|TRANSFER|WIRE|MONEYLINK|ELECTRONIC FUNDS|\bEFT\b|CONTRIB|ROLLOVER|JOURNAL"
    r"|FUNDS RECEIVED|CHECK RECEIVED|NORMAL DISTR")
# Money-market sweeps, 401(k) fund switches and income rows are not money from outside.
_NOT_MONEY_MOVE = re.compile(r"CORE ACCOUNT|EXCHANGE|REINVEST|DIVIDEND|INTEREST|\bFEE\b")
_SAME_DEPOSIT_DAYS = 5


def is_money_move(action: str | None, symbol: str | None) -> bool:
    """True for a transaction row that is cash coming in or going out (never a security row)."""
    if (symbol or "").strip():
        return False
    up = (action or "").upper()
    return bool(_MONEY_MOVE.search(up)) and not _NOT_MONEY_MOVE.search(up)


def merge_sources(a: list, b: list) -> list:
    """Two exports of the same rows (account, date, amount): keep each row as often as the fuller export has it."""
    ca, cb = Counter(a), Counter(b)
    return list((ca | cb).elements())


def drop_recorded(file_rows: list, saved_rows: list) -> list:
    """Remove file rows already saved by hand (same account and amount, dates a few days apart)."""
    left = list(file_rows)
    for acct, d, amt in saved_rows:
        near = [r for r in left if r[0] == acct and abs(r[2] - amt) < 0.01
                and abs((r[1] - d).days) <= _SAME_DEPOSIT_DAYS]
        if near:
            left.remove(min(near, key=lambda r: abs((r[1] - d).days)))
    return left


def place(flow_date: date, amount: float, snaps: list) -> date:
    """The position-file date on which this money shows up. `snaps` = sorted [(date, total, day_change)].

    A bank date and the position file can differ by a few days (pending activity, late posting), so
    prefer the nearby file whose value jumped by this amount; else the first file on/after the date.
    """
    best = None
    for (_, prev_total, _), (d, total, day_change) in zip(snaps, snaps[1:]):
        gap = (d - flow_date).days
        if -3 <= gap <= _SAME_DEPOSIT_DAYS:
            miss = abs((total - prev_total - day_change) - amount)
            if miss <= max(0.5, 0.10 * abs(amount)):
                rank = (round(miss, 2), abs(gap))
                if best is None or rank < best[0]:
                    best = (rank, d)
    if best:
        return best[1]
    if snaps and flow_date >= snaps[0][0]:
        return next((d for d, _, _ in snaps if d >= flow_date), flow_date)
    return flow_date


class AccountFlows:
    """Placed money moves per account. An account is looked up by its short name, or by the screen label."""

    def __init__(self, saved: list, from_files: list, snaps: dict, labels: dict | None = None):
        self.labels = labels or {}
        self.first_snapshot = {k: v[0][0] for k, v in snaps.items() if v}
        net: dict = defaultdict(float)
        for acct, d, amt in saved + drop_recorded(from_files, saved):
            net[(acct, d)] += amt
        self.flows: dict = defaultdict(list)
        for (acct, d), amt in net.items():
            self.flows[acct].append((place(d, amt, snaps.get(acct, [])), amt))
        for rows in self.flows.values():
            rows.sort()
        # "Complete history": a hand-saved row reaches back to the account's first position file.
        self._covered = {acct for acct, d, _ in saved
                         if acct in self.first_snapshot and d <= self.first_snapshot[acct]}

    def _key(self, account: str) -> str:
        return self.labels.get(account, account)

    def between(self, account: str, after: date | None, upto: date | None) -> float:
        """Net money in (negative = out) shown after the `after` file, up to and including `upto`."""
        if after is None or upto is None:
            return 0.0
        return sum(a for d, a in self.flows.get(self._key(account), []) if after < d <= upto)

    def upto(self, account: str, upto: date) -> float:
        return sum(a for d, a in self.flows.get(self._key(account), []) if d <= upto)

    def covers(self, account: str) -> bool:
        return self._key(account) in self._covered

    def rows(self, account: str) -> list:
        return list(self.flows.get(self._key(account), []))


def load_flows(session) -> AccountFlows:
    """Read every account's money moves and position-file totals."""
    short = {r[0]: r[1] for r in session.execute(text(
        "SELECT account_number, short_name FROM ref_accounts")).all()}
    group: dict = {}      # (source, raw account) -> account key used by the portfolio screens
    labels: dict = {}     # Fidelity display label -> account key
    totals: dict = defaultdict(lambda: defaultdict(lambda: [0.0, 0.0]))

    for acct, d, total, chg in session.execute(text(
            "SELECT account, snapshot_date, SUM(market_value), SUM(day_chng_dollar) "
            "FROM hist_cs GROUP BY 1, 2")).all():
        key = group[("CS", acct)] = short.get(acct) or acct
        totals[key][d][0] += float(total or 0)
        totals[key][d][1] += float(chg or 0)

    for num, name, d, total, chg in session.execute(text(
            "SELECT account_number, MAX(account_name), snapshot_date, SUM(current_value), "
            "SUM(today_gl_dollar) FROM hist_f GROUP BY 1, 3")).all():
        label = f"{name or num} ({short.get(num) or num})"
        key = group[("F", num)] = short.get(num) or label
        labels[label] = key
        totals[key][d][0] += float(total or 0)
        totals[key][d][1] += float(chg or 0)

    snaps = {k: [(d, v[0], v[1]) for d, v in sorted(byd.items())] for k, byd in totals.items()}

    def _key(source, raw):
        return group.get((source, raw)) or short.get(raw) or raw

    saved = [(_key(src, acct), d, float(amt)) for src, acct, d, amt in session.execute(text(
        "SELECT source, account, flow_date, amount FROM ref_account_cashflow")).all()]

    def _file_rows(source, sql):
        return [(_key(source, acct), d, float(amt))
                for acct, d, action, symbol, amt in session.execute(text(sql)).all()
                if d is not None and is_money_move(action, symbol)]

    cs_rows = _file_rows("CS", "SELECT account, trade_date, action, symbol, amount FROM hist_cst "
                               "WHERE COALESCE(symbol,'') = '' AND amount <> 0")
    f_rows = _file_rows("F", "SELECT account_number, trade_date, action, symbol, amount FROM hist_ft "
                             "WHERE COALESCE(symbol,'') = '' AND amount <> 0")
    k401 = [(_key("F", acct), d, float(amt)) for acct, d, amt in session.execute(text(
        "SELECT account_number, trade_date, amount FROM hist_401k_contrib "
        "WHERE transaction_type = 'Contributions' AND account_number IS NOT NULL "
        "AND trade_date IS NOT NULL AND amount <> 0")).all()]

    return AccountFlows(saved, cs_rows + merge_sources(f_rows, k401), snaps, labels)
