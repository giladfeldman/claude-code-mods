"""cache-clock helper: append JSON lines to a log file in append mode.

Usage: python -I jsonl_append.py <file.jsonl>   (the lines come on stdin)

Each non-empty stdin line must be one JSON object; it is re-serialised compactly
and written with a single append so chats writing at once never overwrite each
other. Creates the parent folder if needed. Prints {"ok": true, "lines": N} or
{"ok": false, "error": "..."}.
"""

import json
import os
import sys


def main(argv):
    if len(argv) < 2:
        print(json.dumps({"ok": False, "error": "usage: jsonl_append.py <path>"}))
        return 2
    path = argv[1]
    raw = sys.stdin.buffer.read().decode("utf-8", errors="replace")
    out = []
    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except ValueError as err:
            print(json.dumps({"ok": False, "error": f"not JSON: {err}"[:200]}))
            return 1
        if not isinstance(obj, dict):
            print(json.dumps({"ok": False, "error": "not a JSON object"}))
            return 1
        out.append(json.dumps(obj, ensure_ascii=False, separators=(",", ":")))
    if not out:
        print(json.dumps({"ok": True, "lines": 0}))
        return 0
    try:
        folder = os.path.dirname(path)
        if folder:
            os.makedirs(folder, exist_ok=True)
        payload = ("\n".join(out) + "\n").encode("utf-8")
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, "O_BINARY", 0), 0o644)  # Windows: keep \n as \n
        try:
            os.write(fd, payload)
        finally:
            os.close(fd)
    except OSError as err:
        print(json.dumps({"ok": False, "error": f"{type(err).__name__}: {err}"[:200]}))
        return 1
    print(json.dumps({"ok": True, "lines": len(out)}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
