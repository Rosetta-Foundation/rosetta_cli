"""Explicit disaster-recovery drill. Downloads LFS once into an isolated cache."""
import contextlib
import hashlib
import json
from pathlib import Path
import sqlite3
import subprocess as sp
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import backup as b
import recover_evidence as recovery
import restore
import sources


def git(folder, *args):
    return sp.run(["/usr/bin/git", "-C", folder, "-c", "credential.helper=",
                   "-c", "credential.helper=!/opt/homebrew/bin/gh auth git-credential",
                   "-c", "core.hooksPath=/dev/null", "-c", "http.followRedirects=false",
                   "-c", "lfs.concurrenttransfers=4", *args], env=b.ENV,
                  stdin=sp.DEVNULL, check=True, timeout=1800, stdout=sp.PIPE).stdout.strip()


def verify():
    b.target()
    key = b.HOME / ".config/rosetta/cursor-recovery/rosetta-cursor-v1.agekey"
    # Kept on failure to avoid downloading the same LFS chunks twice.
    cache = b.ROOT / "recovery-drill"
    cache.mkdir(exist_ok=True, mode=0o700)
    tree = cache / "checkout"
    if not tree.exists():
        git(cache, "clone", "--depth=1", "--single-branch", "--branch",
            b.REF.removeprefix("refs/heads/"), b.URL, "checkout")
    if git(tree, "remote", "get-url", "origin") != b.URL.encode():
        raise ValueError("unexpected destination")
    tip = git(tree, "rev-parse", "HEAD").decode()
    print("checking private download", tip, flush=True)
    if b.run("age", "-d", "-i", key, tree / "recover_evidence.py.age") != (
            b.ROOT / "recover_evidence.py").read_bytes():
        raise ValueError("recovery helper mismatch")
    git(tree, "lfs", "install", "--local", "--skip-repo")
    git(tree, "lfs", "fetch", "origin", "HEAD", "--include=evidence/large/**")
    git(tree, "lfs", "checkout", "evidence/large/*.age")
    print("large files downloaded", flush=True)
    with tempfile.TemporaryDirectory(dir=b.ROOT) as tmp:
        output = Path(tmp) / "files"
        transcripts = Path(tmp) / "transcripts"
        restore.restore(str(tree), str(key), str(transcripts), None)
        counts = recovery.recover(str(tree), str(key), str(output), False)
        index = json.loads((output / "index.json").read_bytes())
        checked, dbs, coordinates = set(), 0, 0
        texts = {}
        for link in index["links"]:
            sid, kind = link["session"], link["kind"]
            if "line" in link:
                if sid not in texts:
                    source = transcripts / "agent-transcripts" / sid / (sid + ".jsonl")
                    texts[sid] = source.read_bytes().split(b"\n")
                if b.sha(texts[sid][link["line"] - 1]) != link["lineHash"]:
                    raise ValueError("different transcript version: review through sequence")
                coordinates += 1
            if kind == "sqlite":
                uri = (output / "objects" / link["sha256"]).as_uri() + "?mode=ro&immutable=1"
                with contextlib.closing(sqlite3.connect(uri, uri=True)) as db:
                    db.execute("PRAGMA trusted_schema=OFF")
                    if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                        raise ValueError("restored database integrity")
                dbs += 1
            if (kind in ("shared", "upload") and link["status"] == "stored"
                    and link["source"] not in checked):
                p = Path(link["source"])
                if not sources.authorized(p, kind):
                    raise PermissionError("source is no longer allowed")
                h = hashlib.sha256()
                with sources.safe_open(p) as stream:
                    for piece in iter(lambda: stream.read(1024 * 1024), b""):
                        h.update(piece)
                if h.hexdigest() != link["sha256"]:
                    raise ValueError("shared file changed since snapshot")
                checked.add(link["source"])
        print("verified objects/parts/links/skipped", counts, "bytes",
              sum(x["size"] for x in index["objects"].values()), "file matches",
              len(checked), "database checks", dbs, "message references", coordinates)


if __name__ == "__main__":
    verify()
