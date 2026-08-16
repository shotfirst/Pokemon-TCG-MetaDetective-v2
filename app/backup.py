"""SQLite backup to Replit Object Storage.

Backup naming: backups/db-YYYYMMDD-HHMMSS.sqlite
Retention: keep the 14 most recent dumps, delete older ones.
Verification: restore latest to /tmp, compare table row counts against live DB.
Status metadata: a tiny backups/latest.json sidecar is written after each
  backup+verify so get_backup_status() can answer instantly without downloading
  a full backup file.
"""
from __future__ import annotations

import json
import logging
import os
import sqlite3
import tempfile
from datetime import datetime, timezone
from typing import Optional

log = logging.getLogger("metascope.backup")

_PREFIX = "backups/"
_KEEP = 14
_META_KEY = "backups/latest.json"


def _client():
    """Return a replit.object_storage Client using the project's default bucket."""
    from replit.object_storage import Client  # type: ignore
    bucket_id = os.environ.get("DEFAULT_OBJECT_STORAGE_BUCKET_ID")
    return Client(bucket_id=bucket_id)


def _blob_name_for_now() -> str:
    ts = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    return f"{_PREFIX}db-{ts}.sqlite"


def _list_backup_blobs(client) -> list:
    """Return backup blobs sorted oldest-first by name (name encodes the date)."""
    blobs = client.list(prefix=_PREFIX)
    # Filter to only .sqlite files (ignore the metadata sidecar)
    blobs = [b for b in blobs if b.name.endswith(".sqlite")]
    blobs.sort(key=lambda b: b.name)
    return blobs


def run_backup() -> dict:
    """Create a binary SQLite backup, upload to object storage, prune old backups.

    Returns a dict with: blob_name, size_bytes, uploaded_at (ISO UTC), pruned_count.
    Raises on any failure.
    """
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

        # 2. Upload to object storage
        client.upload_from_filename(blob_name, tmp_path)
        log.info("Backup uploaded: %s (%d bytes)", blob_name, size_bytes)
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass

    # 3. Prune: delete everything beyond the 14 most recent backups
    blobs = _list_backup_blobs(client)
    pruned = 0
    if len(blobs) > _KEEP:
        to_delete = blobs[: len(blobs) - _KEEP]
        for b in to_delete:
            client.delete(b.name, ignore_not_found=True)
            log.info("Pruned old backup: %s", b.name)
            pruned += 1

    result = {
        "blob_name":    blob_name,
        "size_bytes":   size_bytes,
        "uploaded_at":  uploaded_at,
        "pruned_count": pruned,
        "verified":     False,   # updated by verify_latest_backup
    }

    # Write sidecar metadata (unverified; verify_latest_backup updates it)
    _write_meta(client, result)
    return result


def verify_latest_backup() -> dict:
    """Download the latest backup to /tmp, open it, compare row counts to live DB.

    Returns:
        verified (bool), live_counts (dict), backup_counts (dict), blob_name (str)
    Raises on any failure.
    """
    from . import config

    client = _client()
    blobs = _list_backup_blobs(client)
    if not blobs:
        raise RuntimeError("No backups found in object storage.")

    latest_blob = blobs[-1]

    with tempfile.NamedTemporaryFile(suffix=".sqlite", delete=False) as tmp:
        tmp_path = tmp.name

    try:
        # Download
        client.download_to_filename(latest_blob.name, tmp_path)

        # Compare table counts
        tables = ["tournaments", "players", "rounds", "decklists"]

        def _counts(db_path: str) -> dict:
            conn = sqlite3.connect(db_path, timeout=10)
            try:
                cur = conn.cursor()
                out = {}
                for t in tables:
                    cur.execute(f"SELECT COUNT(*) FROM {t}")  # nosec: names are hardcoded
                    out[t] = cur.fetchone()[0]
                return out
            finally:
                conn.close()

        live_counts   = _counts(config.DATABASE_PATH)
        backup_counts = _counts(tmp_path)

        # Verified = backup counts ≤ live counts for all tables AND non-empty
        verified = (
            all(backup_counts[t] <= live_counts[t] for t in tables)
            and backup_counts["tournaments"] > 0
            and backup_counts["players"] > 0
        )

        log.info(
            "Backup verify — blob=%s live=%s backup=%s verified=%s",
            latest_blob.name, live_counts, backup_counts, verified,
        )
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
    }

    # Update the sidecar with verified flag
    try:
        meta = _read_meta(client) or {}
        if meta.get("blob_name") == latest_blob.name:
            meta["verified"] = verified
            meta["verified_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
            _write_meta(client, meta)
    except Exception as exc:
        log.warning("Could not update backup metadata after verify: %s", exc)

    return verify_result


def get_backup_status() -> Optional[dict]:
    """Return metadata about the latest backup from the sidecar JSON.

    Never raises — returns None on any error so the admin page degrades gracefully.
    """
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
            "count":        len(blobs),
        }
    except Exception as exc:
        log.warning("get_backup_status failed (non-fatal): %s", exc)
        return None


# ── sidecar helpers ───────────────────────────────────────────────────────────

def _write_meta(client, data: dict) -> None:
    payload = json.dumps(data, indent=None).encode()
    client.upload_from_bytes(_META_KEY, payload)


def _read_meta(client) -> Optional[dict]:
    try:
        raw = client.download_as_bytes(_META_KEY)
        return json.loads(raw)
    except Exception:
        return None
