#!/usr/bin/env python3
"""Restore Cursor transcripts from encrypted age chunks. Stdlib only."""

from __future__ import print_function

import argparse
import gzip
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import uuid

AGE = "/opt/homebrew/bin/age"
CHUNK_RE = re.compile(r"^(\d{12})\.age$")
DIR_RE = re.compile(r"^(\d{6})$")
HEX64 = re.compile(r"^[0-9a-f]{64}$")
UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
)


class RestoreError(Exception):
    pass


def fail(msg="restore failed"):
    sys.stderr.write(msg + "\n")
    return 1


def chunk_path(checkout, seq):
    return os.path.join(
        checkout, "chunks", "%06d" % (seq // 256), "%012d.age" % seq
    )


def is_within(root, path):
    root = os.path.realpath(root)
    path = os.path.realpath(path)
    return path == root or path.startswith(root + os.sep)


def discover_last(checkout):
    root = os.path.join(checkout, "chunks")
    if not os.path.isdir(root) or os.path.islink(root):
        raise RestoreError()
    found = set()
    for name in os.listdir(root):
        dpath = os.path.join(root, name)
        m = DIR_RE.match(name)
        if not m or not os.path.isdir(dpath) or os.path.islink(dpath):
            raise RestoreError()
        bucket = int(m.group(1))
        for fname in os.listdir(dpath):
            fpath = os.path.join(dpath, fname)
            cm = CHUNK_RE.match(fname)
            if (
                not cm
                or not os.path.isfile(fpath)
                or os.path.islink(fpath)
                or not is_within(checkout, fpath)
            ):
                raise RestoreError()
            seq = int(cm.group(1))
            if seq < 1 or (seq // 256) != bucket:
                raise RestoreError()
            found.add(seq)
    if not found:
        raise RestoreError()
    last = max(found)
    if len(found) != last:
        raise RestoreError()
    return last


def decrypt(key_file, path):
    proc = subprocess.run(
        [AGE, "-d", "-i", key_file, path],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if proc.returncode != 0 or not proc.stdout:
        raise RestoreError()
    return proc.stdout


def parse_plain(blob):
    try:
        plain = gzip.decompress(blob)
    except Exception:
        raise RestoreError()
    nl = plain.find(b"\n")
    if nl < 1:
        raise RestoreError()
    try:
        header = json.loads(plain[:nl].decode("utf-8"))
    except Exception:
        raise RestoreError()
    if not isinstance(header, dict):
        raise RestoreError()
    return header, plain[nl + 1 :]


def require_header(header, seq):
    if header.get("v") != 1:
        raise RestoreError()
    if header.get("seq") != seq or not isinstance(header.get("seq"), int):
        raise RestoreError()
    session = header.get("session")
    if not isinstance(session, str) or not UUID_RE.match(session):
        raise RestoreError()
    try:
        parsed = uuid.UUID(session)
    except Exception:
        raise RestoreError()
    if str(parsed) != session:
        raise RestoreError()
    offset = header.get("offset")
    size = header.get("size")
    if not isinstance(offset, int) or not isinstance(size, int):
        raise RestoreError()
    if offset < 0 or size < 0:
        raise RestoreError()
    digest = header.get("sha256")
    if not isinstance(digest, str) or not HEX64.match(digest):
        raise RestoreError()
    previous = header.get("previous")
    if previous is not None and (
        not isinstance(previous, str) or not HEX64.match(previous)
    ):
        raise RestoreError()
    observed = header.get("observedAt")
    if not isinstance(observed, str) or not observed:
        raise RestoreError()
    return session, offset, size, digest, previous


def apply_delta(state, session, offset, size, digest, previous, delta):
    reset = offset == 0 and previous is None
    if reset:
        body = delta
    else:
        if previous is None or offset == 0:
            raise RestoreError()
        cur = state.get(session)
        if cur is None:
            raise RestoreError()
        if hashlib.sha256(cur).hexdigest() != previous:
            raise RestoreError()
        if len(cur) != offset:
            raise RestoreError()
        body = cur + delta
    if len(body) != size:
        raise RestoreError()
    if hashlib.sha256(body).hexdigest() != digest:
        raise RestoreError()
    state[session] = body


def write_output(out_dir, state):
    if os.path.exists(out_dir):
        raise RestoreError()
    os.mkdir(out_dir, 0o700)
    root = os.path.join(out_dir, "agent-transcripts")
    os.mkdir(root, 0o700)
    for session, body in state.items():
        sdir = os.path.join(root, session)
        if not is_within(out_dir, sdir):
            raise RestoreError()
        os.mkdir(sdir, 0o700)
        dest = os.path.join(sdir, session + ".jsonl")
        fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            view = memoryview(body)
            while view:
                n = os.write(fd, view)
                view = view[n:]
        finally:
            os.close(fd)
        os.chmod(dest, 0o600)
        mode = stat.S_IMODE(os.stat(dest).st_mode)
        if mode & 0o077:
            raise RestoreError()


def restore(checkout, key_file, out_dir, through):
    if not os.path.isdir(checkout) or os.path.islink(checkout):
        raise RestoreError()
    if not os.path.isfile(key_file) or os.path.islink(key_file):
        raise RestoreError()
    if os.path.exists(out_dir):
        raise RestoreError()
    last = discover_last(checkout)
    if through is None:
        end = last
    else:
        if through < 1 or through > last:
            raise RestoreError()
        end = through
    state = {}
    for seq in range(1, end + 1):
        path = chunk_path(checkout, seq)
        if (
            not os.path.isfile(path)
            or os.path.islink(path)
            or not is_within(checkout, path)
        ):
            raise RestoreError()
        header, delta = parse_plain(decrypt(key_file, path))
        session, offset, size, digest, previous = require_header(header, seq)
        apply_delta(state, session, offset, size, digest, previous, delta)
    write_output(out_dir, state)
    return end, len(state)


def main(argv):
    parser = argparse.ArgumentParser(add_help=True)
    parser.add_argument("checkout")
    parser.add_argument("key_file")
    parser.add_argument("new_output_dir")
    parser.add_argument("--through", type=int, default=None)
    try:
        args = parser.parse_args(argv)
        chunks, sessions = restore(
            args.checkout, args.key_file, args.new_output_dir, args.through
        )
    except RestoreError:
        return fail()
    except SystemExit as exc:
        return 1 if exc.code else 0
    except Exception:
        return fail()
    sys.stdout.write("chunks=%d sessions=%d\n" % (chunks, sessions))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
