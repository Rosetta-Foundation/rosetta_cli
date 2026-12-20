"""Capture linked evidence without blocking the separate transcript timer."""
import contextlib
import fcntl
import gzip
import json
import os
from pathlib import Path
import sqlite3
import subprocess as sp
import sys
import tempfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import archive_parts as a
import backup as b
import sources as s

NATIVE = b.HOME / ".cursor/chats/workspace-placeholder"
META = ("meta.json", "prompt_history.json", "pasted_text.json")


def encoded(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def save(db, ref, body):
    with db:
        db.execute("INSERT OR REPLACE INTO links VALUES(?,?)", (ref, encoded(body)))


def mark(db, name, value):
    with db:
        db.execute("INSERT OR REPLACE INTO checkpoints VALUES(?,?)", (name, str(value)))


def get(db, name, default=""):
    row = db.execute("SELECT value FROM checkpoints WHERE name=?", (name,)).fetchone()
    return row[0] if row else default


def collect(db):
    a.check()
    known = dict(db.execute("SELECT name,value FROM checkpoints WHERE length(name)=36"))
    for sid, raw, seq in s.transcripts(known):
        for item in s.extract(sid, raw):
            ref = b.sha(encoded({k: v for k, v in item.items() if k != "transcript"}))
            if db.execute("SELECT 1 FROM links WHERE ref=?", (ref,)).fetchone():
                continue
            kind, source = item["kind"], item["source"]
            status = "reference" if kind == "url" else (
                "pending" if s.authorized(Path(source), kind) else "excluded")
            save(db, ref, dict(item, sha256=None, status=status, through=seq))
        mark(db, sid, b.sha(raw))
    seen = {}
    for ref, body in db.execute("SELECT ref,body FROM links").fetchall():
        link = json.loads(body)
        if link["status"] not in ("pending", "missing", "unavailable"):
            continue
        p = Path(link["source"])
        if link["kind"] not in ("upload", "shared") or not s.authorized(p, link["kind"]):
            continue
        a.check()
        try:
            if p not in seen:
                with s.safe_open(p) as f:
                    seen[p] = a.archive(db, f)
            digest, size = seen[p]
            link.update(sha256=digest, size=size, status="stored", observedAt=b.utc())
        except FileNotFoundError:
            link.update(status="missing")
        except OSError:
            link.update(status="unavailable")
        if encoded(link) != body:
            save(db, ref, link)


def database(db, src):
    """Capture committed WAL state using SQLite, never copy active SHM/WAL files."""
    for suffix in ("", "-wal", "-shm", "-journal"):
        p = Path(str(src) + suffix)
        if p.is_symlink() or p.exists():
            with s.safe_open(p):
                pass
    deadline = time.monotonic() + 45

    def progress(*_):
        if time.monotonic() > deadline:
            raise TimeoutError("busy snapshot")

    with tempfile.TemporaryDirectory(dir=b.ROOT) as folder:
        dest = Path(folder) / "snapshot.sqlite"
        with contextlib.closing(sqlite3.connect(src.as_uri() + "?mode=ro", uri=True)) as reader:
            with contextlib.closing(sqlite3.connect(dest)) as writer:
                reader.execute("PRAGMA trusted_schema=OFF")
                reader.backup(writer, pages=512, progress=progress)
                writer.execute("PRAGMA trusted_schema=OFF")
                if writer.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                    raise IOError("invalid snapshot")
        with dest.open("rb") as handle:
            return a.archive(db, handle, native=True)


def native(db, now):
    """Snapshot each changed primary database at most every 30 minutes."""
    failed = 0
    for sid in s.enrolled():
        if not b.UUID.fullmatch(sid):
            continue
        folder = NATIVE / sid
        if not folder.is_dir() or folder.resolve() != folder:
            failed += 1
            continue
        for name in (*META, "store.db"):
            src = folder / name
            is_db = name == "store.db"
            key = sid + "/" + name
            if not src.exists():
                failed += int(is_db)
                continue
            if is_db and now - int(get(db, key + ":time", "0")) < 1800:
                continue
            try:
                sig = b.signature(src.lstat())
                wal = folder / "store.db-wal"
                if is_db and wal.exists():
                    sig += ":" + b.signature(wal.lstat())
                if sig == get(db, key):
                    continue
                a.check()
                if is_db:
                    digest, size = database(db, src)
                else:
                    with s.safe_open(src) as f:
                        digest, size = a.archive(db, f)
                save(db, key + ":" + digest,
                     dict(session=sid, kind="sqlite" if is_db else "metadata",
                          source=name, status="stored", sha256=digest,
                          size=size, observedAt=b.utc()))
                mark(db, key, sig)
                if is_db:
                    mark(db, key + ":time", now)
            except (OSError, sqlite3.Error):
                failed += 1
    return failed


def manifest(db):
    """A queued or capped object must never masquerade as remotely restorable."""
    links = [json.loads(x[0]) for x in db.execute("SELECT body FROM links ORDER BY rowid")]
    uploaded = {r[0] for r in db.execute("SELECT oid FROM parts WHERE uploaded=1")}
    objects = {}
    for link in links:
        digest = link["sha256"]
        if digest is None or digest in objects:
            continue
        row = db.execute("SELECT * FROM objects WHERE hash=?", (digest,)).fetchone()
        parts = json.loads(row["parts"])
        if any(x["lfs"] and x["oid"] not in uploaded for x in parts):
            link.update(status="local-only", localDigest=digest, sha256=None)
        else:
            objects[digest] = dict(size=row["size"], parts=parts)
    return dict(v=1, objects=objects, links=links)


def publish(db, index):
    """Prepare ciphertext outside the transcript lock; serialize only the Git commit."""
    raw = encoded(index)
    helper = (b.ROOT / "recover_evidence.py").read_bytes()
    stamp = b.sha(raw + helper)
    if get(db, "published") == stamp:
        return
    a.check()
    entries = []

    def add(name, contents):
        git_id = b.git("hash-object", "-w", "--stdin", data=contents)
        entries.append(f"100644 {git_id}\t{name}\n")

    pending = {}
    for obj in index["objects"].values():
        for part in obj["parts"]:
            oid = part["oid"]
            if oid in pending or get(db, "published:" + oid):
                continue
            src = a.path(oid, part["lfs"])
            if part["lfs"]:
                add(f"evidence/large/{oid}.age", a.pointer(oid, src.stat().st_size))
            else:
                blob = src.read_bytes()
                if b.sha(blob) != oid:
                    raise IOError("bad encrypted object")
                add(f"evidence/objects/{oid}.age", blob)
            pending[oid] = True
    if get(db, "helper") != b.sha(helper):
        add("recover_evidence.py.age", b.seal(helper))
        add(".gitattributes", b"evidence/large/*.age filter=lfs diff=lfs merge=lfs -text\n")
    add("evidence/index.json.gz.age", b.seal(gzip.compress(raw)))
    through = max((x.get("through", 0) for x in index["links"]), default=0)
    with (b.ROOT / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        a.check()
        uri = (b.ROOT / "queue.sqlite").as_uri() + "?mode=rw"
        with contextlib.closing(sqlite3.connect(uri, uri=True)) as q:
            q.row_factory = sqlite3.Row
            state = q.execute("SELECT * FROM sync").fetchone()
            if state["pending"]:
                b.flush(q)
                state = q.execute("SELECT * FROM sync").fetchone()
            if state["pending"] or through > state["through"] + 128:
                raise RuntimeError("transcript backlog")
            b.flush(q, entries)
            tip = q.execute("SELECT tip FROM sync").fetchone()[0]
            if b.git("rev-parse", tip + ":evidence/index.json.gz.age") != entries[-1].split()[1]:
                raise RuntimeError("unconfirmed index")
        with db:
            db.executemany("INSERT OR REPLACE INTO checkpoints VALUES(?,?)",
                           [("published:" + oid, "yes") for oid in pending])
            db.execute("INSERT OR REPLACE INTO checkpoints VALUES('published',?)", (stamp,))
            db.execute("INSERT OR REPLACE INTO checkpoints VALUES('helper',?)", (b.sha(helper),))
            db.execute("INSERT OR REPLACE INTO checkpoints VALUES('tip',?)", (tip,))


def tick(db, capture_only=False):
    if not b.enabled():
        return {"status": "paused"}
    errors = []
    collect(db)
    if native(db, int(time.time())):
        errors.append("native")
    if not capture_only:
        if db.execute("SELECT 1 FROM parts WHERE lfs=1 AND uploaded=0 LIMIT 1").fetchone():
            try:
                if a.upload(db):
                    errors.append("8GiB-cap")
            except (OSError, sp.SubprocessError) as exc:
                errors.append("LFS:" + type(exc).__name__)
    index = manifest(db)
    if not capture_only:
        publish(db, index)
    from collections import Counter
    counts = Counter(link["status"] for link in index["links"])
    if counts["missing"] or counts["unavailable"]:
        errors.append("unavailable")
    return dict(status="error" if errors else "ok", errors=errors, links=counts,
                kinds=Counter(link["kind"] for link in index["links"]),
                unique=len(index["objects"]), lfsBytes=a.usage(db), tip=get(db, "tip"))


def main():
    with (b.ROOT / "evidence.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            with contextlib.closing(a.connect()) as db:
                report = tick(db, "--capture-only" in sys.argv)
        except Exception as exc:
            report = dict(status="error", errors=[type(exc).__name__])
            if "--debug" in sys.argv:
                raise
        report["checked"] = b.utc()
        print(json.dumps(report))
        if "--capture-only" not in sys.argv:
            health = b.ROOT / "evidence-health.json"
            old = json.loads(health.read_bytes()) if health.exists() else {}
            tmp = health.with_suffix(".tmp")
            tmp.write_bytes(encoded(report))
            tmp.replace(health)
            if report["status"] == "error" and old.get("errors") != report["errors"]:
                sp.run(["/usr/bin/osascript", "-e", 'display notification "Check evidence backup: '
                        'an attachment, upload or 8 GiB limit needs attention." with title "Chronicle"'],
                       timeout=10)
        if report["status"] == "error":
            sys.exit(1)


if __name__ == "__main__":
    main()
