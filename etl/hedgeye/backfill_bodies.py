"""Re-read older Hedgeye emails from Gmail and save their whole text.

    python -m etl.hedgeye.backfill_bodies                     # the last 30 days
    python -m etl.hedgeye.backfill_bodies --since 2026-01-01  # from a date

Read-only on Gmail. Only fills hist_email_body: no parsers, feed files or derives run.
Safe to stop and run again; emails already saved are not downloaded twice.
"""
from __future__ import annotations

import argparse
import logging
from datetime import datetime, timedelta

from dotenv import load_dotenv
load_dotenv()

from etl._logging import setup_logging
from etl.hedgeye import config as cfgmod
from etl.hedgeye.bodies import save_body, saved_ids
from etl.hedgeye.classify import classify
from etl.hedgeye.source import open_source

log = logging.getLogger("hedgeye.backfill_bodies")

_ALL_MAIL = '"[Gmail]/All Mail"'   # includes archived mail, which the inbox does not


def main() -> None:
    setup_logging()
    ap = argparse.ArgumentParser(description="Save the text of older Hedgeye emails")
    ap.add_argument("--since", metavar="YYYY-MM-DD")
    args = ap.parse_args()
    since = datetime.fromisoformat(args.since) if args.since else datetime.now() - timedelta(days=30)
    done = saved_ids()
    saved = failed = 0
    with open_source(cfgmod.load()) as src:
        src.use_mailbox(_ALL_MAIL)
        for email in src.iter_since(since, skip_ids=done):
            try:
                et = classify(email)
                if et.destination == "DROP":
                    continue
                if save_body(email, et.name):
                    saved += 1
                    if saved % 100 == 0:
                        log.info("saved %d so far (at %s)", saved, email.received.date())
                else:
                    failed += 1
            except Exception:
                failed += 1
                log.exception("failed on %s", email.message_id)
    log.info("done: %d saved, %d already had, %d not saved", saved, len(done), failed)
    print(f"Done: {saved} emails saved, {len(done)} were already saved, {failed} not saved.")


if __name__ == "__main__":
    main()
