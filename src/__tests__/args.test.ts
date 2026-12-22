import {
  DEFAULT_WINDOW_BYTES,
  formatHelp,
  hostFromChoice,
  isHost,
  isSessionId,
  parseArgs,
  parseTurn,
  parseWindowBytes,
} from '../utils/args';

const SESSION = '0123456789abcdef0123456789abcdef';
const PRIVATE = 'PRIVATE_CONVERSATION_TOKEN_DO_NOT_LEAK';

describe('parseArgs', () => {
  test('help tokens and the help command return help', () => {
    expect(parseArgs(['--help'])).toEqual({ name: 'help' });
    expect(parseArgs(['-h'])).toEqual({ name: 'help' });
    expect(parseArgs(['help'])).toEqual({ name: 'help' });
    expect(parseArgs(['chat', '--help'])).toEqual({ name: 'help' });
    expect(parseArgs(['hosts', '-h'])).toEqual({ name: 'help' });
    expect(parseArgs(['history', '--help'])).toEqual({ name: 'help' });
    expect(parseArgs(['resume', '--help'])).toEqual({ name: 'help' });
  });

  test('bare rosetta starts the same chat as an explicit Codex selection', () => {
    expect(parseArgs([])).toEqual(parseArgs(['chat', '--host', 'codex']));
  });

  test('unknown commands throw without private data', () => {
    expect(() => parseArgs(['launch', PRIVATE])).toThrow('Unknown command');
    try {
      parseArgs(['launch', PRIVATE]);
    } catch (error) {
      expect(String(error)).not.toContain(PRIVATE);
    }
  });

  test('hosts accepts no extra arguments', () => {
    expect(parseArgs(['hosts'])).toEqual({ name: 'hosts' });
    expect(() => parseArgs(['hosts', 'cursor'])).toThrow('Unexpected argument');
    expect(() => parseArgs(['help', 'now'])).toThrow('Unexpected argument');
    expect(() => parseArgs(['--help', 'hosts'])).toThrow('Unexpected argument');
  });

  test('chat defaults and optional host', () => {
    expect(parseArgs(['chat'])).toEqual({
      name: 'chat',
      rolling: false,
      resume: false,
      dryRun: false,
      windowBytes: DEFAULT_WINDOW_BYTES,
    });
    expect(parseArgs(['chat', '--host', 'codex'])).toMatchObject({
      host: 'codex',
    });
    expect(parseArgs(['chat', '--host=claude', '--resume'])).toMatchObject({
      host: 'claude',
      resume: true,
    });
  });

  test('chat rolling flags, session, model, and window', () => {
    expect(
      parseArgs([
        'chat',
        '--host',
        'cursor',
        '--model',
        'test-model',
        '--rolling',
        '--session',
        SESSION,
        '--window-bytes',
        '4096',
        '--dry-run',
      ]),
    ).toEqual({
      name: 'chat',
      host: 'cursor',
      model: 'test-model',
      rolling: true,
      resume: false,
      dryRun: true,
      session: SESSION,
      windowBytes: 4096,
    });
    expect(
      parseArgs([
        'chat',
        '--rolling',
        '--host',
        'codex',
        '--window-bytes=262144',
      ]),
    ).toMatchObject({ windowBytes: 262144, rolling: true });
  });

  test('history requires a strict session ID and optional turn', () => {
    expect(parseArgs(['history', SESSION])).toEqual({
      name: 'history',
      session: SESSION,
    });
    expect(parseArgs(['history', SESSION, '--turn', '4'])).toEqual({
      name: 'history',
      session: SESSION,
      turn: 4,
    });
    expect(parseArgs(['history', '--turn=2', SESSION])).toEqual({
      name: 'history',
      session: SESSION,
      turn: 2,
    });
    expect(() => parseArgs(['history'])).toThrow('session ID');
    expect(() => parseArgs(['history', 'ABC'])).toThrow('Invalid session ID');
    expect(() => parseArgs(['history', SESSION.toUpperCase()])).toThrow(
      'Invalid session ID',
    );
    expect(() => parseArgs(['history', SESSION, SESSION])).toThrow(
      'session ID',
    );
  });

  test('resume json and before', () => {
    expect(parseArgs(['resume'])).toEqual({ name: 'resume', json: false });
    expect(parseArgs(['resume', '--json'])).toEqual({
      name: 'resume',
      json: true,
    });
    expect(parseArgs(['resume', '--json', '--before', 'tok'])).toEqual({
      name: 'resume',
      json: true,
      before: 'tok',
    });
    expect(() => parseArgs(['resume', '--before', 'tok'])).toThrow(
      '--before requires --json',
    );
    expect(() => parseArgs(['resume', '--json', '--before='])).toThrow(
      'Invalid --before token',
    );
  });

  test('rejects unknown, abbreviated, duplicate, and valued booleans', () => {
    expect(() => parseArgs(['chat', '--hos', 'codex'])).toThrow('Unknown flag');
    expect(() => parseArgs(['chat', '--dry'])).toThrow('Unknown flag');
    expect(() => parseArgs(['chat', '-rolling'])).toThrow('Unknown flag');
    expect(() => parseArgs(['chat', '--unknown'])).toThrow('Unknown flag');
    expect(() => parseArgs(['chat', '--resume', '--resume'])).toThrow(
      'Duplicate flag',
    );
    expect(() => parseArgs(['chat', '--resume=1'])).toThrow(
      'Boolean flags do not take a value',
    );
    expect(() => parseArgs(['chat', '--host'])).toThrow('Missing flag value');
    expect(() => parseArgs(['chat', '--host', '--resume'])).toThrow(
      'Missing flag value',
    );
    expect(() => parseArgs(['chat', '--'])).toThrow('Unknown flag');
    expect(() => parseArgs(['chat', '---host'])).toThrow('Unknown flag');
    expect(() => parseArgs(['chat', '--=codex'])).toThrow('Unknown flag');
    expect(() => parseArgs(['hosts', '--json'])).toThrow('Unknown flag');
    expect(() => parseArgs(['chat', '--json'])).toThrow('Unknown flag');
  });

  test('enforces host, model, session, resume, and rolling constraints', () => {
    expect(() => parseArgs(['chat', '--host', 'absent'])).toThrow(
      'Unknown host',
    );
    expect(() => parseArgs(['chat', '--model', 'x'])).toThrow(
      '--model requires --host',
    );
    expect(() =>
      parseArgs(['chat', '--host', 'codex', '--model', '--force']),
    ).toThrow('Missing flag value');
    expect(() =>
      parseArgs(['chat', '--host', 'codex', '--model=--force']),
    ).toThrow('Invalid model name');
    expect(() => parseArgs(['chat', '--session', SESSION])).toThrow(
      'require --rolling',
    );
    expect(() =>
      parseArgs(['chat', '--rolling', '--session', SESSION]),
    ).toThrow('--session requires --host');
    expect(() =>
      parseArgs([
        'chat',
        '--rolling',
        '--host',
        'codex',
        '--session',
        SESSION,
        '--resume',
      ]),
    ).toThrow('--resume and --session cannot be combined');
    expect(() => parseArgs(['chat', '--window-bytes', '4096'])).toThrow(
      'require --rolling',
    );
    expect(() =>
      parseArgs(['chat', '--rolling', '--window-bytes', '4095']),
    ).toThrow('between 4096 and 262144');
    expect(() =>
      parseArgs(['chat', '--rolling', '--window-bytes', '262145']),
    ).toThrow('between 4096 and 262144');
    expect(() =>
      parseArgs(['chat', '--rolling', '--window-bytes', '32.5']),
    ).toThrow('must be an integer');
    expect(() =>
      parseArgs(['chat', '--rolling', '--session', 'not-a-session-id-value']),
    ).toThrow('Invalid session ID');
  });

  test('validation errors omit session and model values', () => {
    const badSession = 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz';
    try {
      parseArgs(['history', badSession]);
      throw new Error('expected failure');
    } catch (error) {
      expect(String(error)).not.toContain(badSession);
    }
    try {
      parseArgs(['chat', '--host', 'codex', '--model', PRIVATE]);
      throw new Error('expected failure');
    } catch (error) {
      expect(String(error)).not.toContain(PRIVATE);
    }
  });
});

