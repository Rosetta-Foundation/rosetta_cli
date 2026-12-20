import 'reflect-metadata';
import { transformSync } from '@swc/core';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Container } from 'inversify';
import { CLI_TOKENS as T } from '../tokens';
import type { Config, Host } from '../types';
import {
  JournalRepository,
  type IJournalRepository,
} from '../repositories/journal.repository';

const SESSION = /^[a-f0-9]{32}$/;

function modeOf(path: string): number {
  return lstatSync(path).mode & 0o777;
}

function bindRepo(storage: string): IJournalRepository {
  const container = new Container();
  const config: Config = {
    workspace: storage,
    storage,
    searchPath: '',
  };
  container.bind<Config>(T.Config).toConstantValue(config);
  container.bind<IJournalRepository>(T.JournalRepository).to(JournalRepository);
  return container.get<IJournalRepository>(T.JournalRepository);
}

function thrownMessage(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected throw');
}

async function waitForLine(
  child: ChildProcess,
  pattern: RegExp,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      reject(new Error(`child timeout: ${stderr || stdout}`));
    }, 8000);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (pattern.test(stdout) === true) {
        clearTimeout(timer);
        resolve(stdout);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('exit', (code) => {
      if (pattern.test(stdout) === false) {
        clearTimeout(timer);
        reject(new Error(`child exited ${String(code)}: ${stderr || stdout}`));
      }
    });
  });
}

