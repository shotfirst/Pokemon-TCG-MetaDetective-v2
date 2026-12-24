"""SQLite backup to Replit Object Storage.

Backup naming: backups/{env}/db-YYYYMMDD-HHMMSS-ffffff.sqlite
Retention: automatic backup creation never deletes an existing snapshot.
Verification: check SQLite integrity, required tables, tournament coverage,
  and per-tournament core row counts against the source instance.
Status metadata: a tiny backups/latest.json sidecar is written after each
  backup+verify so get_backup_status() can answer instantly without downloading
  a full backup file.
"""
from __future__ import annotations

import json
import hashlib
import logging
import os
import sqlite3
import tempfile
import threading
import time
from datetime import datetime, timezone
from typing import Optional

from .recovery_baseline import (
    BLOB_NAME as _RECOVERY_BLOB_NAME,
    CORE_COUNTS as _RECOVERY_CORE_COUNTS,
    EVENT_COUNTS as _RECOVERY_EVENT_COUNTS,
    SHA256 as _RECOVERY_SHA256,
    SIZE_BYTES as _RECOVERY_SIZE_BYTES,
)

log = logging.getLogger("metascope.backup")

_REQUIRED_SQLITE_TABLES = frozenset({
    "dashboard_snapshots",
    "tournaments",
    "players",
    "rounds",
    "decklists",
    "decklist_jobs",
    "process_leases",
    "decklist_imports",
    "tournament_import_progress",
    "pairing_round_progress",
    "settings",
    "card_image_cache",
    "archetype_day_stats",
})
# Derived, rebuildable caches that may exist in a snapshot but are not required.
_OPTIONAL_SQLITE_TABLES = frozenset({
    "archetype_card_hints",
    "archetype_field_stats",
    "deck_version_choices",
    "deck_card_trend",
    "deck_card_lift",
})
_CORE_TABLES = ("tournaments", "players", "rounds", "decklists")
_CONTENT_TABLES = tuple(sorted(
    _REQUIRED_SQLITE_TABLES
    - {"dashboard_snapshots", "card_image_cache", "process_leases"}
))
_REQUIRED_TOURNAMENT_URLS = frozenset(_RECOVERY_EVENT_COUNTS)
_BALTIMORE_URL = "https://labs.limitlesstcg.com/0072/standings"
_BALTIMORE_MINIMUMS = {
    "players": 3719,
    "decklist_players": 3713,
    "rounds": 14756,
}


def _client():
    """Return a replit.object_storage Client using the project's default bucket."""
    from replit.object_storage import Client  # type: ignore
    bucket_id = os.environ.get("DEFAULT_OBJECT_STORAGE_BUCKET_ID")
    return Client(bucket_id=bucket_id)


# Object-storage uploads must stream. Without a chunk size the storage library
# sends a large file as one request and holds all of it in memory, which pushed
# the worker past its memory gates at every startup (the database is ~180 MB).
# The size must be a multiple of 256 KiB.
_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024


def _upload_file(client, blob_name: str, path: str) -> None:
    """Upload a local file in bounded chunks so memory stays flat."""
    blob_for = getattr(client, "_Client__object", None)
    if blob_for is None:
        log.warning(
            "Object storage client has no blob accessor; uploading %s without "
            "chunking, which holds the whole file in memory", blob_name,
        )
        client.upload_from_filename(blob_name, path)
        return
    blob = blob_for(blob_name)
    blob.chunk_size = _UPLOAD_CHUNK_BYTES
    blob.upload_from_filename(path)


def _is_deployment() -> bool:
    """True only inside a published (production) deployment, never the dev workspace."""
    return bool(os.environ.get("REPLIT_DEPLOYMENT"))


def _env_prefix() -> str:
    """Namespace backups by environment so a dev-workspace restart can never
    upload a stale snapshot that a production restore later picks up as
    "latest" (and vice versa). Dev and production share one Object Storage
    bucket, and both call run_backup()/restore_latest_backup_if_empty() —
    without this split, the two environments silently clobber each other's
    idea of the newest good backup."""
    return "backups/prod/" if _is_deployment() else "backups/dev/"


def _blob_name_for_now() -> str:
    ts = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")
    return f"{_env_prefix()}db-{ts}.sqlite"


