"""Fill an EMPTY ref_sector.asset_class from the Portfolio Solutions list (2026-12-07).

PS sends its own asset class names; they are translated to the ones ref_sector
uses. A class already on file is never overwritten, and a name that cannot be
translated safely (Gold, Commodities, ...) stays blank.
"""
from __future__ import annotations

from sqlalchemy import text

_SQL = """
INSERT INTO ref_sector (ticker, asset_class, loaded_at)
SELECT sym, cls, now() FROM (
  SELECT sym, CASE WHEN ac LIKE '%fixed income%' THEN 'Fixed Income'
                   WHEN ac LIKE '%equities%' THEN 'Equities'
                   WHEN ac LIKE '%currenc%' THEN 'FX'
                   WHEN ac = 'cash' THEN 'Cash' END AS cls
    FROM (SELECT DISTINCT ON (COALESCE(tos_symbol, ticker))
                 COALESCE(tos_symbol, ticker) AS sym, lower(trim(asset_class)) AS ac
            FROM hist_ps WHERE asset_class IS NOT NULL
           ORDER BY COALESCE(tos_symbol, ticker), snapshot_date DESC) p
) m WHERE cls IS NOT NULL
ON CONFLICT (ticker) DO UPDATE SET asset_class = EXCLUDED.asset_class
 WHERE COALESCE(ref_sector.asset_class, '') = ''
"""


def fill_ps_asset_class(session, as_of_date=None, parent_run_id=None) -> int:
    n = session.execute(text(_SQL)).rowcount
    from etl.builder_data import money_market_symbols
    for sym in sorted(money_market_symbols(session)):     # money market funds with no class on file are Cash
        n += session.execute(text(
            "INSERT INTO ref_sector (ticker, asset_class, loaded_at) VALUES (:t, 'Cash', now()) "
            "ON CONFLICT (ticker) DO UPDATE SET asset_class = 'Cash' "
            "WHERE COALESCE(ref_sector.asset_class, '') = ''"), {"t": sym}).rowcount
    return n
