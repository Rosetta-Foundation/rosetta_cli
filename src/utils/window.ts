import type { Exchange, Snapshot, WindowPacket } from '../types';

const MARK = ' […] ';
const MARK_POINTS = 5;
const FIELD_CAP = 160;
const RESERVE_CAP = 640;
const MIN_CLIP = MARK_POINTS + 2;

interface Bases {
  recentSum: number[];
  recentCount: number[];
  pinSum: number[];
  pinCount: number[];
  omitted: number[];
}

interface ExcerptFit {
  excerpt: Exchange;
  size: number;
}

interface ExcerptItem {
  index: number;
  excerpt: Exchange;
  size: number;
}

/**
 * Pack `current`, whole pins, newest whole turns, and older excerpts.
 *
 * @remarks
 * `budget` is the maximum UTF-8 byte length of `JSON.stringify(packet)`,
 * including the `omitted` field. `omitted` equals `snapshot.total` minus
 * turns represented in `recent`, `pins`, or `excerpts`, so turns that were
 * never loaded into `snapshot.history` still count as omitted. `current`
 * and every pinned turn are preserved exactly; a missing pin or a
 * mandatory payload that cannot fit throws. A pin that also lands in the
 * recent suffix appears only in `recent`. Excerpt clipping walks Unicode
 * code points so a surrogate pair is never split. Component JSON sizes
 * are precomputed so planning stays linear in the loaded turn count.
 */
export function plan(
  snapshot: Snapshot,
  current: string,
  budget: number,
): WindowPacket {
  const turns = snapshot.history.map(copyExchange);
  const n = turns.length;
  const unloaded = snapshot.total - n;
  const known = new Set(turns.map((turn) => turn.id));
  const pinnedIds = new Set<number>();
  for (const pid of snapshot.pinned) {
    if (!known.has(pid)) {
      throw new Error(`missing pin: ${String(pid)}`);
    }
    pinnedIds.add(pid);
  }

  const isPin = turns.map((turn) => pinnedIds.has(turn.id));
  const currentJson = JSON.stringify(current);
  const wholeSize = turns.map((turn) => utf8Bytes(JSON.stringify(turn)));
  const base = buildBases(n, isPin, wholeSize, unloaded);

  if (partsSize(currentJson, base, 0, 0, 0, omittedAt(base, 0)) > budget) {
    throw new Error('budget too small for current and pins');
  }
  if (partsSize(currentJson, base, n, 0, 0, unloaded) <= budget) {
    return render(current, turns, [], [], unloaded);
  }

  const reserve = Math.min(Math.max(Math.floor(budget / 5), 0), RESERVE_CAP);
  let k = bestK(n, currentJson, base, budget - reserve);
  if (k === null) {
    k = bestK(n, currentJson, base, budget);
    if (k === null) {
      k = 0;
    }
  }

  let excerpts = collectExcerpts(
    n,
    k,
    turns,
    isPin,
    currentJson,
    base,
    budget,
    unloaded,
  );
  const reclaimed = reclaimRecent(n, k, currentJson, base, budget, excerpts);
  k = reclaimed.k;
  excerpts = reclaimed.excerpts;

  const start = n - k;
  const recent = turns.slice(start);
  const recentIds = new Set(recent.map((turn) => turn.id));
  const pins = turns.filter(
    (turn, i) => isPin[i] === true && !recentIds.has(turn.id),
  );
  const excerptTurns = excerpts.map((item) => item.excerpt);
  const represented = new Set(recentIds);
  for (const turn of pins) {
    represented.add(turn.id);
  }
  for (const turn of excerptTurns) {
    represented.add(turn.id);
  }
  const omitted = snapshot.total - represented.size;
  const packet = render(current, recent, pins, excerptTurns, omitted);
  if (utf8Bytes(JSON.stringify(packet)) > budget) {
    throw new Error('budget too small for current and pins');
  }
  return packet;
}

function copyExchange(turn: Exchange): Exchange {
  return { id: turn.id, user: turn.user, assistant: turn.assistant };
}

/**
 * Prefix sizes for every recent-suffix length `k`.
 *
 * @remarks
 * `omitted[k]` already includes unloaded turns. Pins that enter the
 * recent suffix leave the pins array so they are never double-counted.
 */