def _list_backup_blobs(client, prefix: str | None = None) -> list:
    """Return backup blobs sorted oldest-first by name (name encodes the date).

    Defaults to this process's own environment prefix (backups/prod/ or
    backups/dev/). Pass prefix="backups/" explicitly only for one-off
    cross-environment inspection/migration, never for automatic restore.
    """
    if prefix is None:
        prefix = _env_prefix()
    blobs = client.list(prefix=prefix)
    # Filter to only .sqlite files (ignore the metadata sidecar)
    blobs = [b for b in blobs if b.name.endswith(".sqlite")]
    def sort_key(blob):
        basename = blob.name.rsplit("/", 1)[-1]
        timestamp = basename.removeprefix("db-").removesuffix(".sqlite")
        parsed = None
        for timestamp_format in ("%Y%m%d-%H%M%S-%f", "%Y%m%d-%H%M%S"):
            try:
                parsed = datetime.strptime(timestamp, timestamp_format)
                break
            except ValueError:
                continue
        return (parsed is not None, parsed or datetime.min, blob.name)

    blobs.sort(key=sort_key)
    return blobs


_verify_running = threading.Event()
VERIFY_TIMEOUT_SECONDS = 300
SKIP_LOG_LINE = "backfill skipped, verify running"


class VerifyTimeout(RuntimeError):
    pass


def verify_running() -> bool:
    return _verify_running.is_set()


def skip_if_verifying() -> bool:
    """True (and logs) when a backup verify holds the database; callers skip."""
    if _verify_running.is_set():
        log.info(SKIP_LOG_LINE)
        return True
    return False


def _check_deadline(deadline) -> None:
    if deadline is not None and time.monotonic() > deadline:
        raise VerifyTimeout("verify timed out")


def _table_digest(conn: sqlite3.Connection, table: str, deadline=None) -> str:
    columns = list(conn.execute(f'PRAGMA table_info("{table}")'))
    primary_key = [
        row["name"] for row in sorted(columns, key=lambda row: row["pk"]) if row["pk"]
    ]
    if not primary_key:
        raise RuntimeError(f"Cannot verify row order for SQLite table {table}.")
    selected = ", ".join(f'quote("{row["name"]}")' for row in columns)
    order_by = ", ".join(f'"{name}"' for name in primary_key)
    digest = hashlib.sha256()
    cursor = conn.execute(f'SELECT {selected} FROM "{table}" ORDER BY {order_by}')
    while True:
        batch = cursor.fetchmany(2000)
        if not batch:
            break
        _check_deadline(deadline)
        for row in batch:
            digest.update(json.dumps(tuple(row), ensure_ascii=False, separators=(",", ":")).encode())
            digest.update(b"\n")
    return digest.hexdigest()


