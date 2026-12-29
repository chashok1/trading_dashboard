# Symbol page text (`/symbol-hedgeye?sym=XXX`)

Shows the Risk Range, trend flips, then all text about the stock, newest first, for the 30 days before the anchor date (no upper limit). The user's own notes are always shown.

## Sources (`api/symbol_text.py`)
- Whole emails (`hist_email_body`): matched by ticker in the text/subject, or already linked to the stock (notes, alerts, Top 5, coverage). Shows only the parts naming the stock (long blocks cut to lines/sentences; a short email whose subject names it is shown whole). Company names without the ticker are not matched.
- `note_repo`, `hist_rta`, `hist_call_top5`: only when the whole email is not shown (no repeats).
- `hist_iichg`, `hist_etfchg`, and the user's own notes (conviction, watch, action log, my stocks, preferred buys).

Ticker match is case-sensitive; 1-2 letter tickers count only as `(XX)` or `$XX`. Text inside images is not captured.

## Filling `hist_email_body`
- New mail: `etl/hedgeye_fetch.py` (marketing skipped).
- Older mail: `python -m etl.hedgeye.backfill_bodies [--since YYYY-MM-DD]` (default 30 days; read-only on Gmail; safe to re-run).
