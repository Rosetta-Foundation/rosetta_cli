"""Synthetic tests for ready_tail.user_turn."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from ready_tail import user_turn


def _event(role, text, content=None, message_role=None):
    if content is None:
        content = [{'type': 'text', 'text': text}]
    message = {'content': content}
    if message_role is not None:
        message['role'] = message_role
    return json.dumps({'role': role, 'message': message}).encode('utf-8')


def _original(query, timestamp='Saturday, Dec 19, 2026, 4:53 PM (UTC-6)', extra=''):
    body = (
        '<timestamp>'
        + timestamp
        + '</timestamp>\n'
        + extra
        + '<user_query>\n'
        + query
        + '\n</user_query>'
    )
    return _event('user', body)


class UserTurnTests(unittest.TestCase):
    def test_returns_stripped_query(self):
        raw = _original('  hello world  ')
        self.assertEqual(user_turn(raw), 'hello world')

    def test_allows_whitespace_and_any_timestamp(self):
        body = (
            '  <timestamp>unix-or-whatever</timestamp>  \n'
            '  <user_query>keep inner\nspace</user_query>  '
        )
        self.assertEqual(user_turn(_event('user', body)), 'keep inner\nspace')

    def test_ignores_attachment_wrappers_outside_query(self):
        extra = (
            '<image_files>\nsecret.png\n</image_files>\n'
            '<attached_files>\nnotes.txt\n</attached_files>\n'
        )
        raw = _original('visible', extra=extra)
        self.assertEqual(user_turn(raw), 'visible')

    def test_photo_before_clock_does_not_hide_original_query(self):
        body = (
            '[Image]\n[Image #2]\n<image_files>private-path\n'
            '<user_query>not a message</user_query></image_files>\n'
            '<timestamp>noon</timestamp>\n<user_query>visible</user_query>'
        )
        self.assertEqual(user_turn(_event('user', body)), 'visible')
        self.assertIsNone(user_turn(_event('user', body.replace('</image_files>', ''))))
        self.assertIsNone(user_turn(_event('user', '<system_notification>' + body)))

    def test_allows_attachments_after_query(self):
        body = (
            '<timestamp>t</timestamp>\n'
            '<user_query>after</user_query>\n'
            '<image_files>skip-me</image_files>\n'
        )
        self.assertEqual(user_turn(_event('user', body)), 'after')

    def test_ignores_non_text_content_blocks(self):
        text = (
            '<timestamp>t</timestamp>\n'
            '<user_query>photo note</user_query>'
        )
        content = [
            {'type': 'image', 'data': 'should-not-be-read'},
            {'type': 'text', 'text': text},
        ]
        self.assertEqual(
            user_turn(_event('user', text, content=content)),
            'photo note',
        )

    def test_excludes_untimestamped_replay(self):
        body = '<user_query>\nreplayed prompt\n</user_query>'
        self.assertIsNone(user_turn(_event('user', body)))

    def test_excludes_timestamp_without_query(self):
        body = '<timestamp>t</timestamp>\nplain follow-up'
        self.assertIsNone(user_turn(_event('user', body)))

    def test_excludes_injected_notification(self):
        body = (
            '<timestamp>t</timestamp>\n'
            '<system_notification>wake</system_notification>\n'
            '<user_query>nope</user_query>'
        )
        self.assertIsNone(user_turn(_event('user', body)))

    def test_excludes_harness_follow_up_without_envelope(self):
        body = 'Please continue from the last step.'
        self.assertIsNone(user_turn(_event('user', body)))

    def test_excludes_query_embedded_in_attachment_wrapper(self):
        body = (
            '<timestamp>t</timestamp>\n'
            '<image_files>\n'
            '<user_query>hidden</user_query>\n'
            '</image_files>'
        )
        self.assertIsNone(user_turn(_event('user', body)))

    def test_excludes_assistant_and_tool_roles(self):
        body = (
            '<timestamp>t</timestamp>\n'
            '<user_query>nope</user_query>'
        )
        self.assertIsNone(user_turn(_event('assistant', body)))
        self.assertIsNone(user_turn(_event('tool', body)))

    def test_excludes_multiple_query_envelopes(self):
        body = (
            '<timestamp>t</timestamp>\n'
            '<user_query>one</user_query>\n'
            '<user_query>two</user_query>'
        )
        self.assertIsNone(user_turn(_event('user', body)))

    def test_excludes_multiple_text_blocks(self):
        first = '<timestamp>t</timestamp>\n<user_query>a</user_query>'
        second = '<timestamp>t</timestamp>\n<user_query>b</user_query>'
        content = [
            {'type': 'text', 'text': first},
            {'type': 'text', 'text': second},
        ]
        self.assertIsNone(user_turn(_event('user', first, content=content)))

    def test_excludes_leading_text_before_timestamp(self):
        body = (
            'note\n<timestamp>t</timestamp>\n'
            '<user_query>nope</user_query>'
        )
        self.assertIsNone(user_turn(_event('user', body)))

    def test_excludes_string_content(self):
        raw = json.dumps(
            {
                'role': 'user',
                'message': {
                    'content': (
                        '<timestamp>t</timestamp>'
                        '<user_query>nope</user_query>'
                    )
                },
            }
        ).encode('utf-8')
        self.assertIsNone(user_turn(raw))

    def test_malformed_json_raises(self):
        with self.assertRaises(ValueError):
            user_turn(b'{not json')

    def test_invalid_utf8_raises(self):
        with self.assertRaises(ValueError):
            user_turn(b'\xff\xfe{"role":"user"}')

    def test_partial_json_line_raises(self):
        with self.assertRaises(ValueError):
            user_turn(b'{"role":"user","message":')


if __name__ == '__main__':
    unittest.main()
