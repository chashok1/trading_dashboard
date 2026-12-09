# Analyst filter (Builder + Actionable)

Display / filter only. Code: `etl/analyst_lookup.py` (`analyst_map`), `etl/analyst_names.py` (name cleaning).

Which analyst a stock shows, in order:
1. **list**: the analyst on the current Signal Strength list (`hist_sss`, names cleaned).
2. **call**: The Call's SECTOR SUMMARY section the stock paragraph sits under (`hist_call_coverage`, last 180 days). Parsed going forward by `etl/hedgeye/parsers.py::_call_coverage_rows`. Header shape: `Sector: Analyst Name - hh:mm:ss`. `own_stock` = the paragraph is about that stock; FALSE = only mentioned in passing.
3. **last**: the last person Signal Strength ever showed for it.
4. **est**: estimate: at least 2 stocks with an analyst in the same Yahoo industry and at least 60% on one analyst.

Rows carry `analyst_src` (`list` / `call` / `last` / `est`). `KM Signal` is a list, not a person: never used for `last` or `est`.
Raw `hist_sss` analyst text was also cleaned in place on 2026-12-09 (backup in `data/`, git-ignored).
