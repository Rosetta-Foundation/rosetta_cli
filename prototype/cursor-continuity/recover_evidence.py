#!/usr/bin/env python3
"""Recover encrypted evidence objects from a checkout. Stdlib only."""

from __future__ import print_function

import argparse
import gzip
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import uuid

AGE = "/opt/homebrew/bin/age"
MAX_PART = 32 * 1024 * 1024
HEX64 = re.compile(r"^[0-9a-f]{64}$")
UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
)
LFS_PREFIX = b"version https://git-lfs.github.com/spec/v1"


class RecoverError(Exception):
    pass


def fail():
    sys.stderr.write("recover failed\n")
    return 1


def is_within(root, path):
    root = os.path.realpath(root)
    path = os.path.realpath(path)
    return path == root or path.startswith(root + os.sep)


def require_file(path, root=None):
    if os.path.islink(path) or not os.path.isfile(path):
        raise RecoverError()
    if root is not None and not is_within(root, path):
        raise RecoverError()
    return path


def require_dir(path):
    if os.path.islink(path) or not os.path.isdir(path):
        raise RecoverError()
    return path


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def looks_like_lfs_pointer(path):
    size = os.path.getsize(path)
    if size > 1024:
        return False
    with open(path, "rb") as fh:
        head = fh.read(1024)
    return head.startswith(LFS_PREFIX)


def decrypt_bytes(key_file, path):
    proc = subprocess.run(
        [AGE, "-d", "-i", key_file, path],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if proc.returncode != 0:
        raise RecoverError()
    return proc.stdout


def gunzip_limited(blob):
    try:
        plain = gzip.decompress(blob)
    except Exception:
        raise RecoverError()
    if len(plain) > MAX_PART:
        raise RecoverError()
    return plain


def load_index(checkout, key_file):
    path = os.path.join(checkout, "evidence", "index.json.gz.age")
    require_file(path, checkout)
    raw = decrypt_bytes(key_file, path)
    try:
        index = json.loads(gzip.decompress(raw).decode("utf-8"))
    except Exception:
        raise RecoverError()
    if not isinstance(index, dict) or index.get("v") != 1:
        raise RecoverError()
    objects = index.get("objects")
    links = index.get("links")
    if not isinstance(objects, dict) or not isinstance(links, list):
        raise RecoverError()
    return index, objects, links


def valid_uuid(value):
    if not isinstance(value, str) or not UUID_RE.match(value):
        return False
    try:
        return str(uuid.UUID(value)) == value
    except Exception:
        return False


def validate_links(links, objects):
    for link in links:
        if not isinstance(link, dict):
            raise RecoverError()
        if not valid_uuid(link.get("session")):
            raise RecoverError()
        if not isinstance(link.get("kind"), str) or not link.get("kind"):
            raise RecoverError()
        digest = link.get("sha256")
        if digest is None:
            continue
        if not isinstance(digest, str) or not HEX64.match(digest):
            raise RecoverError()
        if digest not in objects:
            raise RecoverError()


def part_path(checkout, oid, lfs):
    folder = "large" if lfs else "objects"
    path = os.path.join(checkout, "evidence", folder, oid + ".age")
    if ".." in oid or os.sep in oid:
        raise RecoverError()
    return path


def recover_part(checkout, key_file, part):
    if not isinstance(part, dict):
        raise RecoverError()
    oid = part.get("oid")
    lfs = part.get("lfs")
    gz = part.get("gzip")
    if not isinstance(oid, str) or not HEX64.match(oid):
        raise RecoverError()
    if not isinstance(lfs, bool) or not isinstance(gz, bool):
        raise RecoverError()
    path = part_path(checkout, oid, lfs)
    require_file(path, checkout)
    if lfs and looks_like_lfs_pointer(path):
        raise RecoverError()
    if sha256_file(path) != oid:
        raise RecoverError()
    blob = decrypt_bytes(key_file, path)
    if gz:
        blob = gunzip_limited(blob)
    elif len(blob) > MAX_PART:
        raise RecoverError()
    return blob, lfs


def write_private(path, data):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        view = memoryview(data)
        while view:
            n = os.write(fd, view)
            view = view[n:]
    finally:
        os.close(fd)
    os.chmod(path, 0o600)
    if stat.S_IMODE(os.stat(path).st_mode) & 0o077:
        raise RecoverError()


def recover(checkout, key_file, out_dir, skip_large):
    require_dir(checkout)
    require_file(key_file)
    if os.path.exists(out_dir) or os.path.islink(out_dir):
        raise RecoverError()
    index, objects, links = load_index(checkout, key_file)
    validate_links(links, objects)

    planned = []
    skipped = 0
    for digest, meta in objects.items():
        if not isinstance(digest, str) or not HEX64.match(digest):
            raise RecoverError()
        if not isinstance(meta, dict):
            raise RecoverError()
        size = meta.get("size")
        parts = meta.get("parts")
        if not isinstance(size, int) or size < 0:
            raise RecoverError()
        if not isinstance(parts, list) or (size > 0 and not parts):
            raise RecoverError()
        uses_lfs = False
        for part in parts:
            if not isinstance(part, dict) or not isinstance(part.get("lfs"), bool):
                raise RecoverError()
            if part.get("lfs"):
                uses_lfs = True
        if skip_large and uses_lfs:
            skipped += 1
            continue
        planned.append((digest, size, parts))

    recovered = set()
    tmp = out_dir + ".partial"
    if os.path.exists(tmp) or os.path.islink(tmp):
        raise RecoverError()
    try:
        os.mkdir(tmp, 0o700)
        obj_dir = os.path.join(tmp, "objects")
        os.mkdir(obj_dir, 0o700)
        part_count = 0
        for digest, size, parts in planned:
            dest = os.path.join(obj_dir, digest)
            if not is_within(tmp, dest):
                raise RecoverError()
            hasher = hashlib.sha256()
            written = 0
            fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            try:
                for part in parts:
                    blob, _lfs = recover_part(checkout, key_file, part)
                    part_count += 1
                    hasher.update(blob)
                    written += len(blob)
                    view = memoryview(blob)
                    while view:
                        n = os.write(fd, view)
                        view = view[n:]
            finally:
                os.close(fd)
            os.chmod(dest, 0o600)
            if written != size or hasher.hexdigest() != digest:
                raise RecoverError()
            recovered.add(digest)
        if not skip_large:
            for link in links:
                digest = link.get("sha256")
                if digest is not None and digest not in recovered:
                    raise RecoverError()
        index_bytes = json.dumps(index, separators=(",", ":"), sort_keys=True)
        write_private(
            os.path.join(tmp, "index.json"), index_bytes.encode("utf-8")
        )
        os.rename(tmp, out_dir)
    except Exception:
        if os.path.isdir(tmp) and not os.path.islink(tmp):
            shutil.rmtree(tmp, ignore_errors=True)
        raise
    return len(recovered), part_count, len(links), skipped


def main(argv):
    parser = argparse.ArgumentParser(add_help=True)
    parser.add_argument("checkout")
    parser.add_argument("key")
    parser.add_argument("new_output")
    parser.add_argument("--skip-large", action="store_true")
    try:
        args = parser.parse_args(argv)
        objects, parts, links, skipped = recover(
            args.checkout, args.key, args.new_output, args.skip_large
        )
    except RecoverError:
        return fail()
    except SystemExit as exc:
        return 1 if exc.code else 0
    except Exception:
        return fail()
    partial = 1 if skipped else 0
    sys.stdout.write(
        "objects=%d parts=%d links=%d skipped=%d partial=%d\n"
        % (objects, parts, links, skipped, partial)
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
