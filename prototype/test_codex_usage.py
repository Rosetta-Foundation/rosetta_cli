import json
import unittest
from codex_usage import report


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
