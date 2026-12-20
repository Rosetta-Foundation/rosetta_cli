"""Read a verified local bookmark plus bounded later user turns, never whole chats."""
import argparse
import json
import re
import sys
from collections import deque
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from checkpoint import CHATS, HISTORY, NOTE, SOURCE, digest, locate
from ready_tail import user_turn

LIMIT = 6
EXCERPT = 800
REFERENCE = re.compile(r"\[(B\d+):([1-9]\d*)\]")


def excerpt(line, text):
    """Keep the end of a quoted question followed by a short answer visible."""
    if len(text) > EXCERPT:
        text = text[:EXCERPT // 2] + " …[excerpt]… " + text[-EXCERPT // 2:]
    return {"line": line, "user": text}


def follow(path, pins, anchor, cited, before=None):
    """Verify attribution before releasing any excerpts from this one transcript."""
    if path.resolve(strict=True) != path or not path.is_file():
        raise ValueError("unexpected location")
    evidence, recent = [], deque(maxlen=LIMIT)
    seen = set()
    skipped = total = 0
    reached = False
    with path.open("rb") as stream:
        positions = locate(stream, pins)
        original = {line: key for key, line in positions.items()}
        boundary = positions[anchor]
        for line, raw in enumerate(stream, 1):
            key = original.get(line)
            if key is not None:
                if digest(raw.rstrip(b"\r\n")) != pins[key]:
                    raise ValueError("source changed")
                seen.add(key)
            if line <= boundary and key not in cited:
                continue
            if line > boundary and before is not None:
                if digest(raw.rstrip(b"\r\n")) == before:
                    if reached or not user_turn(raw):
                        raise ValueError("ambiguous or invalid page boundary")
                    reached = True
                if reached:
                    continue
            try:
                text = user_turn(raw)
            except (ValueError, RecursionError):
                skipped += 1
                continue
            if not text:
                continue
            if line <= boundary:
                evidence.append(excerpt(key, text))
            else:
                total += 1
                recent.append((digest(raw.rstrip(b"\r\n")), excerpt(line, text)))
    if seen != set(pins) or (before is not None and not reached):
        raise ValueError("missing source")
    return {
        "afterLine": boundary,
        "currentLines": {str(k): v for k, v in positions.items() if k != v},
        "bookmarkEvidence": evidence,
        "unreadableCitations": sorted(cited - {item["line"] for item in evidence}),
        "laterUserTurns": [item for _, item in recent],
        "beforeDigest": recent[0][0] if total > len(recent) else None,
        "olderTurnsOmitted": total - len(recent),
        "malformedLinesSkipped": skipped,
    }


def resume(note, history, source, chats, before=None):
    """Only follow pinned chats explicitly named by the checkpoint, never glob."""
    raw = note.read_bytes()
    version = history / digest(raw)
    if version.with_suffix(".md").read_bytes() != raw:
        raise ValueError("uncheckpointed notebook")
    receipts = json.loads(version.with_suffix(".json").read_bytes())
    body = raw.decode("utf-8")
    opening = body.split("## Resume here\n", 1)[1].split("\n## ", 1)[0].strip()
    boundary = re.search(r"^Continuation anchors: (.+)$", body, re.M)
    if not opening or len(opening) > 5000 or boundary is None:
        raise ValueError("invalid bookmark")
    anchors = REFERENCE.findall(boundary[1])
    if len(anchors) != len(chats) or dict(anchors).keys() != chats.keys():
        raise ValueError("incomplete chat selection")
    if before is not None:
        if not re.fullmatch(r"B\d+:[a-f0-9]{64}", before):
            raise ValueError("invalid page token")
        selected, cursor = before.split(":")
        if selected not in chats:
            raise ValueError("unknown source")
    result = {"bookmark": opening if before is None else "", "sources": {}, "gaps": []}
    for label, number in anchors:
        if before is not None and label != selected:
            continue
        sid = chats[label]
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", sid):
            raise ValueError("invalid source")
        pins = {
            int(key.split(":")[1]): value["sha256"]
            for key, value in receipts.items()
            if key.startswith(label + ":") and value["session"] == sid
        }
        cited = {int(n) for chat, n in REFERENCE.findall(opening) if chat == label}
        if int(number) not in pins or not cited.issubset(pins):
            raise ValueError("missing pin")
        try:
            packet = follow(source / sid / (sid + ".jsonl"), pins, int(number),
                            cited if before is None else set(),
                            cursor if before is not None else None)
        except (OSError, ValueError):
            if before is not None:
                raise ValueError("stale or ambiguous page token") from None
            result["gaps"].append(label + ": missing or changed source; no excerpts")
            continue
        earlier = packet.pop("beforeDigest")
        packet["nextBefore"] = f"{label}:{earlier}" if earlier else None
        result["sources"][label] = packet
        if packet["unreadableCitations"]:
            result["gaps"].append(label + ": could not extract all cited user turns")
        if packet["malformedLinesSkipped"]:
            result["gaps"].append(label + ": malformed lines skipped; see counts")
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--before")
    args = parser.parse_args()
    try:
        report = resume(NOTE, HISTORY, SOURCE, CHATS, args.before)
    except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError):
        if args.before is not None:
            sys.exit("Earlier page unavailable. Refresh the handoff before retrying.")
        sys.exit("Ready Room bookmark unavailable or not checkpointed. No sources opened for output.")
    print(json.dumps(report, ensure_ascii=False, indent=2))
