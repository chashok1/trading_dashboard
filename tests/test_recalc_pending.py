"""Files loaded in a batch get one recalculation, and an owed one is never dropped."""
import pytest

from etl.recalc_pending import PARTIAL_TRIES, QUIET_SEC, RETRY_SEC, Pending, run_if_due

LOADED = {"status": "loaded", "file_type": "TOSD", "rows_inserted": 5, "recalc": True}


@pytest.fixture
def pending(tmp_path):
    return Pending(tmp_path / "recalc.json")


def run(pending, now, problem=None, force=False):
    calls, warnings = [], []

    def recalc(types, had_rows):
        calls.append((types, had_rows))
        return problem

    run_if_due(pending, recalc, warnings.append, force=force, now=now)
    return calls, warnings


def load(pending, name, result=LOADED, file_type="TOSD", now=0):
    pending.begin(name, file_type, now=now)
    pending.end(name, result, now=now)


def test_several_files_recalculate_once_after_the_quiet_time(pending):
    load(pending, "a")
    load(pending, "b", {**LOADED, "file_type": "TOSL"}, now=10)
    assert run(pending, now=10 + QUIET_SEC - 1)[0] == []
    assert run(pending, now=10 + QUIET_SEC)[0] == [({"TOSD", "TOSL"}, True)]
    assert pending.read() is None


def test_crash_during_load_is_still_owed(pending):
    pending.begin("a", "TOSD", now=0)
    assert run(pending, now=1, force=True)[0] == [({"TOSD"}, True)]


def test_load_that_raised_is_still_owed(pending):
    load(pending, "a", result=None)
    assert pending.read()["types"] == ["TOSD"]


def test_skipped_file_owes_nothing_and_keeps_earlier_work(pending):
    load(pending, "a", {"status": "skipped"})
    assert pending.read() is None
    load(pending, "b")
    load(pending, "c", {"status": "skipped"})
    assert pending.read()["types"] == ["TOSD"]


def test_failure_keeps_the_work_and_retries(pending):
    load(pending, "a")
    _, warnings = run(pending, now=100, problem="failed")
    assert warnings and warnings[0]
    assert run(pending, now=101)[0] == []
    calls, warnings = run(pending, now=100 + RETRY_SEC)
    assert calls and warnings == [None] and pending.read() is None


def test_crashing_recalculation_keeps_the_work(pending):
    load(pending, "a")

    def boom(types, had_rows):
        raise SystemExit(1)

    run_if_due(pending, boom, lambda m: None, force=True, now=1)
    assert pending.read()["fails"] == 1


def test_partial_gives_up_with_a_warning(pending):
    load(pending, "a")
    for i in range(PARTIAL_TRIES):
        _, warnings = run(pending, now=i * 10000, problem="partial", force=True)
    assert pending.read() is None and warnings[0]


def test_unreadable_note_still_recalculates(pending):
    pending.path.write_text("{broken", encoding="utf-8")
    assert run(pending, now=1, force=True)[0] == [(set(), True)]
