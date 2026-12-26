"""On-screen reminders API (etl/reminders.py, table ref_reminder)."""
from __future__ import annotations

from datetime import date, timedelta
from typing import Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import text

from etl import reminders as rm
from etl.db import session_scope

router = APIRouter()

_COLS = ("message", "period", "every", "weekdays", "month_day", "nth", "start_date", "shift",
         "link_page", "check_table", "active")


class ReminderIn(BaseModel):
    message: str = Field(min_length=1, max_length=200)
    period: str
    every: int = Field(1, ge=1, le=999)
    weekdays: Optional[str] = Field(None, pattern=r"^[0-6](,[0-6])*$")
    month_day: Optional[int] = Field(None, ge=-1, le=31)
    nth: Optional[int] = Field(None, ge=-1, le=4)
    start_date: Optional[date] = None
    shift: str = "same"
    link_page: Optional[str] = Field(None, pattern=r"^/[A-Za-z0-9_\-/]*$")   # this app's own pages only
    check_table: Optional[str] = None
    active: bool = True


def _values(s, body: ReminderIn) -> dict:
    if body.period not in rm.PERIODS or body.shift not in rm.SHIFTS:
        raise HTTPException(422, "Unknown period or weekend rule")
    if body.check_table and body.check_table not in rm.check_tables(s):
        raise HTTPException(422, "That table cannot be watched")
    v = body.model_dump()
    v["start_date"] = v["start_date"] or rm.today_ny()
    v["message"] = v["message"].strip()
    return v


@router.get("/api/reminders")
def get_reminders():
    with session_scope() as s:
        return {"today": rm.today_ny(), "items": rm.list_reminders(s), "tables": sorted(rm.check_tables(s))}


@router.post("/api/reminders")
def add_reminder(body: ReminderIn):
    with session_scope() as s:
        v = _values(s, body)
        new_id = s.execute(text(
            f"INSERT INTO ref_reminder ({', '.join(_COLS)}) VALUES ({', '.join(':' + c for c in _COLS)})"
            " RETURNING id"), v).scalar()
        s.commit()
    return {"ok": True, "id": new_id}


@router.put("/api/reminders/{rid}")
def edit_reminder(rid: int, body: ReminderIn):
    with session_scope() as s:
        v = _values(s, body)
        n = s.execute(text(f"UPDATE ref_reminder SET {', '.join(c + ' = :' + c for c in _COLS)}"
                           " WHERE id = :id AND NOT deleted"), {**v, "id": rid}).rowcount
        s.commit()
    if not n:
        raise HTTPException(404, "Reminder not found")
    return {"ok": True}


def _set(rid: int, sql: str, params: dict):
    with session_scope() as s:
        n = s.execute(text(f"UPDATE ref_reminder SET {sql} WHERE id = :id"), {**params, "id": rid}).rowcount
        s.commit()
    if not n:
        raise HTTPException(404, "Reminder not found")
    return {"ok": True}


@router.post("/api/reminders/{rid}/done")
def done_reminder(rid: int):
    return _set(rid, "last_done = :d, snooze_until = NULL", {"d": rm.today_ny()})


@router.post("/api/reminders/{rid}/snooze")
def snooze_reminder(rid: int, days: int = 1):
    if not 1 <= days <= 90:
        raise HTTPException(422, "Snooze is 1 to 90 days")
    return _set(rid, "snooze_until = :d", {"d": rm.today_ny() + timedelta(days=days)})


@router.post("/api/reminders/{rid}/active")
def switch_reminder(rid: int, on: bool):
    return _set(rid, "active = :a", {"a": on})


@router.delete("/api/reminders/{rid}")
def delete_reminder(rid: int):
    # Kept as a hidden row so the starting reminder is not added again by the next init_db.
    return _set(rid, "deleted = TRUE", {})
