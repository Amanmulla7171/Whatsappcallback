from __future__ import annotations

import logging
import os
from contextlib import contextmanager
from typing import Iterator

import psycopg
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

from .config import CareSettings

logger = logging.getLogger("cb_care.db")

SLA_HOURS_BY_PRIORITY: dict[str, int] = {
    "URGENT": 2,
    "HIGH": 6,
    "MEDIUM": 24,
    "LOW": 48,
}


class CareDatabase:
    """Thread-safe PostgreSQL connection pool and idempotent migration helper."""

    def __init__(self, settings: CareSettings):
        self.settings = settings
        self._pool: ConnectionPool | None = None

    def open(self) -> None:
        if self._pool is None:
            max_pool = max(4, min(int(os.getenv("PG_POOL_MAX", "10")), 40))
            self._pool = ConnectionPool(
                conninfo=self.settings.dsn,
                min_size=1,
                max_size=max_pool,
                kwargs={"row_factory": dict_row},
                open=True,
            )

    def close(self) -> None:
        if self._pool is not None:
            self._pool.close()
            self._pool = None

    @contextmanager
    def connection(self) -> Iterator[psycopg.Connection]:
        if self._pool is None:
            self.open()
        assert self._pool is not None
        with self._pool.connection() as conn:
            yield conn

    def ping(self) -> bool:
        try:
            with self.connection() as conn:
                conn.execute("SELECT 1").fetchone()
            return True
        except Exception as exc:
            logger.warning("Database ping failed: %s", exc)
            return False

    def apply_migrations(self) -> bool:
        """Runs idempotent schema_and_fixes.sql if mounted on container startup."""
        path = self.settings.schema_sql_path
        if not path or not os.path.exists(path):
            logger.info("Schema migration path not mounted (%s); skipping auto-migrate.", path)
            return False
        with open(path, "r", encoding="utf-8") as fh:
            sql_text = fh.read()
        if not sql_text.strip():
            return False
        with psycopg.connect(self.settings.dsn, autocommit=True) as conn:
            conn.execute(sql_text)
        logger.info("Applied idempotent schema migrations from %s", path)
        return True