function spawnLockHolder(lockPath: string): ChildProcess {
  return spawn(
    process.execPath,
    [
      '-e',
      `
        const { DatabaseSync } = require('node:sqlite');
        const lock = new DatabaseSync(process.argv[1], { timeout: 0 });
        lock.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;');
        process.stdout.write('held\\n');
        setInterval(() => {}, 1000);
      `,
      lockPath,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

function compileJournalRuntime(outDir: string): void {
  mkdirSync(join(outDir, 'repositories'), { recursive: true, mode: 0o700 });
  const sources: Array<[string, string]> = [
    ['tokens.ts', 'tokens.js'],
    ['types.ts', 'types.js'],
    [
      'repositories/journal.repository.ts',
      'repositories/journal.repository.js',
    ],
  ];
  for (const [from, to] of sources) {
    const filename = join(__dirname, '..', from);
    const result = transformSync(readFileSync(filename, 'utf8'), {
      filename,
      jsc: {
        parser: { syntax: 'typescript', decorators: true },
        transform: { legacyDecorator: true, decoratorMetadata: true },
        target: 'es2022',
      },
      module: { type: 'commonjs' },
    });
    writeFileSync(join(outDir, to), result.code);
  }
}

function spawnJournalWriter(
  storage: string,
  compiled: string,
  text: string,
): ChildProcess {
  const script = `
    require('reflect-metadata');
    const { Container } = require('inversify');
    const { CLI_TOKENS: T } = require(${JSON.stringify(join(compiled, 'tokens.js'))});
    const { JournalRepository } = require(${JSON.stringify(
      join(compiled, 'repositories/journal.repository.js'),
    )});
    const storage = ${JSON.stringify(storage)};
    const container = new Container();
    container.bind(T.Config).toConstantValue({
      workspace: storage,
      storage,
      searchPath: '',
    });
    container.bind(T.JournalRepository).to(JournalRepository);
    const repo = container.get(T.JournalRepository);
    const session = repo.open('cursor', undefined, undefined, 'crash-seed');
    const id = repo.enqueue(${JSON.stringify(text)});
    process.stdout.write(JSON.stringify({ session: session.id, id }) + '\\n');
    setInterval(() => {}, 1000);
  `;
  return spawn(process.execPath, ['-e', script], {
    cwd: join(__dirname, '../..'),
    env: {
      ...process.env,
      NODE_PATH: join(__dirname, '../../node_modules'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

describe('JournalRepository', () => {
  let home: string;
  let storage: string;
  let journal: IJournalRepository;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'cli-journal-'));
    storage = join(home, 'sessions');
    journal = bindRepo(storage);
  });

  afterEach(() => {
    try {
      journal.close();
    } catch {
      // Best-effort cleanup after a failed assertion.
    }
    rmSync(home, { recursive: true, force: true });
  });

  test('creates an owner-only session and stores original text', () => {
    const session = journal.open('cursor', 'gpt-test', undefined, 'seed-a');
    expect(SESSION.test(session.id)).toBe(true);
    expect(session.seed).toBe('seed-a');
    expect(modeOf(storage)).toBe(0o700);
    const original = '  keep  \n//slash 🪨';
    const id = journal.enqueue(original);
    expect(id).toBe(1);
    expect(journal.get(1)).toEqual({
      id: 1,
      user: original,
      assistant: null,
      pinned: false,
      skipped: false,
    });
    expect(journal.pending()).toEqual(journal.get(1));
    const dbPath = join(storage, `${session.id}.sqlite3`);
    expect(modeOf(dbPath)).toBe(0o600);
    const wal = `${dbPath}-wal`;
    if (existsSync(wal) === true) {
      expect(modeOf(wal)).toBe(0o600);
    }
    journal.close();
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    const row = reader
      .prepare('SELECT user, created, answered FROM turns WHERE id = 1')
      .get() as { user: string; created: string; answered: string | null };
    expect(row.user).toBe(original);
    expect(row.created.length).toBeGreaterThan(0);
    expect(row.answered).toBeNull();
    reader.close();
  });

  test('resumes with stored seed and strict host/model binding', () => {
    const created = journal.open('codex', 'o3', undefined, 'bookmark');
    journal.enqueue('hello');
    journal.close();
    const resumed = journal.open('codex', 'o3', created.id, 'ignored');
    expect(resumed).toEqual({ id: created.id, seed: 'bookmark' });
    expect(journal.get(1)?.user).toBe('hello');
    journal.close();
    expect(
      thrownMessage(() => journal.open('claude', 'o3', created.id, 'ignored')),
    ).toBe('Journal host or model does not match.');
    expect(
      thrownMessage(() =>
        journal.open('codex', undefined, created.id, 'ignored'),
      ),
    ).toBe('Journal host or model does not match.');
    const unbound = journal.open('codex', 'o3', created.id, '');
    expect(unbound.id).toBe(created.id);
  });

  test('undefined model binds separately from a named model', () => {
    const created = journal.open('claude', undefined, undefined, '');
    journal.close();
    expect(journal.open('claude', undefined, created.id, 'later').seed).toBe(
      '',
    );
    journal.close();
    expect(
      thrownMessage(() => journal.open('claude', 'opus', created.id, '')),
    ).toBe('Journal host or model does not match.');
  });

  test('never silently creates a missing session', () => {
    mkdirSync(storage, { mode: 0o700 });
    const missing = 'a'.repeat(32);
    expect(
      thrownMessage(() => journal.open('cursor', undefined, missing, 'seed')),
    ).toBe('Journal was not found.');
    expect(readdirSync(storage)).toEqual([]);
  });

  test('rejects invalid hosts, sessions, and path traversal', () => {
    expect(
      thrownMessage(() =>
        journal.open('nope' as Host, undefined, undefined, ''),
      ),
    ).toBe('Invalid host.');
    expect(thrownMessage(() => journal.history('../' + 'a'.repeat(29)))).toBe(
      'Invalid session.',
    );
    expect(thrownMessage(() => journal.history('ABC'))).toBe(
      'Invalid session.',
    );
    const message = thrownMessage(() => [...journal.history('b'.repeat(32))]);
    expect(message).toBe('Journal was not found.');
    expect(message.includes(storage)).toBe(false);
    expect(message.toLowerCase().includes('sqlite')).toBe(false);
  });

  test('enqueue complete skip pin snapshot and pending order', () => {
    journal.open('cursor', undefined, undefined, '');
    expect(journal.pending()).toBeUndefined();
    expect(journal.snapshot()).toEqual({
      history: [],
      total: 0,
      pinned: [],
    });
    const first = journal.enqueue('one');
    const second = journal.enqueue('two');
    expect(journal.pending()?.id).toBe(first);
    journal.complete(first, 'reply-one');
    expect(journal.get(first)).toEqual({
      id: first,
      user: 'one',
      assistant: 'reply-one',
      pinned: false,
      skipped: false,
    });
    expect(journal.pending()?.id).toBe(second);
    journal.skip(second);
    expect(journal.get(second)?.skipped).toBe(true);
    expect(journal.get(second)?.user).toBe('two');
    expect(journal.pending()).toBeUndefined();
    journal.pin(first, true);
    expect(journal.get(first)?.pinned).toBe(true);
    expect(journal.snapshot()).toEqual({
      history: [{ id: first, user: 'one', assistant: 'reply-one' }],
      total: 1,
      pinned: [first],
    });
    journal.pin(first, false);
    expect(journal.snapshot().pinned).toEqual([]);
    expect(journal.get(99)).toBeUndefined();
    expect(journal.get(0)).toBeUndefined();
    expect(thrownMessage(() => journal.pin(99, true))).toBe(
      'Turn was not found.',
    );
  });

  test('rejects illegal complete skip and pin mutations', () => {
    journal.open('cursor', undefined, undefined, '');
    const pending = journal.enqueue('wait');
    expect(thrownMessage(() => journal.complete(99, 'x'))).toBe(
      'Turn was not found.',
    );
    expect(thrownMessage(() => journal.pin(pending, true))).toBe(
      'Only completed turns can be pinned.',
    );
    journal.complete(pending, 'done');
    expect(thrownMessage(() => journal.complete(pending, 'again'))).toBe(
      'Turn cannot be completed.',
    );
    expect(thrownMessage(() => journal.skip(pending))).toBe(
      'Turn cannot be skipped.',
    );
    const skipped = journal.enqueue('skip-me');
    journal.skip(skipped);
    expect(thrownMessage(() => journal.skip(skipped))).toBe(
      'Turn cannot be skipped.',
    );
    expect(thrownMessage(() => journal.pin(skipped, true))).toBe(
      'Only completed turns can be pinned.',
    );
    expect(thrownMessage(() => journal.complete(0, 'x'))).toBe(
      'Turn was not found.',
    );
  });

  test('snapshot keeps first latest 48 and pinned originals only', () => {
    journal.open('cursor', undefined, undefined, '');
    for (let i = 1; i <= 51; i += 1) {
      const id = journal.enqueue(`u${i}`);
      journal.complete(id, `a${i}`);
    }
    journal.pin(2, true);
    const skipped = journal.enqueue('skip');
    journal.skip(skipped);
    journal.enqueue('pending');
    const snap = journal.snapshot();
    expect(snap.total).toBe(51);
    expect(snap.pinned).toEqual([2]);
    expect(snap.history.map((row) => row.id)).toEqual([
      1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21,
      22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39,
      40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51,
    ]);
    expect(snap.history[0]).toEqual({
      id: 1,
      user: 'u1',
      assistant: 'a1',
    });
    expect(snap.history.find((row) => row.id === 2)?.user).toBe('u2');
    expect(snap.history.some((row) => row.id === 3)).toBe(false);
    expect(snap.history.some((row) => row.user === 'skip')).toBe(false);
    expect(snap.history.some((row) => row.user === 'pending')).toBe(false);
  });

  test('history reads offline without open and includes skipped', () => {
    const session = journal.open('cursor', undefined, undefined, 's');
    const first = journal.enqueue('alpha');
    journal.complete(first, 'beta');
    const second = journal.enqueue('gamma');
    journal.skip(second);
    journal.enqueue('delta');
    journal.close();
    const offline = bindRepo(storage);
    const turns = [...offline.history(session.id)];
    expect(turns).toHaveLength(3);
    expect(turns[0]?.assistant).toBe('beta');
    expect(turns[1]?.skipped).toBe(true);
    expect(turns[2]?.user).toBe('delta');
    expect([...offline.history(session.id, 2)]).toEqual([turns[1]]);
    expect(thrownMessage(() => [...offline.history(session.id, 9)])).toBe(
      'Turn was not found.',
    );
    expect(thrownMessage(() => [...offline.history(session.id, 0)])).toBe(
      'Turn was not found.',
    );
  });

  test('history can stop early and still close the reader', () => {
    const session = journal.open('cursor', undefined, undefined, '');
    journal.enqueue('one');
    journal.enqueue('two');
    journal.close();
    for (const turn of journal.history(session.id)) {
      expect(turn.id).toBe(1);
      break;
    }
    expect([...journal.history(session.id)]).toHaveLength(2);
  });

  test('writer methods fail when the journal is not open', () => {
    expect(thrownMessage(() => journal.enqueue('x'))).toBe(
      'Journal is not open.',
    );
    expect(thrownMessage(() => journal.pending())).toBe('Journal is not open.');
    expect(thrownMessage(() => journal.complete(1, 'x'))).toBe(
      'Journal is not open.',
    );
    expect(thrownMessage(() => journal.skip(1))).toBe('Journal is not open.');
    expect(thrownMessage(() => journal.pin(1, true))).toBe(
      'Journal is not open.',
    );
    expect(thrownMessage(() => journal.get(1))).toBe('Journal is not open.');
    expect(thrownMessage(() => journal.snapshot())).toBe(
      'Journal is not open.',
    );
    journal.close();
  });

  test('open twice on one instance is rejected', () => {
    journal.open('cursor', undefined, undefined, '');
    expect(
      thrownMessage(() => journal.open('cursor', undefined, undefined, '')),
    ).toBe('Journal is already open.');
  });

  test('exclusive writer lock blocks a second opener and recovers', () => {
    const session = journal.open('cursor', undefined, undefined, '');
    const other = bindRepo(storage);
    expect(
      thrownMessage(() => other.open('cursor', undefined, session.id, '')),
    ).toBe('Journal is busy.');
    expect([...other.history(session.id)]).toEqual([]);
    journal.enqueue('visible');
    expect([...other.history(session.id)][0]?.user).toBe('visible');
    journal.close();
    expect(other.open('cursor', undefined, session.id, '').id).toBe(session.id);
    other.close();
  });

  test('crash of a lock holder releases the writer lock', async () => {
    const session = journal.open('cursor', undefined, undefined, '');
    journal.close();
    const lockPath = join(storage, `${session.id}.lock.sqlite`);
    const child = spawnLockHolder(lockPath);
    try {
      await waitForLine(child, /held/);
      expect(
        thrownMessage(() => journal.open('cursor', undefined, session.id, '')),
      ).toBe('Journal is busy.');
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        child.on('exit', () => resolve());
      });
      expect(journal.open('cursor', undefined, session.id, '').id).toBe(
        session.id,
      );
    } finally {
      if (child.killed === false) {
        child.kill('SIGKILL');
      }
    }
  });

  test('enqueue is durable across a writer crash', async () => {
    mkdirSync(storage, { mode: 0o700 });
    const compiled = join(home, 'compiled');
    compileJournalRuntime(compiled);
    const child = spawnJournalWriter(storage, compiled, 'survive-kill');
    try {
      const line = await waitForLine(child, /"session"/);
      const payload = JSON.parse(line.trim()) as {
        session: string;
        id: number;
      };
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        child.on('exit', () => resolve());
      });
      const turns = [...journal.history(payload.session)];
      expect(turns).toEqual([
        {
          id: payload.id,
          user: 'survive-kill',
          assistant: null,
          pinned: false,
          skipped: false,
        },
      ]);
      expect(journal.open('cursor', undefined, payload.session, '').seed).toBe(
        'crash-seed',
      );
    } finally {
      if (child.killed === false) {
        child.kill('SIGKILL');
      }
    }
  });

  test('rejects symlink storage, journal files, and open modes', () => {
    const real = join(home, 'real');
    mkdirSync(real, { mode: 0o700 });
    const linked = join(home, 'linked');
    symlinkSync(real, linked);
    const linkedRepo = bindRepo(linked);
    expect(
      thrownMessage(() => linkedRepo.open('cursor', undefined, undefined, '')),
    ).toBe('Journal storage is unsafe.');

    const session = journal.open('cursor', undefined, undefined, '');
    journal.close();
    const dbPath = join(storage, `${session.id}.sqlite3`);
    const copy = join(home, 'copy.sqlite3');
    writeFileSync(copy, '');
    rmSync(dbPath);
    symlinkSync(copy, dbPath);
    expect(
      thrownMessage(() => journal.open('cursor', undefined, session.id, '')),
    ).toBe('Journal storage is unsafe.');
    expect(thrownMessage(() => [...journal.history(session.id)])).toBe(
      'Journal storage is unsafe.',
    );
  });

  test('rejects group-readable storage and journal files', () => {
    const session = journal.open('cursor', undefined, undefined, '');
    journal.close();
    chmodSync(storage, 0o755);
    expect(
      thrownMessage(() => journal.open('cursor', undefined, session.id, '')),
    ).toBe('Journal storage is unsafe.');
    chmodSync(storage, 0o700);
    const dbPath = join(storage, `${session.id}.sqlite3`);
    chmodSync(dbPath, 0o644);
    expect(thrownMessage(() => [...journal.history(session.id)])).toBe(
      'Journal storage is unsafe.',
    );
  });

  test('does not import a foreign sqlite journal', () => {
    mkdirSync(storage, { mode: 0o700 });
    const session = 'c'.repeat(32);
    const dbPath = join(storage, `${session}.sqlite3`);
    const foreign = new DatabaseSync(dbPath);
    foreign.exec(`
      CREATE TABLE settings(host TEXT, model TEXT, seed TEXT);
      CREATE TABLE turns(
        id INTEGER PRIMARY KEY, user TEXT NOT NULL, assistant TEXT,
        created TEXT, answered TEXT, pinned INTEGER, skipped INTEGER
      );
      INSERT INTO settings VALUES ('cursor', NULL, 'legacy');
      INSERT INTO turns(user) VALUES ('imported?');
    `);
    foreign.close();
    chmodSync(dbPath, 0o600);
    const original = readFileSync(dbPath);
    expect(
      thrownMessage(() => journal.open('cursor', undefined, session, '')),
    ).toBe('Journal format is not recognized.');
    expect(thrownMessage(() => [...journal.history(session)])).toBe(
      'Journal format is not recognized.',
    );
    expect(readFileSync(dbPath)).toEqual(original);
    expect(readdirSync(storage)).toEqual([`${session}.sqlite3`]);
  });

  test('recreates a missing lock file after a crash window', () => {
    const session = journal.open('cursor', undefined, undefined, '');
    journal.enqueue('kept');
    journal.close();
    rmSync(join(storage, `${session.id}.lock.sqlite`));
    expect(journal.open('cursor', undefined, session.id, '').id).toBe(
      session.id,
    );
    expect(journal.get(1)?.user).toBe('kept');
  });

  test('sanitizes unexpected storage failures', () => {
    writeFileSync(storage, 'not-a-directory');
    const message = thrownMessage(() =>
      journal.open('cursor', undefined, undefined, ''),
    );
    expect(message.includes(storage)).toBe(false);
    expect(
      message === 'Journal storage is unsafe.' ||
        message === 'Journal storage failed.',
    ).toBe(true);
  });

  test('resume fails when storage itself is missing', () => {
    expect(
      thrownMessage(() =>
        journal.open('cursor', undefined, 'd'.repeat(32), ''),
      ),
    ).toBe('Journal was not found.');
  });

  test('history fails when storage exists without that journal', () => {
    mkdirSync(storage, { mode: 0o700 });
    expect(thrownMessage(() => [...journal.history('e'.repeat(32))])).toBe(
      'Journal was not found.',
    );
  });

  test('rejects a recognized header with missing settings', () => {
    mkdirSync(storage, { mode: 0o700 });
    const session = 'f'.repeat(32);
    const dbPath = join(storage, `${session}.sqlite3`);
    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA application_id = 1380274737;
      PRAGMA user_version = 1;
      CREATE TABLE settings(host TEXT, model TEXT, seed TEXT);
      CREATE TABLE turns(
        id INTEGER PRIMARY KEY, user TEXT NOT NULL, assistant TEXT,
        created TEXT, answered TEXT, pinned INTEGER, skipped INTEGER
      );
    `);
    db.close();
    chmodSync(dbPath, 0o600);
    expect(
      thrownMessage(() => journal.open('cursor', undefined, session, '')),
    ).toBe('Journal format is not recognized.');
  });

  test('sanitizes unreadable storage without leaking paths', () => {
    const session = journal.open('cursor', undefined, undefined, '');
    journal.close();
    chmodSync(storage, 0o000);
    const message = thrownMessage(() => [...journal.history(session.id)]);
    chmodSync(storage, 0o700);
    expect(message.includes(storage)).toBe(false);
    expect(
      message === 'Journal storage is unsafe.' ||
        message === 'Journal storage failed.' ||
        message === 'Journal was not found.',
    ).toBe(true);
  });
});
