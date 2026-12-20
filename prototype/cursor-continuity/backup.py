"""Single-pass, operator-local Rosetta transcript backup. No model or IDE hooks."""
import datetime as dt
import fcntl
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess as sp
import sys
import tempfile
import time

os.umask(0o077)
HOME = Path.home()
ROOT = Path(__file__).resolve().parent
SOURCE = HOME / ".cursor/projects/Users-example-projects-workspace/agent-transcripts"
VAULT = HOME / ".local/share/rosetta/chronicle/default"
INCOMING = ROOT / "incoming"
BARE = ROOT / "ledger.git"
SCOPE = "cursor-rosetta-live"
REPO = "example/disabled"
REF = "refs/heads/chronicle/cursor-encrypted-v1"
URL = "https://github.com/" + REPO + ".git"
FIRST = {"00000000-0000-4000-8000-000000000001",
         "00000000-0000-4000-8000-000000000002"}
START = 4102444800
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
ENV = dict(HOME=str(HOME), PATH="/opt/homebrew/bin:/usr/bin:/bin",
           GH_PROMPT_DISABLED="1", GIT_TERMINAL_PROMPT="0",
           GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null",
           GIT_AUTHOR_NAME="Example Operator", GIT_AUTHOR_EMAIL="operator@example.invalid",
           GIT_COMMITTER_NAME="Example Operator", GIT_COMMITTER_EMAIL="operator@example.invalid")


def run(*args, data=b""):
    return sp.run(args, env=ENV, input=data, stdout=sp.PIPE, stderr=sp.PIPE,
                  check=True, timeout=90).stdout


def sha(data):
    return hashlib.sha256(data).hexdigest()


def utc():
    return dt.datetime.now(dt.timezone.utc).isoformat()


def enabled():
    config = json.loads((VAULT / "config.json").read_bytes())
    if config["stopped"] is not False or (ROOT / "PAUSE").exists():
        return False
    for name, path in (("cursor-rosetta", SOURCE), (SCOPE, INCOMING)):
        matches = [s for s in config["scopes"] if s["id"] == name]
        if len(matches) != 1 or path.resolve() != path:
            return False
        s = matches[0]
        if (s["stopped"] is not False or s["forgotten"] is not False
                or s["kind"] != "directory" or s["path"] != str(path)):
            return False
    return True


def signature(st):
    return f"{st.st_ino}:{st.st_size}:{st.st_mtime_ns}"


def inventory():
    """Metadata only. Never descend into child sessions or follow symlinks."""
    with os.scandir(SOURCE) as items:
        for item in items:
            sid = item.name
            if not UUID.fullmatch(sid) or not item.is_dir(follow_symlinks=False):
                continue
            try:
                info = (SOURCE / sid / (sid + ".jsonl")).lstat()
            except FileNotFoundError:
                continue
            if stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                yield sid, info


def snapshot(sid, expected):
    """Read a stable regular file through pinned directory handles."""
    flags = os.O_RDONLY | os.O_NOFOLLOW
    root = os.open(SOURCE, flags | os.O_DIRECTORY)
    try:
        folder = os.open(sid, flags | os.O_DIRECTORY, dir_fd=root)
        try:
            fd = os.open(sid + ".jsonl", flags | os.O_NONBLOCK, dir_fd=folder)
        finally:
            os.close(folder)
    finally:
        os.close(root)
    with os.fdopen(fd, "rb") as stream:
        before = os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1
                or signature(before) != signature(expected)):
            return None
        raw = stream.read()
        if len(raw) != before.st_size or signature(os.fstat(fd)) != signature(before):
            return None
        return raw


def seal(raw):
    recipient = (ROOT / "recipient.txt").read_text().strip()
    if not re.fullmatch(r"age1pq1[a-z0-9]+", recipient):
        raise ValueError("bad recipient")
    sealed = run("/opt/homebrew/bin/age", "-r", recipient, data=raw)
    if not sealed.startswith(b"age-encryption.org/v1\n"):
        raise ValueError("bad envelope")
    return sealed


def record(db, sid, sig, raw, old, now):
    """Atomically queue ciphertext and advance the cursor, including on rewrites."""
    digest = sha(raw)
    with db:
        if old and old["digest"] == digest:
            db.execute("UPDATE files SET sig=? WHERE sid=?", (sig, sid))
            return False
        n = old["size"] if old else 0
        if n > len(raw) or (n and sha(memoryview(raw)[:n]) != old["digest"]):
            n = 0
        seq = db.execute("SELECT coalesce(max(seq),0)+1 FROM chunks").fetchone()[0]
        header = dict(v=1, session=sid, seq=seq, offset=n, size=len(raw),
                      sha256=digest, previous=old["digest"] if n else None,
                      observedAt=utc())
        encoded = json.dumps(header, separators=(",", ":")).encode() + b"\n"
        blob = seal(gzip.compress(encoded + raw[n:], compresslevel=3))
        db.execute("INSERT INTO chunks(seq,blob) VALUES(?,?)", (seq, blob))
        dirty = old["dirty"] if old and old["dirty"] else now
        db.execute("INSERT OR REPLACE INTO files VALUES(?,?,?,?,?,?)",
                   (sid, sig, len(raw), digest, dirty, now))
    return True


