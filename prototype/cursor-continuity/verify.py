"""Download the acknowledged tree to a new private directory; verify every byte."""
import fcntl
import sqlite3
import tempfile
from pathlib import Path
import backup as b
import restore


def verify(codex=False):
    if codex:
        from codex_backup import REF
        b.REF = REF
    key = b.HOME / ".config/rosetta/cursor-recovery/rosetta-cursor-v1.agekey"
    with (b.ROOT / ("codex.lock" if codex else "lock")).open("a") as lock, tempfile.TemporaryDirectory(dir=b.ROOT) as tmp:
        fcntl.flock(lock, fcntl.LOCK_EX)
        db = sqlite3.connect((b.ROOT / "queue.sqlite").as_uri() + "?mode=ro", uri=True)
        if db.execute("SELECT 1 FROM chunks WHERE blob IS NOT NULL LIMIT 1").fetchone():
            raise RuntimeError("flush the outbox first")
        tip, through = db.execute("SELECT tip,through FROM sync").fetchone()
        expected = dict(db.execute("SELECT sid,digest FROM files WHERE digest!=''"))
        b.target()
        tree = Path(tmp) / "checkout"
        b.run("git", "-c", "credential.helper=!/opt/homebrew/bin/gh auth git-credential",
              "-c", "http.followRedirects=false", "-c", "core.hooksPath=/dev/null",
              "clone", "--branch", b.REF.removeprefix("refs/heads/"), "--single-branch",
              "--depth=1", b.URL, tree)
        if b.run("git", "-C", tree, "rev-parse", "HEAD").decode().strip() != tip:
            raise RuntimeError("unexpected remote head")
        script = b.run("age", "-d", "-i", key, tree / "restore.py.age")
        if script != (b.ROOT / "restore.py").read_bytes():
            raise RuntimeError("restore helper mismatch")
        dest = Path(tmp) / "verified"
        if restore.restore(str(tree), str(key), str(dest), None) != (through, len(expected)):
            raise RuntimeError("incomplete restore")
        total = 0
        for sid, digest in expected.items():
            data = (dest / "agent-transcripts" / sid / (sid + ".jsonl")).read_bytes()
            if codex:
                paths = list((b.HOME / ".codex/sessions").glob("????/??/??/rollout-*-" + sid + ".jsonl"))
                if len(paths) != 1 or paths[0].resolve() != paths[0]:
                    raise RuntimeError("unexpected local rollout")
                with paths[0].open("rb") as stream:
                    original = stream.read(len(data))
            else:
                original = (b.VAULT / "vault/objects/sha256" / digest[:2] / digest).read_bytes()
            if b.sha(data) != digest or original != data:
                raise RuntimeError("local snapshot mismatch")
            total += len(data)
        print("verified:", len(expected), "sessions,", through, "chunks,", total,
              "bytes, remote head", tip, "restore.py SHA-256", b.sha(script))


if __name__ == "__main__":
    verify(codex=b.ROOT.name == "codex-continuity")
