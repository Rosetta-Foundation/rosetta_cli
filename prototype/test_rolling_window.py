"""Synthetic tests for the bounded rolling context planner."""

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from rolling_window import plan


def _turns(count, width=8):
    history = []
    for i in range(1, count + 1):
        history.append((i, 'u%02d-%s' % (i, 'x' * width), 'a%02d-%s' % (i, 'y' * width)))
    return history


def _load(raw):
    return json.loads(raw)


def _size(raw):
    return len(raw.encode('utf-8'))


class PlanTests(unittest.TestCase):
    def test_empty_history_returns_current_only(self):
        raw = plan([], 'hello', 200)
        data = _load(raw)
        self.assertEqual(data['current'], 'hello')
        self.assertEqual(data['recent'], [])
        self.assertEqual(data['pins'], [])
        self.assertEqual(data['excerpts'], [])
        self.assertEqual(data['omitted'], 0)
        self.assertLessEqual(_size(raw), 200)

    def test_small_history_all_fits_without_excerpts(self):
        history = _turns(3, width=4)
        raw = plan(history, 'now', 4000)
        data = _load(raw)
        self.assertEqual(data['current'], 'now')
        self.assertEqual(
            data['recent'],
            [
                {'id': 1, 'user': history[0][1], 'assistant': history[0][2]},
                {'id': 2, 'user': history[1][1], 'assistant': history[1][2]},
                {'id': 3, 'user': history[2][1], 'assistant': history[2][2]},
            ],
        )
        self.assertEqual(data['pins'], [])
        self.assertEqual(data['excerpts'], [])
        self.assertEqual(data['omitted'], 0)

    def test_current_is_exact_with_json_specials_and_unicode(self):
        current = 'say "hi"\n\\ snowman ☃ and 👍'
        raw = plan(_turns(2, width=3), current, 4000)
        self.assertEqual(_load(raw)['current'], current)

    def test_budget_is_utf8_bytes_not_code_points(self):
        current = '☃' * 20
        raw = plan([], current, 4000)
        self.assertLessEqual(_size(raw), 4000)
        self.assertEqual(_load(raw)['current'], current)
        tight = _size(raw)
        self.assertEqual(_load(plan([], current, tight))['current'], current)
        with self.assertRaises(ValueError):
            plan([], current, tight - 1)

    def test_missing_pin_raises(self):
        with self.assertRaises(ValueError):
            plan(_turns(2), 'now', 4000, pinned=(9,))

    def test_too_large_without_history_raises(self):
        with self.assertRaises(ValueError):
            plan([], 'pending-user-message', 8)

    def test_pin_too_large_without_other_history_raises(self):
        history = [(1, 'PINUSER-' + ('Z' * 80), 'PINASST-' + ('Q' * 80))]
        with self.assertRaises(ValueError):
            plan(history, 'now', 40, pinned=(1,))

    def test_pins_kept_whole_when_window_is_tight(self):
        history = _turns(8, width=24)
        history[0] = (1, 'FIRST-USER-EXACT', 'FIRST-ASSISTANT-EXACT')
        raw = plan(history, 'latest', 520, pinned=(1,))
        data = _load(raw)
        self.assertLessEqual(_size(raw), 520)
        pinned_dicts = data['pins'] + [
            turn for turn in data['recent'] if turn['id'] == 1
        ]
        self.assertEqual(len(pinned_dicts), 1)
        self.assertEqual(pinned_dicts[0]['user'], 'FIRST-USER-EXACT')
        self.assertEqual(pinned_dicts[0]['assistant'], 'FIRST-ASSISTANT-EXACT')
        self.assertEqual(data['current'], 'latest')

    def test_pin_not_duplicated_when_also_recent(self):
        history = _turns(3, width=4)
        raw = plan(history, 'now', 4000, pinned=(3,))
        data = _load(raw)
        recent_ids = [turn['id'] for turn in data['recent']]
        pin_ids = [turn['id'] for turn in data['pins']]
        self.assertIn(3, recent_ids)
        self.assertNotIn(3, pin_ids)

    def test_recent_prefers_newest_whole_turns(self):
        history = _turns(6, width=30)
        raw = plan(history, 'now', 700)
        data = _load(raw)
        self.assertLessEqual(_size(raw), 700)
        recent_ids = [turn['id'] for turn in data['recent']]
        self.assertTrue(recent_ids)
        self.assertEqual(recent_ids, list(range(recent_ids[0], 7)))
        self.assertEqual(recent_ids[-1], 6)
        for turn in data['recent']:
            src = history[turn['id'] - 1]
            self.assertEqual(turn['user'], src[1])
            self.assertEqual(turn['assistant'], src[2])

    def test_older_turns_become_marked_head_tail_excerpts(self):
        history = []
        for i in range(1, 7):
            user = 'HEADU%d-' % i + ('α' * 80) + '-TAILU%d' % i
            assistant = 'HEADA%d-' % i + ('β' * 80) + '-TAILA%d' % i
            history.append((i, user, assistant))
        raw = plan(history, 'now', 900)
        data = _load(raw)
        self.assertLessEqual(_size(raw), 900)
        self.assertTrue(data['excerpts'] or data['omitted'])
        for excerpt in data['excerpts']:
            src = history[excerpt['id'] - 1]
            self.assertEqual(set(excerpt), {'id', 'user', 'assistant'})
            if excerpt['user'] != src[1]:
                self.assertIn('[…]', excerpt['user'])
                self.assertTrue(excerpt['user'].startswith(src[1][:4]))
                self.assertTrue(excerpt['user'].endswith(src[1][-4:]))
            if excerpt['assistant'] != src[2]:
                self.assertIn('[…]', excerpt['assistant'])
            self.assertNotIn('\ufffd', excerpt['user'] + excerpt['assistant'])

    def test_first_turn_excerpt_when_practical(self):
        history = []
        history.append((1, 'ORIGIN-' + ('o' * 60) + '-END', 'REPLY-' + ('r' * 60)))
        for i in range(2, 8):
            history.append((i, 'u%d-' % i + ('x' * 40), 'a%d-' % i + ('y' * 40)))
        raw = plan(history, 'now', 780)
        data = _load(raw)
        represented = (
            [turn['id'] for turn in data['recent']]
            + [turn['id'] for turn in data['pins']]
            + [turn['id'] for turn in data['excerpts']]
        )
        self.assertIn(1, represented)
        if 1 not in [turn['id'] for turn in data['recent'] + data['pins']]:
            excerpt = [turn for turn in data['excerpts'] if turn['id'] == 1][0]
            self.assertTrue(
                excerpt['user'] == history[0][1] or '[…]' in excerpt['user']
            )

    def test_omitted_counts_unrepresented_turns(self):
        history = _turns(10, width=36)
        raw = plan(history, 'now', 640, pinned=(2,))
        data = _load(raw)
        represented = set()
        for key in ('recent', 'pins', 'excerpts'):
            for turn in data[key]:
                represented.add(turn['id'])
        self.assertEqual(data['omitted'], 10 - len(represented))
        self.assertEqual(len(represented) + data['omitted'], 10)

    def test_chronological_order_in_each_list(self):
        history = _turns(9, width=28)
        raw = plan(history, 'now', 720, pinned=(1, 3))
        data = _load(raw)
        for key in ('recent', 'pins', 'excerpts'):
            ids = [turn['id'] for turn in data[key]]
            self.assertEqual(ids, sorted(ids))

    def test_duplicate_pin_ids_are_stable(self):
        history = _turns(4, width=6)
        raw = plan(history, 'now', 4000, pinned=(2, 2, 2))
        data = _load(raw)
        self.assertEqual(data['omitted'], 0)
        ids = [turn['id'] for turn in data['recent'] + data['pins']]
        self.assertEqual(ids.count(2), 1)

    def test_deterministic_output(self):
        history = _turns(7, width=20)
        a = plan(history, 'same', 800, pinned=(1, 4))
        b = plan(history, 'same', 800, pinned=(1, 4))
        self.assertEqual(a, b)

    def test_does_not_split_unicode_in_excerpts(self):
        history = [
            (1, '先頭' + ('漢' * 50) + '末尾', '開始' + ('字' * 50) + '終了'),
            (2, 'later-user-' + ('z' * 40), 'later-asst-' + ('w' * 40)),
            (3, 'newest-user-' + ('z' * 40), 'newest-asst-' + ('w' * 40)),
        ]
        raw = plan(history, '今', 520)
        data = _load(raw)
        blob = raw.encode('utf-8').decode('utf-8')
        self.assertEqual(blob, raw)
        for excerpt in data['excerpts']:
            excerpt['user'].encode('utf-8')
            excerpt['assistant'].encode('utf-8')

    def test_keys_and_types(self):
        raw = plan(_turns(2, width=3), 'now', 4000, pinned=(1,))
        data = _load(raw)
        self.assertEqual(
            list(data),
            ['current', 'recent', 'pins', 'excerpts', 'omitted'],
        )
        self.assertIsInstance(data['omitted'], int)
        self.assertIsInstance(raw, str)

    def test_typical_fifty_turn_window_stays_in_budget(self):
        history = _turns(50, width=48)
        raw = plan(history, 'pending', 1800, pinned=(1, 12, 50))
        data = _load(raw)
        self.assertLessEqual(_size(raw), 1800)
        self.assertEqual(data['current'], 'pending')
        pin_ids = set(turn['id'] for turn in data['pins'])
        recent_ids = set(turn['id'] for turn in data['recent'])
        self.assertTrue({1, 12, 50} <= (pin_ids | recent_ids))
        self.assertEqual(pin_ids & recent_ids, set())

    def test_budget_holds_across_tight_limits(self):
        history = _turns(12, width=18)
        for budget in range(80, 900, 23):
            try:
                raw = plan(history, 'now', budget, pinned=(1, 5))
            except ValueError:
                continue
            data = _load(raw)
            self.assertLessEqual(_size(raw), budget)
            self.assertEqual(data['current'], 'now')
            whole = data['recent'] + data['pins']
            ids = [turn['id'] for turn in whole]
            self.assertIn(1, ids)
            self.assertIn(5, ids)
            for turn in whole:
                src = history[turn['id'] - 1]
                self.assertEqual(turn['user'], src[1])
                self.assertEqual(turn['assistant'], src[2])


if __name__ == '__main__':
    unittest.main()
