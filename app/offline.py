"""The service worker: saved pages for a hall with a weak network.

static/js/sw.js holds the rules; it must be served from the root to reach every
page. MD_OFFLINE=0 is the switch: /sw.js then answers with a worker that deletes
what was saved and takes itself out, and no page brings a new one in."""
from __future__ import annotations

import os
from pathlib import Path

_GONE = """/* Switched off (MD_OFFLINE=0): clear up and go. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil((async () => {
  await Promise.all((await caches.keys()).filter(n => n.startsWith('md-')).map(n => caches.delete(n)));
  await self.registration.unregister();
})()));
"""


def on() -> bool:
    return os.environ.get("MD_OFFLINE", "1").strip().lower() not in ("0", "false", "off", "no")


def worker(static_folder: str, stamp: str) -> str:
    if not on():
        return _GONE
    return (Path(static_folder) / "js" / "sw.js").read_text(encoding="utf-8").replace("@STAMP@", stamp)
