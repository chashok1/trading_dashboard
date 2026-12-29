"""Every piece of saved text about one stock, newest first (docs/symbol_text_logic.md)."""
from __future__ import annotations

import re
from urllib.parse import quote

from sqlalchemy import text


def ticker_pattern(sym: str) -> str:
    """Case-sensitive regex (same meaning in Python and Postgres) for a ticker inside prose.
    1-2 letter tickers are ordinary words, so they count only as (XX) or $XX."""
    s = re.escape(sym)
    if len(sym) <= 2:
        return r"(\(|\$)" + s + r"([^A-Za-z0-9]|$)"
    return r"(^|[^A-Za-z0-9./-])" + s + r"([^A-Za-z0-9/-]|$)"


_BLOCK_MAX = 600    # a longer block is cut down to the lines, then sentences, that name the stock
_SHORT_EMAIL = 1500  # an email this short whose subject names the stock is all about it


def mentions(body: str, pattern: str) -> str:
    """Only the parts of a text that name the stock."""
    out = []
    for block in re.split(r"\n\s*\n", (body or "").replace("\r", "")):
        if not re.search(pattern, block):
            continue
        if len(block) <= _BLOCK_MAX:
            out.append(block.strip())
            continue
        for line in block.splitlines():
            parts = [line] if len(line) <= _BLOCK_MAX else re.split(r"(?<=[.!?])\s+", line)
            out += [x.strip() for x in parts if re.search(pattern, x)]
    return "\n\n".join(out)


def about(subject: str, body: str, pattern: str) -> str:
    """Text to show for one email or note; empty means nothing to show."""
    if re.search(pattern, subject or "") and len(body or "") <= _SHORT_EMAIL:
        return (body or "").strip()
    return mentions(body, pattern)


def _link(message_id):
    if not message_id:
        return None
    return "https://mail.google.com/mail/u/0/#search/rfc822msgid%3A" + quote(message_id.strip("<>"), safe="")


def _item(when, source, title=None, body=None, message_id=None):
    return {"date": when.isoformat() if when else "", "source": source, "title": title or "",
            "text": (body or "").strip(), "link": _link(message_id)}


def _rows(s, sql, params):
    return s.execute(text(sql), params).mappings().fetchall()


def _emails(s, p):
    if s.execute(text("SELECT to_regclass('hist_email_body')")).scalar() is None:
        return []
    linked = ("SELECT message_id FROM note_repo WHERE :u = ANY(tickers) "
              "UNION SELECT message_id FROM hist_rta WHERE UPPER(COALESCE(tos_symbol, symbol)) = :u "
              "UNION SELECT message_id FROM hist_call_top5 WHERE UPPER(COALESCE(tos_symbol, symbol)) = :u "
              "UNION SELECT message_id FROM hist_call_coverage WHERE UPPER(COALESCE(tos_symbol, symbol)) = :u")
    rows = _rows(s, "SELECT message_id, email_type, subject, received_at, body_text FROM hist_email_body "
                    "WHERE body_text ~ :rx OR subject ~ :rx OR message_id IN (" + linked + ")", p)
    items = [_item(r["received_at"], "Email: " + (r["email_type"] or "").replace("_", " "), r["subject"],
                   about(r["subject"], r["body_text"], p["rx"]), r["message_id"]) for r in rows]
    return [i for i in items if i["text"]]


def _notes(s, p, have_email):
    rows = _rows(s, "SELECT message_id, note_date, source_type, subject, note_text FROM note_repo "
                    "WHERE :u = ANY(tickers) OR note_text ~ :rx OR subject ~ :rx", p)
    items = [_item(r["note_date"], (r["source_type"] or "note").replace("_", " "), r["subject"],
                   about(r["subject"], r["note_text"], p["rx"]), r["message_id"])
             for r in rows if _link(r["message_id"]) not in have_email]
    return [i for i in items if i["text"]]


def _feeds(s, p, have_email):
    out = []
    for r in _rows(s, "SELECT message_id, alert_ts, action, price, coaching_notes, raw_subject FROM hist_rta "
                      "WHERE UPPER(COALESCE(tos_symbol, symbol)) = :u", p):
        out.append(_item(r["alert_ts"], "Real-Time Alert", r["raw_subject"] or r["action"],
                         r["coaching_notes"], message_id=r["message_id"]))
    for r in _rows(s, "SELECT message_id, snapshot_date, side, rationale_snippet FROM hist_call_top5 "
                      "WHERE UPPER(COALESCE(tos_symbol, symbol)) = :u", p):
        out.append(_item(r["snapshot_date"], "The Call: Top 5", r["side"], r["rationale_snippet"],
                         message_id=r["message_id"]))
    for table, label in (("hist_iichg", "Investing Ideas change"), ("hist_etfchg", "ETF change")):
        for r in _rows(s, f"SELECT event_date, outlook, description, change_str FROM {table} "
                          "WHERE UPPER(COALESCE(tos_symbol, symbol)) = :u", p):
            body = "\n".join(x for x in (r["description"], r["change_str"]) if x)
            out.append(_item(r["event_date"], label, r["outlook"], body))
    return [i for i in out if not i["link"] or i["link"] not in have_email]


# (label, SQL) -- each returns d (date), title, body
_OWN = (
    ("My long-term view", "SELECT added_at AS d, status AS title, concat_ws(E'\\n', thesis_note, closed_note) AS body "
                          "FROM ref_conviction_hold WHERE UPPER(tos_symbol) = :u"),
    ("My watch note", "SELECT added_at AS d, status AS title, concat_ws(E'\\n', note, triggered_reason) AS body "
                      "FROM ref_watch WHERE UPPER(tos_symbol) = :u"),
    ("My action note", "SELECT acted_at AS d, user_action AS title, concat_ws(E'\\n', user_notes, notes) AS body "
                       "FROM user_action_log WHERE UPPER(tos_symbol) = :u"),
    ("My stocks note", "SELECT added_at AS d, '' AS title, notes AS body FROM ref_my_stocks "
                       "WHERE UPPER(tos_symbol) = :u"),
    ("My stocks note", "SELECT added_at AS d, '' AS title, note AS body FROM user_my_stock "
                       "WHERE UPPER(tos_symbol) = :u"),
    ("My preferred-buy note", "SELECT added_at AS d, account_short AS title, note AS body FROM user_pref_buy "
                              "WHERE UPPER(tos_symbol) = :u"),
)


def symbol_texts(s, sym: str, since: str) -> list:
    """Feed text from `since` (ISO date) on, with no upper limit; the user's own notes are always shown."""
    u = sym.upper()
    p = {"u": u, "rx": ticker_pattern(u)}
    out = _emails(s, p)
    have_email = {i["link"] for i in out}
    out += _notes(s, p, have_email)
    out += _feeds(s, p, have_email)
    out = [i for i in out if i["date"][:10] >= since]
    for label, sql in _OWN:
        out += [_item(r["d"], label, r["title"], r["body"]) for r in _rows(s, sql, p) if (r["body"] or "").strip()]
    out.sort(key=lambda i: i["date"][:19], reverse=True)
    return out
