"""PostgreSQL DB-API compatibility layer for MetaDetective.

SQLite remains the default backend. This adapter is selected only when
``METASCOPE_DB_BACKEND=postgres`` is explicitly configured.
"""
from __future__ import annotations

import os
import re
import threading
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from decimal import Decimal
from typing import Any

import psycopg

from . import config


_threadlocal = threading.local()
# Hold the cutover setting for the lifetime of the process. Changing the
# deployment setting alone must not unblock HTTP writes while existing thread
# connections are still server-enforced read-only; release needs a restart.
_CUTOVER_READ_ONLY_SETTING = os.environ.get("METASCOPE_CUTOVER_READ_ONLY", "")
_REQUIRED_TABLES = (
    "tournaments",
    "players",
    "rounds",
    "decklists",
    "decklist_jobs",
    "decklist_imports",
    "tournament_import_progress",
    "pairing_round_progress",
    "process_leases",
    "settings",
    "card_image_cache",
    "archetype_day_stats",
)
_BALTIMORE_URL = "https://labs.limitlesstcg.com/0072/standings"
_BALTIMORE_MINIMUM_PLAYERS = 3719
_BALTIMORE_MINIMUM_DECKLIST_PLAYERS = 3713


def backend_name() -> str:
    """Return the explicitly configured backend; reject misspellings."""
    name = os.environ.get("METASCOPE_DB_BACKEND", "sqlite").strip().lower()
    if name not in ("sqlite", "postgres"):
        raise RuntimeError(
            "METASCOPE_DB_BACKEND must be 'sqlite' or 'postgres'; "
            f"received {name!r}"
        )
    return name


def cutover_read_only() -> bool:
    """Require an explicit, PostgreSQL-only cutover write gate."""
    setting = _CUTOVER_READ_ONLY_SETTING
    if setting not in ("", "0", "1"):
        raise RuntimeError("METASCOPE_CUTOVER_READ_ONLY must be '1' or '0'.")
    if setting == "1" and backend_name() != "postgres":
        raise RuntimeError("Cutover read-only mode requires the PostgreSQL backend.")
    return setting == "1"


def _connection_info() -> str | None:
    url = os.environ.get("DATABASE_URL")
    if url:
        return url
    if os.environ.get("PGHOST") and os.environ.get("PGDATABASE"):
        return None
    raise RuntimeError(
        "PostgreSQL backend selected but no DATABASE_URL or PGHOST/PGDATABASE "
        "connection settings are configured"
    )


def get_connection():
    """Return a thread-local psycopg connection with statement autocommit."""
    conn = getattr(_threadlocal, "conn", None)
    if conn is None or conn.closed:
        options = {"autocommit": True, "connect_timeout": 10}
        if cutover_read_only():
            # Covers GET handlers, background threads, and direct cursor users,
            # even if an HTTP route accidentally bypasses the request gate.
            options["options"] = "-c default_transaction_read_only=on"
        conn = psycopg.connect(
            _connection_info(),
            **options,
        )
        _threadlocal.conn = conn
    return conn


class HybridRow(Mapping):
    """Mapping row with SQLite-compatible integer-position access."""

    __slots__ = ("_keys", "_values", "_index")

    def __init__(self, keys: tuple[str, ...], values: tuple[Any, ...]):
        self._keys = keys
        self._values = values
        self._index = dict(zip(keys, values))

    def __getitem__(self, key):
        if isinstance(key, int):
            return self._values[key]
        return self._index[key]

    def __iter__(self) -> Iterator[str]:
        return iter(self._keys)

    def __len__(self) -> int:
        return len(self._keys)