def observe(db, batch):
    """Coalesce full snapshots for native Chronicle without scanning other scopes."""
    if not batch or not enabled():
        return
    with tempfile.TemporaryDirectory(dir=INCOMING) as folder:
        for sid, raw in batch.items():
            dest = Path(folder) / "agent-transcripts" / sid / (sid + ".jsonl")
            dest.parent.mkdir(parents=True)
            dest.write_bytes(raw)
        result = json.loads(run(HOME / ".local/bin/chronicle", "observe",
                                "--scope", SCOPE, "--data-dir", VAULT))
        if result["stored"] + result["duplicate"] < len(batch):
            raise RuntimeError("incomplete observation")
        with db:
            for sid, raw in batch.items():
                digest = sha(raw)
                obj = VAULT / "vault/objects/sha256" / digest[:2] / digest
                if sha(obj.read_bytes()) != digest:
                    raise RuntimeError("vault mismatch")
                db.execute("UPDATE files SET dirty=0 WHERE sid=? AND digest=?",
                           (sid, digest))


def git(*args, data=b""):
    return run("/usr/bin/git", "--git-dir", BARE, "-c", "credential.helper=",
               "-c", "credential.helper=!/opt/homebrew/bin/gh auth git-credential",
               "-c", "http.postBuffer=157286400",
               "-c", "http.followRedirects=false", "-c", "core.hooksPath=/dev/null",
               *args, data=data).decode().strip()


def target():
    if run("/opt/homebrew/bin/gh", "api", "user", "--jq", ".login").strip() != b"example":
        raise PermissionError("wrong user")
    repo = json.loads(run("/opt/homebrew/bin/gh", "api", "repos/" + REPO))
    if (repo["id"] != -1 or repo["full_name"] != REPO
            or repo["private"] is not True or repo["visibility"] != "private"
            or repo["archived"] or not repo["permissions"]["push"]):
        raise PermissionError("destination changed")


def flush(db, evidence=()):
    """Use a dedicated bare object store. No checkout, main, or general git add."""
    if not enabled():
        return
    target()
    state = db.execute("SELECT * FROM sync").fetchone()
    parent = state["tip"]
    if state["pending"]:
        # A crash between push and acknowledgement can retry the identical commit.
        tip = state["pending"]
        end = state["through"]
    else:
        git("read-tree", parent or "--empty")
        entries = list(evidence)
        end = state["through"]

        def add(name, data):
            oid = git("hash-object", "-w", "--stdin", data=data)
            entries.append(f"100644 {oid}\t{name}\n")

        if not parent:
            add("restore.py.age", seal((ROOT / "restore.py").read_bytes()))
        for row in db.execute("SELECT seq,blob FROM chunks WHERE blob IS NOT NULL ORDER BY seq"):
            end = row["seq"]
            add(f"chunks/{end//256:06d}/{end:012d}.age", row["blob"])
            if len(entries) - len(evidence) >= 128:
                break
        git("update-index", "--index-info", data="".join(entries).encode())
        tree = git("write-tree")
        message = ("chronicle(backup): preserve encrypted transcript changes\n\n"

                   "Signed-off-by: Example Operator <operator@example.invalid>\n")
        tip = git("commit-tree", tree, *(["-p", parent] if parent else []),
                  data=message.encode())
        git("update-ref", "refs/heads/outbox", tip)
        with db:
            db.execute("UPDATE sync SET pending=?, through=?", (tip, end))
    if not enabled():
        return
    remote = git("ls-remote", URL, REF).split()
    current = remote[0] if remote else ""
    if current != tip:
        if current != parent:
            raise RuntimeError("remote diverged")
        if not enabled():
            return
        git("push", "--no-follow-tags", URL, tip + ":" + REF)
    if git("ls-remote", URL, REF).split() != [tip, REF]:
        raise RuntimeError("unconfirmed remote")
    with db:
        db.execute("UPDATE chunks SET blob=NULL WHERE seq<=? AND blob IS NOT NULL", (end,))
        db.execute("UPDATE sync SET tip=?, pending='', sent=?, retry=0", (tip, int(time.time())))


