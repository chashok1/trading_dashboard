"""Closing times come from the market calendar (etl/market_date.py), never typed in: an early close must move every job.
A line that really must hold one carries the comment "close-ok: why"."""
import re
from datetime import date, datetime, time
from pathlib import Path

from etl.market_date import after_close, calendar_verify_warning, is_past_close

ROOT = Path(__file__).resolve().parents[1]
FIXED = re.compile(r"""[(\[]\s*16\s*,\s*\d{1,2}\s*[)\]] | \btime\(\s*16\b | \b16\s*\*\s*60\b | (?<![\w.])960\b
                       | ['"]16:\d\d['"] | (?:>=|<=|==|<|>)\s*1600\b""", re.X)
EARLY = {date(2026, 12, 24): time(13, 0)}


def test_no_new_fixed_closing_time():
    files = [f for pat in ("etl/*.py", "etl/hedgeye/*.py", "api/**/*.py", "web/*.js") for f in ROOT.glob(pat)]
    bad = [f"{f.relative_to(ROOT).as_posix()}:{n}: {line.strip()}"
           for f in files if f.name not in ("market_date.py", "technical_graphs.js")   # the second is chart drawing points
           for n, line in enumerate(f.read_text(encoding="utf-8", errors="replace").splitlines(), 1)
           if "close-ok" not in line and FIXED.search(line)]
    assert bad == []


def test_an_early_close_moves_the_time():
    assert after_close(date(2026, 12, 24), 15, EARLY) == time(13, 15)
    assert after_close(date(2026, 12, 23), 15, EARLY) == time(16, 15)
    assert is_past_close(datetime(2026, 12, 24, 13, 30), 30, EARLY)
    assert not is_past_close(datetime(2026, 12, 23, 13, 30), 30, EARLY)


def test_yearly_check_stays_until_confirmed():
    assert "2027" in calendar_verify_warning(date(2026, 12, 24), 0)[0]
    assert calendar_verify_warning(date(2026, 12, 24), 2027) == []
    assert calendar_verify_warning(date(2027, 6, 1), 2027) == []
    assert calendar_verify_warning(date(2027, 12, 1), 2027)