def _adapt_placeholders(sql: str) -> str:
    """Convert SQL qmark binds to psycopg binds, skipping SQL literals/comments."""
    out: list[str] = []
    i = 0
    bind_number = 0
    state = "normal"
    dollar_tag = ""
    block_depth = 0
    escape_string = False
    while i < len(sql):
        char = sql[i]
        next_char = sql[i + 1] if i + 1 < len(sql) else ""
        if state == "single":
            out.append(char)
            if escape_string and char == "\\" and next_char:
                out.append(next_char)
                i += 2
                continue
            if char == "'" and next_char == "'":
                out.append(next_char)
                i += 2
                continue
            if char == "'":
                state = "normal"
                escape_string = False
        elif state == "double":
            out.append(char)
            if char == '"' and next_char == '"':
                out.append(next_char)
                i += 2
                continue
            if char == '"':
                state = "normal"
        elif state == "line_comment":
            out.append(char)
            if char == "\n":
                state = "normal"
        elif state == "block_comment":
            out.append(char)
            if char == "/" and next_char == "*":
                out.append(next_char)
                i += 2
                block_depth += 1
                continue
            if char == "*" and next_char == "/":
                out.append(next_char)
                i += 2
                block_depth -= 1
                if block_depth == 0:
                    state = "normal"
                continue
        elif state == "dollar":
            if sql.startswith(dollar_tag, i):
                out.append(dollar_tag)
                i += len(dollar_tag)
                state = "normal"
                continue
            out.append(char)
        else:
            if char == "'":
                state = "single"
                escape_string = (
                    i > 0
                    and sql[i - 1] in "eE"
                    and (i < 2 or not (sql[i - 2].isalnum() or sql[i - 2] == "_"))
                )
                out.append(char)
            elif char == '"':
                state = "double"
                out.append(char)
            elif char == "-" and next_char == "-":
                state = "line_comment"
                out.extend((char, next_char))
                i += 2
                continue
            elif char == "/" and next_char == "*":
                state = "block_comment"
                block_depth = 1
                out.extend((char, next_char))
                i += 2
                continue
            elif char == "$":
                match = re.match(r"\$[A-Za-z_][A-Za-z_0-9]*\$|\$\$", sql[i:])
                if match:
                    dollar_tag = match.group(0)
                    state = "dollar"
                    out.append(dollar_tag)
                    i += len(dollar_tag)
                    continue
                out.append(char)
            elif char == "?":
                bind_number += 1
                out.append("%s")
            elif (
                sql[i:i + 4].upper() == "LIKE"
                and (i == 0 or not (sql[i - 1].isalnum() or sql[i - 1] == "_"))
                and (i + 4 == len(sql) or not (sql[i + 4].isalnum() or sql[i + 4] == "_"))
            ):
                # SQLite's default LIKE is case-insensitive for ASCII. PostgreSQL
                # ILIKE keeps player searches and card-name matching consistent.
                out.append("ILIKE")
                i += 4
                continue
            else:
                out.append(char)
        i += 1
    return "".join(out)


def adapt_sql(sql: str) -> str:
    """Translate the small SQLite SQL dialect subset used by the application."""
    ignore_insert = bool(
        re.match(r"(?is)^\s*INSERT\s+OR\s+IGNORE\s+INTO\b", sql)
    )
    sql = _adapt_placeholders(sql)
    sql = re.sub(
        r"(?is)^(\s*)INSERT\s+OR\s+IGNORE\s+INTO\b",
        r"\1INSERT INTO",
        sql,
    )
    if ignore_insert:
        sql = sql.rstrip().rstrip(";") + " ON CONFLICT DO NOTHING"
    sql = re.sub(
        r"(?i)\b([A-Za-z_][A-Za-z_0-9]*(?:\.[A-Za-z_][A-Za-z_0-9]*)?)"
        r"\s+COLLATE\s+NOCASE\b",
        r"LOWER(\1)",
        sql,
    )
    return sql


