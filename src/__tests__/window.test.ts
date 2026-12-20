import { plan } from '../utils/window';
import type { Exchange, Snapshot, WindowPacket } from '../types';

function turns(count: number, width = 8): Exchange[] {
  const history: Exchange[] = [];
  for (let i = 1; i <= count; i += 1) {
    const id = String(i).padStart(2, '0');
    history.push({
      id: i,
      user: `u${id}-${'x'.repeat(width)}`,
      assistant: `a${id}-${'y'.repeat(width)}`,
    });
  }
  return history;
}

function snap(
  history: Exchange[],
  pinned: number[] = [],
  total = history.length,
): Snapshot {
  return { history, total, pinned };
}

function packetBytes(packet: WindowPacket): number {
  return Buffer.byteLength(JSON.stringify(packet), 'utf8');
}

function idsOf(packet: WindowPacket): number[] {
  return [
    ...packet.recent.map((turn) => turn.id),
    ...packet.pins.map((turn) => turn.id),
    ...packet.excerpts.map((turn) => turn.id),
  ];
}

function represented(packet: WindowPacket): Set<number> {
  return new Set(idsOf(packet));
}

function loneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return true;
      }
      i += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe('plan', () => {
  it('returns current only for empty history', () => {
    const packet = plan(snap([]), 'hello', 200);
    expect(packet.current).toBe('hello');
    expect(packet.recent).toEqual([]);
    expect(packet.pins).toEqual([]);
    expect(packet.excerpts).toEqual([]);
    expect(packet.omitted).toBe(0);
    expect(packetBytes(packet)).toBeLessThanOrEqual(200);
  });

  it('keeps a small history whole without excerpts', () => {
    const history = turns(3, 4);
    const packet = plan(snap(history), 'now', 4000);
    expect(packet.current).toBe('now');
    expect(packet.recent).toEqual(history);
    expect(packet.pins).toEqual([]);
    expect(packet.excerpts).toEqual([]);
    expect(packet.omitted).toBe(0);
  });

  it('preserves current with JSON specials and unicode', () => {
    const current = 'say "hi"\n\\ snowman ☃ and 👍';
    const packet = plan(snap(turns(2, 3)), current, 4000);
    expect(packet.current).toBe(current);
  });

  it('measures budget in utf8 bytes rather than code points', () => {
    const current = '☃'.repeat(20);
    const packet = plan(snap([]), current, 4000);
    expect(packetBytes(packet)).toBeLessThanOrEqual(4000);
    expect(packet.current).toBe(current);
    const tight = packetBytes(packet);
    expect(plan(snap([]), current, tight).current).toBe(current);
    expect(() => plan(snap([]), current, tight - 1)).toThrow(
      'budget too small for current and pins',
    );
  });

  it('throws when a pin id is absent from loaded history', () => {
    expect(() => plan(snap(turns(2), [9]), 'now', 4000)).toThrow(
      'missing pin: 9',
    );
  });

  it('throws when current cannot fit without history', () => {
    expect(() => plan(snap([]), 'pending-user-message', 8)).toThrow(
      'budget too small for current and pins',
    );
  });

  it('throws when a pin cannot fit without other history', () => {
    const history = [
      {
        id: 1,
        user: `PINUSER-${'Z'.repeat(80)}`,
        assistant: `PINASST-${'Q'.repeat(80)}`,
      },
    ];
    expect(() => plan(snap(history, [1]), 'now', 40)).toThrow(
      'budget too small for current and pins',
    );
  });

  it('keeps pins whole when the window is tight', () => {
    const history = turns(8, 24);
    history[0] = {
      id: 1,
      user: 'FIRST-USER-EXACT',
      assistant: 'FIRST-ASSISTANT-EXACT',
    };
    const packet = plan(snap(history, [1]), 'latest', 520);
    expect(packetBytes(packet)).toBeLessThanOrEqual(520);
    const pinned = [
      ...packet.pins,
      ...packet.recent.filter((turn) => turn.id === 1),
    ];
    expect(pinned).toHaveLength(1);
    expect(pinned[0]?.user).toBe('FIRST-USER-EXACT');
    expect(pinned[0]?.assistant).toBe('FIRST-ASSISTANT-EXACT');
    expect(packet.current).toBe('latest');
  });

  it('does not duplicate a pin that is also recent', () => {
    const packet = plan(snap(turns(3, 4), [3]), 'now', 4000);
    expect(packet.recent.map((turn) => turn.id)).toContain(3);
    expect(packet.pins.map((turn) => turn.id)).not.toContain(3);
  });

  it('prefers newest whole turns in recent', () => {
    const history = turns(6, 30);
    const packet = plan(snap(history), 'now', 700);
    expect(packetBytes(packet)).toBeLessThanOrEqual(700);
    const recentIds = packet.recent.map((turn) => turn.id);
    expect(recentIds.length).toBeGreaterThan(0);
    expect(recentIds).toEqual(
      Array.from(
        { length: recentIds.length },
        (_, i) => (recentIds[0] ?? 0) + i,
      ),
    );
    expect(recentIds[recentIds.length - 1]).toBe(6);
    for (const turn of packet.recent) {
      const src = history[turn.id - 1];
      expect(turn.user).toBe(src?.user);
      expect(turn.assistant).toBe(src?.assistant);
    }
  });

  it('turns older long fields into marked head and tail excerpts', () => {
    const history: Exchange[] = [];
    for (let i = 1; i <= 6; i += 1) {
      history.push({
        id: i,
        user: `HEADU${i}-${'α'.repeat(80)}-TAILU${i}`,
        assistant: `HEADA${i}-${'β'.repeat(80)}-TAILA${i}`,
      });
    }
    const packet = plan(snap(history), 'now', 900);
    expect(packetBytes(packet)).toBeLessThanOrEqual(900);
    expect(packet.excerpts.length > 0 || packet.omitted > 0).toBe(true);
    for (const excerpt of packet.excerpts) {
      const src = history[excerpt.id - 1];
      expect(Object.keys(excerpt).sort()).toEqual(['assistant', 'id', 'user']);
      if (excerpt.user !== src?.user) {
        expect(excerpt.user).toContain('[…]');
        expect(excerpt.user.startsWith(src?.user.slice(0, 4) ?? '')).toBe(true);
        expect(excerpt.user.endsWith(src?.user.slice(-4) ?? '')).toBe(true);
      }
      if (excerpt.assistant !== src?.assistant) {
        expect(excerpt.assistant).toContain('[…]');
      }
      expect(excerpt.user + excerpt.assistant).not.toContain('\ufffd');
    }
  });

  it('represents the first turn as an excerpt when practical', () => {
    const history: Exchange[] = [
      {
        id: 1,
        user: `ORIGIN-${'o'.repeat(60)}-END`,
        assistant: `REPLY-${'r'.repeat(60)}`,
      },
    ];
    for (let i = 2; i <= 7; i += 1) {
      history.push({
        id: i,
        user: `u${i}-${'x'.repeat(40)}`,
        assistant: `a${i}-${'y'.repeat(40)}`,
      });
    }
    const packet = plan(snap(history), 'now', 780);
    expect(represented(packet).has(1)).toBe(true);
    const whole = [...packet.recent, ...packet.pins].map((turn) => turn.id);
    if (!whole.includes(1)) {
      const excerpt = packet.excerpts.find((turn) => turn.id === 1);
      expect(excerpt).toBeDefined();
      expect(
        excerpt?.user === history[0]?.user ||
          (excerpt?.user.includes('[…]') ?? false),
      ).toBe(true);
    }
  });

  it('counts unrepresented loaded turns as omitted', () => {
    const history = turns(10, 36);
    const packet = plan(snap(history, [2]), 'now', 640);
    const seen = represented(packet);
    expect(packet.omitted).toBe(10 - seen.size);
    expect(seen.size + packet.omitted).toBe(10);
  });

  it('counts unloaded turns from snapshot.total as omitted', () => {
    const history = turns(3, 4);
    const packet = plan(snap(history, [], 11), 'now', 4000);
    expect(packet.recent).toEqual(history);
    expect(packet.omitted).toBe(8);
    expect(packetBytes(packet)).toBeLessThanOrEqual(4000);
  });

  it('includes unloaded turns in omitted when the window is tight', () => {
    const history = turns(10, 36);
    const packet = plan(snap(history, [2], 25), 'now', 640);
    const seen = represented(packet);
    expect(packet.omitted).toBe(25 - seen.size);
    expect(packetBytes(packet)).toBeLessThanOrEqual(640);
  });

  it('keeps chronological order in each list', () => {
    const packet = plan(snap(turns(9, 28), [1, 3]), 'now', 720);
    for (const list of [packet.recent, packet.pins, packet.excerpts]) {
      const ids = list.map((turn) => turn.id);
      expect(ids).toEqual([...ids].sort((a, b) => a - b));
    }
  });

  it('treats duplicate pin ids as a stable set', () => {
    const packet = plan(snap(turns(4, 6), [2, 2, 2]), 'now', 4000);
    expect(packet.omitted).toBe(0);
    const ids = [...packet.recent, ...packet.pins].map((turn) => turn.id);
    expect(ids.filter((id) => id === 2)).toHaveLength(1);
  });

  it('returns deterministic packets', () => {
    const history = turns(7, 20);
    const a = plan(snap(history, [1, 4]), 'same', 800);
    const b = plan(snap(history, [1, 4]), 'same', 800);
    expect(a).toEqual(b);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('does not split unicode code points in excerpts', () => {
    const history: Exchange[] = [
      {
        id: 1,
        user: `先頭${'漢'.repeat(50)}末尾`,
        assistant: `開始${'字'.repeat(50)}終了`,
      },
      {
        id: 2,
        user: `later-user-${'z'.repeat(40)}`,
        assistant: `later-asst-${'w'.repeat(40)}`,
      },
      {
        id: 3,
        user: `newest-user-${'z'.repeat(40)}`,
        assistant: `newest-asst-${'w'.repeat(40)}`,
      },
    ];
    const packet = plan(snap(history), '今', 520);
    const raw = JSON.stringify(packet);
    expect(Buffer.from(raw, 'utf8').toString('utf8')).toBe(raw);
    for (const excerpt of packet.excerpts) {
      expect(loneSurrogate(excerpt.user)).toBe(false);
      expect(loneSurrogate(excerpt.assistant)).toBe(false);
      Buffer.from(excerpt.user, 'utf8');
      Buffer.from(excerpt.assistant, 'utf8');
    }
  });

  it('does not split supplementary emoji in excerpts', () => {
    const history: Exchange[] = [
      {
        id: 1,
        user: `HEAD-${'👍'.repeat(40)}-TAIL`,
        assistant: `ASTA-${'🚀'.repeat(40)}-ASTZ`,
      },
    ];
    for (let i = 2; i <= 6; i += 1) {
      history.push({
        id: i,
        user: `u${i}-${'x'.repeat(36)}`,
        assistant: `a${i}-${'y'.repeat(36)}`,
      });
    }
    const packet = plan(snap(history), 'now', 700);
    for (const excerpt of packet.excerpts) {
      expect(loneSurrogate(excerpt.user)).toBe(false);
      expect(loneSurrogate(excerpt.assistant)).toBe(false);
    }
  });

  it('emits packet keys in the documented order', () => {
    const packet = plan(snap(turns(2, 3), [1]), 'now', 4000);
    expect(Object.keys(packet)).toEqual([
      'current',
      'recent',
      'pins',
      'excerpts',
      'omitted',
    ]);
    expect(typeof packet.omitted).toBe('number');
  });

  it('keeps a typical fifty-turn window inside the budget', () => {
    const history = turns(50, 48);
    const packet = plan(snap(history, [1, 12, 50]), 'pending', 1800);
    expect(packetBytes(packet)).toBeLessThanOrEqual(1800);
    expect(packet.current).toBe('pending');
    const pinIds = new Set(packet.pins.map((turn) => turn.id));
    const recentIds = new Set(packet.recent.map((turn) => turn.id));
    expect(pinIds.has(1) || recentIds.has(1)).toBe(true);
    expect(pinIds.has(12) || recentIds.has(12)).toBe(true);
    expect(pinIds.has(50) || recentIds.has(50)).toBe(true);
    for (const id of pinIds) {
      expect(recentIds.has(id)).toBe(false);
    }
  });

  it('holds the budget across tight limits', () => {
    const history = turns(12, 18);
    for (let budget = 80; budget < 900; budget += 23) {
      let packet: WindowPacket;
      try {
        packet = plan(snap(history, [1, 5]), 'now', budget);
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        continue;
      }
      expect(packetBytes(packet)).toBeLessThanOrEqual(budget);
      expect(packet.current).toBe('now');
      const whole = [...packet.recent, ...packet.pins];
      const ids = whole.map((turn) => turn.id);
      expect(ids).toContain(1);
      expect(ids).toContain(5);
      for (const turn of whole) {
        const src = history[turn.id - 1];
        expect(turn.user).toBe(src?.user);
        expect(turn.assistant).toBe(src?.assistant);
      }
    }
  });

  it('does not mutate the snapshot history or pins', () => {
    const history = turns(4, 6);
    const pinned = [1, 4];
    const snapshot = snap(history, pinned);
    const before = JSON.stringify(snapshot);
    plan(snapshot, 'now', 500);
    expect(JSON.stringify(snapshot)).toBe(before);
  });

  it('skips excerpt candidates that cannot fit a minimum clip', () => {
    const history: Exchange[] = [
      {
        id: 1,
        user: 'tiny',
        assistant: 'ok',
      },
      {
        id: 2,
        user: `LONG-${'Q'.repeat(120)}-END`,
        assistant: `LONG-${'R'.repeat(120)}-END`,
      },
      {
        id: 3,
        user: `n-${'x'.repeat(20)}`,
        assistant: `n-${'y'.repeat(20)}`,
      },
    ];
    const packet = plan(snap(history), 'now', 280);
    expect(packetBytes(packet)).toBeLessThanOrEqual(280);
    expect(packet.current).toBe('now');
  });

  it('holds synthetic randomized budget invariants', () => {
    const rand = lcg(20261219);
    for (let trial = 0; trial < 80; trial += 1) {
      const count = 1 + Math.floor(rand() * 16);
      const history: Exchange[] = [];
      for (let i = 1; i <= count; i += 1) {
        const width = 4 + Math.floor(rand() * 40);
        const alphabet = rand() < 0.3 ? '漢👍' : 'xy';
        history.push({
          id: i,
          user: `U${i}-` + alphabet.repeat(width),
          assistant: `A${i}-` + alphabet.repeat(width),
        });
      }
      const pinned: number[] = [];
      if (rand() < 0.7) {
        pinned.push(1 + Math.floor(rand() * count));
      }
      if (rand() < 0.4) {
        pinned.push(1 + Math.floor(rand() * count));
      }
      const total = count + Math.floor(rand() * 8);
      const budget = 60 + Math.floor(rand() * 900);
      let packet: WindowPacket;
      try {
        packet = plan(snap(history, pinned, total), 'rand-now', budget);
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        continue;
      }
      expect(packetBytes(packet)).toBeLessThanOrEqual(budget);
      expect(packet.current).toBe('rand-now');
      const seen = represented(packet);
      expect(seen.size).toBe(idsOf(packet).length);
      expect(packet.omitted).toBe(total - seen.size);
      const wholeIds = new Set(
        [...packet.recent, ...packet.pins].map((turn) => turn.id),
      );
      for (const pid of new Set(pinned)) {
        expect(wholeIds.has(pid)).toBe(true);
      }
      if (packet.recent.length > 0) {
        expect(packet.recent[packet.recent.length - 1]?.id).toBe(count);
        const firstRecent = packet.recent[0]?.id ?? 0;
        expect(packet.recent.map((turn) => turn.id)).toEqual(
          Array.from(
            { length: packet.recent.length },
            (_, i) => firstRecent + i,
          ),
        );
      }
      for (const turn of [...packet.recent, ...packet.pins]) {
        const src = history[turn.id - 1];
        expect(turn.user).toBe(src?.user);
        expect(turn.assistant).toBe(src?.assistant);
      }
      for (const excerpt of packet.excerpts) {
        expect(loneSurrogate(excerpt.user)).toBe(false);
        expect(loneSurrogate(excerpt.assistant)).toBe(false);
        expect(wholeIds.has(excerpt.id)).toBe(false);
      }
      for (const list of [packet.recent, packet.pins, packet.excerpts]) {
        const ids = list.map((turn) => turn.id);
        expect(ids).toEqual([...ids].sort((a, b) => a - b));
      }
    }
  });
});
