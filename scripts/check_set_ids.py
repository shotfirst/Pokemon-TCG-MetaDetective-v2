#!/usr/bin/env python3
"""Validate every Pokémon TCG API set.id in SET_CODE_MAP against the live API.

Usage:
    python scripts/check_set_ids.py [--api-key YOUR_KEY]

Exits 0 if every mapped set.id resolves to a real set.
Exits 1 if any set.id returns 404 or another error.

Run this manually or as a scheduled CI check whenever SET_CODE_MAP changes or
the TCG API changes its ID scheme (e.g. special-tournament sets like BLK/WHT).
"""
from __future__ import annotations

import argparse
import sys
import time
from pathlib import Path

import requests

# Allow importing from the repo root's `app` package without installing it.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.set_codes import SET_CODE_MAP  # noqa: E402

TCG_API_BASE = "https://api.pokemontcg.io/v2/sets"
REQUEST_TIMEOUT = 10  # seconds
RATE_LIMIT_DELAY = 0.25  # seconds between requests (4 req/s is well within free-tier limits)


def check_set_ids(api_key: str | None = None) -> bool:
    """Query the TCG API for every set.id in SET_CODE_MAP.

    Returns True if all IDs are valid, False if any are missing or errored.
    Prints a formatted pass/fail table to stdout.
    """
    headers: dict[str, str] = {}
    if api_key:
        headers["X-Api-Key"] = api_key

    col_lim = max(len(k) for k in SET_CODE_MAP) + 2
    col_tcg = max(len(v) for v in SET_CODE_MAP.values()) + 2

    header = f"{'LIMITLESS':<{col_lim}} {'TCG API set.id':<{col_tcg}} {'STATUS'}"
    print(header)
    print("-" * len(header))

    failures: list[tuple[str, str, str]] = []

    for lim_code, tcg_id in sorted(SET_CODE_MAP.items()):
        url = f"{TCG_API_BASE}/{tcg_id}"
        try:
            resp = requests.get(url, headers=headers, timeout=REQUEST_TIMEOUT)
        except requests.RequestException as exc:
            status_str = f"ERROR ({exc})"
            failures.append((lim_code, tcg_id, status_str))
            print(f"{lim_code:<{col_lim}} {tcg_id:<{col_tcg}} FAIL  — {status_str}")
            time.sleep(RATE_LIMIT_DELAY)
            continue

        if resp.status_code == 200:
            try:
                name = resp.json().get("data", {}).get("name", "?")
            except Exception:
                name = "?"
            print(f"{lim_code:<{col_lim}} {tcg_id:<{col_tcg}} OK    — {name}")
        elif resp.status_code == 404:
            status_str = "404 Not Found"
            failures.append((lim_code, tcg_id, status_str))
            print(f"{lim_code:<{col_lim}} {tcg_id:<{col_tcg}} FAIL  — {status_str}")
        else:
            status_str = f"HTTP {resp.status_code}"
            failures.append((lim_code, tcg_id, status_str))
            print(f"{lim_code:<{col_lim}} {tcg_id:<{col_tcg}} FAIL  — {status_str}")

        time.sleep(RATE_LIMIT_DELAY)

    print()
    total = len(SET_CODE_MAP)
    passed = total - len(failures)

    if failures:
        print(f"RESULT: {passed}/{total} passed — {len(failures)} FAILURE(S):")
        for lim_code, tcg_id, reason in failures:
            print(f"  {lim_code} -> {tcg_id}: {reason}")
        print()
        print("Fix: update app/set_codes.py SET_CODE_MAP with the correct set.id values.")
        print("Lookup: https://api.pokemontcg.io/v2/sets?q=name:<set-name>&select=id,name,ptcgoCode")
        return False

    print(f"RESULT: {passed}/{total} passed — all set IDs are valid.")
    return True


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument(
        "--api-key",
        metavar="KEY",
        default=None,
        help="Optional Pokémon TCG API key (raises rate limit from 1000 to 20 000 req/day).",
    )
    args = parser.parse_args()

    ok = check_set_ids(api_key=args.api_key)
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
