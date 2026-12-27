"""Local-only, on-demand Rosetta session viewer. No outgoing requests."""

import http.server
import json
import os
from pathlib import Path
import re
import secrets
import sys
import threading
import time

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT.parent))
from loom import fleet_repository as fleet, tools_repository as tools
from loom.service import Loom

RUN = fleet.HOME / ".local/share/rosetta/loom-web"
HOST, PORT = "127.0.0.1", 47831
LABEL = "local.rosetta.temporal-loom"
ORIGIN = f"http://{HOST}:{PORT}"
ASSETS = {
    "/rooms.js": ("rooms.js", "text/javascript"),
    "/bridge": ("bridge.html", "text/html"),
    "/bridge.css": ("bridge.css", "text/css"),
    "/bridge.js": ("bridge.js", "text/javascript"),
    "/access.js": ("access.js", "text/javascript"),
    "/bridge.svg": ("bridge.svg", "image/svg+xml"),
    "/": ("index.html", "text/html"),
    "/app.js": ("app.js", "text/javascript"),
    "/style.css": ("style.css", "text/css"),
    "/mark.svg": ("mark.svg", "image/svg+xml"),
}
LOCK = threading.Lock()


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = "Loom"
    sys_version = ""

    def log_message(self, *args):
        pass

    def send(self, status, body=b"", mime="application/json"):
        self.send_response(status)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Cache-Control", "no-store, private")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        )
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def local(self):
        return (
            self.headers.get_all("Host") == [self.server.hostport]
            and self.headers.get("Origin", "http://" + self.server.hostport)
            == "http://" + self.server.hostport
            and self.headers.get("Sec-Fetch-Site", "none") in ("same-origin", "none")
        )

    def do_GET(self):
        if not self.local():
            return self.send(403)
        if self.path in ASSETS:
            file, kind = ASSETS[self.path]
            return self.send(200, (ROOT / file).read_bytes(), kind)
        if self.path == "/health":
            return self.send(200, self.server.instance.encode(), "text/plain")
        if not self.authorized():
            return self.send(403)
        if self.path == "/api/tools":
            try:
                catalog = tools.catalog()
            except Exception:
                return self.send(503)
            return self.send(200, json.dumps(catalog).encode())
        target = None
        stream = re.fullmatch("/api/stream/(0|6|24|72|168)", self.path)
        if not stream and self.path != "/api/rooms":
            match = re.fullmatch(
                "/api/turn/([0-9a-f-]{36})/([0-9]{1,9})/([0-9a-f]{16})", self.path
            )
            if not match:
                return self.send(404)
            target = (match[1], int(match[2]), match[3])
        try:
            data = self.server.loom.read(target, int(stream[1]) if stream else None)
        except Exception:
            return self.send(409 if target else 503)
        self.send(200, json.dumps(data, separators=(",", ":")).encode())

    def authorized(self):
        auth = self.headers.get("Authorization", "").encode()
        return secrets.compare_digest(auth, b"Bearer " + self.server.secret.encode())

    def do_POST(self):
        if not self.local():
            return self.send(403)
        action = re.fullmatch("/api/tools/([a-z0-9-]{1,48})", self.path)
        if action:
            if not self.authorized():
                return self.send(403)
            try:
                tools.open_tool(action[1])
            except Exception:
                return self.send(409)
            return self.send(204)
        if self.path != "/unlock" or not self.headers.get("X-Loom-Ticket"):
            return self.send(403)
        with LOCK:
            try:
                file = RUN / "ticket"
                item = fleet.config(file)
                valid = (
                    0 <= time.time() - item["created"] <= 60
                    and item["instance"] == self.server.instance
                    and secrets.compare_digest(
                        self.headers["X-Loom-Ticket"].encode(), item["ticket"].encode()
                    )
                )
                if valid:
                    file.unlink()
            except Exception:
                valid = False
        if not valid:
            return self.send(403)
        self.send(200, self.server.secret.encode(), "text/plain")


class Server(http.server.ThreadingHTTPServer):
    def __init__(self, port=PORT):
        super().__init__((HOST, port), Handler)
        self.hostport = f"{HOST}:{self.server_port}"
        self.secret = secrets.token_urlsafe(36)
        self.instance = secrets.token_hex(20)
        self.loom = Loom()

    def service_actions(self):
        if time.monotonic() - self.loom.last_use > 90:
            self.loom.release()

    def handle_error(self, *args):
        pass


if __name__ == "__main__":
    os.umask(0o077)
    fleet.NODE = sys.argv[1]
    with Server() as server:
        tmp = RUN / "instance.new"
        tmp.write_text(server.instance)
        os.replace(tmp, RUN / "instance")
        server.serve_forever(poll_interval=2)
