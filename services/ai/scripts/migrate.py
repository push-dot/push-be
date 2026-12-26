"""Apply ``migrations/*.sql`` to Neon (or any Postgres).

Run this from a laptop or the manual GitHub Action. The default transport
is TCP + TLS. When outbound 5432 is blocked, set ``PG_TRANSPORT=websocket``
to use Neon's ``wss://<host>/v2`` endpoint instead (same wire protocol).
The manual GitHub Action defaults to tcp and can be switched to websocket.

    DATABASE_URL='postgresql://...neon.tech/neondb?sslmode=require' \\
        python services/ai/scripts/migrate.py

    PG_TRANSPORT=websocket \\
    DATABASE_URL='postgresql://...neon.tech/neondb?sslmode=require' \\
        python services/ai/scripts/migrate.py

``--check`` lists pending migrations and exits 1 without writing (production
deploy gate and post-apply verification on staging).
"""

from __future__ import annotations

import argparse
import asyncio
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

os.environ.setdefault("DB_DRIVER", "neon")
os.environ.setdefault("PG_TRANSPORT", "tcp")
os.environ.setdefault("RUN_MIGRATIONS", "1")


async def main() -> None:
    from app.config import load_config
    from app.db import create_pool, migrations_dir, pending_migration_names, run_migrations

    parser = argparse.ArgumentParser(description="Apply or verify database migrations")
    parser.add_argument(
        "--check",
        action="store_true",
        help="Exit 1 when migrations on disk are missing from schema_migrations (no writes)",
    )
    parser.add_argument(
        "--out-of-order",
        action="store_true",
        help="Also apply files numbered below the newest applied migration",
    )
    args = parser.parse_args()

    cfg = load_config()
    if not cfg.database_url:
        raise SystemExit("DATABASE_URL is required")
    pool = await create_pool(cfg.database_url)
    try:
        migrations = migrations_dir()
        if args.check:
            pending = await pending_migration_names(pool, str(migrations))
            if pending:
                for name in pending:
                    print(f"::error::Pending migration not applied: {name}", file=sys.stderr)
                raise SystemExit(1)
            print("no pending migrations")
            return
        await run_migrations(pool, str(migrations), out_of_order=args.out_of_order)
        print("migrations applied")
    finally:
        await pool.close()


if __name__ == "__main__":
    asyncio.run(main())
