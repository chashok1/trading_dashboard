"""A stock marked Done comes back only when the new call asks for more, or for the opposite."""
import pytest

from api._recent_buys import done_reopens


@pytest.mark.parametrize("acted,now,did,back", [
    ("SS", "SA", None, True), ("STM", "SA", None, True),
    ("SA", "BM", None, True), ("BM", "SS", None, True), ("HOLD", "BS", None, True),
    ("SA", "HOLD", None, False), ("SA", "SS", None, False), ("SS", "STM", None, False),
    ("BM", "BMN", None, False), ("BMN", "HOLD", None, False),
    ("SS", "SA", "SA", False),          # already sold all
])
def test_done_reopens(acted, now, did, back):
    assert done_reopens(acted, now, did) is back
