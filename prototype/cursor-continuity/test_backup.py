"""Offline integration checks: synthetic UUIDs, throwaway age identity and local Git."""
import gzip
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

import backup as b


class BackupTest(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        root = Path(work.name).resolve()
        self.id = "12345678-1234-4234-8234-123456789012"
        self.other = "10000000-0000-4000-8000-000000000001"
        self.remote = root / "remote.git"
        self.key = root / "test.agekey"
        self.patch = patch.multiple(
            b, ROOT=root, VAULT=root / "vault", BARE=root / "bare.git",
            SOURCE=root / "agent-transcripts", INCOMING=root / "incoming",
            FIRST={self.id}, URL=str(self.remote))
        self.patch.start()
        self.addCleanup(self.patch.stop)
        offline = patch.object(b, "target", lambda: None)
        offline.start()
        self.addCleanup(offline.stop)
        for path in (b.SOURCE, b.INCOMING):
            path.mkdir()
        b.run("age-keygen", "-o", self.key)
        b.run("age-keygen", "-y", "-o", root / "recipient.txt", self.key)
        (root / "restore.py").write_bytes(b"synthetic helper")
        for scope, folder in (("cursor-rosetta", b.SOURCE), (b.SCOPE, b.INCOMING)):
            b.run(b.HOME / ".local/bin/chronicle", "observe-init", "--data-dir",
                  b.VAULT, "--scope", scope, "--path", folder)
        b.run("git", "init", "--bare", self.remote)
        self.src = self.write(self.id)
        self.inactive = self.write(self.other)
        b.git("init", "--bare", "--quiet", str(b.BARE))
        self.db = sqlite3.connect(root / "db")
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        b.initialize(self.db)

    def write(self, sid):
        path = b.SOURCE / sid / (sid + ".jsonl")
        path.parent.mkdir()
        path.write_bytes(b"synthetic \x00\xf0\xff\n")
        os.utime(path, (1, 1))
        return path

    def chunk(self, seq):
        data = b.run("git", "--git-dir", self.remote, "show",
                     f"{b.REF}:chunks/000000/{seq:012d}.age")
        self.assertTrue(data.startswith(b"age-encryption.org/v1\n"))
        raw = gzip.decompress(b.run("age", "-d", "-i", self.key, data=data))
        header, delta = raw.split(b"\n", 1)
        return json.loads(header), delta

    def test_incremental_and_scope(self):
        (self.src.parent / "subagents").mkdir()
        (self.src.parent / "subagents/test.jsonl").write_bytes(b"unrelated")
        (b.SOURCE / "00000000-0000-4000-8000-000000000099").symlink_to(self.src.parent)
        result = b.tick(self.db, True)
        self.assertEqual(result["errors"], [])
        self.assertEqual((result["sessions"], result["queued"]), (1, 0))
        self.assertEqual(self.chunk(1)[1], self.src.read_bytes())
        with patch.object(b, "run", side_effect=AssertionError("idle external call")):
            self.assertEqual(b.tick(self.db)["changes"], 0)
        original = self.src.read_bytes()
        self.src.write_bytes(original + b"added")
        self.assertEqual(b.tick(self.db)["queued"], 1)
        self.assertEqual(b.tick(self.db, True)["through"], 2)
        header, delta = self.chunk(2)
        self.assertEqual(header["previous"], b.sha(original))
        self.assertEqual(delta, b"added")
        self.src.write_bytes(b"rewrite")
        self.assertEqual(b.tick(self.db, True)["through"], 3)
        self.assertEqual(self.chunk(3)[0]["offset"], 0)
        self.assertEqual(self.chunk(3)[1], b"rewrite")
        self.inactive.write_bytes(b"resumed")
        self.write("00000000-0000-4000-8000-000000000088")
        self.assertEqual(b.tick(self.db)["sessions"], 3)
        self.assertEqual(b.tick(self.db)["changes"], 0)

    def test_offline_and_stop(self):
        with patch.object(b, "target", side_effect=PermissionError):
            status = b.tick(self.db, True)
        self.assertEqual(status["queued"], 1)
        self.assertEqual(status["status"], "error")
        self.src.write_bytes(b"new state")
        (b.ROOT / "PAUSE").touch()
        self.assertEqual(b.tick(self.db, True)["status"], "paused")
        (b.ROOT / "PAUSE").unlink()
        self.assertEqual(b.tick(self.db, True)["queued"], 0)
        self.assertEqual(self.chunk(2)[1], b"new state")
        config = b.VAULT / "config.json"
        data = json.loads(config.read_bytes())
        data["scopes"][0]["forgotten"] = True
        config.write_text(json.dumps(data))
        self.assertFalse(b.enabled())
        data["scopes"][0]["forgotten"] = False
        data["stopped"] = True
        config.write_text(json.dumps(data))
        self.assertFalse(b.enabled())

    def test_after_push_before_ack(self):
        git = b.git
        calls = []

        def fail(*args, **kwargs):
            if args[0] == "ls-remote":
                calls.append(1)
                if len(calls) == 2:
                    raise RuntimeError("simulated disconnect")
            return git(*args, **kwargs)

        with patch.object(b, "git", side_effect=fail):
            self.assertEqual(b.tick(self.db, True)["queued"], 1)
        self.assertEqual(b.tick(self.db, True)["queued"], 0)
        self.assertEqual(git("rev-list", "--count", "refs/heads/outbox"), "1")
        (b.ROOT / "recipient.txt").write_bytes(b"unexpected")
        with self.assertRaises(RuntimeError):
            b.tick(self.db)


if __name__ == "__main__":
    unittest.main()
