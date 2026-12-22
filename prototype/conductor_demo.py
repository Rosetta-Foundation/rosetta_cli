"""Disposable Codex compatibility test. Only a loopback Responses stub gets synthetic turns."""
import contextlib
import http.server
import json
import os
import select
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
NODE = shutil.which("node")


def observe(root, engine, session, text, scope="pilot"):
    """Write only to this temporary test HOME. Never inherit Chronicle settings."""
    store = root / ".local/share/rosetta/conductor-fixture"
    source = root / scope
    new = not source.exists()
    source.mkdir(exist_ok=True)
    shard = source / ("conversations-%03d.json" % len(list(source.iterdir())))
    node = {"id": "n1", "parent": None, "message": {"author": {"role": "user"},
            "content": {"content_type": "text", "parts": [text]}, "create_time": 1700000000}}
    shard.write_text(json.dumps([{"conversation_id": session, "current_node": "n1",
                                 "mapping": {"n1": node}}]))
    base = ["--scope", scope, "--data-dir", str(store / "vault")]
    for args in ([["observe-init", *base, "--path", str(source)]] if new else []) + [["observe", *base]]:
        subprocess.run([NODE, engine, *args], env={"HOME": str(root)}, cwd=root, check=True,
                       stdout=subprocess.PIPE, timeout=8)


def capture(home, engine, sid, text):
    """Archivist fixture driver. The hook and MCP server have no capture operation."""
    scope = "codex-v1-" + sid
    vault = home / ".local/share/rosetta/conductor-fixture/vault"
    rollout = home / ("rollout-2026-01-01T00-00-00-" + sid + ".jsonl")
    new = not rollout.exists()
    with rollout.open("a") as stream:
        if new:
            print(json.dumps(dict(type="session_meta", payload=dict(id=sid, source="cli"))), file=stream)
        print(json.dumps(dict(type="event_msg", timestamp="2026-01-01T00:00:00Z",
                              payload=dict(type="user_message", message=text))), file=stream)
    if new:
        subprocess.run([NODE, engine, "observe-init", "--data-dir", str(vault), "--scope", scope,
                        "--path", str(rollout)], env={"HOME": str(home)}, cwd=home, check=True,
                       stdout=subprocess.PIPE, timeout=8)
    request = dict(version=1, op="capture", scopeId=scope, dataDir=str(vault))
    subprocess.run([NODE, engine, "codex", "--request", "-"], input=json.dumps(request).encode(),
                   env={"HOME": str(home)}, cwd=home, check=True, stdout=subprocess.PIPE, timeout=8)


class Stub(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        self.server.counts.append([body.count(b"lantern WEST"), body.count(b"lantern EAST")])
        if hasattr(self.server, "clocks"):
            self.server.clocks.append(body.split(b"Temporal Loom | ")[-1][:240] if b"Temporal Loom | " in body else b"")
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        response = {"id": "fixture-" + str(len(self.server.counts))}
        message = {"type": "message", "role": "assistant",
                   "content": [{"type": "output_text", "text": "Synthetic reply"}]}
        for event in (dict(type="response.created", response=response),
                      dict(type="response.output_item.done", item=message),
                      dict(type="response.completed", response=response)):
            self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())


def check(ok):
    if not ok:
        raise ValueError("Codex fixture contract mismatch")


@contextlib.contextmanager
def server(project, env):
    with subprocess.Popen(["codex", "app-server", "--stdio"], cwd=project, env=env,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0,
                          stderr=subprocess.DEVNULL) as proc:
        def call(method, params=None, wait=False):
            if not wait:
                msg = dict(jsonrpc="2.0", method=method, params=params or {})
                if method != "initialized":
                    msg["id"] = method
                proc.stdin.write((json.dumps(msg) + "\n").encode())
                if method == "initialized":
                    return
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                check(select.select([proc.stdout], [], [], 15)[0])
                reply = json.loads(proc.stdout.readline())
                check("error" not in reply)
                if wait and reply.get("method") == method:
                    return reply["params"]
                if reply.get("id") == method:
                    return reply["result"]
            raise ValueError("Codex fixture timeout")

        try:
            call("initialize", dict(clientInfo=dict(name="fixture", version="1"),
                                    capabilities=dict(experimentalApi=True)))
            call("initialized")
            yield call
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()