def _snapshot_report(
    db_path: str, require_production_coverage: bool = False, deadline=None
) -> dict:
    """Validate one SQLite snapshot and summarize tournament-level coverage."""
    conn = sqlite3.connect(db_path, timeout=30)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA cache_size = -2000")  # about 2 MB of page cache
        conn.execute("BEGIN")
        integrity = conn.execute("PRAGMA integrity_check").fetchone()
        if not integrity or integrity[0] != "ok":
            raise RuntimeError(f"SQLite integrity_check failed for {db_path}.")
        violations = conn.execute("PRAGMA foreign_key_check").fetchmany(10)
        if violations:
            raise RuntimeError(
                f"SQLite foreign_key_check failed for {db_path} "
                f"(first rows: {violations!r})."
            )

        tables = {
            row["name"]
            for row in conn.execute(
                "SELECT name FROM sqlite_master "
                "WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
            )
        }
        missing = _REQUIRED_SQLITE_TABLES - tables
        unexpected = tables - _REQUIRED_SQLITE_TABLES - _OPTIONAL_SQLITE_TABLES - {"_t"}
        if missing:
            raise RuntimeError(
                "SQLite snapshot is missing required tables: "
                + ", ".join(sorted(missing))
            )
        if unexpected:
            raise RuntimeError(
                "SQLite snapshot has unexpected tables: "
                + ", ".join(sorted(unexpected))
            )
        if "_t" in tables and conn.execute('SELECT COUNT(*) FROM "_t"').fetchone()[0]:
            raise RuntimeError("SQLite snapshot scratch table _t is not empty.")

        counts = {
            table: conn.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0]
            for table in _CORE_TABLES
        }
        content_digests = {
            table: _table_digest(conn, table, deadline) for table in _CONTENT_TABLES
        }
        tournaments = {
            row["url"]: row["id"]
            for row in conn.execute("SELECT id, url FROM tournaments")
        }
        by_tournament = {}
        for url, tournament_id in tournaments.items():
            _check_deadline(deadline)
            players = conn.execute(
                "SELECT COUNT(*) FROM players WHERE tournament_id = ?",
                (tournament_id,),
            ).fetchone()[0]
            rounds = conn.execute(
                "SELECT COUNT(*) FROM rounds WHERE tournament_id = ?",
                (tournament_id,),
            ).fetchone()[0]
            decklists = conn.execute(
                "SELECT COUNT(*) FROM decklists d "
                "JOIN players p ON p.id = d.player_id "
                "WHERE p.tournament_id = ?",
                (tournament_id,),
            ).fetchone()[0]
            decklist_players = conn.execute(
                "SELECT COUNT(DISTINCT d.player_id) FROM decklists d "
                "JOIN players p ON p.id = d.player_id "
                "WHERE p.tournament_id = ?",
                (tournament_id,),
            ).fetchone()[0]
            by_tournament[url] = {
                "players": players,
                "rounds": rounds,
                "decklists": decklists,
                "decklist_players": decklist_players,
            }

        if require_production_coverage:
            missing_urls = _REQUIRED_TOURNAMENT_URLS - tournaments.keys()
            if missing_urls:
                raise RuntimeError(
                    "SQLite snapshot is missing protected tournament URLs: "
                    + ", ".join(sorted(missing_urls))
                )
            baltimore = by_tournament[_BALTIMORE_URL]
            for field, minimum in _BALTIMORE_MINIMUMS.items():
                if baltimore[field] < minimum:
                    raise RuntimeError(
                        "SQLite snapshot is below the protected Baltimore "
                        f"{field} baseline ({baltimore[field]} < {minimum})."
                    )
            for url, minimums in _RECOVERY_EVENT_COUNTS.items():
                for field, minimum in minimums.items():
                    if by_tournament[url][field] < minimum:
                        raise RuntimeError(
                            f"SQLite snapshot is below the protected {url} "
                            f"{field} baseline ({by_tournament[url][field]} < {minimum})."
                        )
        return {
            "counts": counts,
            "by_tournament": by_tournament,
            "content_digests": content_digests,
            "table_names": sorted(tables),
        }
    finally:
        conn.close()


def recover_missing_protected_tournaments() -> Optional[dict]:
    """Append absent baseline tournaments from the checked production snapshot.

    This is intentionally production-only and never replaces the live database.
    """
    from . import db
    from .postgres_backend import backend_name

    if backend_name() != "sqlite" or not _is_deployment():
        return None
    if skip_if_verifying():
        return None

    target_urls = tuple(_RECOVERY_EVENT_COUNTS)

    def _missing_urls() -> set[str]:
        present = {row["url"] for row in db.list_tournaments()}
        return set(target_urls) - present

    missing = _missing_urls()
    if not missing:
        return None

    owner = f"tournament-recovery-{os.getpid()}-{time.time_ns()}"
    deadline = time.monotonic() + 180
    while not db.acquire_process_lease("startup-tournament-recovery", owner, 300):
        missing = _missing_urls()
        if not missing:
            return {"merged": False, "reason": "another worker completed recovery"}
        if time.monotonic() >= deadline:
            raise RuntimeError("Timed out waiting for the startup recovery lease.")
        time.sleep(0.5)

    try:
        missing = _missing_urls()
        if not missing:
            return {"merged": False, "reason": "another worker completed recovery"}

        with tempfile.NamedTemporaryFile(suffix=".sqlite", delete=False) as tmp:
            tmp_path = tmp.name
        try:
            client = _client()
            client.download_to_filename(_RECOVERY_BLOB_NAME, tmp_path)
            if os.path.getsize(tmp_path) != _RECOVERY_SIZE_BYTES:
                raise RuntimeError("Protected recovery snapshot has an unexpected size.")
            digest = hashlib.sha256()
            with open(tmp_path, "rb") as source:
                for chunk in iter(lambda: source.read(1024 * 1024), b""):
                    digest.update(chunk)
            if digest.hexdigest() != _RECOVERY_SHA256:
                raise RuntimeError("Protected recovery snapshot failed its SHA-256 check.")

            report = _snapshot_report(tmp_path, require_production_coverage=True)
            if report["counts"] != _RECOVERY_CORE_COUNTS:
                raise RuntimeError(
                    f"Protected recovery snapshot counts changed: {report['counts']}"
                )
            for url, expected in _RECOVERY_EVENT_COUNTS.items():
                if report["by_tournament"].get(url) != expected:
                    raise RuntimeError(
                        f"Protected recovery snapshot coverage changed for {url}."
                    )

            result = db.merge_missing_tournaments_from_snapshot(
                tmp_path, target_urls, allow_present=True,
            )
            if result.get("merged"):
                for url, actual in result["tournaments"].items():
                    expected = _RECOVERY_EVENT_COUNTS[url]
                    actual_core = {
                        key: actual.get(key)
                        for key in ("players", "rounds", "decklists", "decklist_players")
                    }
                    if actual_core != expected:
                        raise RuntimeError(
                            f"Live recovery counts differ from the snapshot for {url}."
                        )
            return {
                **result,
                "blob_name": _RECOVERY_BLOB_NAME,
                "sha256": _RECOVERY_SHA256,
            }
        finally:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
    finally:
        db.release_process_lease("startup-tournament-recovery", owner)


