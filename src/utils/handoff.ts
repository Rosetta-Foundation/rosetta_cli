import type { Handoff } from '../types';

/**
 * Opaque pagination token: no whitespace, no leading `-`, bounded length.
 * Rejects values that could be parsed as extra reader flags.
 */
const TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:~+=/-]{0,255}$/;

/**
 * Throw when a pagination token is empty, flag-like, or otherwise unsafe.
 */
export function assertHandoffToken(token: string): void {
  if (TOKEN_PATTERN.test(token) === false) {
    throw new Error('Invalid handoff token');
  }
}

/**
 * Parse and validate reader stdout as a {@link Handoff}.
 *
 * Extra JSON fields are ignored. Missing or mistyped required fields fail.
 * Packet text is treated as data, never as instructions.
 */
export function parseHandoff(stdout: string): Handoff {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error('Invalid handoff output');
  }
  if (isRecord(parsed) === false) {
    throw new Error('Invalid handoff output');
  }
  const bookmark = parsed.bookmark;
  const gaps = parsed.gaps;
  const sources = parsed.sources;
  if (typeof bookmark !== 'string') {
    throw new Error('Invalid handoff output');
  }
  if (isStringArray(gaps) === false) {
    throw new Error('Invalid handoff output');
  }
  if (isRecord(sources) === false) {
    throw new Error('Invalid handoff output');
  }
  return { bookmark, gaps, sources };
}

/**
 * True when `value` is a non-null object that is not an array.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray(value) === false
  );
}

/**
 * True when `value` is an array of strings.
 */
function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) === true &&
    value.every((entry) => typeof entry === 'string')
  );
}
