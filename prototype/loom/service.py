"""Recheck consent, project pointers and resolve individual exchanges."""

import datetime as dt
import threading
import time
from . import fleet_repository as fleet

LOCK = threading.Lock()


def stamp():
    return (
        dt.datetime.now(dt.timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def scope():
    policy = fleet.controls()
    return policy, fleet.labeled_rows(policy)


def messages(turn):
    return [
        turn["request"],
        *turn.get("earlierReplies", []),
        *([turn["reply"]] if "reply" in turn else []),
    ]


def view(row):
    turns, changing = fleet.turns(row, 6000, keep_replies=True)
    return turns, changing


def summary(row, turns, changing, error, since=None):
    room = dict(
        id=row["id"],
        name="Unavailable room" if error else row["label"],
        workspace=row["cwd"],
        reading=changing,
        events=[],
        problem=error,
    )
    for t in turns:
        q = t["request"]["ref"]["line"]
        for m in messages(t):
            event = dict(
                at=m["time"],
                q=q,
                n=m["ref"]["line"],
                key=m["ref"]["sha256"][:16],
                who="r" if m["role"] == "user" else "a",
            )
            if (
                since is not None
                and m["time"]
                and dt.datetime.fromisoformat(
                    m["time"].replace("Z", "+00:00")
                ).timestamp()
                >= since
            ):
                event["excerpt"] = " ".join(m["text"].split())[:190]
            room["events"].append(event)
    if turns:
        t = turns[-1]

        def snippet(m):
            return " ".join(m["text"].split())[:280]

        room.update(
            prompt=snippet(t["request"]),
            reply=snippet(t["reply"]) if t.get("reply") else "",
            state=t["state"],
        )
    return room


def signature(row):
    s = fleet.regular(fleet.path_for(row))
    return (
        s.st_dev,
        s.st_ino,
        s.st_size,
        s.st_mtime_ns,
        s.st_ctime_ns,
        row["cwd"],
        row["rollout_path"],
        row["history_mode"],
        row["creator_user_id"],
        row["creator_account_id"],
    )


class Loom:
    def __init__(self):
        self.cache = {}
        self.last_use = 0

    def read(self, target=None, hours=None):
        with LOCK:
            self.last_use = time.monotonic()
            try:
                return self._authorized(target, hours)
            except Exception:
                self.cache.clear()
                raise

    def _authorized(self, target, hours):
        policy, rows = scope()
        if target:
            rows = [r for r in rows if r["id"] == target[0]]
            fleet.check(len(rows) == 1)
        allowed = {r["id"] for r in rows}
        if not target:
            self.cache = {i: v for i, v in self.cache.items() if i in allowed}
        now = stamp()
        work = []
        pending = {}
        times = []
        for r in rows:
            sid = r["id"]
            try:
                sig = signature(r)
                cached = self.cache.get(sid)
                if cached and cached[0] == sig:
                    turns, changing = cached[1:]
                else:
                    turns, changing = view(r)
                    times.extend(m for t in turns for m in messages(t))
                    if not changing and signature(r) == sig:
                        pending[sid] = (sig, turns, changing)
                    else:
                        self.cache.pop(sid, None)
                work.append((r, turns, changing, None))
            except (
                OSError,
                KeyError,
                ValueError,
                TypeError,
                AttributeError,
                fleet.Refused,
                RecursionError,
            ):
                self.cache.pop(sid, None)
                work.append((r, [], False, "Source could not be verified"))
        if times:
            fleet.time_frame(times, now)
        self.cache.update(pending)
        # A stop, exclusion, rebind or identity change during a read invalidates the result.
        again, check_rows = scope()

        def bindings(rs):
            return {
                r["id"]: (
                    r["cwd"],
                    r["rollout_path"],
                    r["history_mode"],
                    r["creator_user_id"],
                    r["creator_account_id"],
                )
                for r in rs
                if not target or r["id"] == target[0]
            }

        fleet.check(policy == again and bindings(rows) == bindings(check_rows))
        if target:
            _, line, key = target
            for t in work[0][1]:
                group = messages(t)
                if any(
                    m["ref"]["line"] == line and m["ref"]["sha256"][:16] == key
                    for m in group
                ):
                    return dict(
                        state=t["state"],
                        messages=[
                            dict(
                                who="r" if m["role"] == "user" else "a",
                                at=m["time"],
                                text=m["text"],
                                line=m["ref"]["line"],
                                truncated=m["truncated"],
                            )
                            for m in group
                        ],
                    )
            raise fleet.Refused("changed event")
        since = (
            None
            if hours is None
            else (time.time() - 3600 * hours - 60 if hours else float("-inf"))
        )
        return dict(
            now=now, zone=fleet.ZONE, rooms=[summary(*x, since=since) for x in work]
        )

    def release(self):
        with LOCK:
            if time.monotonic() - self.last_use > 90:
                self.cache.clear()
