"""2026-12-06: add the 'Stocks (Low beta)' sizing row (1.5% - 4% of an account, unit 1%) to ref_asset_allocation.

Adds the one row only if it is missing; every other row (and any edit you made to it) is left alone.
Run: python -m scripts.migrate_low_beta_alloc   then re-derive (or wait for the next derive) so sizes pick it up.
"""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from sqlalchemy import text
from etl.db import session_scope

BASE = 400000
CAT, MN, MX, UP = "Stocks (Low beta)", 0.015, 0.04, 0.01


def main():
    with session_scope() as s:
        have = s.execute(text("SELECT COUNT(*) FROM ref_asset_allocation WHERE category = :c"), {"c": CAT}).scalar()
        if have:
            print("already there: nothing to do")
            return 0
        s.execute(text("INSERT INTO ref_asset_allocation (category, min_pct, max_pct, units_pct, min_dollar, max_dollar, units, maintain_min_position) "
                       "VALUES (:c, :mn, :mx, :up, :mnd, :mxd, :u, FALSE)"),
                  {"c": CAT, "mn": MN, "mx": MX, "up": UP, "mnd": MN * BASE, "mxd": MX * BASE, "u": UP * BASE})
    print("added:", CAT)
    return 0


if __name__ == "__main__":
    sys.exit(main())
