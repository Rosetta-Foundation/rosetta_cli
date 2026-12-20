"""Follow a transcript line to its captured attachments without a network call."""
import argparse
import contextlib
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import archive_parts as a
import backup as b


def export(db, digest, target, key):
    """Verify a single local object before creating a new output name."""
    if not re.fullmatch("[a-f0-9]{64}", digest):
        raise ValueError("invalid digest")
    row = db.execute("SELECT size,parts FROM objects WHERE hash=?", (digest,)).fetchone()
    total = hashlib.sha256()
    with tempfile.NamedTemporaryFile(dir=target.parent) as out:
        for item in json.loads(row[1]):
            oid = item["oid"]
            if not re.fullmatch("[a-f0-9]{64}", oid):
                raise ValueError("invalid object")
            part = a.path(oid, item["lfs"]).read_bytes()
            if b.sha(part) != oid:
                raise IOError("ciphertext mismatch")
            plain = b.run("/opt/homebrew/bin/age", "-d", "-i", key, data=part)
            if item["gzip"]:
                plain = gzip.decompress(plain)
            total.update(plain)
            out.write(plain)
        if out.tell() != row[0] or total.hexdigest() != digest:
            raise IOError("restore failed")
        out.flush()
        os.fsync(out.fileno())
        os.link(out.name, target)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("session")
    parser.add_argument("line", type=int, help="one-based transcript line")
    parser.add_argument("--sha256")
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    if not b.UUID.fullmatch(args.session) or args.line < 1:
        parser.error("expected a session UUID and positive line")
    if (args.out is None) != (args.sha256 is None):
        parser.error("use --sha256 with --out")
    uri = (b.ROOT / "evidence.sqlite").as_uri() + "?mode=ro"
    with contextlib.closing(sqlite3.connect(uri, uri=True)) as db:
        found = False
        for row in db.execute("SELECT body FROM links ORDER BY rowid"):
            item = json.loads(row[0])
            if item["session"] != args.session or item.get("line") != args.line:
                continue
            if args.out is not None:
                if item["sha256"] == args.sha256:
                    export(db, args.sha256, args.out,
                           b.HOME / ".config/rosetta/cursor-recovery/rosetta-cursor-v1.agekey")
                    return
                continue
            found = True
            print(json.dumps({k: item.get(k) for k in
                              ("block", "ordinal", "kind", "status", "size", "sha256",
                               "transcript", "through")}))
        if not found:
            raise SystemExit("no matching local evidence")


if __name__ == "__main__":
    main()
