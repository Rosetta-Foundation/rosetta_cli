"""Disposable local viewer tests. No transcript or live credentials needed."""

import http.client
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from loom import server as s, service


class HTTP(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        run = patch.object(s, "RUN", Path(temp.name).resolve())
        run.start()
        self.addCleanup(run.stop)
        self.web = s.Server(port=0)
        threading.Thread(
            target=self.web.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        ).start()
        self.addCleanup(self.web.server_close)
        self.addCleanup(self.web.shutdown)

    def get(self, path, method="GET", **headers):
        conn = http.client.HTTPConnection(s.HOST, self.web.server_port, timeout=3)
        try:
            conn.request(method, path, headers=headers)
            res = conn.getresponse()
            self.assertIn("no-store", res.headers["Cache-Control"])
            self.assertIn(
                "frame-ancestors 'none'", res.headers["Content-Security-Policy"]
            )
            return res.status, res.read()
        finally:
            conn.close()

    def test_hosts(self):
        self.assertEqual(self.web.server_address[0], "127.0.0.1")
        with patch.object(self.web.loom, "read", side_effect=AssertionError):
            self.assertEqual(self.get("/")[0], 200)
            for path in (
                "/api/rooms",
                "/api/stream/0",
                "/api/turn/id/1/123",
                "/../fleet.py",
                "/ticket",
            ):
                self.assertEqual(self.get(path)[0], 403)
            for bad in [
                dict(Host="unrelated.invalid"),
                dict(Origin="https://elsewhere.invalid"),
                {"Sec-Fetch-Site": "cross-site"},
            ]:
                self.assertEqual(
                    self.get(
                        "/api/rooms", Authorization="Bearer " + self.web.secret, **bad
                    )[0],
                    403,
                )

    def test_dashboard_never_reads_history(self):
        cfg = s.RUN / "desktop.json"
        page = s.RUN / "document.html"
        page.write_text("<title>Example</title>")
        page.chmod(0o600)
        cfg.write_text(
            json.dumps(
                dict(
                    version=1,
                    tools=dict(
                        docs=dict(title="Guide", description="Demo", path=str(page)),
                        unknown=dict(
                            title="Other",
                            description="Unavailable",
                            path="/tmp/unknown",
                        ),
                    ),
                )
            )
        )
        cfg.chmod(0o600)
        auth = dict(Authorization="Bearer " + self.web.secret)
        with patch.object(s.tools, "CONFIG", cfg), patch.object(
            s.fleet, "HOME", s.RUN
        ), patch.object(self.web.loom, "read") as read, patch.object(
            s.tools.subprocess, "run"
        ) as launch:
            for path in [
                "/bridge",
                "/bridge.svg",
                "/bridge.css",
                "/bridge.js",
                "/access.js",
                "/mark.svg",
                "/app.js",
                "/style.css",
            ]:
                self.assertEqual(self.get(path)[0], 200)
            self.assertEqual(self.get("/api/tools")[0], 403)
            code, body = self.get("/api/tools", **auth)
            self.assertEqual(code, 200)
            self.assertNotIn(str(page), body.decode())
            self.assertEqual(
                [t["kind"] for t in json.loads(body)], ["document", "unavailable"]
            )
            for key, status in [("docs", 403), ("unknown", 409), ("other", 409)]:
                headers = {} if status == 403 else auth
                self.assertEqual(
                    self.get("/api/tools/" + key, "POST", **headers)[0], status
                )
            launch.assert_not_called()
            self.assertEqual(self.get("/api/tools/docs", "POST", **auth)[0], 204)
            self.assertEqual(launch.call_args.args[0], ["/usr/bin/open", str(page)])
            cfg.chmod(0o644)
            self.assertEqual(self.get("/api/tools/docs", "POST", **auth)[0], 409)
            launch.assert_called_once()
            read.assert_not_called()

    def test_ticket(self):
        header = {"X-Loom-Ticket": "test"}
        for age, want in [(1000, 403), (0, 200)]:
            f = s.RUN / "ticket"
            f.write_text(
                json.dumps(
                    dict(
                        ticket="test",
                        created=time.time() - age,
                        instance=self.web.instance,
                    )
                )
            )
            f.chmod(0o600)
            status, token = self.get("/unlock", "POST", **header)
            self.assertEqual(status, want)
        self.assertEqual(self.get("/unlock", "POST", **header)[0], 403)
        with patch.object(self.web.loom, "read", return_value={"rooms": []}):
            self.assertEqual(
                self.get("/api/rooms", Authorization="Bearer " + token.decode())[0], 200
            )
            self.assertEqual(
                self.get("/../server.py", Authorization="Bearer " + token.decode())[0],
                404,
            )


def msg(i, kind, text):
    return dict(
        ref=dict(line=i, sha256="a" * 64),
        role=kind,
        text=text,
        time="2026-12-26T18:00:00Z",
        truncated=False,
    )


class Reader(unittest.TestCase):
    def setUp(self):
        self.row = dict(
            id="room",
            cwd="/sample/one",
            label="Synthetic",
            rollout_path="orig",
            history_mode="paginated",
            creator_user_id="u",
            creator_account_id="a",
        )
        self.turn = dict(
            request=msg(1, "user", "Question"),
            earlierReplies=[msg(2, "assistant", "Earlier")],
            reply=msg(3, "assistant", "Latest"),
            state="ended",
        )
        self.loom = s.Loom()
        self.policy = ("valid", [self.row])
        for p in (
            patch.object(service, "signature", return_value="sig"),
            patch.object(s.fleet, "time_frame"),
            patch.object(service, "view", return_value=([self.turn], False)),
        ):
            p.start()
            self.addCleanup(p.stop)

    def test_scoped_history(self):
        with patch.object(service, "scope", return_value=self.policy):
            room = self.loom.read()["rooms"][0]
            self.assertEqual(room["reply"], "Latest")
            self.assertEqual([e["n"] for e in room["events"]], [1, 2, 3])
            self.assertNotIn("excerpt", room["events"][0])
            self.assertEqual(
                self.loom.read(hours=0)["rooms"][0]["events"][1]["excerpt"], "Earlier"
            )
            self.assertEqual(len(self.loom.read(("room", 2, "a" * 16))["messages"]), 3)
            for key in [("room", 2, "b" * 16), ("other", 2, "a" * 16)]:
                with self.assertRaises(s.fleet.Refused):
                    self.loom.read(key)

    def test_revocation(self):
        with patch.object(service, "scope", side_effect=[self.policy, ("revoked", [])]):
            with self.assertRaises(s.fleet.Refused):
                self.loom.read()
            self.assertFalse(self.loom.cache)

    def test_refresh(self):
        with patch.object(service, "scope", return_value=self.policy):
            self.loom.read()
            with patch.object(service, "view") as getter:
                self.loom.read()
                getter.assert_not_called()
                getter.return_value = ([], False)
                with patch.object(service, "signature", return_value="changed"):
                    self.assertEqual(self.loom.read()["rooms"][0]["events"], [])
            self.loom.last_use -= 92
            self.loom.release()
            self.assertFalse(self.loom.cache)


if __name__ == "__main__":
    unittest.main()