function buildBases(
  n: number,
  isPin: boolean[],
  wholeSize: number[],
  unloaded: number,
): Bases {
  const recentSum = zeros(n + 1);
  const recentCount = zeros(n + 1);
  const pinSum = zeros(n + 1);
  const pinCount = zeros(n + 1);
  const omitted = zeros(n + 1);
  let totalPinSum = 0;
  let totalPinCount = 0;
  for (let i = 0; i < n; i += 1) {
    if (isPin[i] === true) {
      totalPinSum += wholeSize[i]!;
      totalPinCount += 1;
    }
  }
  pinSum[0] = totalPinSum;
  pinCount[0] = totalPinCount;
  omitted[0] = n - totalPinCount + unloaded;
  for (let k = 1; k <= n; k += 1) {
    const i = n - k;
    recentSum[k] = recentSum[k - 1]! + wholeSize[i]!;
    recentCount[k] = k;
    pinSum[k] = pinSum[k - 1]!;
    pinCount[k] = pinCount[k - 1]!;
    omitted[k] = omitted[k - 1]!;
    if (isPin[i] === true) {
      pinSum[k] = pinSum[k]! - wholeSize[i]!;
      pinCount[k] = pinCount[k]! - 1;
    } else {
      omitted[k] = omitted[k]! - 1;
    }
  }
  return { recentSum, recentCount, pinSum, pinCount, omitted };
}

function bestK(
  n: number,
  currentJson: string,
  base: Bases,
  limit: number,
): number | null {
  let best: number | null = null;
  for (let k = 0; k <= n; k += 1) {
    if (partsSize(currentJson, base, k, 0, 0, omittedAt(base, k)) <= limit) {
      best = k;
    }
  }
  return best;
}

/**
 * Fit the first unloaded turn, then older turns nearest the recent suffix.
 *
 * @remarks
 * Candidates that cannot fit even a minimum head/tail clip are skipped
 * so a later candidate can still be represented.
 */
function collectExcerpts(
  n: number,
  k: number,
  turns: Exchange[],
  isPin: boolean[],
  currentJson: string,
  base: Bases,
  budget: number,
  unloaded: number,
): ExcerptItem[] {
  const start = n - k;
  const represented = new Set<number>();
  for (let i = start; i < n; i += 1) {
    const turn = turns[i];
    if (turn !== undefined) {
      represented.add(turn.id);
    }
  }
  for (let i = 0; i < n; i += 1) {
    if (isPin[i] === true) {
      const turn = turns[i];
      if (turn !== undefined) {
        represented.add(turn.id);
      }
    }
  }

  const candidates: number[] = [];
  const first = turns[0];
  if (n > 0 && first !== undefined && !represented.has(first.id)) {
    candidates.push(0);
  }
  for (let i = start - 1; i > 0; i -= 1) {
    const turn = turns[i];
    if (turn !== undefined && !represented.has(turn.id)) {
      candidates.push(i);
    }
  }

  const excerpts: ExcerptItem[] = [];
  let excerptSum = 0;
  let excerptCount = 0;
  let omitted = n - represented.size + unloaded;
  for (const i of candidates) {
    const turn = turns[i]!;
    const chosen = fitExcerpt(
      currentJson,
      base,
      k,
      excerptSum,
      excerptCount,
      omitted - 1,
      budget,
      turn,
    );
    if (chosen === null) {
      continue;
    }
    excerpts.push({ index: i, excerpt: chosen.excerpt, size: chosen.size });
    excerptSum += chosen.size;
    excerptCount += 1;
    omitted -= 1;
    represented.add(turn.id);
  }
  excerpts.sort((a, b) => a.index - b.index);
  return excerpts;
}

/**
 * Grow the recent suffix while the packet still fits, dropping any
 * excerpt of a turn that becomes a whole recent turn.
 */
