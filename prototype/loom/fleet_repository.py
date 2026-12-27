"""Read authorized primary Codex sources and validate time with Chronicle."""

import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import uuid

HOME = Path.home().resolve()
CODEX = HOME / ".codex"
PERSONAL = HOME / ".local/share/rosetta/personal-chronicle"
SETTINGS = HOME / ".config/rosetta/fleet.json"
ZONE = "UTC"
NODE = None
MAX_LINE = 32 * 1024 * 1024
FIELDS = (
    "id,rollout_path,created_at,updated_at,archived,source,cwd,history_mode,"
    "creator_user_id,creator_account_id,thread_source,attached_thread_parent_id,"
    "agent_path,agent_role"
)
SECRET = re.compile(
    r"(?i)(?:-----BEGIN [^\n]*PRIVATE KEY|\b(?:sk-[\w-]{16,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+)|(?:password|token|secret|api[_-]?key)\s*[:=]\s*\S+|bearer\s+\S{8,}|https?://\S*:[^/\s]+@)"
)


class Refused(Exception):
    pass


def check(condition, reason="unavailable"):
    if not condition:
        raise Refused(reason)


def valid_id(value):
    try:
        return str(uuid.UUID(value)) == value
    except (ValueError, TypeError, AttributeError):
        return False


def owner(row):
    return hashlib.sha256(
        json.dumps([row["creator_user_id"], row["creator_account_id"]]).encode()
    ).hexdigest()


def regular(path, private=False):
    s = path.lstat()
    check(
        path.resolve() == path
        and stat.S_ISREG(s.st_mode)
        and s.st_uid == os.getuid()
        and s.st_nlink == 1
        and not s.st_mode & (0o077 if private else 0o022),
        "unsafe file",
    )
    return s


@contextlib.contextmanager
def source(path, private=False):
    before = regular(path, private)
    with os.fdopen(
        os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb"
    ) as f:
        check(os.path.samestat(before, os.fstat(f.fileno())), "changed file")
        yield f
        check(os.path.samestat(before, regular(path, private)), "changed file")


def config(path):
    with source(path, True) as f:
        packet = f.read(4 * 1024 * 1024)
        check(not f.read(1))
        return json.loads(packet)


def controls():
    settings = config(SETTINGS)
    check(settings["enabled"] is True and settings["version"] == 1, "fleet paused")
    policy = config(PERSONAL / "policy.json")
    store = config(PERSONAL / "store/config.json")
    check(policy["version"] == 1 and not store.get("stopped"), "capture paused")
    roots = set(settings["workspaces"]).intersection(policy["workspaces"])
    active = {
        s["id"][9:]: s["path"]
        for s in store["scopes"]
        if s["id"].startswith("codex-v1-") and not s["stopped"] and not s["forgotten"]
    }
    return settings, roots, active


def inventory(settings, roots, active):
    db = CODEX / "state_5.sqlite"
    regular(db)
    with contextlib.closing(
        sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=2)
    ) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA query_only=ON")
        conn.execute("PRAGMA trusted_schema=OFF")
        rows = [
            dict(row)
            for row in conn.execute(
                "SELECT "
                + FIELDS
                + " FROM threads WHERE source IN ('cli','vscode') ORDER BY updated_at DESC,id"
            )
        ]
    results = []
    for row in rows:
        sid = row["id"]
        known = bool(row["creator_user_id"] and row["creator_account_id"])
        if known and owner(row) != settings["owner"]:
            continue
        child = any(
            row[k] is not None
            for k in ("agent_path", "agent_role", "attached_thread_parent_id")
        )
        if child:
            continue
        if not valid_id(sid):
            continue
        primary = known and row["thread_source"] == "user" and not row["archived"]
        if (
            primary
            and row["cwd"] in roots
            and sid not in settings["exclude"]
            and active.get(sid) == row["rollout_path"]
            and row["history_mode"] in ("paginated", "legacy")
        ):
            row["access"] = "eligible"
            results.append(row)
    return results


def labeled_rows(policy):
    rows = inventory(*policy)
    with contextlib.closing(
        sqlite3.connect((CODEX / "state_5.sqlite").as_uri() + "?mode=ro", uri=True)
    ) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        for row in rows:
            rec = db.execute(
                "select name, title from threads where id=?", (row["id"],)
            ).fetchone()
            check(rec is not None)
            name = " ".join((rec[0] or rec[1] or "").split())
            row["label"] = excerpt(name, 84)[0] or "Room " + row["id"][-6:]
    return sorted(rows, key=lambda r: r["id"])


def verify_header(h, row):
    check(h["type"] == "session_meta", "invalid source")
    m = h["payload"]
    check(
        m.get("session_id", m.get("id")) == row["id"]
        and all(
            m.get(k) == row[k]
            for k in ("id", "cwd", "source", "creator_user_id", "creator_account_id")
        )
        and m.get("thread_source") == "user"
        and not m.get("forked_from")
        and not m.get("history_base")
        and m.get("history_mode", "legacy") == row["history_mode"],
        "source mismatch",
    )


def path_for(row):
    path = Path(row["rollout_path"])
    parts = path.relative_to(CODEX / "sessions").parts
    check(
        len(parts) == 4
        and all(x.isdigit() for x in parts[:3])
        and re.fullmatch(
            r"rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-" + row["id"] + r"\.jsonl",
            path.name,
        ),
        "invalid binding",
    )
    return path


