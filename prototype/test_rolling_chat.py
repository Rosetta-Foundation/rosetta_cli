"""Offline rolling-chat tests. Never inherit a provider, login, or real home."""
import asyncio
import io
import json
import os
import pty
import re
import select
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
import rolling_chat as rc


class LocalCase(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = Path(home.name).resolve()
        env = patch.dict(os.environ, {"HOME": str(self.home), "PATH": str(self.home)}, clear=True)
        env.start()
        self.addCleanup(env.stop)

    def cli(self, *args):
        return subprocess.run([str(ROOT / "rosetta"), *args], cwd=self.home,
                              capture_output=True, text=True, timeout=8)

    def test_private_journal_and_offline_recovery(self):
        message = "multiline 🖖🏻\n\nbefore a correction"
        with rc.journal(host="codex", seed="private") as (sid, db, _):
            with redirect_stdout(io.StringIO()):
                rc.Conversation(db, "", 4096, []).accept(message)
            with self.assertRaises(BlockingIOError):
                with rc.journal(sid, host="codex"):
                    self.fail("parallel writer")
        folder = self.home / ".local/share/rosetta/rolling"
        self.assertEqual(folder.stat().st_mode & 0o777, 0o700)
        self.assertEqual((folder / (sid + ".sqlite3")).stat().st_mode & 0o777, 0o600)
        export = self.cli("history", sid, "--turn", "1")
        self.assertEqual(json.loads(export.stdout)["user"], message)
        self.assertNotIn("private", export.stdout)
        with rc.journal(sid, host="codex") as (_, db, seed):
            self.assertEqual(seed, "private")
            self.assertTrue(rc.Conversation(db, seed, 4096, []).paused)
        with self.assertRaises(ValueError):
            with rc.journal(sid, host="claude"):
                self.fail("wrong host")
        self.assertNotEqual(self.cli("history", "../escape").returncode, 0)
        self.assertNotEqual(self.cli("history", sid, "--turn", "123").returncode, 0)

    def test_host_preview_no_calls_or_journal(self):
        for host, binary in (("cursor", "agent"), ("claude", "claude"), ("codex", "codex")):
            fake = self.home / binary
            fake.write_text("#!/bin/sh\nexit 80\n")
            fake.chmod(0o700)
            result = self.cli("chat", "--rolling", "--host", host, "--model", "test",
                              "--resume", "--dry-run")
            info = json.loads(result.stdout)
            self.assertEqual(info["input"], "stdin")
            self.assertEqual(info["argv"][0], str(fake))
            self.assertIn("test", info["argv"])
            self.assertTrue(info["privateBookmark"])
        self.assertFalse((self.home / ".local").exists())
        for args in (["--session", "test"], ["--rolling", "--window-bytes", "255"],
                     ["--rolling", "--session", "abc", "--resume"], ["--rolling"]):
            self.assertNotEqual(self.cli("chat", "--host", "codex", *args).returncode, 0)

    def test_rollover_is_bounded_and_pins_and_originals_survive(self):
        with rc.journal(host="codex") as (sid, db, _):
            for n in range(150):
                db.execute("INSERT INTO turns(user,assistant) VALUES (?,?)",
                           (f"question {n}", f"answer {n}" + "🪨" * 125))
            room = rc.Conversation(db, "", 4096, [])
            with redirect_stdout(io.StringIO()):
                room.accept("/pin 8")
            prompt, body = asyncio.run(room.request("latest correction"))
            self.assertLessEqual(len(prompt.encode()), 4096)
            self.assertEqual(body["current"], "latest correction")
            self.assertEqual(body["recent"][-1]["id"], 150)
            self.assertEqual(body["pins"][0]["user"], "question 7")
            self.assertGreater(body["omitted"], 0)
            self.assertEqual(sum(len(body[k]) for k in ("recent", "excerpts", "pins"))
                             + body["omitted"], 150)
            with self.assertRaises(ValueError):
                asyncio.run(room.request("🪨" * 2000))
        recovered = self.cli("history", sid)
        self.assertEqual(len(recovered.stdout.splitlines()), 150)
        self.assertEqual(json.loads(recovered.stdout.splitlines()[34])["assistant"],
                         "answer 34" + "🪨" * 125)

    def test_pause_retry_skip_and_no_unintended_resend(self):
        with rc.journal(host="cursor") as (_, db, _):
            room = rc.Conversation(db, "", 4096, [])
            sent = []

            async def failing(command, text):
                sent.append(text)
                raise RuntimeError("failed")

            async def check():
                worker = asyncio.create_task(room.worker())
                room.accept("first")
                room.accept("second")
                for action, expected in [("/retry", 1), ("/skip", 2), ("/quit", 3)]:
                    while not room.paused:
                        await asyncio.sleep(0)
                    self.assertEqual(len(sent), expected)
                    room.accept(action)
                await worker

            with patch.object(rc, "answer", failing), redirect_stdout(io.StringIO()):
                asyncio.run(asyncio.wait_for(check(), 5))
            self.assertEqual(sent[0], sent[1])
            self.assertNotIn("first", sent[2])
            self.assertEqual(room.pending(), (2, "second"))

    def test_accepts_input_during_compaction_and_discards_stale_plan(self):
        with rc.journal(host="claude") as (_, db, _):
            db.execute("INSERT INTO turns(user,assistant) VALUES ('a','b')")
            room = rc.Conversation(db, "", 4096, [])
            started, release = threading.Event(), threading.Event()
            revisions = []

            def blocked(rows, *args):
                revisions.append(rows[0][-1])
                started.set()
                if not release.wait(4):
                    raise AssertionError("rollover blocked the input loop")
                return "", {}

            async def check():
                pending = asyncio.create_task(room.prepare())
                try:
                    self.assertTrue(await asyncio.to_thread(started.wait, 2))
                    room.accept("correction")
                    room.accept("/pin 1")
                    self.assertEqual(room.pending(), (2, "correction"))
                finally:
                    release.set()
                version, _ = await pending
                self.assertEqual(version, room.revision)

            with patch.object(rc, "window", blocked), redirect_stdout(io.StringIO()):
                asyncio.run(check())
            self.assertEqual(revisions, [0, 1])

    def test_interactive_queue_while_host_blocked(self):
        script = self.home / "codex"
        script.write_text("""#!/usr/bin/python3 -I
import json, socket, sys
from pathlib import Path
home = Path.home()
request = sys.stdin.read()
assert 'message-A' not in str(sys.argv)
packet = json.loads(request.splitlines()[-1])
if packet['current'] == 'message-A':
    with socket.socket(socket.AF_UNIX) as gate:
        gate.settimeout(8)
        gate.connect(str(home / 'gate'))
        assert gate.recv(1) == b'!'
else:
    assert packet['recent'][-1]['assistant'] == 'first reply' + chr(10)
print('first reply' if packet['current'] == 'message-A' else 'second reply')
""")
        script.chmod(0o700)
        server = socket.socket(socket.AF_UNIX)
        self.addCleanup(server.close)
        server.settimeout(6)
        server.bind(str(self.home / "gate"))
        server.listen(1)
        master, slave = pty.openpty()
        self.addCleanup(os.close, master)
        self.addCleanup(os.close, slave)
        child = subprocess.Popen(
            [str(ROOT / "rosetta"), "chat", "--rolling", "--host", "codex"],
            cwd=self.home, stdin=slave, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        )
        seen = bytearray()

        def until(marker):
            while marker not in seen:
                self.assertTrue(select.select([child.stdout], [], [], 6)[0], seen)
                data = os.read(child.stdout.fileno(), 4096)
                self.assertTrue(data, seen)
                seen.extend(data)

        try:
            until(b"/quit")
            os.write(master, b"message-A\n")
            until(b"Queued #1")
            with server.accept()[0] as gate:
                os.write(master, b"message-B\n/window\n")
                until(b"Queued #2")
                until(b"bytes")
                self.assertNotIn(b"first reply", seen)
                gate.sendall(b"!")
            until(b"second reply")
            os.write(master, b"/show 1\n/pin 1\n/unpin 1\n/quit\n")
            until(b"unpin #1")
            self.assertEqual(child.wait(timeout=5), 0)
            sid = re.search(rb"session ([0-9a-f]{32})", seen)[1].decode()
            self.assertEqual(len(self.cli("history", sid).stdout.splitlines()), 2)
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
            child.stdout.close()


if __name__ == "__main__":
    unittest.main()
