"""2026-12-30, user: warn when most sectors are down. 10 of 11 = amber warning; all 11 is the Risk Dial's "nowhere to hide".

Market hours only (etl/market_window.py::sectors_live). The warning never changes the dial's score or any call.
Logic: docs/risk_dial_logic.md.
"""
from __future__ import annotations

import logging
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from etl.db import session_scope
from etl.market_window import sectors_live

log = logging.getLogger(__name__)

WARN_DOWN = 10
_RANK = {"warn": 1, "all": 2}


def level(v: dict | None) -> str | None:
    """'all' (every sector down), 'warn' (WARN_DOWN or more) or None."""
    if not v:
        return None
    return "all" if v["fired"] else "warn" if v["n_down"] >= WARN_DOWN else None


def warning(v: dict | None) -> dict | None:
    """The dashboard's amber line, or None. All 11 is already shown by the dial's hold row."""
    if level(v) != "warn":
        return None
    return {"title": f"{v['n_down']} of 11 sectors down", "text": "Broad selling, be careful with buys."}


def check_and_notify(state_path: Path) -> str | None:
    """Send each level at most once a day (a warning after the all-11 alert is not sent). Returns the level sent."""
    from etl.derive import get_anchor_date
    from etl.notify import notify
    today = datetime.now(ZoneInfo("America/New_York")).date()
    with session_scope() as s:
        anchor = get_anchor_date(s)
        v = sectors_live(s, anchor) if anchor else None
    now_level = level(v)
    if not now_level:
        return None
    try:
        day, sent = state_path.read_text(encoding="utf-8").split()
    except (OSError, ValueError):
        day, sent = "", ""
    if day == today.isoformat() and _RANK.get(sent, 0) >= _RANK[now_level]:
        return None
    title = "All 11 sectors down" if now_level == "all" else f"Warning: {v['n_down']} of 11 sectors down"
    notify(title, v["text"] if now_level == "all" else f"Broad selling, be careful with buys. {v['text']}", level="warning")
    state_path.write_text(f"{today.isoformat()} {now_level}", encoding="utf-8")
    log.info("sector warning sent: %s", title)
    return now_level