def excerpt(text, chars):
    if SECRET.search(text):
        return "[potential secret withheld]", True
    text = "".join(
        c if c in "\n\t" or ord(c) >= 32 and not 0x7F <= ord(c) < 0xA0 else " "
        for c in text
    )
    if len(text) <= chars:
        return text, False
    split = chars * 2 // 3
    return text[:split] + " […] " + text[split - chars :], True


def event(p, row):
    # Project the same two event formats as Chronicle. Never read model-input
    # mirrors, reasoning, tool payloads, compaction summaries or partial text.
    if row["history_mode"] == "paginated" and p["type"] == "item_completed":
        check(p["thread_id"] == row["id"], "foreign event")
        item = p["item"]
        kind = item["type"]
        if kind not in ("UserMessage", "AgentMessage"):
            return None
        user = kind == "UserMessage"
        if not user and item.get("phase") not in ("final_answer", None):
            return None
        part_type = "text" if user else "Text"
        text = "\n".join(
            t["text"] for t in item["content"] if t.get("type") == part_type
        )
        return (
            "user" if user else "assistant",
            text or "[non-text event]",
            p["turn_id"],
        )
    if row["history_mode"] == "legacy" and p["type"] in (
        "user_message",
        "agent_message",
    ):
        if p["type"] == "agent_message" and p.get("phase") not in (
            "final_answer",
            None,
        ):
            return None
        return (
            "user" if p["type"] == "user_message" else "assistant",
            p["message"],
            p.get("turn_id"),
        )
    return None


def turns(row, chars, *, keep_replies=False):
    check(row["access"] == "eligible", "outside private scope")
    path = path_for(row)
    history = []
    active = None
    tail = False
    with source(path) as f:
        initial = os.fstat(f.fileno())
        remaining = initial.st_size
        check(0 < remaining <= 512 * 1024 * 1024, "unsupported session size")
        line = 0
        while remaining:
            offset = f.tell()
            raw = f.readline(min(remaining, MAX_LINE + 1))
            check(raw and len(raw) <= MAX_LINE, "incomplete or oversized record")
            remaining -= len(raw)
            line += 1
            if not raw.endswith(b"\n"):
                tail = True
                break
            if line == 1:
                verify_header(json.loads(raw), row)
                continue
            if b'"event_msg"' not in raw and b'"session_meta"' not in raw:
                continue
            rec = json.loads(raw)
            check(rec["type"] != "session_meta", "repeated source header")
            if rec["type"] != "event_msg":
                continue
            p = rec["payload"]
            typ = p["type"]
            if typ in ("thread_rolled_back", "thread_rollback"):
                raise Refused("rollback requires native review")
            if typ == "task_started":
                active = p.get("turn_id")
                continue
            if typ in ("task_complete", "turn_aborted"):
                if history and (p.get("turn_id") or active) == history[-1]["turn"]:
                    history[-1]["state"] = (
                        "interrupted" if typ == "turn_aborted" else "ended"
                    )
                active = None
                continue
            item = event(p, row)
            if not item:
                continue
            role, text, turn = item
            turn = turn or active
            clip, cut = excerpt(text, chars)
            ref = dict(line=line, byte=offset, sha256=hashlib.sha256(raw).hexdigest())
            msg = dict(
                role=role, text=clip, truncated=cut, time=rec.get("timestamp"), ref=ref
            )
            if role == "user":
                history.append(dict(turn=turn, request=msg, state="no final observed"))
            elif history and history[-1]["turn"] == turn:
                last = history[-1]
                if last.get("reply"):
                    if keep_replies:
                        last.setdefault("earlierReplies", []).append(last["reply"])
                    last["priorReplyCount"] = last.get("priorReplyCount", 0) + 1
                last.update(reply=msg, state="reply observed")
        final = os.fstat(f.fileno())
        check(line > 0, "no records")
        check(
            final.st_size >= initial.st_size
            and (
                final.st_size > initial.st_size
                or initial.st_mtime_ns == final.st_mtime_ns
            ),
            "source changed",
        )
        return history, tail or final.st_size != initial.st_size


def time_frame(messages, now):
    # Call the installed Temporal Loom in a single process with timestamps only.
    node = NODE
    check(node and Path(node).is_absolute())
    module = PERSONAL / "runtime/dist/services/temporal.service.js"
    regular(module, True)
    script = """
    const {TemporalService}=require(process.argv[1]), clock=new TemporalService();
    const {now,timeZone,events}=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
    const base={schemaVersion:'temporal/1',now,timeZone};
    const frames=events.map(previousPrompt=>{
      const delta=clock.frame({...base,previousPrompt}).previousPrompt;
      if(delta.status==='dated'||delta.status==='future') {
        const x=clock.frame({...base,now:previousPrompt});
        delta.local=x.localDate+' '+x.localTime+' '+x.offset;
      }
      return delta;
    });
    process.stdout.write(JSON.stringify(frames));
    """
    stamps = [
        m["time"] if type(m["time"]) == str and len(m["time"]) <= 64 else None
        for m in messages
    ]
    out = subprocess.run(
        [node, "-e", script, module],
        cwd="/",
        env={"PATH": os.defpath},
        input=json.dumps(dict(now=now, timeZone=ZONE, events=stamps)).encode(),
        timeout=10,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        check=True,
    )
    clocks = json.loads(out.stdout)
    check(len(messages) == len(clocks), "clock error")
    for msg, clock in zip(messages, clocks):
        msg["clock"] = clock
        if clock["status"] not in ("dated", "future"):
            msg["time"] = None
