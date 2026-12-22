"""Synthetic launch, recovery, privacy and live Chronicle executable checks."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from conductor_demo import observe
from test_conductor_mcp import exchange

HERE = Path(__file__).resolve().parent
ENGINE = os.getenv("SYNTHETIC_CHRONICLE_CLI")
NODE = shutil.which("node")


class Fixture(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.env = {"HOME": str(self.home), "PATH": os.defpath}
        self.root = self.home / "workspace with spaces"
        self.root.mkdir()
        self.store = self.home / ".local/share/rosetta/conductor-fixture"
        self.store.mkdir(mode=0o700, parents=True)
        (self.store / "vault").mkdir(mode=0o700)
        for name in ("rosetta", "conductor.py"):
            shutil.copy(HERE / name, self.root)
        self.policy = self.store / "policy.json"
        self.settings = dict(mode="synthetic-only", workspace=str(self.root), scopes=["pilot"],
                             selectors=["blue lantern"], backend="recall/1",
                             node=sys.executable, cli=str(self.home / "fake.py"))
        self.configure()

    def configure(self):
        self.policy.write_text(json.dumps(self.settings))
        self.policy.chmod(0o600)

    def run_cli(self, *args):
        return subprocess.run([sys.executable, "-I", str(self.root / "rosetta"), *args],
                              env=self.env, cwd=self.home, check=True, text=True,
                              capture_output=True, timeout=8).stdout

    def event(self, source, session="consumer", **overrides):
        name = "UserPromptSubmit" if source == "prompt" else "SessionStart"
        data = dict(hook_event_name=name, session_id=session, source=source,
                    cwd=str(self.root), prompt="SECRET_PROMPT", transcript_path="/never/open")
        data.update(overrides)
        result = subprocess.run([sys.executable, "-I", "conductor.py", "hook"],
                                input=json.dumps(data), cwd=self.root, env=self.env, timeout=6,
                                text=True, check=True, capture_output=True)
        self.assertFalse(result.stderr)
        output = json.loads(result.stdout).get("hookSpecificOutput", {})
        if output:
            self.assertEqual(output["hookEventName"], name)
        text = output.get("additionalContext", "")
        self.assertLessEqual(len(text.encode()), 4096)
        self.assertNotIn("SECRET_PROMPT", text)
        return text


class HookTest(Fixture):
    def setUp(self):
        super().setUp()
        self.fake = Path(self.settings["cli"])
        self.fake.write_text("""
import json,sys
from pathlib import Path
p = Path(__file__).parent
req = json.load(sys.stdin)
assert 'SECRET_PROMPT' not in str(req)
assert req['selectors'] == ['blue lantern'] and req['scopes'] == ['pilot']
assert req['dataDir'] == str(p / '.local/share/rosetta/conductor-fixture/vault')
items = []
for n in range(14):
    event = '%064x' % n
    if event in req['seen']: continue
    items.append(dict(source='cursor', eventId=event, marker=None, role='assistant',
        branch='unknown', eventTime=None, eventTimeStatus='unknown',
        excerpt='blue lantern %d ' % n + '雪'*180, excerptTruncated=False,
        ref=dict(kind='vault-node',scopeId='pilot', conversationId='session-%d' % n,
                 observationId='o',contentHash='a'*64,nodeId='n')))
