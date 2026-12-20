import datetime as dt
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

import codex_backup as c


class Capture(unittest.TestCase):
    def test_scope_and_delta(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(c.b, "inventory", return_value=[]), \
                patch.object(c.b, "seal", side_effect=lambda x: x):
            base = Path(tmp).resolve()
            with patch.object(c.b, "ROOT", base):
                (base / "recipient.txt").write_text("test")
                db = sqlite3.connect(":memory:")
                db.row_factory = sqlite3.Row
                c.b.initialize(db)
            folder = base / "2026/12/18"
            folder.mkdir(parents=True)
            workspace = base / "project"
            start = dt.datetime.fromisoformat("2026-12-18T00:00:00-06:00")
            def sample(n, cwd, source="cli", day=18):
                sid = f"00000000-0000-4000-8000-{n:012}"
                path = folder / f"rollout-2026-12-18T12-00-00-{sid}.jsonl"
                meta = dict(id=sid, cwd=str(cwd), source=source,
                            timestamp=f"2026-12-{day}T06:00:00Z")
                path.write_text(json.dumps(dict(type="session_meta", payload=meta))+"\n")
                return path
            first = sample(1, workspace)
            sample(2, workspace / "repo", "vscode")
            sample(3, base / "project-other")
            sample(4, workspace, day=17)
            sample(5, workspace, {"subagent": {}})
            sample(6, workspace / "../other")
            linked = sample(7, workspace)
            linked.unlink()
            linked.symlink_to(first)
            def collect():
                return c.collect(db, base, workspace, start, 1000)
            self.assertEqual(collect(), (2, 2))
            self.assertEqual(collect(), (0, 2))
            with first.open("a") as stream:
                stream.write("more\n")
            self.assertEqual(collect(), (1, 2))
            self.assertEqual(db.execute("SELECT count(*) FROM chunks").fetchone()[0], 3)
