"""Pin only cited Ready Room turns. Local only; never fetch, infer or publish."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent
NOTE = ROOT / "READY-ROOM.md"
HISTORY = ROOT / "notebook-history"
SOURCE = Path.home() / ".cursor/projects/Users-example-projects-workspace/agent-transcripts"
CHATS = {"B1": "00000000-0000-4000-8000-000000000002",
         "B2": "00000000-0000-4000-8000-000000000001"}
MARKER = "<!-- Generated source links. Add notes above this line. -->"


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def locate(stream, pins):
    """Map historical citation numbers to unique, ordered, byte-identical turns."""
    wanted = {sha: key for key, sha in pins.items()}
    if len(wanted) != len(pins):
        raise ValueError("Ambiguous pinned turns")
    found = {}
    for line, raw in enumerate(stream, 1):
        key = wanted.get(digest(raw.rstrip(b"\r\n")))
        if key is not None:
            if key in found:
                raise ValueError("Repeated pinned turn")
            found[key] = line
    if list(found) != sorted(pins):
        raise ValueError("Missing, changed or reordered pinned turn")
    stream.seek(0)
    return found


def exclusive(path, raw):
    if path.exists():
        if path.read_bytes() != raw:
            raise ValueError("Existing checkpoint differs; no changes made.")
        return
    with path.open("xb") as out:
        out.write(raw)


def checkpoint(check):
    os.umask(0o077)
    body = NOTE.read_text().partition(MARKER)[0].rstrip()
    cites = sorted(set(re.findall(r"\[(B\d+):(\d+)\]", body)),
                   key=lambda pair: (pair[0], int(pair[1])))
    if not cites:
        raise ValueError("No sources found")
    for link in re.findall(r"\]\(([^)]+)\)", body):
        url = urlsplit(link)
        if url.path and (url.scheme not in ("", "file") or
                         not (ROOT / unquote(url.path)).is_file()):
            raise ValueError("Local source missing; check recovery guide")
        if not url.path and url.fragment:
            title = "## " + url.fragment.replace("-", " ")
            if title not in body.lower().splitlines():
                raise ValueError("Broken notebook heading link")
    previous = {}
    for prior in HISTORY.glob("*.json"):
        for name, old in json.loads(prior.read_bytes()).items():
            if previous.setdefault(name, old) != old:
                raise ValueError("Conflicting historical receipts")
    turns, links = {}, []
    moved = 0
    for label in sorted({label for label, _ in cites}):
        sid = CHATS[label]
        source = SOURCE / sid / (sid + ".jsonl")
        if source.resolve() != source:
            raise ValueError("Unexpected source location")
        with source.open("rb") as stream:
            lines = {int(n) for chat, n in cites if chat == label}
            pins = {n: previous[f"{label}:{n}"]["sha256"]
                    for n in lines if f"{label}:{n}" in previous}
            positions = locate(stream, pins)
            keys = {positions.get(n, n): n for n in lines}
            if len(keys) != len(lines):
                raise ValueError("New citation overlaps an existing turn")
            for i, raw in enumerate(stream, 1):
                if i not in keys:
                    continue
                original = keys[i]
                event = json.loads(raw)
                if event["role"] != "user" or b"<timestamp>" not in raw or b"<user_query>" not in raw:
                    raise ValueError(f"Check {label}:{i}: expected an original user turn")
                name = f"{label}:{original}"
                turns[name] = dict(session=sid, line=original, sha256=digest(raw.rstrip(b"\r\n")))
                if name in previous and turns[name] != previous[name]:
                    raise ValueError(f"{name} changed. Recover the cited version before proceeding.")
                moved += int(original != i)
                links.append(f"[{name}]: cursor://file{source}:{original}:1")
                lines.remove(original)
                if not lines:
                    break
            if lines:
                raise ValueError(f"Missing turn(s) in {label}: {sorted(lines)}")
    rendered = (body + "\n\n" + MARKER + "\n\n" + "\n".join(links) + "\n").encode()
    receipt = (json.dumps(turns, indent=2) + "\n").encode()
    version = HISTORY / digest(rendered)
    if check:
        if (NOTE.read_bytes() != rendered or version.with_suffix(".md").read_bytes() != rendered
                or version.with_suffix(".json").read_bytes() != receipt):
            raise ValueError("Checkpoint needed")
    else:
        HISTORY.mkdir(exist_ok=True, mode=0o700)
        exclusive(version.with_suffix(".md"), rendered)
        exclusive(version.with_suffix(".json"), receipt)
        if NOTE.read_bytes() != rendered:
            with tempfile.NamedTemporaryFile(dir=ROOT, delete=False) as tmp:
                tmp.write(rendered)
            os.replace(tmp.name, NOTE)
    print(f"{len(turns)} cited turns verified; local version {version.name[:12]}")
    if moved:
        print(f"{moved} historical links shifted; see currentLines in resume --json.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    checkpoint(parser.parse_args().check)
