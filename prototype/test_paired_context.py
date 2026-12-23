import json
import sys
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch
import paired_context as pc


class PairTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = Path(tmp.name).resolve()
        p = patch.multiple(pc, STORE=self.store, ROOT=Path.cwd())
        p.start()
        self.addCleanup(p.stop)
        self.a, self.b = str(uuid.uuid4()), str(uuid.uuid4())
        self.data = dict(cwd=str(Path.cwd()), session_id=self.b, hook_event_name="UserPromptSubmit")
        (self.store / "vault").mkdir(mode=0o700)
        (self.store / "vault/config.json").write_text("{}")
        self.note = dict(source="codex", role="user", excerpt="blue lantern",
                         ref=dict(conversationId=self.a, scopeId="codex-v1-"+self.a))
        def fetch(p, seen, store):
            self.assertEqual(p["scopes"], ["codex-v1-"+self.a])
            return "ok", [(pc.digest(self.note), self.note)]
        mock = patch.object(pc, "fetch", fetch)
        mock.start()
        self.addCleanup(mock.stop)
        self.policy = dict(workspace=str(Path.cwd()), mode="paired-codex-v1",
                           rooms=[self.a, self.b], selectors=["blue lantern"],
                           cli=sys.executable, node=sys.executable)
        self.path = self.store / pc.POLICY
        self.save()

    def save(self):
        self.path.write_text(json.dumps(self.policy))
        self.path.chmod(0o600)

    def test_pair(self):
        for override in (dict(agent_id="child"), dict(cwd="/"), dict(session_id=str(uuid.uuid4())),
                         dict(hook_event_name="SessionStart", source="fork")):
            self.assertFalse(pc.deliver({**self.data, **override}))
        out = pc.deliver(self.data, True)
        self.assertIn("blue lantern", out)
        self.assertNotIn("self", out)
        self.assertEqual(out, pc.deliver(self.data))
        self.assertFalse(pc.deliver(self.data))
        self.note["excerpt"] = "correction"
        self.save()
        self.assertIn("correction", pc.deliver(self.data))
        for event in ("compact", "resume"):
            self.assertIn("correction", pc.deliver(dict(self.data, hook_event_name="SessionStart", source=event)))
        pc.deliver(dict(self.data, hook_event_name="SessionEnd"))
        self.assertIn("correction", pc.deliver(self.data))

    def test_reject(self):
        self.path.chmod(0o644)
        with self.assertRaises(ValueError):
            pc.load()
        self.save()
        self.note["excerpt"] = "🪨" * 1100
        self.assertFalse(pc.deliver(self.data))
        self.policy["rooms"][1] = self.a
        self.save()
        with self.assertRaises(ValueError):
            pc.load()
        self.path.rename(self.store / "other")
        self.path.symlink_to("other")
        with self.assertRaises(OSError):
            pc.load()


    def test_revocation(self):
        self.note["ref"]["conversationId"] = self.b
        with self.assertRaises(ValueError):
            pc.deliver(self.data)
        self.note["ref"]["conversationId"] = self.a
        def revoke(*args):
            self.path.unlink()
            return "ok", [(pc.digest(self.note), self.note)]
        with patch.object(pc, "fetch", revoke), self.assertRaises(FileNotFoundError):
            pc.deliver(self.data)

    def test_pause(self):
        with patch.object(pc.subprocess, "run") as run:
            pc.pause()
            self.assertEqual(run.call_count, 2)
            self.assertFalse(self.path.exists())
            pc.capture()
            self.assertEqual(run.call_count, 2)
            with self.assertRaises(FileNotFoundError):
                pc.deliver(self.data)
