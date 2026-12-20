"""Private content-addressed encrypted pieces for the Cursor evidence backup."""
import gzip
import hashlib
import json
import os
import sqlite3
import subprocess as sp
from pathlib import Path

import backup as b

MIB = 1024 ** 2
LIMIT = 8 * 1024 ** 3
LARGE = 16 * MIB


def connect():
    db = sqlite3.connect(b.ROOT / "evidence.sqlite", timeout=10)
    db.row_factory = sqlite3.Row
    db.executescript("""
        CREATE TABLE IF NOT EXISTS parts (
          hash TEXT PRIMARY KEY, oid TEXT UNIQUE, lfs INTEGER, compressed INTEGER,
          bytes INTEGER, uploaded INTEGER DEFAULT 0, reserved INTEGER DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS objects (
          hash TEXT PRIMARY KEY, size INTEGER, parts TEXT
        );
        CREATE TABLE IF NOT EXISTS links (
          ref TEXT PRIMARY KEY, body TEXT
        );
        CREATE TABLE IF NOT EXISTS checkpoints (
          name TEXT PRIMARY KEY, value TEXT
        );
    """)
    return db


def check():
    if not b.enabled():
        raise PermissionError("paused")
    uri = (b.ROOT / "queue.sqlite").as_uri() + "?mode=ro"
    db = sqlite3.connect(uri, uri=True)
    try:
        pin = db.execute("SELECT recipient FROM sync").fetchone()[0]
        if pin != b.sha((b.ROOT / "recipient.txt").read_bytes()):
            raise PermissionError("recipient changed")
    finally:
        db.close()


def path(oid, lfs):
    if lfs:
        return b.BARE / "lfs/objects" / oid[:2] / oid[2:4] / oid
    return b.ROOT / "sealed" / oid[:2] / oid


def pointer(oid, size):
    return (f"version https://git-lfs.github.com/spec/v1\n"
            f"oid sha256:{oid}\nsize {size}\n").encode()


def store(db, piece, large):
    digest = b.sha(piece)
    row = db.execute("SELECT * FROM parts WHERE hash=?", (digest,)).fetchone()
    if row is None:
        check()
        encoded = piece if large else gzip.compress(piece, compresslevel=3)
        encrypted = b.seal(encoded)
        oid = b.sha(encrypted)
        p = path(oid, large)
        p.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        tmp = p.with_suffix(".tmp")
        with tmp.open("wb") as handle:
            handle.write(encrypted)
            handle.flush()
            os.fsync(handle.fileno())
        tmp.replace(p)
        with db:
            db.execute("INSERT INTO parts(hash,oid,lfs,compressed,bytes) VALUES(?,?,?,?,?)",
                       (digest, oid, int(large), int(not large), len(encrypted)))
        row = db.execute("SELECT * FROM parts WHERE hash=?", (digest,)).fetchone()
    if path(row["oid"], row["lfs"]).stat().st_size != row["bytes"]:
        raise IOError("missing encrypted piece")
    return dict(oid=row["oid"], lfs=bool(row["lfs"]), gzip=bool(row["compressed"]))


def archive(db, stream, native=False):
    """Deduplicate before encryption. The SQLite image uses smaller aligned blocks."""
    info = os.fstat(stream.fileno())
    large = not native and info.st_size >= LARGE
    unit = MIB if native else 32 * MIB
    h, parts, size = hashlib.sha256(), [], 0
    while True:
        piece = stream.read(unit)
        if not piece:
            break
        h.update(piece)
        size += len(piece)
        parts.append(store(db, piece, large))
    if (b.signature(info) != b.signature(os.fstat(stream.fileno()))
            or size != info.st_size):
        raise IOError("unstable file")
    digest = h.hexdigest()
    with db:
        db.execute("INSERT OR IGNORE INTO objects VALUES(?,?,?)",
                   (digest, size, json.dumps(parts)))
    return digest, size


def usage(db):
    return db.execute("SELECT COALESCE(SUM(bytes),0) FROM parts WHERE reserved=1").fetchone()[0]


def lfs(*args):
    return sp.run(["/usr/bin/git", "--git-dir", b.BARE,
                   "-c", "credential.helper=",
                   "-c", "credential.helper=!/opt/homebrew/bin/gh auth git-credential",
                   "-c", "core.hooksPath=/dev/null", "-c", "http.followRedirects=false",
                   "-c", "remote.origin.url=" + b.URL,
                   "-c", "lfs.url=" + b.URL + "/info/lfs",
                   "-c", "lfs.concurrenttransfers=4", "lfs", *args],
                  cwd=b.BARE, env=b.ENV, stdin=sp.DEVNULL, stdout=sp.PIPE,
                  stderr=sp.PIPE, timeout=900, check=True)


def upload(db):
    """Reserve whole objects before first upload. Failed attempts stay budgeted."""
    check()
    b.target()
    capped = False
    for obj in db.execute("SELECT parts FROM objects ORDER BY rowid").fetchall():
        ids = {p["oid"] for p in json.loads(obj[0]) if p["lfs"]}
        rows = [db.execute("SELECT * FROM parts WHERE oid=?", (oid,)).fetchone()
                for oid in sorted(ids)]
        if not rows:
            continue
        if usage(db) + sum(r["bytes"] for r in rows if not r["reserved"]) > LIMIT:
            capped = True
            continue
        todo = [r["oid"] for r in rows if not r["uploaded"]]
        if todo:
            with db:
                db.executemany("UPDATE parts SET reserved=1 WHERE oid=?", [(x,) for x in todo])
        for i in range(0, len(todo), 8):
            check()
            batch = todo[i:i+8]
            for oid in batch:
                if b.sha(path(oid, True).read_bytes()) != oid:
                    raise IOError("ciphertext mismatch")
            lfs("push", "--object-id", "origin", *batch)
            with db:
                db.executemany("UPDATE parts SET uploaded=1 WHERE oid=?", [(x,) for x in batch])
    return capped
