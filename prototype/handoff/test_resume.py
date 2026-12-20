"""Synthetic handoff checks. No real notebook or chat content is read."""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from resume import EXCERPT, LIMIT, digest, locate, resume


def turn(text, role="user", timestamp=True):
    prefix = "<timestamp>noon</timestamp>\n" if timestamp else ""
    body = prefix + "<user_query>" + text + "</user_query>"
    message = {"content": [{"type": "text", "text": body}]}
    return json.dumps({"role": role, "message": message}).encode() + b"\n"


class Handoff(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        self.source = root / "transcripts"
        self.note = root / "note.md"
        self.note.write_text(
            "# Test\n## Resume here\nEarlier reading [B1:1] [B2:1]\n"
            "## Details\nContinuation anchors: [B1:1] [B2:1]\nDo not output this."
        )
        self.version = root / digest(self.note.read_bytes())
        self.version.with_suffix(".md").write_bytes(self.note.read_bytes())
        self.chats = {"B1": "first", "B2": "second"}
        receipts = {}
        for label, sid in self.chats.items():
            raw = turn("from " + label)
            path = self.source / sid / (sid + ".jsonl")
            path.parent.mkdir(parents=True)
            path.write_bytes(raw)
            receipts[label + ":1"] = {
                "session": sid, "line": 1, "sha256": digest(raw.rstrip())
            }
        self.version.with_suffix(".json").write_text(json.dumps(receipts))
        self.second = self.source / "second/second.jsonl"
        other = self.source / "other/other.jsonl"
        other.parent.mkdir()
        other.write_bytes(turn("unrelated"))
        self.args = self.note, root, self.source, self.chats

    def test_stale_bookmark_read_only_and_scoped(self):
        extra = (turn("correction") + turn("old replay", timestamp=False)
                 + turn("not a user", role="assistant") + turn("new question"))
        self.second.write_bytes(self.second.read_bytes() + extra)
        before = self.second.read_bytes()
        report = resume(*self.args)
        self.assertEqual(report["gaps"], [])
        self.assertEqual(report["sources"]["B2"]["laterUserTurns"], [
            {"line": 2, "user": "correction"}, {"line": 5, "user": "new question"}
        ])
        self.assertEqual(report["sources"]["B1"]["bookmarkEvidence"][0]["user"], "from B1")
        self.assertNotIn("unrelated", str(report))
        self.assertNotIn("Do not output", str(report))
        self.assertEqual(before, self.second.read_bytes())
        self.assertEqual(report, resume(*self.args))

    def test_changed_missing_and_linked_transcript(self):
        self.second.write_bytes(turn("substitution") + turn("do not leak"))
        for case in ("changed", "missing", "symlink"):
            if case == "missing":
                self.second.unlink()
            if case == "symlink":
                self.second.symlink_to(self.source / "first/first.jsonl")
            report = resume(*self.args)
            self.assertTrue(report["gaps"])
            self.assertNotIn("B2", report["sources"])
            self.assertNotIn("do not leak", str(report))

    def test_shifted_citation_keeps_identity_and_live_boundary(self):
        raw = self.second.read_bytes()
        self.second.write_bytes(turn("not the source") + raw + turn("later"))
        report = resume(*self.args)
        self.assertEqual(report["gaps"], [])
        packet = report["sources"]["B2"]
        self.assertEqual(packet["currentLines"], {"1": 2})
        self.assertEqual(packet["afterLine"], 2)
        self.assertEqual(packet["bookmarkEvidence"], [{"line": 1, "user": "from B2"}])
        self.assertEqual(packet["laterUserTurns"], [{"line": 3, "user": "later"}])

    def test_duplicate_or_reordered_turns_are_not_guessed(self):
        raw = self.second.read_bytes()
        self.second.write_bytes(raw + raw)
        self.assertNotIn("B2", resume(*self.args)["sources"])
        self.second.write_bytes(turn("later") + raw)
        with self.second.open("rb") as stream:
            with self.assertRaises(ValueError):
                locate(stream, {1: digest(raw.rstrip()), 2: digest(turn("later").rstrip())})

    def test_omissions_partial_tail_and_excerpt_are_explicit(self):
        with self.second.open("ab") as out:
            for i in range(LIMIT + 1):
                out.write(turn(str(i)))
            out.write(turn("x" * (EXCERPT + 100) + "end") + b'{"role":')
        report = resume(*self.args)
        self.assertTrue(report["gaps"])
        tail = report["sources"]["B2"]
        self.assertEqual(tail["malformedLinesSkipped"], 1)
        self.assertEqual(tail["olderTurnsOmitted"], 2)
        self.assertEqual(len(tail["laterUserTurns"]), LIMIT)
        last = tail["laterUserTurns"][-1]["user"]
        self.assertIn("[excerpt]", last)
        self.assertTrue(last.endswith("end"))

    def test_uncheckpointed_edit_is_not_read_as_verified(self):
        self.note.write_text("new unpinned content")
        with self.assertRaises(OSError):
            resume(*self.args)

    def test_backward_pages_survive_appends_and_line_shifts(self):
        items = [str(i) for i in range(2 * LIMIT + 2)]
        self.second.write_bytes(self.second.read_bytes() + b"".join(map(turn, items)))
        report = resume(*self.args)
        self.assertEqual(report["gaps"], [])
        self.second.write_bytes(turn("prefix") + self.second.read_bytes() + turn("newer"))
        recovered = []
        for _ in range(3):
            page = report["sources"]["B2"]
            recovered[:0] = [item["user"] for item in page["laterUserTurns"]]
            if page["nextBefore"] is None:
                break
            report = resume(*self.args, before=page["nextBefore"])
            self.assertEqual(set(report["sources"]), {"B2"})
            self.assertEqual(report["bookmark"], "")
            self.assertEqual(report["sources"]["B2"]["bookmarkEvidence"], [])
        self.assertEqual(recovered, items)
        self.assertIsNone(page["nextBefore"])

    def test_invalid_missing_or_duplicate_page_boundary_is_rejected(self):
        token = "B2:" + digest(turn("boundary").rstrip())
        for value in ("../../", "B3:" + "0" * 64, token):
            with self.assertRaises(ValueError):
                resume(*self.args, before=value)
        self.second.write_bytes(self.second.read_bytes() + turn("boundary") * 2)
        with self.assertRaises(ValueError):
            resume(*self.args, before=token)

    def test_pinned_but_unreadable_citation_is_a_gap(self):
        raw = turn("not the original", timestamp=False)
        self.second.write_bytes(raw)
        path = self.version.with_suffix(".json")
        pins = json.loads(path.read_bytes())
        pins["B2:1"]["sha256"] = digest(raw.rstrip())
        path.write_text(json.dumps(pins))
        report = resume(*self.args)
        self.assertTrue(report["gaps"])
        self.assertEqual(report["sources"]["B2"]["unreadableCitations"], [1])
        self.assertNotIn("not the original", str(report))

    def test_receipt_cannot_redirect_to_another_session(self):
        self.version.with_suffix(".json").write_text("{}")
        with self.assertRaises(ValueError):
            resume(*self.args)


if __name__ == "__main__":
    unittest.main()
