import json
import unittest
from codex_usage import last_turn, report


class UsageTest(unittest.TestCase):
    def test_latest_only(self):
        def sample(n):
            return json.dumps(dict(type="event_msg", payload=dict(
                type="token_count", private="omit this",
                rate_limits=dict(limit_id="codex", primary=dict(used_percent=n)),
                info=dict(total_token_usage=dict(total_tokens=n))))).encode()
        result = report([sample(1), sample(5), b'{"type":"token_count"'])
        self.assertEqual(result["primary"]["used_percent"], 5)
        self.assertEqual(result["session_tokens"]["total_tokens"], 5)
        self.assertIsNone(result["credit_balance"])
        self.assertNotIn("omit this", str(result))

    def test_empty(self):
        self.assertEqual(report([b'{"type":"response_item"}']), {})

    def test_last_turn(self):
        def rec(turn, resp, inp, cached, out):
            return json.dumps(dict(type="token_usage_record", payload=dict(
                turn_id=turn, response_id=resp, usage=dict(
                    input_tokens=inp, cached_input_tokens=cached,
                    output_tokens=out)))).encode()
        lines = [
            rec("t1", "a", 50, 10, 2),
            rec("t2", "r", 100, 90, 5),
            rec("t2", "r", 100, 90, 5),
            rec("t2", "s", 20, 5, 3),
            b'{"type":"token_usage_record"',
            json.dumps(dict(type="event_msg", payload=dict(turn_id="t2"))).encode(),
            json.dumps(dict(type="token_usage_record", payload=dict(
                turn_id="t2", response_id="m"))).encode(),
            rec("t2", "bad", 10, 20, 1),
        ]
        result = last_turn(lines)
        self.assertEqual(set(result), {
            "responses", "cached_input_tokens",
            "uncached_input_tokens", "output_tokens"})
        self.assertEqual(result["responses"], 2)
        self.assertEqual(result["cached_input_tokens"], 95)
        self.assertEqual(result["uncached_input_tokens"], 25)
        self.assertEqual(result["output_tokens"], 8)

    def test_last_turn_empty(self):
        self.assertEqual(last_turn([]), {})
        self.assertEqual(last_turn([b"not-json", b'{"type":"response_item"}']), {})
