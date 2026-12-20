"""Read only usage metadata from the active Codex rollout. No network calls."""
import argparse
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


def last_turn(lines):
    """Count unique recorded responses, never cumulative turn or session counters."""
    turns = {}
    active = None
    for raw in lines:
        if b'token_usage_record' not in raw:
            continue
        try:
            record = json.loads(raw)
        except (ValueError, RecursionError):
            continue
        if not isinstance(record, dict) or record.get("type") != "token_usage_record":
            continue
        p = record.get("payload")
        if not isinstance(p, dict):
            continue
        turn, response, usage = p.get("turn_id"), p.get("response_id"), p.get("usage")
        if not all(isinstance(k, str) and k for k in (turn, response)) or not isinstance(usage, dict):
            continue
        total, cached, output = (usage.get(k) for k in
                                 ("input_tokens", "cached_input_tokens", "output_tokens"))
        if not all(type(v) is int and v >= 0 for v in (total, cached, output)) or cached > total:
            continue
        entries = turns.setdefault(turn, {})
        if response not in entries:
            entries[response] = (cached, total - cached, output)
            active = turn
    if active is None:
        return {}
    rows = turns[active]
    cached, uncached, output = map(sum, zip(*rows.values()))
    return dict(responses=len(rows), cached_input_tokens=cached,
                uncached_input_tokens=uncached, output_tokens=output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--last-turn", action="store_true",
                        help="Show totals for the latest turn with valid response records.")
    args = parser.parse_args()
    thread = os.getenv("CODEX_THREAD_ID", "")
    if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", thread):
        raise SystemExit("Run within a Codex CLI session with CODEX_THREAD_ID.")
    base = Path(os.getenv("CODEX_HOME", Path.home() / ".codex")) / "sessions"
    paths = list(base.glob("*/*/*/rollout-*-" + thread + ".jsonl"))
    if len(paths) != 1 or paths[0].resolve() != paths[0].absolute():
        raise SystemExit("Cannot identify one local rollout safely.")
    with paths[0].open("rb") as stream:
        result = last_turn(stream) if args.last_turn else report(stream)
    if not result:
        if args.last_turn:
            raise SystemExit("No valid Codex response records available yet.")
        raise SystemExit("No Codex limit sample available yet.")
    print(json.dumps(result, indent=2))
