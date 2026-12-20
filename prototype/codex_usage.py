"""Read only usage metadata from the active Codex rollout. No network calls."""
import json
import os
import re
from datetime import datetime
from pathlib import Path


def report(lines):
    latest = {}
    for line in lines:
        if b'token_count' not in line:
            continue
        try:
            event = json.loads(line)
        except (ValueError, UnicodeError):
            continue
        if not isinstance(event, dict) or event.get("type") != "event_msg":
            continue
        p = event.get("payload")
        if not isinstance(p, dict) or p.get("type") != "token_count":
            continue
        limits = p.get("rate_limits") or {}
        if limits.get("limit_id") != "codex":
            continue
        latest = {"as_of": event.get("timestamp"), "plan": limits.get("plan_type")}
        for name in ("primary", "secondary"):
            window = limits.get(name) or {}
            reset = window.get("resets_at")
            latest[name] = {
                "minutes": window.get("window_minutes"),
                "used_percent": window.get("used_percent"),
                "reset_local": datetime.fromtimestamp(reset).astimezone().isoformat()
                if isinstance(reset, (int, float)) else None,
            }
        latest["credit_balance"] = (limits.get("credits") or {}).get("balance")
        usage = (p.get("info") or {}).get("total_token_usage") or {}
        latest["session_tokens"] = {k: usage.get(k) for k in (
            "input_tokens", "cached_input_tokens", "output_tokens", "total_tokens")}
    return latest


if __name__ == "__main__":
    thread = os.getenv("CODEX_THREAD_ID", "")
    if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", thread):
        raise SystemExit("Run within a Codex CLI session with CODEX_THREAD_ID.")
    base = Path(os.getenv("CODEX_HOME", Path.home() / ".codex")) / "sessions"
    paths = list(base.glob("*/*/*/rollout-*-" + thread + ".jsonl"))
    if len(paths) != 1 or paths[0].resolve() != paths[0].absolute():
        raise SystemExit("Cannot identify one local rollout safely.")
    with paths[0].open("rb") as stream:
        result = report(stream)
    if not result:
        raise SystemExit("No Codex limit sample available yet.")
    print(json.dumps(result, indent=2))
