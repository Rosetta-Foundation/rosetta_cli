import { assertHandoffToken, parseHandoff } from '../utils/handoff';

describe('handoff utilities', () => {
  test('accepts opaque tokens and rejects flag-like values', () => {
    expect(() => assertHandoffToken('pageToken_1')).not.toThrow();
    expect(() => assertHandoffToken('--json')).toThrow('Invalid handoff token');
    expect(() => assertHandoffToken('bad token')).toThrow(
      'Invalid handoff token',
    );
    expect(() => assertHandoffToken('')).toThrow('Invalid handoff token');
  });

  test('parses a Handoff DTO and ignores extra fields', () => {
    expect(
      parseHandoff(
        JSON.stringify({
          bookmark: 'Ready Room bookmark',
          gaps: ['missing shard'],
          sources: { cursor: { laterUserTurns: [] } },
          nextBefore: 'abc123',
        }),
      ),
    ).toEqual({
      bookmark: 'Ready Room bookmark',
      gaps: ['missing shard'],
      sources: { cursor: { laterUserTurns: [] } },
    });
  });

  test('rejects malformed or incomplete handoff output', () => {
    expect(() => parseHandoff('not-json')).toThrow('Invalid handoff output');
    expect(() => parseHandoff('null')).toThrow('Invalid handoff output');
    expect(() => parseHandoff('[]')).toThrow('Invalid handoff output');
    expect(() =>
      parseHandoff(JSON.stringify({ gaps: [], sources: {} })),
    ).toThrow('Invalid handoff output');
    expect(() =>
      parseHandoff(JSON.stringify({ bookmark: 'x', gaps: [1], sources: {} })),
    ).toThrow('Invalid handoff output');
    expect(() =>
      parseHandoff(JSON.stringify({ bookmark: 'x', gaps: [], sources: [] })),
    ).toThrow('Invalid handoff output');
  });
});
