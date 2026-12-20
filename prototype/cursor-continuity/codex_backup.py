"""Standalone, opt-in Codex rollout sampler using the encrypted chunk outbox."""
import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import backup as b

REF = "refs/heads/chronicle/codex-encrypted-v1"
NAME = re.compile(r"rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-(.+)\.jsonl")
BASE = Path.home() / ".codex/sessions"


def eligible(header, sid, workspace, start):
    if header.get("type") != "session_meta":
        return False
    meta = header["payload"]
    if meta.get("id") != sid or meta.get("source") not in ("cli", "vscode"):
        return False
    when = dt.datetime.fromisoformat(meta["timestamp"].replace("Z", "+00:00"))
    cwd = Path(meta["cwd"])
    return (when >= start and cwd.is_absolute() and
            (cwd == workspace or workspace in cwd.parents) and cwd.resolve() == cwd)


def collect(db, base, workspace, start, now):
    if not base.is_dir() or base.resolve() != base:
        raise ValueError("missing or linked source")
    changes = 0
    seen = set()
    # Pin every component before opening a file, even if the tree changes.
    flags = os.O_RDONLY | os.O_NOFOLLOW
    for path in base.glob("????/??/??/rollout-*.jsonl"):
        match = NAME.fullmatch(path.name)
        if not match or not b.UUID.fullmatch(match[1]):
            continue
        sid = match[1]
        parts = path.relative_to(base).parts
        if not all(i.isdecimal() for i in parts[:-1]):
            continue
        if dt.date(*map(int, parts[:-1])) < start.date() - dt.timedelta(days=1):
            continue
        if path.resolve() != path or not stat.S_ISREG(path.lstat().st_mode):
            continue
        folder = os.open(base, flags | os.O_DIRECTORY)
        try:
            for part in parts[:-1]:
                child = os.open(part, flags | os.O_DIRECTORY, dir_fd=folder)
                os.close(folder)
                folder = child
            fd = os.open(path.name, flags | os.O_NONBLOCK, dir_fd=folder)
        finally:
            os.close(folder)
        with os.fdopen(fd, "rb") as stream:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or not st.st_size:
                continue
            first = stream.readline(8 * 1024 * 1024)
            if not first.endswith(b"\n"):
                raise ValueError("incomplete session header")
            if not eligible(json.loads(first), sid, workspace, start):
                continue
            if sid in seen:
                raise ValueError("duplicate session")
            seen.add(sid)
            old = db.execute("SELECT * FROM files WHERE sid=?", (sid,)).fetchone()
            sig = b.signature(st)
            if old and old["sig"] == sig:
                continue
            raw = first + stream.read()
            if len(raw) != st.st_size or b.signature(os.fstat(fd)) != sig:
                continue
            changes += int(b.record(db, sid, sig, raw, old, now))
    return changes, len(seen)


def main(action):
    root = b.ROOT
    if root.name != "codex-continuity" or root.stat().st_mode & 0o077:
        raise PermissionError("install in private codex-continuity directory")
    config = root / "scope.json"
    pinned = config.read_bytes()
    scope = json.loads(pinned)
    workspace = Path(scope["workspace"])
    start = dt.datetime.fromisoformat(scope["since"])
    if not workspace.is_absolute() or workspace in (Path("/"), Path.home()) or not start.tzinfo:
        raise ValueError("invalid scope")
    b.REF = REF
    b.inventory = lambda: ()  # no Cursor enrollment in initialize()
    def enabled():
        return (not (root / "PAUSE").exists() and workspace.is_dir()
                and workspace.resolve() == workspace and config.read_bytes() == pinned
                and json.loads((b.VAULT / "config.json").read_bytes())["stopped"] is False
                and b.sha((root / "recipient.txt").read_bytes()) == scope["recipient_sha256"])
    b.enabled = enabled
    path = root / "queue.sqlite"
    if not enabled():
        return {"status": "paused"}
    if action == "setup":
        if path.exists() or b.BARE.exists():
            raise FileExistsError()
        b.target()
        if b.git("ls-remote", b.URL, REF):
            raise ValueError("branch already exists")
        b.git("init", "--bare", "--quiet", str(b.BARE))
        db = sqlite3.connect(path)
        b.initialize(db)
        with db:
            db.execute("CREATE TABLE scope(digest TEXT)")
            db.execute("INSERT INTO scope VALUES(?)", (b.sha(pinned),))
    db = sqlite3.connect(path.as_uri() + "?mode=rw", uri=True)
    db.row_factory = sqlite3.Row
    if db.execute("SELECT digest FROM scope").fetchone()[0] != b.sha(pinned):
        raise PermissionError("scope changed")
    now = int(time.time())
    changes, count = collect(db, BASE, workspace, start, now)
    state = db.execute("SELECT * FROM sync").fetchone()
    if state["recipient"] != scope["recipient_sha256"]:
        raise PermissionError("recipient changed")
    if action != "tick" or now - state["sent"] >= 300:
        if db.execute("SELECT 1 FROM chunks WHERE blob IS NOT NULL LIMIT 1").fetchone():
            b.flush(db)
    info = dict(db.execute("SELECT tip,sent,through,(SELECT count(*) FROM chunks "
                           "WHERE blob IS NOT NULL) queued FROM sync").fetchone())
    return dict(status="ok", changes=changes, sessions=count, **info)


if __name__ == "__main__":
    action = sys.argv[1] if len(sys.argv) == 2 else "tick"
    if action not in ("setup", "tick", "flush"):
        raise SystemExit("expected setup, tick or flush")
    with (b.ROOT / "codex.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            report = main(action)
        except Exception as exc:
            report = dict(status="error", error=type(exc).__name__)
        report["checked"] = b.utc()
        tmp = b.ROOT / "health.tmp"
        tmp.write_text(json.dumps(report) + "\n")
        tmp.replace(b.ROOT / "health.json")
        print(json.dumps(report))
        sys.exit(int(report["status"] == "error"))
