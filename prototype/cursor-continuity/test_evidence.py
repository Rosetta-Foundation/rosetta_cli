"""Offline coverage of scope, deduplication, quota, SQLite and evidence commits."""
from pathlib import Path
import json
import sqlite3
import unittest
from unittest.mock import patch

import archive_parts as a
import backup as b
import evidence as e
import recover_evidence as recover
import sources as s
import test_backup


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        self.base = test_backup.BackupTest()
        self.base.setUp()
        self.addCleanup(self.base.doCleanups)
        self.sid = self.base.id
        self.base.db.close()
        (b.ROOT / "db").rename(b.ROOT / "queue.sqlite")
        self.db = a.connect()
        self.addCleanup(self.db.close)
        (b.ROOT / "recover_evidence.py").write_bytes(b"synthetic")

    def test_scope(self):
        def extract(text, role="user"):
            return list(s.extract(self.sid, json.dumps(dict(role=role, message=dict(
                content=[dict(type="text", text=text)]))).encode()))

        path = b.HOME / "Desktop/test file.mov"
        asset = b.SOURCE.parent / "assets/fixture.jpg"
        pre = f"[Image]\n<image_files>\n1. {asset}\n</image_files>\n"
        q = f"<user_query>\n'{path}'\nhttps://example.org/x\n</user_query>"
        self.assertEqual([r["kind"] for r in extract(pre + q)], ["upload", "shared", "url"])
        self.assertEqual(extract(pre + q, "assistant"), [])
        self.assertEqual(extract("<system_notification>" + q + "</system_notification>"), [])
        self.assertEqual(extract(f"<user_query>```\n'{path}'\n```</user_query>"), [])
        self.assertEqual(extract(f"<user_query>Read '{path}'</user_query>"), [])
        self.assertTrue(s.authorized(path, "shared"))
        self.assertTrue(s.authorized(asset, "upload"))
        for p in (path.parent / ".env", path.parent / "private_key.txt",
                  path.parent / "secret.pdf", b.HOME / "projects/not-shared.png"):
            self.assertFalse(s.authorized(p, "shared"))
        symlink = b.ROOT / "link"
        symlink.symlink_to(self.base.src)
        with self.assertRaises(OSError):
            s.safe_open(symlink)

    def test_quota_and_dedup(self):
        with patch.object(a, "LARGE", 1):
            for _ in range(2):
                with self.base.src.open("rb") as f:
                    digest, size = a.archive(self.db, f)
        self.assertEqual(self.db.execute("SELECT count(*) FROM parts").fetchone()[0], 1)
        e.save(self.db, "a", dict(sha256=digest, size=size, session=self.sid, status="stored"))
        with patch.object(a, "LIMIT", 1), patch.object(a, "lfs") as push:
            self.assertTrue(a.upload(self.db))
            push.assert_not_called()
            self.assertEqual(e.manifest(self.db)["links"][0]["status"], "local-only")
        with patch.object(a, "lfs") as push:
            self.assertFalse(a.upload(self.db))
            cost = a.usage(self.db)
            self.assertGreater(cost, 0)
            self.assertFalse(a.upload(self.db))
            self.assertEqual(a.usage(self.db), cost)
            self.assertEqual(push.call_count, 1)

    def test_snapshot_and_recovery(self):
        db_path = b.ROOT / "source.db"
        active = sqlite3.connect(db_path)
        self.addCleanup(active.close)
        active.execute("PRAGMA journal_mode=WAL")
        active.execute("CREATE TABLE notes(t TEXT)")
        active.execute("INSERT INTO notes VALUES('committed')")
        active.commit()
        active.execute("INSERT INTO notes VALUES('not committed')")
        digest, size = e.database(self.db, db_path)
        e.save(self.db, "test", dict(session=self.sid, kind="sqlite", sha256=digest, size=size))
        index = e.manifest(self.db)
        # First create a transcript commit in the isolated bare repository.
        q = sqlite3.connect(b.ROOT / "queue.sqlite")
        self.addCleanup(q.close)
        q.row_factory = sqlite3.Row
        b.record(q, self.sid, "a", b"message", None, 10)
        b.flush(q)
        e.publish(self.db, index)
        with patch.object(b, "git", side_effect=AssertionError("duplicate commit")):
            e.publish(self.db, index)
        checkout = b.ROOT / "copy"
        b.run("git", "clone", "-b", b.REF.split("heads/")[1], self.base.remote, checkout)
        result = b.ROOT / "restored"
        recover.recover(str(checkout), str(self.base.key), str(result), False)
        recovered = sqlite3.connect(result / "objects" / digest)
        self.addCleanup(recovered.close)
        self.assertEqual(recovered.execute("SELECT * FROM notes").fetchall(), [("committed",)])


if __name__ == "__main__":
    unittest.main()
