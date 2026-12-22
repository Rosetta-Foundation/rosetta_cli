"""Create an opt-in project config for daemon-backed Codex sessions."""
import argparse
import json
import os
import runpy
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SAFE_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"


def render(root, home, node, agent, preference, active_team):
    if not isinstance(preference, dict) or preference.get("workspace") != str(root):
        raise ValueError("Expected a delegation preference for this workspace")
    team = preference.get("cursorTeamId")
    if type(team) is not int or team <= 0 or team != active_team:
        raise ValueError("Active Cursor team does not match the configured team")
    args = ["-i", f"HOME={home}", f"PATH={SAFE_PATH}", "LANG=en_US.UTF-8",
            node, str(root / "bridge/dist/index.js"), "--workers", "cursor",
            "--agent", agent, "--team-id", str(team)]
    return ('[mcp_servers.rosetta_bridge]\ncommand = "/usr/bin/env"\n'
            f'args = {json.dumps(args, ensure_ascii=False)}\nrequired = false\n')


def configure(root, content, install):
    directory = root / ".codex"
    target = directory / "config.toml"
    if directory.is_symlink() or target.is_symlink():
        raise ValueError("Refusing symlinked project config")
    if install:
        directory.mkdir(mode=0o700, exist_ok=True)
        with open(target, "x", encoding="utf-8", opener=lambda p, flags: os.open(p, flags, 0o600)) as stream:
            stream.write(content)
    if target.read_text(encoding="utf-8") != content:
        raise ValueError("Project file differs from generated config. Compare with --print")
    print(f"Verified {target}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--install", action="store_true", help="create a new file only")
    mode.add_argument("--check", action="store_true", help="compare entire project file")
    mode.add_argument("--print", action="store_true", dest="preview", help="print TOML")
    args = parser.parse_args()
    home = Path.home()
    node, agent = shutil.which("node"), shutil.which("agent")
    if not all(path and Path(path).is_absolute() for path in (node, agent)):
        raise ValueError("Expected node and agent on an absolute PATH")
    if not (ROOT / "bridge/dist/index.js").is_file():
        raise ValueError("Build the Bridge first")
    preference = json.loads((home / ".config/rosetta/bridge-delegation.json").read_text())
    parse = runpy.run_path(str(ROOT / "rosetta"))["parse_active_team"]
    result = subprocess.run(
        [agent, "team", "list", "--format", "json"], cwd="/", timeout=10,
        env={"HOME": str(home), "PATH": SAFE_PATH, "LANG": "en_US.UTF-8"},
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        check=True,
    )
    content = render(ROOT, home, node, agent, preference, parse(result.stdout)["id"])
    if args.preview:
        print(content, end="")
    else:
        configure(ROOT, content, args.install)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        raise SystemExit(str(exc)) from None
