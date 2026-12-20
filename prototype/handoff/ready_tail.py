"""Pure parser for original Cursor user turns in JSONL events."""

from __future__ import annotations

import json
import re
from typing import Any, Optional

_TIMESTAMP = re.compile(r'<timestamp>[^<>]+</timestamp>')
_IMAGE_MARKER = re.compile(r'\[Image(?: #\d+)?\]\s*')
_OPEN = {
    'user_query': '</user_query>',
    'image_files': '</image_files>',
    'attached_files': '</attached_files>',
}


def user_turn(raw: bytes) -> Optional[str]:
    """Return stripped query text for an original user turn, else None.

    Raises ValueError for invalid UTF-8 or malformed JSON.
    """
    try:
        text = raw.decode('utf-8')
    except UnicodeDecodeError as exc:
        raise ValueError('invalid UTF-8') from exc
    try:
        event = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError('malformed JSON') from exc
    body = _user_text(event)
    if body is None:
        return None
    return _query_from_envelope(body)


def _user_text(event: Any) -> Optional[str]:
    if not isinstance(event, dict) or event.get('role') != 'user':
        return None
    message = event.get('message')
    if not isinstance(message, dict):
        return None
    if 'role' in message and message.get('role') != 'user':
        return None
    content = message.get('content')
    if not isinstance(content, list):
        return None
    texts = []
    for block in content:
        if not isinstance(block, dict):
            return None
        kind = block.get('type')
        if kind == 'text':
            value = block.get('text')
            if not isinstance(value, str):
                return None
            texts.append(value)
        elif kind in (None, 'image', 'image_url', 'input_image'):
            continue
        else:
            return None
    if len(texts) != 1:
        return None
    return texts[0]


def _query_from_envelope(body: str) -> Optional[str]:
    # Cursor can put upload placeholders and their metadata before the clock.
    # Consume only complete, recognized prefixes, never scan ahead for a query.
    body = body.lstrip()
    pos = 0
    while True:
        marker = _IMAGE_MARKER.match(body, pos)
        if marker is not None:
            pos = marker.end()
            continue
        tag = _open_tag_at(body, pos)
        if tag not in ('image_files', 'attached_files'):
            break
        end = body.find(_OPEN[tag], pos)
        if end < 0:
            return None
        pos = end + len(_OPEN[tag])
        while pos < len(body) and body[pos].isspace():
            pos += 1
    match = _TIMESTAMP.match(body, pos)
    if match is None:
        return None
    rest = body[match.end() :]
    query = None
    pos = 0
    length = len(rest)
    while pos < length:
        while pos < length and rest[pos].isspace():
            pos += 1
        if pos >= length:
            break
        tag = _open_tag_at(rest, pos)
        if tag is None:
            return None
        close = _OPEN[tag]
        start = pos + len(tag) + 2
        end = rest.find(close, start)
        if end < 0:
            return None
        inner = rest[start:end]
        if tag == 'user_query':
            if query is not None:
                return None
            if '<user_query>' in inner or '</user_query>' in inner:
                return None
            query = inner
        pos = end + len(close)
    if query is None:
        return None
    return query.strip()


def _open_tag_at(text: str, pos: int) -> Optional[str]:
    for tag in _OPEN:
        token = '<' + tag + '>'
        if text.startswith(token, pos):
            return tag
    return None
