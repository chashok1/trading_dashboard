"""Save the whole text of a Hedgeye email into hist_email_body (docs/symbol_text_logic.md)."""
from __future__ import annotations

import logging

from sqlalchemy import text

from etl.db import session_scope

log = logging.getLogger("hedgeye.bodies")

_INSERT = text(
    "INSERT INTO hist_email_body (message_id, email_type, subject, received_at, body_text) "
    "VALUES (:m, :t, :s, :r, :b) ON CONFLICT (message_id) DO NOTHING")


def saved_ids() -> set:
    with session_scope() as s:
        return {r[0] for r in s.execute(text("SELECT message_id FROM hist_email_body"))}


def save_body(email, email_type: str) -> bool:
    """Own transaction and never raises: saving text must not break the feed load."""
    body = (email.plaintext or "").replace("\x00", "").strip()
    if not body:
        return False
    try:
        with session_scope() as s:
            s.execute(_INSERT, {"m": email.message_id, "t": email_type,
                                "s": (email.subject or "").replace("\x00", ""),
                                "r": email.received, "b": body})
        return True
    except Exception:
        log.exception("could not save email text for %s", email.message_id)
        return False