def run_backup() -> dict:
    """Create and upload a binary SQLite backup without deleting old snapshots.

    Returns a dict with: blob_name, size_bytes, uploaded_at (ISO UTC), pruned_count.
    Raises on any failure.
    """
    from .postgres_backend import backend_name
    if backend_name() != "sqlite":
        raise RuntimeError("SQLite backups are disabled for managed PostgreSQL.")
    from . import config

    client = _client()
    blob_name = _blob_name_for_now()

    # 1. Create a binary SQLite backup in a temp file using sqlite3's online
    #    backup API (safe even while the live DB is being written to).
    with tempfile.NamedTemporaryFile(suffix=".sqlite", delete=False) as tmp:
        tmp_path = tmp.name

    try:
        src = sqlite3.connect(config.DATABASE_PATH, timeout=30)
        dst = sqlite3.connect(tmp_path)
        try:
            src.backup(dst)
        finally:
            dst.close()
            src.close()

        size_bytes = os.path.getsize(tmp_path)
        uploaded_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
        _snapshot_report(tmp_path, require_production_coverage=_is_deployment())

        # 2. Upload to object storage
        _upload_file(client, blob_name, tmp_path)
        log.info("Backup uploaded: %s (%d bytes)", blob_name, size_bytes)
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass

    result = {
        "blob_name":    blob_name,
        "size_bytes":   size_bytes,
        "uploaded_at":  uploaded_at,
        "pruned_count": 0,
        "verified":     False,   # updated by verify_latest_backup
        "validation_scope": "single_instance",
    }

    # Write sidecar metadata (unverified; verify_latest_backup updates it)
    _write_meta(client, result)
    return result


def verify_latest_backup(blob_name: str | None = None) -> dict:
    """Run the verify with the backfill gate held and a 300 s timeout."""
    _verify_running.set()
    try:
        return _verify_latest_backup(
            blob_name, time.monotonic() + VERIFY_TIMEOUT_SECONDS
        )
    finally:
        _verify_running.clear()


