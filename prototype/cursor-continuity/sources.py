"""Select only the operator's explicit file shares and Cursor upload envelopes."""
import json
import os
from pathlib import Path
import re
import sqlite3
import stat

import backup as b

TYPES = set(("png jpg jpeg heic heif gif webp avif tiff tif bmp svg dng "
             "pdf doc docx xls xlsx ppt pptx pages numbers rtf md txt csv "
             "mp3 m4a aac ogg wav aiff flac opus caf mov mp4 m4v webm mkv avi "
             "vtt srt").split())
FORBIDDEN = re.compile(r"(?:password|recovery.?key|credential|secret|private.?key|"
                       r"backup.?code|1password|api.?key|\.env\b)", re.I)
URL = re.compile(r"https?://[^\s<>\"`]+")
TOKEN = re.compile(r"""(?:'([^']+)'|"([^"]+)"|(/[^\s'"`]+))(?=\s|$)""")
UPLOAD = re.compile(r"<(image_files|file_attachments|attached_files)>(.*?)</\1>", re.S)


def authorized(p, kind):
    if not p.is_absolute() or ".." in p.parts:
        return False
    if FORBIDDEN.search(p.name) or p.name.startswith("."):
        return False
    if kind == "upload":
        return p.parent == b.SOURCE.parent / "assets" and p.suffix.lower() not in (
            ".key", ".pem", ".agekey", ".p12", ".pfx", ".kdbx", ".1pux")
    return (p.parent in (b.HOME / "Downloads", b.HOME / "Desktop", b.HOME / "Documents")
            and p.suffix[1:].lower() in TYPES)


def safe_open(p):
    """No symlinks, special files or hard links, including parent components."""
    flags = os.O_RDONLY | os.O_NOFOLLOW
    fd = os.open("/", flags | os.O_DIRECTORY)
    try:
        for name in p.parts[1:-1]:
            new = os.open(name, flags | os.O_DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = new
        f = os.open(p.name, flags | os.O_NONBLOCK, dir_fd=fd)
    finally:
        os.close(fd)
    st = os.fstat(f)
    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_uid != os.getuid():
        os.close(f)
        raise PermissionError("unsafe source")
    return os.fdopen(f, "rb")


def references(text):
    # No fallback from user-role runtime events or quoted tool results.
    prefix, sep, query = text.partition("<user_query>")
    if (not sep or not query.rstrip().endswith("</user_query>")
            or "<user_query>" in query or "<system_notification>" in prefix
            or "<system_reminder>" in prefix):
        return
    for match in UPLOAD.finditer(prefix):
        for line in match[2].splitlines():
            name = re.sub(r"^\s*\d+[.)]\s+", "", line).strip()
            if name.startswith(str(b.SOURCE.parent / "assets") + "/"):
                yield "upload", name
    fenced = False
    for line in query.rsplit("</user_query>", 1)[0].splitlines():
        if line.lstrip().startswith(("```", "~~~")):
            fenced = not fenced
            continue
        if fenced or line.startswith((">", "    ", "\t")):
            continue
        line = line.strip()
        for url in URL.findall(line):
            yield "url", url.rstrip(".,;)")
        # A whole line of file literals, never a path in prose, commands, or code.
        if not line.startswith(("/", "'/", '"/')):
            continue
        paths, pos = [], 0
        for match in TOKEN.finditer(line):
            if line[pos:match.start()].strip():
                break
            name = next(x for x in match.groups() if x is not None)
            if not name.startswith("/"):
                break
            paths.append(name)
            pos = match.end()
        if not line[pos:].strip():
            for name in paths:
                yield "shared", name


def extract(sid, raw):
    transcript = b.sha(raw)
    for n, line in enumerate(raw.split(b"\n"), 1):
        try:
            event = json.loads(line)
        except (ValueError, UnicodeError):
            continue
        if not isinstance(event, dict) or event.get("role") != "user":
            continue
        msg = event.get("message")
        if not isinstance(msg, dict):
            continue
        blocks = msg.get("content")
        if isinstance(blocks, str):
            blocks = [{"type": "text", "text": blocks}]
        if not isinstance(blocks, list):
            continue
        for i, block in enumerate(blocks):
            if not isinstance(block, dict) or block.get("type") != "text":
                continue
            text = block.get("text")
            if not isinstance(text, str):
                continue
            for j, (kind, source) in enumerate(references(text)):
                yield dict(session=sid, line=n, block=i, ordinal=j, kind=kind,
                           source=source, transcript=transcript, lineHash=b.sha(line))


def enrolled():
    db = sqlite3.connect((b.ROOT / "queue.sqlite").as_uri() + "?mode=ro", uri=True)
    try:
        return dict(db.execute("SELECT sid,digest FROM files WHERE digest!=''"))
    finally:
        db.close()


def transcripts(known=None):
    """Match one already-encrypted transcript state, even if Cursor appended since."""
    db = sqlite3.connect((b.ROOT / "queue.sqlite").as_uri() + "?mode=ro", uri=True)
    try:
        db.execute("BEGIN")
        seq = db.execute("SELECT max(seq) FROM chunks").fetchone()[0]
        active = {sid: (size, digest) for sid, size, digest in db.execute(
            "SELECT sid,size,digest FROM files WHERE digest!=''")}
    finally:
        db.close()
    for sid, st in b.inventory():
        if sid not in active:
            continue
        size, digest = active[sid]
        if known is not None and known.get(sid) == digest:
            continue
        with safe_open(b.SOURCE / sid / (sid + ".jsonl")) as f:
            data = f.read(size)
        if data and b.sha(data) == digest:
            yield sid, data, seq


if __name__ == "__main__":
    from collections import Counter
    for sid, data, _ in transcripts():
        items = list(extract(sid, data))
        names = {e["source"]: e["kind"] for e in items if e["kind"] != "url"}
        print(sid[:8], Counter(e["kind"] for e in items), "unique files", len(names))
        print(Counter((k, Path(p).suffix, authorized(Path(p), k)) for p, k in names.items()))
