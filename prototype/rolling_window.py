"""Deterministic bounded rolling context planner (stdlib, Python 3.9)."""

import json

_MARK = ' […] '
_FIELD_CAP = 160
_RESERVE_CAP = 640
_DUMP = {'ensure_ascii': False, 'separators': (',', ':')}


def plan(history, current, budget, pinned=()):
    """Pack current, whole pins, recent turns, and older excerpts into JSON.

    ``history`` is chronological ``(id, user, assistant)`` turns. ``budget`` is
    the maximum UTF-8 byte size of the returned JSON object. Pins and
    ``current`` are never dropped or rewritten. Raises ``ValueError`` when a
    pin id is absent or the mandatory payload cannot fit even with no extra
    history.
    """
    turns = [
        {'id': tid, 'user': user, 'assistant': assistant}
        for tid, user, assistant in history
    ]
    n = len(turns)
    known = set(turn['id'] for turn in turns)
    seen_pins = set()
    for pid in pinned:
        if pid not in known:
            raise ValueError('missing pin: %r' % (pid,))
        seen_pins.add(pid)

    is_pin = [turn['id'] in seen_pins for turn in turns]
    current_j = _jdump(current)
    whole_sz = [_utf8(_jdump(turn)) for turn in turns]
    base = _bases(n, is_pin, whole_sz)

    if _parts_size(current_j, base, 0, 0, 0, base['omitted'][0]) > budget:
        raise ValueError('budget too small for current and pins')
    if _parts_size(current_j, base, n, 0, 0, 0) <= budget:
        return _render(current, turns, [], [], 0)

    reserve = min(max(budget // 5, 0), _RESERVE_CAP)
    k = _best_k(n, current_j, base, budget - reserve)
    if k is None:
        k = _best_k(n, current_j, base, budget)
        if k is None:
            k = 0

    excerpts = _collect_excerpts(
        n, k, turns, is_pin, current_j, base, budget
    )
    k, excerpts = _reclaim_recent(
        n, k, turns, is_pin, current_j, base, budget, excerpts
    )

    start = n - k
    recent = turns[start:]
    recent_ids = set(turn['id'] for turn in recent)
    pins = [
        turns[i]
        for i in range(n)
        if is_pin[i] and turns[i]['id'] not in recent_ids
    ]
    excerpt_turns = [item[1] for item in excerpts]
    represented = set(recent_ids)
    represented.update(turn['id'] for turn in pins)
    represented.update(item[1]['id'] for item in excerpts)
    omitted = n - len(represented)
    raw = _render(current, recent, pins, excerpt_turns, omitted)
    if _utf8(raw) > budget:
        raise ValueError('budget too small for current and pins')
    return raw


def _bases(n, is_pin, whole_sz):
    recent_sum = [0] * (n + 1)
    recent_count = [0] * (n + 1)
    pin_sum = [0] * (n + 1)
    pin_count = [0] * (n + 1)
    omitted = [0] * (n + 1)
    total_pin_sum = 0
    total_pin_count = 0
    for i in range(n):
        if is_pin[i]:
            total_pin_sum += whole_sz[i]
            total_pin_count += 1
    pin_sum[0] = total_pin_sum
    pin_count[0] = total_pin_count
    omitted[0] = n - total_pin_count
    for k in range(1, n + 1):
        i = n - k
        recent_sum[k] = recent_sum[k - 1] + whole_sz[i]
        recent_count[k] = k
        pin_sum[k] = pin_sum[k - 1]
        pin_count[k] = pin_count[k - 1]
        omitted[k] = omitted[k - 1]
        if is_pin[i]:
            pin_sum[k] -= whole_sz[i]
            pin_count[k] -= 1
        else:
            omitted[k] -= 1
    return {
        'recent_sum': recent_sum,
        'recent_count': recent_count,
        'pin_sum': pin_sum,
        'pin_count': pin_count,
        'omitted': omitted,
    }


def _best_k(n, current_j, base, limit):
    best = None
    for k in range(0, n + 1):
        if _parts_size(current_j, base, k, 0, 0, base['omitted'][k]) <= limit:
            best = k
    return best


def _collect_excerpts(n, k, turns, is_pin, current_j, base, budget):
    start = n - k
    represented = set(turns[i]['id'] for i in range(start, n))
    for i in range(n):
        if is_pin[i]:
            represented.add(turns[i]['id'])

    candidates = []
    if n and turns[0]['id'] not in represented:
        candidates.append(0)
    for i in range(start - 1, 0, -1):
        if turns[i]['id'] not in represented:
            candidates.append(i)

    excerpts = []
    excerpt_sum = 0
    excerpt_count = 0
    omitted = n - len(represented)
    for i in candidates:
        chosen = _fit_excerpt(
            current_j,
            base,
            k,
            excerpt_sum,
            excerpt_count,
            omitted - 1,
            budget,
            turns[i],
        )
        if chosen is None:
            continue
        excerpt, size = chosen
        excerpts.append((i, excerpt, size))
        excerpt_sum += size
        excerpt_count += 1
        omitted -= 1
        represented.add(turns[i]['id'])
    excerpts.sort(key=lambda item: item[0])
    return excerpts


def _reclaim_recent(
    n, k, turns, is_pin, current_j, base, budget, excerpts
):
    excerpt_map = dict((item[0], item) for item in excerpts)
    excerpt_sum = sum(item[2] for item in excerpts)
    excerpt_count = len(excerpts)
    while k < n:
        enter = n - (k + 1)
        trial_sum = excerpt_sum
        trial_count = excerpt_count
        dropped = excerpt_map.get(enter)
        if dropped is not None:
            trial_sum -= dropped[2]
            trial_count -= 1
        omitted = base['omitted'][k + 1] - trial_count
        size = _parts_size(
            current_j, base, k + 1, trial_sum, trial_count, omitted
        )
        if size > budget:
            break
        k += 1
        if dropped is not None:
            del excerpt_map[enter]
            excerpt_sum = trial_sum
            excerpt_count = trial_count
    excerpts = [excerpt_map[i] for i in sorted(excerpt_map)]
    return k, excerpts


def _fit_excerpt(
    current_j,
    base,
    k,
    excerpt_sum,
    excerpt_count,
    omitted,
    budget,
    turn,
):
    max_len = max(len(turn['user']), len(turn['assistant']), len(_MARK))
    lo = 0
    hi = min(_FIELD_CAP, max_len)
    best = None
    while lo <= hi:
        mid = (lo + hi) // 2
        excerpt = _clip_turn(turn, mid)
        if excerpt is None:
            lo = mid + 1
            continue
        size = _utf8(_jdump(excerpt))
        window = _parts_size(
            current_j,
            base,
            k,
            excerpt_sum + size,
            excerpt_count + 1,
            omitted,
        )
        if window <= budget:
            best = (excerpt, size)
            lo = mid + 1
        else:
            hi = mid - 1
    return best


def _clip_turn(turn, limit):
    user = _clip(turn['user'], limit)
    assistant = _clip(turn['assistant'], limit)
    if user is None or assistant is None:
        return None
    return {'id': turn['id'], 'user': user, 'assistant': assistant}


def _clip(text, limit):
    if len(text) <= limit:
        return text
    if limit < len(_MARK) + 2:
        return None
    keep = limit - len(_MARK)
    head = keep // 2
    tail = keep - head
    if tail:
        return text[:head] + _MARK + text[-tail:]
    return text[:head] + _MARK


def _render(current, recent, pins, excerpts, omitted):
    return _jdump(
        {
            'current': current,
            'recent': recent,
            'pins': pins,
            'excerpts': excerpts,
            'omitted': omitted,
        }
    )


def _parts_size(current_j, base, k, excerpt_sum, excerpt_count, omitted):
    return (
        _utf8('{"current":')
        + _utf8(current_j)
        + _utf8(',"recent":')
        + _array_size(base['recent_sum'][k], base['recent_count'][k])
        + _utf8(',"pins":')
        + _array_size(base['pin_sum'][k], base['pin_count'][k])
        + _utf8(',"excerpts":')
        + _array_size(excerpt_sum, excerpt_count)
        + _utf8(',"omitted":')
        + _utf8(str(omitted))
        + 1
    )


def _array_size(total, count):
    if count == 0:
        return 2
    return 2 + total + (count - 1)


def _jdump(value):
    return json.dumps(value, **_DUMP)


def _utf8(text):
    return len(text.encode('utf-8'))