describe('arg helpers', () => {
  test('formatHelp mentions commands and menu without private paths', () => {
    const help = formatHelp();
    expect(help).toContain('rosetta chat');
    expect(help).toContain('--window-bytes');
    expect(help).toContain('q to quit');
    expect(help).not.toContain('.local/share');
  });

  test('host and session predicates', () => {
    expect(isHost('cursor')).toBe(true);
    expect(isHost('Cursor')).toBe(false);
    expect(isSessionId(SESSION)).toBe(true);
    expect(isSessionId('0123456789ABCDEF0123456789ABCDEF')).toBe(false);
    expect(hostFromChoice('1')).toBe('cursor');
    expect(hostFromChoice('2')).toBe('codex');
    expect(hostFromChoice('3')).toBe('claude');
    expect(hostFromChoice('claude')).toBe('claude');
    expect(hostFromChoice('nope')).toBeUndefined();
  });

  test('integer parsers reject unsafe values', () => {
    expect(parseWindowBytes('32768')).toBe(32768);
    expect(parseTurn('-1')).toBe(-1);
    expect(() => parseWindowBytes('9'.repeat(20))).toThrow('integer');
    expect(() => parseTurn('1.2')).toThrow('integer');
    expect(() => parseTurn('9'.repeat(20))).toThrow('integer');
  });
});