function reclaimRecent(
  n: number,
  k: number,
  currentJson: string,
  base: Bases,
  budget: number,
  excerpts: ExcerptItem[],
): { k: number; excerpts: ExcerptItem[] } {
  const excerptMap = new Map<number, ExcerptItem>();
  for (const item of excerpts) {
    excerptMap.set(item.index, item);
  }
  let excerptSum = 0;
  for (const item of excerpts) {
    excerptSum += item.size;
  }
  let excerptCount = excerpts.length;
  let nextK = k;
  while (nextK < n) {
    const enter = n - (nextK + 1);
    let trialSum = excerptSum;
    let trialCount = excerptCount;
    const dropped = excerptMap.get(enter);
    if (dropped !== undefined) {
      trialSum -= dropped.size;
      trialCount -= 1;
    }
    const omitted = omittedAt(base, nextK + 1) - trialCount;
    const size = partsSize(
      currentJson,
      base,
      nextK + 1,
      trialSum,
      trialCount,
      omitted,
    );
    if (size > budget) {
      break;
    }
    nextK += 1;
    if (dropped !== undefined) {
      excerptMap.delete(enter);
      excerptSum = trialSum;
      excerptCount = trialCount;
    }
  }
  const kept = [...excerptMap.values()].sort((a, b) => a.index - b.index);
  return { k: nextK, excerpts: kept };
}

function fitExcerpt(
  currentJson: string,
  base: Bases,
  k: number,
  excerptSum: number,
  excerptCount: number,
  omitted: number,
  budget: number,
  turn: Exchange,
): ExcerptFit | null {
  const maxLen = Math.max(
    codePointLength(turn.user),
    codePointLength(turn.assistant),
    MARK_POINTS,
  );
  let lo = 0;
  let hi = Math.min(FIELD_CAP, maxLen);
  let best: ExcerptFit | null = null;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const excerpt = clipTurn(turn, mid);
    if (excerpt === null) {
      lo = mid + 1;
      continue;
    }
    const size = utf8Bytes(JSON.stringify(excerpt));
    const window = partsSize(
      currentJson,
      base,
      k,
      excerptSum + size,
      excerptCount + 1,
      omitted,
    );
    if (window <= budget) {
      best = { excerpt, size };
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function clipTurn(turn: Exchange, limit: number): Exchange | null {
  const user = clip(turn.user, limit);
  const assistant = clip(turn.assistant, limit);
  if (user === null || assistant === null) {
    return null;
  }
  return { id: turn.id, user, assistant };
}

/**
 * Keep a head and tail around ` […] ` when `text` exceeds `limit`
 * code points. Returns null when the limit cannot hold the mark plus
 * at least one code point from each side.
 */
function clip(text: string, limit: number): string | null {
  const points = Array.from(text);
  if (points.length <= limit) {
    return text;
  }
  if (limit < MIN_CLIP) {
    return null;
  }
  const keep = limit - MARK_POINTS;
  const head = Math.floor(keep / 2);
  const tail = keep - head;
  return (
    points.slice(0, head).join('') +
    MARK +
    points.slice(points.length - tail).join('')
  );
}

function render(
  current: string,
  recent: Exchange[],
  pins: Exchange[],
  excerpts: Exchange[],
  omitted: number,
): WindowPacket {
  return { current, recent, pins, excerpts, omitted };
}

/**
 * UTF-8 size of the compact packet JSON from precomputed component
 * sizes, without serializing the whole object on every probe.
 */
function partsSize(
  currentJson: string,
  base: Bases,
  k: number,
  excerptSum: number,
  excerptCount: number,
  omitted: number,
): number {
  return (
    utf8Bytes('{"current":') +
    utf8Bytes(currentJson) +
    utf8Bytes(',"recent":') +
    arraySize(base.recentSum[k]!, base.recentCount[k]!) +
    utf8Bytes(',"pins":') +
    arraySize(base.pinSum[k]!, base.pinCount[k]!) +
    utf8Bytes(',"excerpts":') +
    arraySize(excerptSum, excerptCount) +
    utf8Bytes(',"omitted":') +
    utf8Bytes(String(omitted)) +
    1
  );
}

function arraySize(total: number, count: number): number {
  if (count === 0) {
    return 2;
  }
  return 2 + total + (count - 1);
}

function omittedAt(base: Bases, k: number): number {
  return base.omitted[k]!;
}

function zeros(length: number): number[] {
  return Array.from({ length }, () => 0);
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function codePointLength(text: string): number {
  return Array.from(text).length;
}
