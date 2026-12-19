#!/usr/bin/env python3
"""Fetch a data snapshot for Long Tail Daily from the CoinGecko Pro API.

Calls the custom.coingecko helper (which authenticates through the secure
vault — this script never sees, prints or stores any API key) and writes
data.json into the repo root. The static site renders the snapshot first
and only uses live fetching as a background refresh, so visitors without
a key still see fresh data even when the no-key public API is flaky.

Usage (from anywhere):
  python3 scripts/fetch-snapshot.py

Exit code: 0 on success; non-zero if a core endpoint (prices or trending
pools) failed after retries. Prints exactly one summary line to stdout.
"""

import json
import os
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone

HELPER = os.path.expanduser(
    "~/workspace/custom-connectors/custom.coingecko/bin/coingecko.py"
)
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_PATH = os.path.join(REPO_ROOT, "data.json")

MAX_ATTEMPTS = 3  # initial attempt + 2 retries
RETRY_DELAYS = (2, 4)  # seconds before retry 1 and retry 2
CALL_TIMEOUT = 60  # seconds per helper invocation

# (snapshot key, failed-name, helper argv, extract)
ENDPOINTS = [
    (
        "prices",
        "SOL / BTC prices",
        ["simple-price", "--ids", "solana,bitcoin"],
        lambda r: r if isinstance(r, dict) else {},
    ),
    (
        "trending",
        "trending pools",
        ["trending-pools", "--network", "solana"],
        lambda r: r.get("data", []) if isinstance(r, dict) else [],
    ),
    (
        "newPools",
        "new pools",
        ["new-pools", "--network", "solana"],
        lambda r: r.get("data", []) if isinstance(r, dict) else [],
    ),
    (
        "markets",
        "large-cap markets",
        ["coins-markets", "--per-page", "50"],
        lambda r: r if isinstance(r, list) else [],
    ),
    (
        "topGainersLosers",
        "top gainers/losers",
        ["top-gainers-losers"],
        lambda r: r if isinstance(r, dict) else None,
    ),
]

FALLBACKS = {
    "prices": {},
    "trending": [],
    "newPools": [],
    "markets": [],
    "topGainersLosers": None,
}

# Core endpoints: the snapshot is useless without these.
CORE_KEYS = ("prices", "trending")


def fetch_one(argv):
    """Run one helper command; return parsed JSON or None on any failure."""
    for attempt in range(MAX_ATTEMPTS):
        try:
            proc = subprocess.run(
                [sys.executable, HELPER] + argv,
                capture_output=True,
                text=True,
                timeout=CALL_TIMEOUT,
            )
        except (subprocess.TimeoutExpired, OSError):
            proc = None
        if proc is not None and proc.returncode == 0:
            try:
                return json.loads(proc.stdout)
            except (json.JSONDecodeError, ValueError):
                pass
        if attempt < MAX_ATTEMPTS - 1:
            time.sleep(RETRY_DELAYS[attempt])
    return None


def main():
    fetched_at = datetime.now(timezone.utc).isoformat()
    snapshot = {"fetchedAt": fetched_at, "failed": []}
    failed_keys = []
    for key, failed_name, argv, extract in ENDPOINTS:
        result = fetch_one(argv)
        if result is None:
            snapshot[key] = FALLBACKS[key]
            snapshot["failed"].append(failed_name)
            failed_keys.append(key)
        else:
            snapshot[key] = extract(result)

    # Atomic write: temp file in the same directory, then replace.
    fd, tmp_path = tempfile.mkstemp(
        dir=REPO_ROOT, prefix="data.json.", suffix=".tmp"
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(snapshot, f, ensure_ascii=False, separators=(",", ":"))
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, DATA_PATH)
    except BaseException:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise

    sol = snapshot["prices"].get("solana", {}) if isinstance(snapshot["prices"], dict) else {}
    sol_price = sol.get("usd")
    sol_str = ("$" + str(sol_price)) if sol_price is not None else "—"
    tgl = snapshot["topGainersLosers"]
    tgl_count = (
        len(tgl.get("top_gainers", [])) + len(tgl.get("top_losers", []))
        if isinstance(tgl, dict)
        else 0
    )
    print(
        "snapshot fetchedAt={} SOL={} trending={} newPools={} markets={} "
        "topGainersLosers={} failed={}".format(
            fetched_at,
            sol_str,
            len(snapshot["trending"]),
            len(snapshot["newPools"]),
            len(snapshot["markets"]),
            tgl_count,
            ",".join(snapshot["failed"]) if snapshot["failed"] else "none",
        )
    )
    if any(k in failed_keys for k in CORE_KEYS):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
