"""Synthetic, private, disposable cross-session tests. No real thread reads."""

import json
from pathlib import Path
import sqlite3
import tempfile
import time
import unittest
from unittest.mock import patch
import uuid
from loom import fleet_repository as fleet, service


def uid():
    return str(uuid.uuid4())


def put(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data))
    path.chmod(0o600)


def message(sid, turn, text, role="UserMessage", phase=None):
    return dict(
        type="event_msg",
        timestamp="2026-12-26T17:00:00.000Z",
        payload=dict(
            type="item_completed",
            thread_id=sid,
            turn_id=turn,
            item=dict(
                type=role,
                phase=phase,
                content=[
                    dict(type="text" if role == "UserMessage" else "Text", text=text)
                ],
            ),
        ),
    )


class Fleet(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = h = Path(tmp.name).resolve()
        self.here = uid()
        self.sid = uid()
        self.codex = h / ".codex"
        self.codex.mkdir()
        self.personal = h / "personal"
        self.db = sqlite3.connect(self.codex / "state_5.sqlite")
        self.addCleanup(self.db.close)
        self.db.execute("create table threads (" + fleet.FIELDS + ",title,name)")
        self.scopes = []
        self.current = self.add(self.here, "base")
        self.row = self.add(self.sid, "second")
        self.config = h / "fleet.json"
        put(
            self.config,
            dict(
                version=1,
                owner=fleet.owner(self.row),
                enabled=True,
                workspaces=["/base", "/second"],
                exclude=[],
            ),
        )
        put(
            self.personal / "policy.json",
            dict(version=1, workspaces=["/base", "/second"]),
        )
        for p in (
            patch.multiple(
                fleet, SETTINGS=self.config, PERSONAL=self.personal, CODEX=self.codex
            ),
            patch.object(fleet, "time_frame"),
        ):
            p.start()
            self.addCleanup(p.stop)
        self.path = Path(self.row["rollout_path"])
        self.records = [
            message(self.sid, "1", "previous prompt"),
            message(self.sid, "1", "previous response", "AgentMessage", "final_answer"),
            message(self.sid, "2", "new request"),
            message(
                self.sid, "2", "uncertain commentary", "AgentMessage", "commentary"
            ),
            dict(
                type="response_item",
                payload=dict(role="user", content="never reveal mirror"),
            ),
            message(self.sid, "2", "final result", "AgentMessage", "final_answer"),
        ]
        self.write()

    def add(self, sid, project, **overrides):
        path = (
            self.codex
            / "sessions/2026/12/26"
            / ("rollout-2026-12-26T01-00-00-" + sid + ".jsonl")
        )
        path.parent.mkdir(parents=True, exist_ok=True)
        row = dict(
            id=sid,
            rollout_path=str(path),
            created_at=1,
            updated_at=int(time.time()),
            archived=0,
            source="vscode",
            cwd="/" + project,
            history_mode="paginated",
            creator_user_id="user",
            creator_account_id="account",
            thread_source="user",
            attached_thread_parent_id=None,
            agent_path=None,
            agent_role=None,
        )
        row.update(overrides)
        self.db.execute(
            "insert into threads values (" + ",".join("?" for _ in row) + ",?,?)",
            tuple(row.values()) + ("Synthetic task", "Shared name"),
        )
        self.db.commit()
        self.scopes.append(
            dict(id="codex-v1-" + sid, path=str(path), stopped=False, forgotten=False)
        )
        self.save()
        return row

    def save(self):
        put(self.personal / "store/config.json", dict(scopes=self.scopes))

    def write(self):
        head = dict(type="session_meta", payload=self.row)
        self.path.write_text(
            "".join(json.dumps(x) + "\n" for x in [head] + self.records)
        )
        self.path.chmod(0o600)

    def test_cross_project_identity_and_policy(self):
        self.path = Path(self.current["rollout_path"])
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(
            json.dumps({"type": "session_meta", "payload": self.current})
            + "\n"
            + json.dumps(message(self.here, "1", "other prompt"))
            + "\n"
        )
        viewer = service.Loom()
        rooms = {r["id"]: r for r in viewer.read()["rooms"]}
        self.assertEqual(set(rooms), {self.sid, self.here})
        self.assertEqual(rooms[self.sid]["name"], rooms[self.here]["name"])
        self.assertEqual(rooms[self.sid]["workspace"], "/second")
        self.assertEqual(rooms[self.here]["prompt"], "other prompt")
        self.assertEqual(rooms[self.sid]["reply"], "final result")
        self.assertEqual(len(rooms[self.sid]["events"]), 4)
        put(self.personal / "policy.json", dict(version=1, workspaces=["/base"]))
        self.assertEqual([r["id"] for r in viewer.read()["rooms"]], [self.here])
        self.assertNotIn(self.sid, viewer.cache)
        with self.assertRaises(fleet.Refused):
            viewer.read((self.sid, 2, rooms[self.sid]["events"][0]["key"]))

    def test_owner_pauses_and_invalid_bindings(self):
        viewer = service.Loom()
        for overrides in [
            dict(archived=1),
            dict(agent_role="worker"),
            dict(creator_account_id="another"),
            dict(creator_user_id=None),
            dict(thread_source="worker"),
        ]:
            self.add(uid(), "base", **overrides)
        self.add(uid(), "outside")
        self.scopes[0]["forgotten"] = True
        self.save()
        self.assertEqual([r["id"] for r in viewer.read()["rooms"]], [self.sid])
        self.scopes[1]["stopped"] = True
        self.save()
        self.assertEqual(viewer.read()["rooms"], [])
        self.scopes[1]["stopped"] = False
        self.save()
        cfg = fleet.config(self.config)
        put(self.config, dict(cfg, exclude=[self.sid]))
        self.assertEqual(viewer.read()["rooms"], [])
        put(self.config, dict(cfg, enabled=False))
        with self.assertRaises(fleet.Refused):
            viewer.read()

    def test_source_mismatch(self):
        self.row["cwd"] = "/different"
        self.write()
        self.assertEqual(len(fleet.inventory(*fleet.controls())), 2)
        for r in service.Loom().read()["rooms"]:
            self.assertTrue(r["problem"])
            self.assertEqual(r["events"], [])
