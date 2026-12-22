"""Black-box stdio handshake, notification, tool and disclosure tests."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SERVER = Path(__file__).resolve().with_name("conductor.py")


def exchange(root, home, script=SERVER):
    call = {"name": "chronicle_context", "arguments": {}}
    requests = [
        ("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                        "clientInfo": {"name": "fixture", "version": "1"}}),
        ("notifications/initialized", {}),
        ("ping", {}),
        ("tools/list", {}),
        ("tools/call", call),
        ("tools/call", dict(call, arguments={"path": "/synthetic/forbidden"})),
        ("synthetic.unknown", {}),
    ]
    lines = []
    for i, (method, params) in enumerate(requests):
        msg = dict(jsonrpc="2.0", method=method, params=params)
        if i != 1:
            msg["id"] = i
        lines.append(json.dumps(msg))
    proc = subprocess.run([sys.executable, "-I", str(script), "mcp"],
                          input="\n".join(lines) + "\n", cwd=root, env={"HOME": str(home)},
                          capture_output=True, check=True, text=True, timeout=8)
    return [json.loads(line) for line in proc.stdout.splitlines()]


class ConductorMcpTest(unittest.TestCase):
    def test_stdio(self):
        with tempfile.TemporaryDirectory() as home:
            replies = exchange(home, home)
            self.assertNotIn(home, str(replies))
        self.assertEqual([r["id"] for r in replies], [0, 2, 3, 4, 5, 6])
        self.assertTrue(all(r["jsonrpc"] == "2.0" for r in replies))
        self.assertEqual(replies[0]["result"]["protocolVersion"], "2025-06-18")
        self.assertEqual(replies[1]["result"], {})
        tool, = replies[2]["result"]["tools"]
        self.assertEqual(tool["name"], "chronicle_context")
        self.assertEqual(tool["inputSchema"], {"type": "object", "properties": {},
                                               "additionalProperties": False})
        self.assertIn("disabled", str(replies[3]["result"]))
        self.assertEqual(replies[4]["error"]["code"], -32602)
        self.assertNotIn("forbidden", str(replies))
        self.assertEqual(replies[5]["error"]["code"], -32601)
