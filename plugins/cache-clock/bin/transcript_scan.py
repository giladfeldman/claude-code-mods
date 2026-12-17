"""cache-clock helper: read the tail of a Claude Code transcript (read-only).

Usage: python -I transcript_scan.py <transcript.jsonl> [max_bytes]

Prints one JSON object:
  {"ttl": "1h" | "5m" | null,          # newest main-chat assistant line that wrote the cache
   "lastAssistantTs": "<ISO>" | null,   # newest main-chat assistant line
   "lastBoundaryTs": "<ISO>" | null,    # newest compact_boundary line
   "bytesRead": N}
Only the last max_bytes of the file are read (default 3 MB). Exit code 0 even when
the file is missing (all values null, plus "error").
"""

import json
import os
import sys

DEFAULT_MAX = 3 * 1024 * 1024


def tail_lines(path, max_bytes):
    size = os.path.getsize(path)
    start = max(0, size - max_bytes)
    with open(path, "rb") as fh:
        fh.seek(start)
        data = fh.read()
    if start > 0:
        cut = data.find(b"\n")
        data = data[cut + 1:] if cut >= 0 else b""
    return data, data.decode("utf-8", errors="replace").splitlines()


def ttl_of(usage):
    if not isinstance(usage, dict):
        return None
    cc = usage.get("cache_creation")
    if not isinstance(cc, dict):
        return None
    one_h = cc.get("ephemeral_1h_input_tokens") or 0
    five_m = cc.get("ephemeral_5m_input_tokens") or 0
    if one_h > 0:
        return "1h"
    if five_m > 0:
        return "5m"
    return None


def scan(path, max_bytes):
    out = {"ttl": None, "lastAssistantTs": None, "lastBoundaryTs": None, "bytesRead": 0}
    data, lines = tail_lines(path, max_bytes)
    out["bytesRead"] = len(data)
    for line in reversed(lines):
        if out["ttl"] and out["lastAssistantTs"] and out["lastBoundaryTs"]:
            break
        line = line.strip()
        if not line:
            continue
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if not isinstance(row, dict):
            continue
        kind = row.get("type")
        if kind == "system" and row.get("subtype") == "compact_boundary":
            if out["lastBoundaryTs"] is None:
                out["lastBoundaryTs"] = row.get("timestamp")
            continue
        if kind != "assistant" or row.get("isSidechain") is True:
            continue
        if out["lastAssistantTs"] is None:
            out["lastAssistantTs"] = row.get("timestamp")
        if out["ttl"] is None:
            msg = row.get("message")
            ttl = ttl_of(msg.get("usage") if isinstance(msg, dict) else None)
            if ttl:
                out["ttl"] = ttl
    return out


def main(argv):
    if len(argv) < 2:
        print(json.dumps({"error": "usage: transcript_scan.py <path> [max_bytes]"}))
        return 2
    path = argv[1]
    max_bytes = DEFAULT_MAX
    if len(argv) > 2:
        try:
            max_bytes = max(1024, int(argv[2]))
        except ValueError:
            pass
    try:
        result = scan(path, max_bytes)
    except OSError as err:
        result = {"ttl": None, "lastAssistantTs": None, "lastBoundaryTs": None,
                  "bytesRead": 0, "error": f"{type(err).__name__}: {err}"[:200]}
    sys.stdout.write(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
