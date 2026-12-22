"""Clock-only Codex hooks. Do not forward or persist conversation content."""
import fcntl
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from conductor import private_dir, read_file, require, SAFE

ROOT = Path(__file__).resolve().parent
STORE = Path.home().resolve() / ".local/share/rosetta/temporal-loom"
EVENTS = ("UserPromptSubmit", "Stop", "SessionEnd")


def frame(node, engine, zone, now, previous):
    request = dict(schemaVersion="temporal/1", now=now, timeZone=zone,
                   previousPrompt=previous.get("prompt"), previousResponse=previous.get("stop"))
    result = subprocess.run([node, str(engine), "temporal", "--request", "-"],
                            input=json.dumps(request).encode(), cwd="/", timeout=2,
                            env={"PATH": os.defpath, "LANG": "en_US.UTF-8"},
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True)
    packet = json.loads(result.stdout)
    require(packet["status"] == "ok" and packet["schemaVersion"] == "temporal/1"
            and packet["now"] == now)
    return packet


def gap(value):
    status = value["status"]
    if status == "future":
        return "clock skew"
    if status != "dated":
        return "unknown"
    minutes, seconds = divmod(value["elapsedMs"] // 1000, 60)
    hours, minutes = divmod(minutes, 60)
    return f"{hours}h{minutes:02d}m{seconds:02d}s ago, local date delta {value['calendarDays']:+d}"


def render(packet):
    return (f"Temporal Loom | {packet['weekday']} {packet['localDate']} {packet['localTime']} "
            f"{packet['timeZone']} ({packet['offset']}). "
            f"Previous prompt: {gap(packet['previousPrompt'])}. "
            f"Previous response stop: {gap(packet['previousResponse'])}. "
            "Use this clock for relative dates. Undated evidence stays undated.")


def observe(session, event, now):
    # A directory lock serializes the small read/replace step, never the engine call.
    STORE.mkdir(mode=0o700, parents=True, exist_ok=True)
    private_dir(STORE)
    key = hashlib.sha256((str(ROOT) + "\\0" + session).encode()).hexdigest()
    path = STORE / (key + ".json")
    fd = os.open(STORE, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if event == "SessionEnd":
            path.unlink(missing_ok=True)
            return {}
        try:
            prior = read_file(path, 256)
            require(isinstance(prior, dict) and set(prior) <= {"prompt", "stop"})
        except FileNotFoundError:
            prior = {}
        if event == "Stop":
            if not prior.get("prompt") or "stop" in prior:
                return {}
            state = dict(prompt=prior["prompt"], stop=now)
        else:
            # No earlier stop belongs to a newly submitted turn.
            state = dict(prompt=now)
        with tempfile.NamedTemporaryFile(dir=STORE, delete=False) as f:
            try:
                f.write(json.dumps(state).encode())
                f.flush()
                os.replace(f.name, path)
            finally:
                Path(f.name).unlink(missing_ok=True)
        return prior
    finally:
        os.close(fd)


def hook(data, node, engine, zone, now):
    name = data["hook_event_name"]
    session = data["session_id"]
    require(name in EVENTS and isinstance(session, str)
            and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", session))
    require(data["cwd"] == str(ROOT) and Path.cwd() == ROOT and not data.get("agent_id"))
    previous = observe(session, name, now)
    if name != "UserPromptSubmit":
        return {}
    try:
        text = render(frame(node, engine, zone, now, previous))
        require(len(text.encode()) <= 512)
    except SAFE:
        text = "Temporal Loom clock unavailable. Check local time before inferring dates."
    return {"hookSpecificOutput": {"hookEventName": name, "additionalContext": text}}


def instant():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def config(engine, zone):
    node = shutil.which("node")
    if not node or not Path(node).is_absolute() or not engine.is_file():
        raise ValueError("Build Chronicle and select an absolute Node executable first.")
    try:
        frame(node, engine, zone, instant(), {})
    except SAFE:
        raise ValueError("Check the IANA time zone and Chronicle temporal/1 build.") from None
    command = shlex.join([sys.executable, "-I", str(Path(__file__).resolve()), node, str(engine), zone])
    for name in EVENTS:
        print(f'[[hooks.{name}]]\n[[hooks.{name}.hooks]]\ntype = "command"')
        print('command =', json.dumps(command))
        print('timeout = 4' if name == 'UserPromptSubmit' else 'timeout = 1')


if __name__ == "__main__":
    try:
        data = json.loads(sys.stdin.buffer.read(1048577))
        print(json.dumps(hook(data, *sys.argv[1:], instant())))
    except SAFE:
        print("{}")
