"""Start this login session's viewer, then open it with a one-use ticket."""

import argparse
import shutil
import http.client
import json
import os
import plistlib
import secrets
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import server as web

os.umask(0o077)
BASE = web.RUN
BASE.mkdir(mode=0o700, parents=True, exist_ok=True)
if (
    BASE.resolve() != BASE
    or BASE.stat().st_uid != os.getuid()
    or BASE.stat().st_mode & 0o077
):
    sys.exit("Check the owner and privacy of the Loom runtime directory.")
domain = f"gui/{os.getuid()}"
service = domain + "/" + web.LABEL


def healthy():
    conn = http.client.HTTPConnection(web.HOST, web.PORT, timeout=2)
    try:
        web.fleet.regular(BASE / "instance", True)
        conn.request("GET", "/health")
        r = conn.getresponse()
        return (
            r.status == 200 and r.read(100).decode() == (BASE / "instance").read_text()
        )
    except (OSError, ValueError, http.client.HTTPException, web.fleet.Refused):
        return False
    finally:
        conn.close()


def stop():
    subprocess.run(["/bin/launchctl", "bootout", service], capture_output=True)


def start(node=None):
    if healthy():
        return
    node = node or shutil.which("node") or web.tools.settings().get("node")
    if not node or not Path(node).is_absolute() or not os.access(node, os.X_OK):
        sys.exit("Configure Node before starting the local viewer.")
    pl = BASE / (web.LABEL + ".plist")
    job = dict(
        Label=web.LABEL,
        RunAtLoad=True,
        ProgramArguments=[
            sys.executable,
            "-I",
            "-B",
            str(web.ROOT / "server.py"),
            node,
        ],
        WorkingDirectory=str(web.ROOT),
        ProcessType="Background",
        Umask=0o077,
    )
    stop()
    (BASE / "instance").unlink(missing_ok=True)
    pl.write_bytes(plistlib.dumps(job))
    subprocess.run(["/bin/launchctl", "bootstrap", domain, pl], check=True)
    for _ in range(60):
        time.sleep(0.15)
        if healthy():
            return
    sys.exit("Could not start the local Loom. Check whether port 47831 is in use.")


def ticket(path="/"):
    token = secrets.token_urlsafe(32)
    tmp = BASE / ("ticket-" + secrets.token_hex(6))
    tmp.write_text(
        json.dumps(
            dict(
                instance=(BASE / "instance").read_text(),
                created=time.time(),
                ticket=token,
            )
        )
    )
    os.replace(tmp, BASE / "ticket")
    return web.ORIGIN + path + "#" + token


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    group = parser.add_mutually_exclusive_group()
    for action in ["stop", "start", "bridge", "loom"]:
        group.add_argument("--" + action, action="store_true")
    parser.add_argument("--node")
    args = parser.parse_args()
    if args.stop:
        stop()
    else:
        start(args.node)
        if not args.start:
            subprocess.run(
                ["/usr/bin/open", ticket("/bridge" if args.bridge else "/")], check=True
            )
