#!/usr/bin/env python3
"""Synthetic restore tests. No real keys, corpus, or network."""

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
RESTORE = os.path.join(HERE, "restore.py")
AGE = "/opt/homebrew/bin/age"
AGE_KEYGEN = "/opt/homebrew/bin/age-keygen"
SESSION_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
SESSION_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def header(seq, session, offset, body, previous, observed="2026-01-01T00:00:00Z"):
    return {
        "v": 1,
        "seq": seq,
        "session": session,
        "offset": offset,
        "size": len(body),
        "sha256": sha(body),
        "previous": previous,
        "observedAt": observed,
    }


class RestoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="restore-test-")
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
        os.mkdir(self.checkout)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write_chunk(self, seq, hdr, delta, checkout=None):
        checkout = checkout or self.checkout
        plain = json.dumps(hdr, separators=(",", ":")).encode("utf-8") + b"\n" + delta
        blob = gzip.compress(plain)
        bucket = os.path.join(checkout, "chunks", "%06d" % (seq // 256))
        os.makedirs(bucket, exist_ok=True)
        dest = os.path.join(bucket, "%012d.age" % seq)
        proc = subprocess.run(
            [AGE, "-r", self.recipient, "-o", dest],
            input=blob,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )
        self.assertEqual(proc.returncode, 0)

    def run_restore(self, out, through=None, checkout=None, key=None):
        cmd = [
            sys.executable,
            RESTORE,
            checkout or self.checkout,
            key or self.key,
            out,
        ]
        if through is not None:
            cmd.extend(["--through", str(through)])
        return subprocess.run(
            cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False
        )

    def read_transcript(self, out, session):
        path = os.path.join(out, "agent-transcripts", session, session + ".jsonl")
        with open(path, "rb") as fh:
            return fh.read()

    def test_snapshot_append_reset_binary_and_through(self):
        first = b'{"role":"user"}\n'
        extra = b"\xff\xfe not utf8\n"
        full = first + extra
        reset = b"reset-bytes\x00\x01"
        other = b"other-session\n"
        self.write_chunk(1, header(1, SESSION_A, 0, first, None), first)
        self.write_chunk(
            2, header(2, SESSION_A, len(first), full, sha(first)), extra
        )
        self.write_chunk(3, header(3, SESSION_B, 0, other, None), other)
        self.write_chunk(4, header(4, SESSION_A, 0, reset, None), reset)

        out = os.path.join(self.tmp, "out-full")
        proc = self.run_restore(out)
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(proc.stdout, b"chunks=4 sessions=2\n")
        self.assertEqual(proc.stderr, b"")
        self.assertEqual(self.read_transcript(out, SESSION_A), reset)
        self.assertEqual(self.read_transcript(out, SESSION_B), other)
        tpath = os.path.join(
            out, "agent-transcripts", SESSION_A, SESSION_A + ".jsonl"
        )
        self.assertEqual(stat.S_IMODE(os.stat(tpath).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(out).st_mode), 0o700)

        mid = os.path.join(self.tmp, "out-through")
        proc = self.run_restore(mid, through=2)
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(proc.stdout, b"chunks=2 sessions=1\n")
        self.assertEqual(self.read_transcript(mid, SESSION_A), full)
        self.assertFalse(
            os.path.exists(
                os.path.join(mid, "agent-transcripts", SESSION_B)
            )
        )

    def test_refuse_existing_output_and_gap_and_bad_digest(self):
        body = b"ok\n"
        self.write_chunk(1, header(1, SESSION_A, 0, body, None), body)
        exists = os.path.join(self.tmp, "exists")
        os.mkdir(exists)
        proc = self.run_restore(exists)
        self.assertNotEqual(proc.returncode, 0)
        self.assertEqual(proc.stdout, b"")

        gap_checkout = os.path.join(self.tmp, "gap")
        os.mkdir(gap_checkout)
        self.write_chunk(1, header(1, SESSION_A, 0, body, None), body, gap_checkout)
        self.write_chunk(3, header(3, SESSION_A, 0, body, None), body, gap_checkout)
        proc = self.run_restore(os.path.join(self.tmp, "gap-out"), checkout=gap_checkout)
        self.assertNotEqual(proc.returncode, 0)

        bad = os.path.join(self.tmp, "bad")
        os.mkdir(bad)
        hdr = header(1, SESSION_A, 0, body, None)
        hdr["sha256"] = "0" * 64
        self.write_chunk(1, hdr, body, bad)
        proc = self.run_restore(os.path.join(self.tmp, "bad-out"), checkout=bad)
        self.assertNotEqual(proc.returncode, 0)
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "bad-out")))

    def test_append_requires_prior_digest_and_offset(self):
        first = b"aaaa"
        second = first + b"bbbb"
        self.write_chunk(1, header(1, SESSION_A, 0, first, None), first)
        bad_prev = header(2, SESSION_A, len(first), second, "a" * 64)
        self.write_chunk(2, bad_prev, b"bbbb")
        proc = self.run_restore(os.path.join(self.tmp, "prev-out"))
        self.assertNotEqual(proc.returncode, 0)

        checkout = os.path.join(self.tmp, "off")
        os.mkdir(checkout)
        self.write_chunk(1, header(1, SESSION_A, 0, first, None), first, checkout)
        self.write_chunk(
            2,
            header(2, SESSION_A, 1, second, sha(first)),
            b"bbbb",
            checkout,
        )
        proc = self.run_restore(
            os.path.join(self.tmp, "off-out"), checkout=checkout
        )
        self.assertNotEqual(proc.returncode, 0)

    def test_wrong_key_fails_closed(self):
        body = b"secret-transcript\n"
        self.write_chunk(1, header(1, SESSION_A, 0, body, None), body)
        other = os.path.join(self.tmp, "other.key")
        subprocess.check_call(
            [AGE_KEYGEN, "-o", other],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        proc = self.run_restore(os.path.join(self.tmp, "wrong-out"), key=other)
        self.assertNotEqual(proc.returncode, 0)
        self.assertEqual(proc.stdout, b"")
        self.assertNotIn(b"secret-transcript", proc.stderr)
        self.assertNotIn(b"AGE-SECRET-KEY", proc.stderr)

    def test_bucket_boundary_seq_256(self):
        body = b"x"
        for seq in range(1, 257):
            self.write_chunk(seq, header(seq, SESSION_A, 0, body, None), body)
        out = os.path.join(self.tmp, "b256")
        proc = self.run_restore(out)
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(proc.stdout, b"chunks=256 sessions=1\n")
        self.assertTrue(
            os.path.isfile(
                os.path.join(self.checkout, "chunks", "000001", "000000000256.age")
            )
        )
        self.assertEqual(self.read_transcript(out, SESSION_A), body)


if __name__ == "__main__":
    unittest.main()