def initialize(db):
    with db:
        db.execute("CREATE TABLE files(sid TEXT PRIMARY KEY,sig TEXT,size INTEGER,"
                   "digest TEXT,dirty INTEGER,changed INTEGER)")
        db.execute("CREATE TABLE chunks(seq INTEGER PRIMARY KEY,blob BLOB)")
        db.execute("CREATE INDEX waiting ON chunks(seq) WHERE blob IS NOT NULL")
        db.execute("CREATE TABLE sync(tip TEXT,pending TEXT,through INTEGER,sent INTEGER,"
                   "retry INTEGER,recipient TEXT)")
        db.execute("INSERT INTO sync VALUES('','',0,0,0,?)",
                   (sha((ROOT / "recipient.txt").read_bytes()),))
        for sid, st in inventory():
            if sid not in FIRST and st.st_mtime < START:
                db.execute("INSERT INTO files VALUES(?,?,0,'',0,0)", (sid, signature(st)))


def tick(db, force=False):
    if not enabled():
        return {"status": "paused"}
    state = db.execute("SELECT * FROM sync").fetchone()
    if sha((ROOT / "recipient.txt").read_bytes()) != state["recipient"]:
        raise RuntimeError("recipient changed")
    now = int(time.time())
    batch, errors, changed = {}, [], 0
    known = {r["sid"]: r for r in db.execute("SELECT * FROM files")}
    for sid, st in inventory():
        old = known.get(sid)
        sig = signature(st)
        new = not old or sig != old["sig"]
        due = old and old["dirty"] and (now - old["dirty"] >= 600 or
                                       (not new and now - old["changed"] >= 90))
        if not new and not due and not (force and old["dirty"]):
            continue
        try:
            if not enabled():
                return {"status": "paused"}
            raw = snapshot(sid, st)
            if raw is None or not raw:
                continue
            if new:
                changed += int(record(db, sid, sig, raw, old, now))
            if due or force or not old or not old["digest"]:
                batch[sid] = raw
        except Exception as exc:
            errors.append("capture:" + type(exc).__name__)
    try:
        observe(db, batch)
    except Exception as exc:
        errors.append("vault:" + type(exc).__name__)
    if (force or (now >= state["retry"] and now - state["sent"] >= 300)) and \
            db.execute("SELECT 1 FROM chunks WHERE blob IS NOT NULL LIMIT 1").fetchone():
        try:
            flush(db)
        except Exception as exc:
            with db:
                db.execute("UPDATE sync SET retry=?", (now + 120,))
            errors.append("upload:" + type(exc).__name__)
    if not errors and db.execute("SELECT retry FROM sync").fetchone()[0] > now:
        errors.append("upload:retry-pending")
    return dict(status="error" if errors else "ok", errors=errors, changes=changed,
                **dict(db.execute("SELECT tip,sent,through,(SELECT count(*) FROM chunks "
                                  "WHERE blob IS NOT NULL) queued,(SELECT count(*) FROM "
                                  "files WHERE digest!='') sessions,(SELECT count(*) FROM "
                                  "files WHERE dirty>0) unvaulted FROM sync").fetchone()))


def main():
    action = sys.argv[1] if len(sys.argv) == 2 else "tick"
    if action not in ("setup", "tick", "flush", "status"):
        raise ValueError("unknown action")
    with (ROOT / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if action == "status":
            print((ROOT / "health.json").read_text())
            return
        path = ROOT / "queue.sqlite"
        if action == "setup":
            if path.exists() or BARE.exists() or not enabled():
                raise RuntimeError("unsafe setup")
            git("init", "--bare", "--quiet", str(BARE))
            db = sqlite3.connect(path)
            initialize(db)
            return
        try:
            db = sqlite3.connect(path.as_uri() + "?mode=rw", uri=True)
            db.row_factory = sqlite3.Row
            result = tick(db, action == "flush")
        except Exception as exc:
            result = dict(status="error", errors=[type(exc).__name__])
        result["checked"] = utc()
        report = json.dumps(result, sort_keys=True)
        health = ROOT / "health.json"
        previous = json.loads(health.read_bytes()) if health.exists() else {}
        if (result["status"] != previous.get("status") or result.get("changes")
                or result.get("unvaulted") != previous.get("unvaulted")
                or result.get("tip") != previous.get("tip") or not health.exists()
                or time.time() - health.stat().st_mtime >= 300 or action == "flush"):
            tmp = ROOT / "health.tmp"
            tmp.write_text(report + "\n")
            tmp.replace(health)
        if result["status"] == "error" and previous.get("status") != "error":
            sp.run(["/usr/bin/osascript", "-e", 'display notification "Check backup status; '
                    'a snapshot or upload failed." with title "Chronicle"'], timeout=10)
        print(report)
        if result["status"] == "error":
            sys.exit(1)


if __name__ == "__main__":
    main()
