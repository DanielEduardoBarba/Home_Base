#!/usr/bin/env python3
"""Forward a Cursor hook to the real hb-hook-approve and record the decision.

Stdout is exactly the real script's stdout. The record file gets event name,
permission, and ok — never the hook secret, the API key, or the raw payload.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time

_SCRUBS = (
    (re.compile(r"sk-[A-Za-z0-9_\-]{8,}"), "sk-[redacted]"),
    (re.compile(r"ghp_[A-Za-z0-9]{8,}"), "ghp_[redacted]"),
    (re.compile(r"github_pat_[A-Za-z0-9_]{8,}"), "github_pat_[redacted]"),
    (re.compile(r"xox[baprs]-[A-Za-z0-9-]{8,}"), "xox[redacted]"),
    (re.compile(r"AKIA[0-9A-Z]{12,}"), "AKIA[redacted]"),
    (re.compile(r"Bearer\s+[A-Za-z0-9._\-~+/]{8,}", re.I), "Bearer [redacted]"),
    (
        re.compile(
            r"(CURSOR_API_KEY|HOMEBASE_JWT_SECRET|password|csrfToken)\s*[=:]\s*\S+",
            re.I,
        ),
        r"\1=[redacted]",
    ),
)


def scrub(value: str) -> str:
    out = value or ""
    for pattern, repl in _SCRUBS:
        out = pattern.sub(repl, out)
    return out[:160]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--log", required=True)
    parser.add_argument("--real", required=True)
    args = parser.parse_args()
    raw = sys.stdin.buffer.read()
    started = time.time()
    event = ""
    tool = ""
    try:
        payload = json.loads(raw.decode("utf-8", "replace") or "{}")
    except json.JSONDecodeError:
        payload = None
    if isinstance(payload, dict):
        event = str(payload.get("hook_event_name") or payload.get("hookEventName") or "")
        tool = str(
            payload.get("tool_name")
            or payload.get("toolName")
            or payload.get("tool")
            or ""
        )
    proc = subprocess.run(
        [args.real],
        input=raw,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    sys.stdout.buffer.write(proc.stdout)
    sys.stdout.buffer.flush()
    permission = "deny"
    try:
        parsed = json.loads(proc.stdout.decode("utf-8", "replace") or "{}")
        if isinstance(parsed, dict):
            permission = str(parsed.get("permission") or "deny").lower()
    except json.JSONDecodeError:
        permission = "deny"
    if permission not in {"allow", "deny", "ask"}:
        permission = "deny"
    record = {
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "event": scrub(event),
        "tool": scrub(tool),
        "permission": permission,
        "ok": permission == "allow",
        "exit": proc.returncode,
        "ms": int((time.time() - started) * 1000),
        "synthetic": os.environ.get("HOMEBASE_LIVE_HOOK_SYNTHETIC") == "1",
    }
    log_dir = os.path.dirname(args.log)
    if log_dir:
        os.makedirs(log_dir, mode=0o700, exist_ok=True)
    with open(args.log, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(record, separators=(",", ":")) + "\n")
    try:
        os.chmod(args.log, 0o600)
    except OSError:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
