#!/usr/bin/env python3
"""Synthetic evidence recovery tests. No real keys or corpus."""

from __future__ import print_function

import gzip
import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "recover_evidence.py")
AGE = "/opt/homebrew/bin/age"
AGE_KEYGEN = "/opt/homebrew/bin/age-keygen"
SESSION = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"


def sha(data):
    return hashlib.sha256(data).hexdigest()


class RecoverEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="recover-ev-")
        self.key = os.path.join(self.tmp, "key.txt")
        subprocess.check_call(
            [AGE_KEYGEN, "-o", self.key],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        rec = None
        with open(self.key, "r") as fh:
            for line in fh:
                if line.startswith("# public key: "):
                    rec = line.split(": ", 1)[1].strip()
        self.assertTrue(rec)
        self.recipient = rec
        self.checkout = os.path.join(self.tmp, "checkout")
        os.makedirs(os.path.join(self.checkout, "evidence", "objects"))
        os.makedirs(os.path.join(self.checkout, "evidence", "large"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def encrypt_to(self, dest, blob):
        proc = subprocess.run(
            [AGE, "-r", self.recipient, "-o", dest],
            input=blob,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )
        self.assertEqual(proc.returncode, 0)
        with open(dest, "rb") as fh:
            return sha(fh.read())

    def add_part(self, plain, lfs=False, gz=False):
        payload = gzip.compress(plain) if gz else plain
        folder = "large" if lfs else "objects"
        tmp = os.path.join(self.tmp, "part.age")
        oid_tmp = self.encrypt_to(tmp, payload)
        dest = os.path.join(self.checkout, "evidence", folder, oid_tmp + ".age")
        os.rename(tmp, dest)
        return {"oid": oid_tmp, "lfs": lfs, "gzip": gz}

    def write_index(self, objects, links):
        body = gzip.compress(
            json.dumps(
                {"v": 1, "objects": objects, "links": links},
                separators=(",", ":"),
            ).encode("utf-8")
        )
        dest = os.path.join(self.checkout, "evidence", "index.json.gz.age")
        self.encrypt_to(dest, body)

    def run_recover(self, out, skip_large=False, key=None, checkout=None):
        cmd = [
            sys.executable,
            "-I",
            SCRIPT,
            checkout or self.checkout,
            key or self.key,
            out,
        ]
        if skip_large:
            cmd.append("--skip-large")
        return subprocess.run(
            cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False
        )

    def test_multipart_gzip_lfs_and_links(self):
        a = b"hello-"
        b = b"\xff\xfe-world"
        full = a + b
        large = b"LFS-OBJECT-BYTES\n"
        p1 = self.add_part(a, gz=True)
        p2 = self.add_part(b, gz=False)
        p3 = self.add_part(large, lfs=True, gz=True)
        digest = sha(full)
        large_digest = sha(large)
        self.write_index(
            {
                digest: {"size": len(full), "parts": [p1, p2]},
                large_digest: {"size": len(large), "parts": [p3]},
            },
            [
                {
                    "session": SESSION,
                    "kind": "attachment",
                    "sha256": digest,
                    "name": "note.bin",
                },
                {
                    "session": SESSION,
                    "kind": "archive",
                    "sha256": large_digest,
                },
                {"session": SESSION, "kind": "missing-ref", "sha256": None},
            ],
        )
        out = os.path.join(self.tmp, "out")
        proc = self.run_recover(out)
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(
            proc.stdout, b"objects=2 parts=3 links=3 skipped=0 partial=0\n"
        )
        self.assertEqual(proc.stderr, b"")
        with open(os.path.join(out, "objects", digest), "rb") as fh:
            self.assertEqual(fh.read(), full)
        with open(os.path.join(out, "objects", large_digest), "rb") as fh:
            self.assertEqual(fh.read(), large)
        with open(os.path.join(out, "index.json"), "r") as fh:
            index = json.load(fh)
        self.assertEqual(index["links"][0]["name"], "note.bin")
        mode = stat.S_IMODE(
            os.stat(os.path.join(out, "objects", digest)).st_mode
        )
        self.assertEqual(mode, 0o600)

    def test_skip_large_partial_and_default_missing_lfs(self):
        small = b"small"
        large = b"large-bytes"
        ps = self.add_part(small)
        pl = self.add_part(large, lfs=True)
        sd, ld = sha(small), sha(large)
        self.write_index(
            {
                sd: {"size": len(small), "parts": [ps]},
                ld: {"size": len(large), "parts": [pl]},
            },
            [
                {"session": SESSION, "kind": "a", "sha256": sd},
                {"session": SESSION, "kind": "b", "sha256": ld},
            ],
        )
        os.remove(
            os.path.join(self.checkout, "evidence", "large", pl["oid"] + ".age")
        )
        out_fail = os.path.join(self.tmp, "need-lfs")
        proc = self.run_recover(out_fail)
        self.assertNotEqual(proc.returncode, 0)
        self.assertFalse(os.path.exists(out_fail))

        out = os.path.join(self.tmp, "skipped")
        proc = self.run_recover(out, skip_large=True)
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(
            proc.stdout, b"objects=1 parts=1 links=2 skipped=1 partial=1\n"
        )
        self.assertTrue(os.path.isfile(os.path.join(out, "objects", sd)))
        self.assertFalse(os.path.exists(os.path.join(out, "objects", ld)))

    def test_pointer_wrong_key_digest_symlink_existing(self):
        body = b"secret-evidence"
        part = self.add_part(body, lfs=True)
        digest = sha(body)
        self.write_index(
            {digest: {"size": len(body), "parts": [part]}},
            [{"session": SESSION, "kind": "attachment", "sha256": digest}],
        )
        lfs_path = os.path.join(
            self.checkout, "evidence", "large", part["oid"] + ".age"
        )
        with open(lfs_path, "rb") as fh:
            hydrated = fh.read()
        with open(lfs_path, "wb") as fh:
            fh.write(
                b"version https://git-lfs.github.com/spec/v1\n"
                b"oid sha256:" + part["oid"].encode("ascii") + b"\n"
                b"size 123\n"
            )
        proc = self.run_recover(os.path.join(self.tmp, "ptr"))
        self.assertNotEqual(proc.returncode, 0)

        with open(lfs_path, "wb") as fh:
            fh.write(hydrated)

        other = os.path.join(self.tmp, "other.key")
        subprocess.check_call(
            [AGE_KEYGEN, "-o", other],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        proc = self.run_recover(os.path.join(self.tmp, "wk"), key=other)
        self.assertNotEqual(proc.returncode, 0)
        self.assertNotIn(b"secret-evidence", proc.stderr)
        self.assertNotIn(b"AGE-SECRET-KEY", proc.stderr)

        with open(lfs_path, "ab") as fh:
            fh.write(b"x")
        proc = self.run_recover(os.path.join(self.tmp, "bad-oid"))
        self.assertNotEqual(proc.returncode, 0)

        exists = os.path.join(self.tmp, "exists")
        os.mkdir(exists)
        proc = self.run_recover(exists)
        self.assertNotEqual(proc.returncode, 0)

        link = os.path.join(self.tmp, "checkout-link")
        os.symlink(self.checkout, link)
        proc = self.run_recover(os.path.join(self.tmp, "sym"), checkout=link)
        self.assertNotEqual(proc.returncode, 0)

    def test_missing_linked_object(self):
        body = b"present"
        part = self.add_part(body)
        digest = sha(body)
        missing = "ab" * 32
        self.write_index(
            {digest: {"size": len(body), "parts": [part]}},
            [{"session": SESSION, "kind": "attachment", "sha256": missing}],
        )
        proc = self.run_recover(os.path.join(self.tmp, "miss"))
        self.assertNotEqual(proc.returncode, 0)


if __name__ == "__main__":
    unittest.main()