def _verify_latest_backup(blob_name: str | None, deadline: float) -> dict:
    """Validate one exact backup against this process's SQLite instance.

    Returns:
        verified (bool), live_counts (dict), backup_counts (dict), blob_name (str)

    Pass the name returned by run_backup() to avoid verifying a sibling
    Autoscale instance's newer backup.
    Raises on any failure.
    """
    from .postgres_backend import backend_name
    if backend_name() != "sqlite":
        raise RuntimeError("SQLite backup verification is disabled for managed PostgreSQL.")
    from . import config

    client = _client()
    blobs = _list_backup_blobs(client)
    if not blobs:
        raise RuntimeError("No backups found in object storage.")

    if blob_name is not None:
        latest_blob = next((blob for blob in blobs if blob.name == blob_name), None)
        if latest_blob is None:
            raise RuntimeError(f"Requested backup is not in this environment: {blob_name}")
    else:
        latest_blob = blobs[-1]

    with tempfile.NamedTemporaryFile(suffix=".sqlite", delete=False) as tmp:
        tmp_path = tmp.name

    try:
        # Download
        client.download_to_filename(latest_blob.name, tmp_path)

        require_production_coverage = _is_deployment()
        backup_report = _snapshot_report(
            tmp_path, require_production_coverage=require_production_coverage,
            deadline=deadline,
        )
        live_report = _snapshot_report(
            config.DATABASE_PATH,
            require_production_coverage=require_production_coverage,
            deadline=deadline,
        )
        live_counts = live_report["counts"]
        backup_counts = backup_report["counts"]
        content_match = (
            backup_report["content_digests"] == live_report["content_digests"]
        )
        verified = (
            backup_counts == live_counts
            and backup_report["by_tournament"] == live_report["by_tournament"]
            and content_match
        )

        log.info(
            "Backup verify — blob=%s live=%s backup=%s content_match=%s verified=%s "
            "scope=single_instance",
            latest_blob.name, live_counts, backup_counts, content_match, verified,
        )
    except VerifyTimeout:
        log.error("verify timed out")
        try:
            meta = _read_meta(client) or {}
            if meta.get("blob_name") == latest_blob.name:
                meta["verified"] = False
                meta["reason"] = "timeout"
                meta["verified_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
                _write_meta(client, meta)
        except Exception as exc:  # noqa: BLE001
            log.warning("Could not record verify timeout: %s", exc)
        return {"verified": False, "reason": "timeout", "blob_name": latest_blob.name,
                "validation_scope": "single_instance"}
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass

    verify_result = {
        "verified":      verified,
        "blob_name":     latest_blob.name,
        "live_counts":   live_counts,
        "backup_counts": backup_counts,
        "live_by_tournament": live_report["by_tournament"],
        "backup_by_tournament": backup_report["by_tournament"],
        "content_match": content_match,
        "validation_scope": "single_instance",
    }

    # Update the sidecar with verified flag
    try:
        meta = _read_meta(client) or {}
        if meta.get("blob_name") == latest_blob.name:
            meta["verified"] = verified
            meta["verified_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
            meta["validation_scope"] = "single_instance"
            _write_meta(client, meta)
    except Exception as exc:
        log.warning("Could not update backup metadata after verify: %s", exc)

    return verify_result


def restore_latest_backup_if_empty() -> Optional[dict]:
    """Restore the latest verified backup into the live DB path, but only
    when the live database is missing or has no tournaments.

    This guards Autoscale restarts: local disk is not guaranteed to persist
    across instance recycles, so a fresh instance can boot with an empty (or
    absent) SQLite file even though object storage still holds every backup.
    Never overwrites a live database that already has data — this is a
    cold-start recovery path only, not a rollback tool.

    Returns a dict describing the action taken, or None if nothing was done
    (live DB already has data, or Preview has no backups). Production refuses
    startup if its saved database cannot be validated.
    """
    from .postgres_backend import backend_name
    if backend_name() != "sqlite":
        return None
    from . import config

    try:
        live_has_data = False
        if os.path.exists(config.DATABASE_PATH):
            conn = sqlite3.connect(config.DATABASE_PATH, timeout=10)
            try:
                cur = conn.cursor()
                cur.execute(
                    "SELECT name FROM sqlite_master "
                    "WHERE type='table' AND name='tournaments'"
                )
                if cur.fetchone() is not None:
                    cur.execute("SELECT COUNT(*) FROM tournaments")
                    live_has_data = cur.fetchone()[0] > 0
            finally:
                conn.close()

        if live_has_data:
            return None

        client = _client()
        blobs = _list_backup_blobs(client)
        if not blobs:
            if _is_deployment():
                raise RuntimeError("Production has no saved database to restore.")
            log.warning(
                "restore_latest_backup_if_empty: live DB is empty and no "
                "backups exist in object storage — booting with a fresh DB."
            )
            return None

        latest_blob = blobs[-1]
        os.makedirs(os.path.dirname(config.DATABASE_PATH) or ".", exist_ok=True)
        tmp_path = config.DATABASE_PATH + ".restoring"
        client.download_to_filename(latest_blob.name, tmp_path)
        # A newer timestamp alone does not prove complete, healthy data.
        _snapshot_report(tmp_path, require_production_coverage=_is_deployment())
        os.replace(tmp_path, config.DATABASE_PATH)

        conn = sqlite3.connect(config.DATABASE_PATH, timeout=10)
        try:
            cur = conn.cursor()
            cur.execute("SELECT COUNT(*) FROM tournaments")
            restored_tournaments = cur.fetchone()[0]
            cur.execute("SELECT COUNT(*) FROM players")
            restored_players = cur.fetchone()[0]
        finally:
            conn.close()

        result = {
            "restored": True,
            "blob_name": latest_blob.name,
            "tournaments": restored_tournaments,
            "players": restored_players,
        }
        log.warning(
            "restore_latest_backup_if_empty: live DB was empty — restored "
            "%s (%d tournaments, %d players)",
            latest_blob.name, restored_tournaments, restored_players,
        )
        return result
    except Exception as exc:  # noqa: BLE001
        if _is_deployment():
            log.exception("Production saved-database restore failed; refusing startup.")
            raise
        log.exception(
            "restore_latest_backup_if_empty failed (non-fatal, booting with "
            "whatever local DB state exists): %s", exc,
        )
        return None


def get_backup_status() -> Optional[dict]:
    """Return metadata about the latest backup from the sidecar JSON.

    Never raises — returns None on any error so the admin page degrades gracefully.
    """
    from .postgres_backend import backend_name
    if backend_name() == "postgres":
        return {"backend": "managed_postgres"}
    try:
        client = _client()
        meta = _read_meta(client)
        if meta is None:
            blobs = _list_backup_blobs(client)
            return {
                "blob_name":  None,
                "size_bytes": None,
                "backed_up_at": None,
                "verified":   False,
                "count":      len(blobs),
            }
        blobs = _list_backup_blobs(client)
        return {
            "blob_name":    meta.get("blob_name"),
            "size_bytes":   meta.get("size_bytes"),
            "backed_up_at": meta.get("uploaded_at"),
            "verified":     meta.get("verified", False),
            "verified_at":  meta.get("verified_at"),
            "validation_scope": meta.get("validation_scope", "unknown"),
            "count":        len(blobs),
        }
    except Exception as exc:
        log.warning("get_backup_status failed (non-fatal): %s", exc)
        return None


def copy_backup_to_prod_latest(source_blob_name: str) -> dict:
    """Copy an existing backup blob (any prefix) into this environment's
    backups/prod/ prefix under a fresh timestamped name, without touching the
    live database at all.

    This exists because a live hot-swap restore (restore_specific_backup)
    only ever fixes whichever single Autoscale instance happens to handle
    that one HTTP request — Autoscale instances do not share local disk, and
    a concurrently-running or freshly-spun-up sibling instance is completely
    unaffected. The only state Autoscale instances agree on is what's in
    Object Storage: a fresh cold boot with an empty local DB calls
    restore_latest_backup_if_empty(), which downloads whatever backups/prod/
    blob currently sorts last. Placing the known-good blob there directly
    (independent of which instance answers this request) is what makes a
    fix actually durable across every instance once they're all recycled by
    a fresh deploy.

    Raises on any failure so the caller can surface it.
    """
    from .postgres_backend import backend_name
    if backend_name() != "sqlite":
        raise RuntimeError("SQLite backups are disabled for managed PostgreSQL.")

    client = _client()
    tmp_path = tempfile.NamedTemporaryFile(suffix=".sqlite", delete=False).name
    try:
        client.download_to_filename(source_blob_name, tmp_path)

        # Validate before publishing as the new prod-latest.
        report = _snapshot_report(tmp_path, require_production_coverage=True)
        tournaments = report["counts"]["tournaments"]
        players = report["counts"]["players"]
        decklists = report["counts"]["decklists"]

        dest_blob_name = _blob_name_for_now()
        _upload_file(client, dest_blob_name, tmp_path)
        size_bytes = os.path.getsize(tmp_path)
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass

    return {
        "source_blob_name": source_blob_name,
        "dest_blob_name": dest_blob_name,
        "size_bytes": size_bytes,
        "tournaments": tournaments,
        "players": players,
        "decklists": decklists,
        "validation_scope": "single_instance_snapshot_structure_and_coverage",
    }


def restore_specific_backup(blob_name: str) -> dict:
    """Force-install a named backup blob into the live DB path, overwriting
    whatever is currently there. Unlike restore_latest_backup_if_empty, this
    does NOT check whether the live DB already has data — it is the explicit,
    admin-invoked recovery path for "the auto-restore picked up the wrong
    snapshot" or "a bad deploy needs to be rolled back to a known-good backup".

    blob_name may be under any prefix (including a legacy un-namespaced
    "backups/db-....sqlite" path from before environment-scoped backups) —
    the caller supplies the exact key from an admin listing.

    Raises on any failure (download error, corrupt file, missing blob) so the
    caller (an admin HTTP endpoint) can surface it instead of silently
    no-op'ing.
    """
    from .postgres_backend import backend_name
    if backend_name() != "sqlite":
        raise RuntimeError("SQLite restore is disabled for managed PostgreSQL.")
    from . import config

    client = _client()
    os.makedirs(os.path.dirname(config.DATABASE_PATH) or ".", exist_ok=True)
    tmp_path = config.DATABASE_PATH + ".restoring"
    client.download_to_filename(blob_name, tmp_path)

    # Validate before swapping over the live file.
    conn = sqlite3.connect(tmp_path, timeout=10)
    try:
        cur = conn.cursor()
        cur.execute("SELECT COUNT(*) FROM tournaments")
        tournaments = cur.fetchone()[0]
        cur.execute("SELECT COUNT(*) FROM players")
        players = cur.fetchone()[0]
        cur.execute("SELECT COUNT(*) FROM decklists")
        decklists = cur.fetchone()[0]
    finally:
        conn.close()

    from . import db as _db

    # Block out any concurrent writer (scrape / decklist backfill) for the
    # swap window. Without this, a writer thread that is already mid-flight
    # against the OLD file can keep appending real WAL frames to the *-wal
    # sidecar file after the swap below (os.replace only retargets the main
    # .sqlite path — sibling *-wal/*-shm files are untouched and still
    # referenced by that same path). A later reader then tries to replay
    # those stale frames against the newly-restored, structurally different
    # main file, which is a real way to earn "database disk image is
    # malformed" — not just a hypothetical.
    lease_owner = f"restore-{os.getpid()}-{int(time.time())}"
    held_lease = _db.acquire_process_lease("scrape-runner", lease_owner, 60)
    try:
        os.replace(tmp_path, config.DATABASE_PATH)

        # The restored file is a complete, already-checkpointed snapshot (we
        # just validated it above) — it has no legitimate WAL of its own.
        # Any *-wal/*-shm sitting next to the live path belongs to whatever
        # was there before the swap. Remove them so every connection (old or
        # new) that touches this path next starts a fresh WAL against the
        # restored file instead of replaying orphaned frames into it.
        for suffix in ("-wal", "-shm"):
            try:
                os.remove(config.DATABASE_PATH + suffix)
            except FileNotFoundError:
                pass

        # Every thread in this process may already hold an open connection
        # to the old file. os.replace() swaps the directory entry, not any
        # already-open file handle, so those threads would otherwise keep
        # reading/writing the replaced file forever. Bump the epoch so each
        # thread reopens fresh on its next db call.
        _db.bump_db_epoch()
    finally:
        if held_lease:
            _db.release_process_lease("scrape-runner", lease_owner)

    result = {
        "restored": True,
        "blob_name": blob_name,
        "tournaments": tournaments,
        "players": players,
        "decklists": decklists,
    }
    log.warning("restore_specific_backup: force-restored %s -> %s", blob_name, result)
    return result


def list_all_backups_any_env() -> list[str]:
    """List every backup blob across both environment prefixes and the
    legacy un-namespaced location, for admin inspection only. Never used by
    an automatic restore path."""
    client = _client()
    blobs = client.list(prefix="backups/")
    return sorted(b.name for b in blobs if b.name.endswith(".sqlite"))


# ── sidecar helpers ───────────────────────────────────────────────────────────

def _write_meta(client, data: dict) -> None:
    payload = json.dumps(data, indent=None).encode()
    client.upload_from_bytes(_env_prefix() + "latest.json", payload)


def _read_meta(client) -> Optional[dict]:
    try:
        raw = client.download_as_bytes(_env_prefix() + "latest.json")
        return json.loads(raw)
    except Exception:
        return None
