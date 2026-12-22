import json
import tempfile
import unittest
from pathlib import Path

from shared_config import configure, render


class SharedConfigTest(unittest.TestCase):
    def test_route(self):
        root = Path('/example/my "project"')
        pref = {"workspace": str(root), "cursorTeamId": 17}
        text = render(root, "/home", "/node", "/agent", pref, 17)
        args = json.loads(text.splitlines()[2].split(" = ")[1])
        self.assertEqual(args[0:2], ["-i", "HOME=/home"])
        self.assertEqual(args[4:], ["/node", str(root / "bridge/dist/index.js"),
                                   "--workers", "cursor", "--agent", "/agent",
                                   "--team-id", "17"])
        self.assertNotIn("API_KEY", text)

    def test_pin(self):
        for workspace, team in [("/other", 1), ("/root", True), ("/root", 2)]:
            with self.assertRaises(ValueError):
                render(Path("/root"), "/home", "/node", "/agent",
                       {"workspace": workspace, "cursorTeamId": team}, 1)

    def test_exclusive_install(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            configure(root, "test", True)
            configure(root, "test", False)
            with self.assertRaises(FileExistsError):
                configure(root, "replacement", True)
            with self.assertRaises(ValueError):
                configure(root, "replacement", False)
            file = root / ".codex/config.toml"
            self.assertEqual(file.read_text(), "test")
            self.assertEqual(file.stat().st_mode & 0o077, 0)
            file.unlink()
            file.symlink_to(root / "other")
            with self.assertRaises(ValueError):
                configure(root, "test", True)
