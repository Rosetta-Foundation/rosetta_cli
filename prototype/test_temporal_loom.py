"""Synthetic clock hook boundary, no provider, profiles or transcripts."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent


class ClockTest(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = Path(home.name).resolve()
        self.env = {"HOME": str(self.home), "PATH": os.defpath}
        self.root = self.home / "project with spaces"
        self.root.mkdir()
        self.store = self.home / ".local/share/rosetta/temporal-loom"
        for name in ("conductor.py", "temporal_loom.py"):
            shutil.copy(HERE / name, self.root)
        self.engine = self.home / "engine.py"
        self.engine.write_text("""
import json, sys
r=json.load(sys.stdin)
assert set(r)=={'schemaVersion','timeZone','now','previousPrompt','previousResponse'}
assert 'PRIVATE' not in str(r)
def gap(value):
    if not value: return dict(status='unknown')
    return dict(status='dated',elapsedMs=120000,calendarDays=1)
print(json.dumps(dict(schemaVersion='temporal/1',status='ok',now=r['now'],
 timeZone=r['timeZone'],offset='GMT-06:00',localDate='2026-12-21',weekday='Monday',
 localTime='00:01:00',previousPrompt=gap(r['previousPrompt']),previousResponse=gap(r['previousResponse']))))
""")

    def event(self, name="UserPromptSubmit", session="thread1", **extra):
        data = dict(hook_event_name=name, session_id=session, cwd=str(self.root),
                    prompt="PRIVATE", transcript_path="/PRIVATE", last_assistant_message="PRIVATE")
        data.update(extra)
        result = subprocess.run([sys.executable, "-I", "temporal_loom.py", sys.executable,
                                 str(self.engine), "America/Chicago"],
                                cwd=self.root, env=self.env, input=json.dumps(data),
                                capture_output=True, check=True, text=True, timeout=6)
        self.assertEqual(result.stderr, "")
        self.assertNotIn("PRIVATE", result.stdout)
        return json.loads(result.stdout).get("hookSpecificOutput", {}).get("additionalContext", "")

    def test_turn_pair_and_isolation(self):
        self.assertFalse(self.event("Stop"))
        self.assertEqual(self.event().count("unknown"), 2)
        self.assertFalse(self.event("Stop"))
        path, = self.store.glob("*.json")
        stored = path.read_text()
        self.assertEqual(set(json.loads(stored)), {"prompt", "stop"})
        self.assertNotIn("PRIVATE", stored)
        self.assertNotIn("thread1", path.name)
        self.assertEqual(path.stat().st_mode & 0o077, 0)
        self.assertFalse(self.event("Stop"))
        self.assertEqual(path.read_text(), stored)
        self.assertEqual(self.event(session="thread2").count("unknown"), 2)
        self.assertEqual(self.event().count("local date delta +1"), 2)
        self.assertIn("Previous response stop: unknown", self.event())
        self.assertFalse(self.event("SessionEnd"))
        self.assertFalse(path.exists())
        self.assertEqual(len(list(self.store.glob("*.json"))), 1)

    def test_scope_and_failure(self):
        for extra in (dict(agent_id="agent"), dict(session="../bad"), dict(cwd="/other")):
            self.assertFalse(self.event(**extra))
        self.assertFalse(self.store.exists())
        self.engine.unlink()
        self.assertIn("unavailable", self.event())
        self.store.chmod(0o755)
        self.assertFalse(self.event())