class PostgresCursor:
    """Cursor facade providing mapping/numeric rows and SQLite lastrowid."""

    def __init__(self, cursor):
        self._cursor = cursor
        self._lastrowid = None
        self._buffer: list[HybridRow] = []
        self._keys: tuple[str, ...] = ()

    @property
    def rowcount(self):
        return self._cursor.rowcount

    @property
    def lastrowid(self):
        if self._lastrowid is None and self._cursor.description:
            self._lastrowid = self._fetch_row()["id"]
            self._buffer.insert(0, self._last_fetched_row)
        return self._lastrowid

    def _column_names(self) -> tuple[str, ...]:
        if not self._keys and self._cursor.description:
            self._keys = tuple(col.name for col in self._cursor.description)
        return self._keys

    def _convert(self, raw) -> HybridRow | None:
        if raw is None:
            return None
        # PostgreSQL reports AVG and other numeric aggregates as Decimal;
        # SQLite returns float, which the analytics accumulator expects.
        return HybridRow(
            self._column_names(),
            tuple(float(value) if isinstance(value, Decimal) else value for value in raw),
        )

    def _fetch_row(self):
        raw = self._cursor.fetchone()
        row = self._convert(raw)
        self._last_fetched_row = row
        return row

    def execute(self, sql: str, params=()):
        converted = adapt_sql(sql)
        # psycopg scans percent signs for its bind syntax when it receives
        # even an empty parameter tuple. Existing no-bind LIKE patterns
        # contain literal '%' characters, so omit the params argument.
        if params:
            self._cursor.execute(converted, params)
        else:
            self._cursor.execute(converted)
        self._lastrowid = None
        self._buffer.clear()
        self._keys = ()
        return self

    def executemany(self, sql: str, params):
        self._cursor.executemany(adapt_sql(sql), params)
        self._lastrowid = None
        self._buffer.clear()
        self._keys = ()
        return self

    def fetchone(self):
        if self._buffer:
            return self._buffer.pop(0)
        return self._fetch_row()

    def fetchall(self):
        rows = self._buffer
        self._buffer = []
        rows.extend(self._convert(row) for row in self._cursor.fetchall())
        return rows

    def fetchmany(self, size=None):
        rows = self._buffer
        self._buffer = []
        raw_rows = (
            self._cursor.fetchmany(size)
            if size is not None
            else self._cursor.fetchmany()
        )
        rows.extend(self._convert(row) for row in raw_rows)
        return rows

    def __iter__(self):
        while (row := self.fetchone()) is not None:
            yield row

    def close(self):
        self._cursor.close()


@contextmanager
def db_cursor(commit: bool = False):
    """Yield a cursor; writes explicitly commit/rollback as one transaction."""
    conn = get_connection()
    with _transaction(conn, commit):
        cur = PostgresCursor(conn.cursor())
        try:
            yield cur
        except Exception:
            raise
        finally:
            cur.close()


@contextmanager
def _transaction(conn, commit: bool):
    """Use a bounded transaction without leaving thread-local sessions idle."""
    with conn.cursor() as tx_cur:
        tx_cur.execute("BEGIN")
    try:
        yield
    except Exception:
        with conn.cursor() as tx_cur:
            tx_cur.execute("ROLLBACK")
        raise
    else:
        with conn.cursor() as tx_cur:
            tx_cur.execute("COMMIT" if commit else "ROLLBACK")


def init_db() -> None:
    """Validate the externally managed schema; seed only in writable mode.

    This intentionally performs no DDL or migration at application startup.
    Apply ``app/postgres_schema.sql`` through the managed development schema
    flow, then Publish to propagate it to production.
    """
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            for table in _REQUIRED_TABLES:
                cur.execute(f"SELECT 1 FROM {table} LIMIT 0")
            cur.execute("SELECT id FROM tournaments WHERE url = %s", (_BALTIMORE_URL,))
            row = cur.fetchone()
            if not row:
                raise RuntimeError(
                    "PostgreSQL is missing Baltimore's verified tournament identity. "
                    "Refusing startup before the data transfer is complete."
                )
            baltimore_id = row[0]
            cur.execute(
                "SELECT COUNT(*) FROM players WHERE tournament_id = %s",
                (baltimore_id,),
            )
            if cur.fetchone()[0] < _BALTIMORE_MINIMUM_PLAYERS:
                raise RuntimeError(
                    "PostgreSQL is missing the verified Baltimore baseline. "
                    "Refusing startup before the data transfer is complete."
                )
            cur.execute(
                "SELECT COUNT(DISTINCT d.player_id) FROM decklists d "
                "JOIN players p ON p.id = d.player_id WHERE p.tournament_id = %s",
                (baltimore_id,),
            )
            if cur.fetchone()[0] < _BALTIMORE_MINIMUM_DECKLIST_PLAYERS:
                raise RuntimeError(
                    "PostgreSQL is missing Baltimore's verified decklists. "
                    "Refusing startup before the data transfer is complete."
                )
        if not cutover_read_only():
            with db_cursor(commit=True) as cur:
                cur.execute(
                    "INSERT INTO tournaments (url, scrape_status) "
                    "VALUES (?, 'pending') ON CONFLICT (url) DO NOTHING",
                    (config.SEED_TOURNAMENT_URL,),
                )
    except psycopg.Error as exc:
        raise RuntimeError(
            "PostgreSQL is selected, but its managed schema is not ready. "
            "Apply app/postgres_schema.sql to the development database and "
            "Publish the schema before using this backend."
        ) from exc