def exercise(home, stub, engine, backend, clock=False):
    project = home / "project"
    profile = home / ".codex"
    profile.mkdir()
    (project / ".codex").mkdir(parents=True)
    env = dict(HOME=str(home), PATH=os.environ["PATH"], CODEX_HOME=str(profile),
               LANG="en_US.UTF-8", GIT_ALLOW_PROTOCOL="file")
    user_config = profile / "config.toml"
    user_config.write_text(f'''model_provider = "fixture"
model = "fixture"
[model_providers.fixture]
name = "fixture"
base_url = "http://127.0.0.1:{stub.server_port}/v1"
wire_api = "responses"
[projects.{json.dumps(str(project))}]
trust_level = "trusted"
[analytics]
enabled = false
''')
    store = home / ".local/share/rosetta/conductor-fixture"
    store.mkdir(mode=0o700, parents=True)
    (store / "vault").mkdir(mode=0o700)
    for name in ("conductor.py", "rosetta"):
        shutil.copy(HERE / name, project)
    if clock:
        shutil.copy(HERE / "temporal_loom.py", project)
        stub.clocks = []
    source_a, source_b = str(uuid.uuid4()), str(uuid.uuid4())
    publish = capture if backend == "recall-codex" else observe
    scopes = ["pilot"]
    if publish == capture:
        scopes = ["codex-v1-" + sid for sid in (source_a, source_b)]
        capture(home, engine, source_b, "Unrelated")
    policy = store / "policy.json"
    policy.write_text(json.dumps(dict(mode="synthetic-only", workspace=str(project), scopes=scopes,
                                      selectors=["blue lantern"], backend="recall/1" if backend == "recall-codex" else backend, node=NODE,
                                      cli=str(engine))))
    policy.chmod(0o600)
    publish(home, engine, source_a, "Decision: blue lantern WEST")
    launcher = [sys.executable, "-I", str(project / "rosetta"), "context"]
    config = project / ".codex/config.toml"
    config.write_bytes(subprocess.check_output([*launcher, "config"], cwd=project, env=env))
    if clock:
        with config.open("ab") as out:
            out.write(subprocess.check_output([*launcher, "clock-config", "--engine", str(engine),
                                               "--zone", "America/Chicago"], cwd=project, env=env))
    with server(project, env) as call:
        hooks = call("hooks/list", dict(cwds=[str(project)]))["data"][0]["hooks"]
        expected = ["sessionStart", "userPromptSubmit", "sessionEnd"]
        if clock:
            expected.extend(["userPromptSubmit", "stop", "sessionEnd"])
        check(sorted(h["eventName"] for h in hooks) == sorted(expected))
        # Only the freshly generated declarations, only in this disposable profile.
        with user_config.open("a") as out:
            for hook in hooks:
                check(hook["sourcePath"] == str(config) and hook["command"] in config.read_text())
                out.write(f'[hooks.state.{json.dumps(hook["key"])}]\n')
                out.write(f'trusted_hash = {json.dumps(hook["currentHash"])}\n')
    with server(project, env) as call:
        thread = call("thread/start", dict(cwd=str(project), ephemeral=True,
                                            modelProvider="fixture"))["thread"]["id"]
        def turn(method="turn/start"):
            params = dict(threadId=thread)
            if method == "turn/start":
                params["input"] = [dict(type="text", text="check")]
            call(method, params)
            check(call("turn/completed", wait=True)["turn"]["status"] == "completed")

        turn()
        check(stub.counts[-1] == [1, 0])
        if clock:
            check(b"Previous prompt: unknown" in stub.clocks[-1])
        result = call("mcpServer/tool/call", dict(threadId=thread, server="chronicle",
                                                  tool="chronicle_context", arguments={}))
        check("lantern WEST" in result["content"][0]["text"])
        publish(home, engine, source_b, "Correction: blue lantern EAST")
        turn()
        check(stub.counts[-1] == [1, 1])
        if clock:
            check(b"America/Chicago" in stub.clocks[-1])
            check(stub.clocks[-1].count(b"local date delta") == 2)
        delta = json.loads((store / "prompt.json").read_text())
        check(delta["items"] == 1)
        turn("thread/compact/start")
        turn()
        check(stub.counts[-1] == [1, 1])
        if clock:
            check(b"America/Chicago" in stub.clocks[-1])
            check(stub.clocks[-1].count(b"local date delta") == 2)
        report = json.loads(subprocess.check_output([*launcher, "status"], cwd=project, env=env))
        check({s["event"]: s["items"] for s in report["latest"]} ==
              {"startup": 1, "prompt": 0, "compact": 2, "mcp": 1})
        return report["latest"], delta


def demo(engine, backend, clock=False):
    if not engine.is_file() or not NODE or not shutil.which("codex"):
        raise ValueError("Demo needs Node, Codex and --engine pointing to a built Chronicle cli.js")
    with tempfile.TemporaryDirectory() as temp, http.server.HTTPServer(("127.0.0.1", 0), Stub) as stub:
        stub.counts = []
        threading.Thread(target=stub.serve_forever, daemon=True).start()
        try:
            samples, delta = exercise(Path(temp).resolve(), stub, engine, backend, clock)
        finally:
            stub.shutdown()
    print(json.dumps(dict(synthetic=True, clock=clock, backend=backend, status="ok", latest=samples, delta=delta)))
