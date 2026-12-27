"""Resolve owner-configured desktop destinations. Never accept a browser path."""

import os
from pathlib import Path
import re
import subprocess
from . import fleet_repository as fleet

CONFIG = fleet.HOME / ".config/rosetta/desktop.json"


def settings():
    if not CONFIG.exists():
        return {}
    cfg = fleet.config(CONFIG)
    fleet.check(cfg["version"] == 1)
    return cfg


def destination(item):
    """Only canonical owner-controlled HTML documents and application bundles."""
    path = Path(item["path"]).expanduser()
    fleet.check(
        path.is_absolute()
        and path.resolve() == path
        and path.is_relative_to(fleet.HOME)
    )
    if path.suffix == ".html":
        fleet.regular(path)
    else:
        fleet.check(
            path.suffix == ".app"
            and path.is_dir()
            and path.stat().st_uid == os.getuid()
            and not path.stat().st_mode & 0o022
        )
    return path


def catalog():
    """Project public display fields only. Missing destinations stay disabled."""
    result = []
    for key, item in settings().get("tools", {}).items():
        fleet.check(re.fullmatch("[a-z0-9-]{1,48}", key))
        try:
            path = destination(item)
            kind = "app" if path.suffix == ".app" else "document"
        except (ValueError, OSError, fleet.Refused):
            kind = "unavailable"
        result.append(
            dict(
                id=key, title=item["title"], description=item["description"], kind=kind
            )
        )
    return result


def open_tool(key):
    """Re-read the allowlist on each deliberate user action."""
    path = destination(settings()["tools"][key])
    subprocess.run(
        ["/usr/bin/open", str(path)], check=True, capture_output=True, timeout=6
    )