print(json.dumps(dict(schemaVersion='recall/1', status='ok', evidence=items[:8])))
""")

    def test_real_launcher_and_config(self):
        host = self.home / "codex"
        host.write_text('#!/bin/sh\npwd\nprintf "args=%s" "$*"\n')
        host.chmod(0o700)
        self.env["PATH"] = str(self.home) + ":" + os.defpath
        self.assertEqual(self.run_cli(), str(self.root) + "\nargs=")
        config = self.run_cli("context", "config")
        self.assertIn("mcp_servers.chronicle", config)
        self.assertIn("startup|resume|compact", config)
        self.assertIn("UserPromptSubmit", config)
        self.assertNotIn("bypass", config)
        self.assertFalse((self.root / ".codex").exists())

    def test_budget_cursor_isolation_and_recovery(self):
        first = self.event("startup", "session-0")
        self.assertNotIn("blue lantern 0 ", first)
        self.assertIn("blue lantern 1 ", first)
        self.assertIn("partial", first)
        pages = [first] + [self.event("prompt", "session-0") for _ in range(6)]
        self.assertEqual(pages[-1], "")
        for n in range(1, 14):
            self.assertEqual("".join(pages).count("blue lantern %d " % n), 1)
        self.assertEqual(self.event("compact", "session-0"), first)
        self.assertEqual(self.event("resume", "session-0"), first)
        self.assertIn("blue lantern 0 ", self.event("prompt", "new"))
        metrics = self.run_cli("context", "status")
        self.assertIn("estimatedTokens", metrics)
        self.assertIn("elapsedMs", metrics)
        self.assertNotIn("session-0", metrics)
        for path in self.store.glob("*.json"):
            self.assertEqual(path.stat().st_mode & 0o077, 0)
            if path != self.policy:
                self.assertNotIn("blue lantern", path.read_text())
                self.assertNotIn("SECRET_PROMPT", path.read_text())

    def test_disabled_invalid_foreign_and_withheld(self):
        for source in ("fork", "clear", "other"):
            self.assertFalse(self.event(source))
        self.assertFalse(self.event("startup", cwd="/wrong"))
        self.assertFalse(self.event("prompt", agent_id="child"))
        self.assertFalse(self.event("prompt", "../path"))
        self.policy.chmod(0o644)
        self.assertFalse(self.event("startup"))
        self.configure()
        self.assertTrue(self.event("startup"))
        self.fake.write_text('print(\'{"schemaVersion":"recall/1","status":"withheld"}\')')
        self.assertFalse(self.event("prompt"))
        self.assertFalse(list(self.store.glob("?" * 64 + ".json")))
        self.fake.write_text("print('SECRET_ERROR')")
        unavailable = self.event("prompt")
        self.assert_coverage_notice(unavailable)
        self.assertIn("unavailable", unavailable)
        self.assertNotIn("SECRET_ERROR", self.run_cli("context", "status"))
        self.policy.unlink()
        self.assertFalse(self.event("startup"))

    def test_reject_out_of_scope_and_revoked_in_flight(self):
        src = self.fake.read_text()
        self.fake.write_text(src.replace("scopeId='pilot'", "scopeId='other'"))
        self.assert_coverage_notice(self.event("startup"))
        self.fake.write_text(src + "\nPath(%r).unlink()" % str(self.policy))
        self.assertFalse(self.event("startup"))

    def assert_coverage_notice(self, text):
        self.assertTrue(text)
        self.assertLessEqual(len(text.encode()), 512)
        for banned in ("SECRET_PROMPT", "SECRET_ERROR", "blue lantern", "transcript",
                       str(self.home), str(self.root), "consumer"):
            self.assertNotIn(banned, text)
        return text
    def test_hook_coverage_notice_and_quiet_empty(self):
        for status, code, expected in (("ok", 0, ""), ("partial", 2, "partial"),
                                        ("partial", 0, "unavailable")):
            payload = dict(schemaVersion="recall/1", status=status, evidence=[])
            self.fake.write_text("print(%r)\nraise SystemExit(%d)" % (json.dumps(payload), code))
            text = self.event("prompt")
            if expected:
                self.assertIn(expected, self.assert_coverage_notice(text))
                self.assertIn('"bytes":' + str(len(text.encode())), self.run_cli("context", "status").replace(" ", ""))
            else:
                self.assertEqual(text, "")

    def test_missing_reader_is_not_an_empty_search(self):
        payload = dict(schemaVersion="recall/1", status="withheld", limitations=["codex-unavailable"])
        self.fake.write_text("print(%r)\nraise SystemExit(1)" % json.dumps(payload))
        self.assertIn("unavailable", self.assert_coverage_notice(self.event("prompt")))

    def test_timeout_preserves_cursor(self):
        self.event("startup")
        cursor, = self.store.glob("?" * 64 + ".json")
        before = cursor.read_bytes()
        self.fake.write_text("import time; time.sleep(3)")
        self.assertIn("timeout", self.assert_coverage_notice(self.event("prompt")))
        self.assertEqual(cursor.read_bytes(), before)
        self.assertIn("timeout", self.run_cli("context", "status"))

    def test_end_discards_consumer_cursor(self):
        first = self.event("startup")
        self.assertNotEqual(first, self.event("prompt"))
        self.assertFalse(self.event("end", hook_event_name="SessionEnd"))
        self.assertEqual(first, self.event("prompt"))

    def test_vault_changes_during_read(self):
        self.fake.write_text(self.fake.read_text() + """
Path(req["dataDir"],"config.json").write_text("{}")
""")
        self.assertFalse(self.event("startup"))
        self.assertIn("withheld", self.run_cli("context", "status"))

    def test_mcp_never_advances_hook_state(self):
        output = exchange(self.root, self.home, self.root / "conductor.py")
        self.assertIn("blue lantern 0 ", str(output[3]))
        self.assertIn("blue lantern 0 ", self.event("prompt"))


@unittest.skipUnless(ENGINE and NODE, "set SYNTHETIC_CHRONICLE_CLI to an absolute built cli.js")
class ChronicleTest(Fixture):
    def test_cross_session(self):
        self.settings.update(cli=ENGINE, node=NODE,
                             backend=os.getenv("SYNTHETIC_BACKEND", "context-packet/1"))
        self.configure()
        observe(self.home, ENGINE, "alpha", "Decision: blue lantern goes west.")
        observe(self.home, ENGINE, "beta", "Unrelated")
        observe(self.home, ENGINE, "hidden", "blue lantern NEVER", "other")
        first = self.event("startup")
        self.assertIn("goes west", first)
        self.assertNotIn("NEVER", first)
        self.assertNotIn("Unrelated", first)
        self.assertEqual("", self.event("prompt"))
        observe(self.home, ENGINE, "gamma", "Correction: blue lantern goes east.")
        update = self.event("prompt")
        self.assertIn("goes east", update)
        self.assertNotIn("goes west", update)
        self.assertIn("goes east", self.event("compact"))
        self.assertIn("goes west", self.event("resume"))
        self.assertIn("goes east", str(exchange(self.root, self.home, self.root / "conductor.py")[3]))
        subprocess.run([NODE, ENGINE, "forget-scope", "--data-dir", str(self.store / "vault"),
                        "--scope", "pilot"], env=self.env, cwd=self.home, check=True,
                       stdout=subprocess.PIPE, timeout=8)
        self.assertFalse(self.event("compact"))
        self.assertIn("withheld", self.run_cli("context", "status"))
