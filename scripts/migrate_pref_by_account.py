"""2026-12-22: Builder stars (user_pref_buy / user_pref_seen) are kept per account.
Adds account_short and makes the primary key (account_short, tos_symbol). Existing rows were global (not per account), so they are
cleared: the stars fill again per account from what each account holds. Safe to run twice."""
from sqlalchemy import text
from etl.db import session_scope


def main() -> None:
    with session_scope() as s:
        for t in ("user_pref_buy", "user_pref_seen"):
            has = s.execute(text("SELECT 1 FROM information_schema.columns WHERE table_name = :t AND column_name = 'account_short'"), {"t": t}).first()
            if has:
                print(t, "already per account")
                continue
            s.execute(text("DELETE FROM %s" % t))
            s.execute(text("ALTER TABLE %s DROP CONSTRAINT IF EXISTS %s_pkey" % (t, t)))
            s.execute(text("ALTER TABLE %s ADD COLUMN account_short TEXT NOT NULL DEFAULT ''" % t))
            s.execute(text("ALTER TABLE %s ADD PRIMARY KEY (account_short, tos_symbol)" % t))
            print(t, "now per account (old rows cleared)")
        s.commit()


if __name__ == "__main__":
    main()
