"""Clean Hedgeye analyst names (the Signal Strength file has OCR slips, missing spaces and run-together
names: 'BrianMcGough', 'Bnan McGough', 'JayVanSciver ...'). Read-side only: raw hist_sss is never changed."""
from __future__ import annotations

import difflib
import re

ROSTER = ["Andrew Freedman", "Bennett Cheer", "Brian McGough", "Daniel Biolsi", "Daryl Jones", "Emily Evans",
          "Felix Wang", "Fernando Valle", "Howard Penney", "Jay Van Sciver", "Josh Steiner", "Rob Simone",
          "Sean Jenkins", "Tom Tobin", "KM Signal"]
_KEY = {re.sub(r"[^a-z]", "", n.lower()): n for n in ROSTER}
_CUTOFF = 0.72


def clean_analyst(raw) -> str | None:
    """Canonical analyst name, or None when it is not recognisably one of them (notes, noise)."""
    if not raw:
        return None
    first = str(raw).split(",")[0]                     # 'A, B' -> A (the first analyst, as the loader does)
    key = re.sub(r"[^a-z]", "", first.lower())
    if not key:
        return None
    if key in _KEY:
        return _KEY[key]
    for k, name in _KEY.items():                       # 'JoshSteinerChristianDrake...' -> Josh Steiner
        if key.startswith(k):
            return name
    hit = difflib.get_close_matches(key, list(_KEY), n=1, cutoff=_CUTOFF)
    if hit:
        return _KEY[hit[0]]
    for k, name in _KEY.items():                       # garbled start but the name runs on: 'DantelBiolsi'
        if len(key) >= 8 and difflib.SequenceMatcher(None, key[:len(k)], k).ratio() >= _CUTOFF:
            return name
    return None
