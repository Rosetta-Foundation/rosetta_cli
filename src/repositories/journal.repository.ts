import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  type Stats,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inject, injectable } from 'inversify';
import { CLI_TOKENS } from '../tokens';
import type { Config, Exchange, Host, Session, Snapshot, Turn } from '../types';

const SESSION_ID = /^[a-f0-9]{32}$/;
const APPLICATION_ID = 0x52534a31;
const USER_VERSION = 1;
const SNAPSHOT_RECENT = 48;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const SAFE_MESSAGES = new Set([
  'Invalid host.',
  'Invalid session.',
  'Journal format is not recognized.',
  'Journal host or model does not match.',
  'Journal is already open.',
  'Journal is busy.',
  'Journal is not open.',
  'Journal storage failed.',
  'Journal storage is unsafe.',
  'Journal was not found.',
  'Only completed turns can be pinned.',
  'Turn cannot be completed.',
  'Turn cannot be skipped.',
  'Turn was not found.',
]);

interface TurnRow {
  id: number;
  user: string;
  assistant: string | null;
  pinned: number;
  skipped: number;
}

interface SettingsRow {
  host: string;
  model: string | null;
  seed: string;
}

interface CountRow {
  n: number;
}

interface IdRow {
  id: number;
}

/**
 * Durable local journal for one rolling conversation at a time.
 *
 * SQLite, filesystem locks, and path checks stay inside this adapter.
 * Public methods return only neutral session, turn, and snapshot values.
 */
export interface IJournalRepository {
  /**
   * Create or resume a session and take the exclusive writer lock.
   *
   * A missing `session` allocates a new ID. A provided ID must already
   * exist; history is never created silently. Resume requires the original
   * host and model. The returned seed is the stored bookmark, not a newly
   * supplied value.
   *
   * @remarks Call {@link IJournalRepository.close} before opening another
   * session on this instance. Readers may use {@link IJournalRepository.history}
   * without this writer lock.
   */
  open(
    host: Host,
    model: string | undefined,
    session: string | undefined,
    seed: string,
  ): Session;

  /**
   * Release the writer connection and exclusive lock.
   *
   * Safe to call when no session is open. Crash recovery does not depend
   * on this running: the kernel drops the writer lock when the process
   * exits.
   */
  close(): void;

  /**
   * Append the original submitted text and return its chronological ID.
   *
   * The insert is committed and synchronized before this method returns.
   * Empty or whitespace-only text is stored as given; callers decide
   * whether a line is a command.
   */
  enqueue(user: string): number;

  /**
   * Return the oldest unanswered, unskipped turn, if any.
   *
   * Later queued turns stay pending until earlier ones complete or skip.
   */
  pending(): Turn | undefined;

  /**
   * Record the assistant reply for an unanswered, unskipped turn.
   *
   * The original user text is left unchanged. Completing a missing,
   * skipped, or already answered turn fails without rewriting history.
   */
  complete(id: number, assistant: string): void;

  /**
   * Mark an unanswered turn skipped so it no longer blocks the queue.
   *
   * The original submitted text remains in the journal for offline
   * {@link IJournalRepository.history} reads.
   */
  skip(id: number): void;

  /**
   * Pin or unpin a completed turn for later snapshot inclusion.
   *
   * Pending and skipped turns cannot be pinned. Pinning does not change
   * the stored original text.
   */
  pin(id: number, value: boolean): void;

  /**
   * Load one turn from the open session, including pending or skipped.
   */
  get(id: number): Turn | undefined;

  /**
   * Build the bounded completed-turn window used for the next request.
   *
   * Includes the first completed turn, the latest 48 completed turns, and
   * every pinned original. Skipped and pending turns are omitted. `total`
   * is the completed count, which may exceed `history.length`.
   */
  snapshot(): Snapshot;

  /**
   * Read turns offline without taking the writer lock or calling open.
   *
   * Yields chronological originals, including pending and skipped turns.
   * A specific `turn` that does not exist fails rather than returning an
   * empty iterable.
   *
   * @remarks Safe to call while another process holds the writer lock.
   * Does not import journals from any other storage layout.
   */
  history(session: string, turn?: number): Iterable<Turn>;
}

/**
 * Owner-only SQLite journal stored under the injected private directory.
 *
 * Uses Node `node:sqlite` behind this repository boundary. Rejects
 * symlinks, group/other permission bits, and session path traversal.
 * Does not read or migrate a previous rolling-chat directory.
 */
@injectable()
export class JournalRepository implements IJournalRepository {
  private _db: DatabaseSync | undefined;
  private _lock: DatabaseSync | undefined;
  private _session: string | undefined;

  constructor(@inject(CLI_TOKENS.Config) private readonly _config: Config) {}

  /**
   * Create or resume a session and take the exclusive writer lock.
   *
   * A missing `session` allocates a new ID. A provided ID must already
   * exist; history is never created silently. Resume requires the original
   * host and model. The returned seed is the stored bookmark, not a newly
   * supplied value.
   */
  open(
    host: Host,
    model: string | undefined,
    session: string | undefined,
    seed: string,
  ): Session {
    return this.guard(() => this.openSession(host, model, session, seed));
  }

  /**
   * Release the writer connection and exclusive lock.
   *
   * Safe to call when no session is open. Crash recovery does not depend
   * on this running: the kernel drops the writer lock when the process
   * exits.
   */
  close(): void {
    this.guard(() => {
      this.release();
    });
  }

  /**
   * Append the original submitted text and return its chronological ID.
   *
   * The insert is committed and synchronized before this method returns.
   * Empty or whitespace-only text is stored as given; callers decide
   * whether a line is a command.
   */
  enqueue(user: string): number {
    return this.guard(() => {
      const db = this.requireDb();
      const result = db.prepare('INSERT INTO turns(user) VALUES (?)').run(user);
      this.restrictSidecars();
      this.syncOpenFiles();
      return this.asId(result.lastInsertRowid);
    });
  }

  /**
   * Return the oldest unanswered, unskipped turn, if any.
   *
   * Later queued turns stay pending until earlier ones complete or skip.
   */
  pending(): Turn | undefined {
    return this.guard(() => {
      const row = this.requireDb()
        .prepare(
          `SELECT id, user, assistant, pinned, skipped
           FROM turns
           WHERE assistant IS NULL AND skipped = 0
           ORDER BY id
           LIMIT 1`,
        )
        .get() as unknown as TurnRow | undefined;
      return row === undefined ? undefined : this.toTurn(row);
    });
  }

  /**
   * Record the assistant reply for an unanswered, unskipped turn.
   *
   * The original user text is left unchanged. Completing a missing,
   * skipped, or already answered turn fails without rewriting history.
   */
  complete(id: number, assistant: string): void {
    this.guard(() => {
      this.assertTurnId(id);
      const result = this.requireDb()
        .prepare(
          `UPDATE turns
           SET assistant = ?, answered = CURRENT_TIMESTAMP
           WHERE id = ? AND assistant IS NULL AND skipped = 0`,
        )
        .run(assistant, id);
      if (result.changes !== 1) {
        this.throwTurnMutation(id, 'Turn cannot be completed.');
      }
      this.restrictSidecars();
      this.syncOpenFiles();
    });
  }

  /**
   * Mark an unanswered turn skipped so it no longer blocks the queue.
   *
   * The original submitted text remains in the journal for offline
   * {@link IJournalRepository.history} reads.
   */
  skip(id: number): void {
    this.guard(() => {
      this.assertTurnId(id);
      const result = this.requireDb()
        .prepare(
          `UPDATE turns
           SET skipped = 1
           WHERE id = ? AND assistant IS NULL AND skipped = 0`,
        )
        .run(id);
      if (result.changes !== 1) {
        this.throwTurnMutation(id, 'Turn cannot be skipped.');
      }
      this.restrictSidecars();
      this.syncOpenFiles();
    });
  }

  /**
   * Pin or unpin a completed turn for later snapshot inclusion.
   *
   * Pending and skipped turns cannot be pinned. Pinning does not change
   * the stored original text.
   */
  pin(id: number, value: boolean): void {
    this.guard(() => {
      this.assertTurnId(id);
      const turn = this.readTurn(this.requireDb(), id);
      if (turn === undefined) {
        throw new Error('Turn was not found.');
      }
      if (turn.assistant === null || turn.skipped === true) {
        throw new Error('Only completed turns can be pinned.');
      }
      this.requireDb()
        .prepare('UPDATE turns SET pinned = ? WHERE id = ?')
        .run(value === true ? 1 : 0, id);
      this.restrictSidecars();
      this.syncOpenFiles();
    });
  }

  /**
   * Load one turn from the open session, including pending or skipped.
   */
  get(id: number): Turn | undefined {
    return this.guard(() => {
      if (this.isTurnId(id) === false) {
        return undefined;
      }
      return this.readTurn(this.requireDb(), id);
    });
  }

  /**
   * Build the bounded completed-turn window used for the next request.
   *
   * Includes the first completed turn, the latest 48 completed turns, and
   * every pinned original. Skipped and pending turns are omitted. `total`
   * is the completed count, which may exceed `history.length`.
   */
  snapshot(): Snapshot {
    return this.guard(() => {
      const db = this.requireDb();
      const rows = db
        .prepare(
          `SELECT id, user, assistant
           FROM turns
           WHERE assistant IS NOT NULL AND skipped = 0 AND id IN (
             SELECT id FROM turns
             WHERE pinned = 1 AND assistant IS NOT NULL AND skipped = 0
             UNION
             SELECT MIN(id) FROM turns
             WHERE assistant IS NOT NULL AND skipped = 0
             UNION
             SELECT id FROM (
               SELECT id FROM turns
               WHERE assistant IS NOT NULL AND skipped = 0
               ORDER BY id DESC
               LIMIT ?
             )
           )
           ORDER BY id`,
        )
        .all(SNAPSHOT_RECENT) as unknown as Array<{
        id: number;
        user: string;
        assistant: string;
      }>;
      const total = db
        .prepare(
          `SELECT COUNT(*) AS n FROM turns
           WHERE assistant IS NOT NULL AND skipped = 0`,
        )
        .get() as unknown as CountRow;
      const pinned = db
        .prepare(
          `SELECT id FROM turns
           WHERE pinned = 1 AND assistant IS NOT NULL AND skipped = 0
           ORDER BY id`,
        )
        .all() as unknown as IdRow[];
      const history: Exchange[] = rows.map((row) => ({
        id: row.id,
        user: row.user,
        assistant: row.assistant,
      }));
      return {
        history,
        total: total.n,
        pinned: pinned.map((row) => row.id),
      };
    });
  }

  /**
   * Read turns offline without taking the writer lock or calling open.
   *
   * Yields chronological originals, including pending and skipped turns.
   * A specific `turn` that does not exist fails rather than returning an
   * empty iterable.
   */
  history(session: string, turn?: number): Iterable<Turn> {
    this.guard(() => {
      this.assertSessionId(session);
      if (turn !== undefined) {
        this.assertTurnId(turn);
      }
    });
    return this.readHistory(session, turn);
  }

  private *readHistory(
    session: string,
    turn?: number,
  ): Generator<Turn, void, undefined> {
    let db: DatabaseSync | undefined;
    try {
      db = this.openReader(session);
      if (turn !== undefined) {
        this.assertTurnId(turn);
        const row = this.readTurnRow(db, turn);
        if (row === undefined) {
          throw new Error('Turn was not found.');
        }
        yield this.toTurn(row);
        return;
      }
      const rows = db
        .prepare(
          `SELECT id, user, assistant, pinned, skipped
           FROM turns
           ORDER BY id`,
        )
        .iterate() as unknown as Iterable<TurnRow>;
      for (const row of rows) {
        yield this.toTurn(row);
      }
    } catch (error) {
      throw this.sanitize(error);
    } finally {
      this.closeDb(db);
    }
  }

  private openSession(
    host: Host,
    model: string | undefined,
    session: string | undefined,
    seed: string,
  ): Session {
    if (this._db !== undefined || this._lock !== undefined) {
      throw new Error('Journal is already open.');
    }
    this.assertHost(host);
    const creating = session === undefined;
    const id = creating ? this.allocateId() : session;
    this.assertSessionId(id);
    const root = this.prepareStorage(creating);
    const dbPath = this.journalPath(root, id);
    const lockPath = this.lockPath(root, id);
    try {
      if (creating === true) {
        this.createExclusiveFile(dbPath);
        this.createExclusiveFile(lockPath);
        this.syncDirectory(root);
      } else {
        // WAL mode persists in a database header. Reject foreign journals and
        // incompatible sessions read-only before creating any writer state.
        const reader = this.openReader(id);
        try {
          this.assertBinding(this.readSettings(reader), host, model);
        } finally {
          reader.close();
        }
        this.ensureLockFile(lockPath);
      }
      this._lock = this.acquireWriterLock(lockPath);
      this._db = this.openWriter(dbPath);
      this._session = id;
      if (creating === true) {
        this.initialize(this._db, host, model, seed);
        this.restrictFile(dbPath);
        this.restrictFile(lockPath);
        this.restrictSidecars(root, id);
        this.syncDirectory(root);
        return { id, seed };
      }
      this.assertRecognized(this._db);
      const settings = this.readSettings(this._db);
      this.assertBinding(settings, host, model);
      this.restrictFile(dbPath);
      this.restrictFile(lockPath);
      this.restrictSidecars(root, id);
      return { id, seed: settings.seed };
    } catch (error) {
      this.release();
      throw error;
    }
  }

  private prepareStorage(create: boolean): string {
    const root = resolve(this._config.storage);
    const existing = this.lstatOrUndefined(root);
    if (existing === undefined) {
      if (create === false) {
        throw new Error('Journal was not found.');
      }
      mkdirSync(root, { recursive: true, mode: DIR_MODE });
      chmodSync(root, DIR_MODE);
    }
    this.assertSafeDirectory(root);
    return root;
  }

  private allocateId(): string {
    return randomBytes(16).toString('hex');
  }

  private journalPath(root: string, session: string): string {
    return this.containedPath(root, `${session}.sqlite3`);
  }

  private lockPath(root: string, session: string): string {
    return this.containedPath(root, `${session}.lock.sqlite`);
  }

  private containedPath(root: string, name: string): string {
    return resolve(root, name);
  }

  private createExclusiveFile(path: string): void {
    const fd = openSync(
      path,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      FILE_MODE,
    );
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.restrictFile(path);
  }

  private ensureLockFile(path: string): void {
    const existing = this.lstatOrUndefined(path);
    if (existing === undefined) {
      this.createExclusiveFile(path);
      return;
    }
    this.assertSafeFile(path);
  }

  private acquireWriterLock(path: string): DatabaseSync {
    this.assertSafeFile(path);
    const lock = new DatabaseSync(path, { timeout: 0 });
    try {
      this.restrictFile(path);
      lock.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;');
      return lock;
    } catch (error) {
      this.closeDb(lock);
      throw error;
    }
  }

  private openWriter(path: string): DatabaseSync {
    this.assertSafeFile(path);
    this.assertNoFollow(path);
    const db = new DatabaseSync(path, { timeout: 0 });
    try {
      this.restrictFile(path);
      db.exec(
        'PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;',
      );
      return db;
    } catch (error) {
      this.closeDb(db);
      throw error;
    }
  }

  private openReader(session: string): DatabaseSync {
    this.assertSessionId(session);
    const root = resolve(this._config.storage);
    if (this.lstatOrUndefined(root) === undefined) {
      throw new Error('Journal was not found.');
    }
    this.assertSafeDirectory(root);
    const dbPath = this.journalPath(root, session);
    if (this.lstatOrUndefined(dbPath) === undefined) {
      throw new Error('Journal was not found.');
    }
    this.assertSafeFile(dbPath);
    this.assertNoFollow(dbPath);
    const db = new DatabaseSync(dbPath, {
      readOnly: true,
      timeout: 1000,
    });
    try {
      this.assertRecognized(db);
      return db;
    } catch (error) {
      this.closeDb(db);
      throw error;
    }
  }

  private initialize(
    db: DatabaseSync,
    host: Host,
    model: string | undefined,
    seed: string,
  ): void {
    db.exec(`
      PRAGMA application_id = ${APPLICATION_ID};
      PRAGMA user_version = ${USER_VERSION};
      CREATE TABLE settings(
        host TEXT NOT NULL,
        model TEXT,
        seed TEXT NOT NULL
      ) STRICT;
      CREATE TABLE turns(
        id INTEGER PRIMARY KEY,
        user TEXT NOT NULL,
        assistant TEXT,
        created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        answered TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        skipped INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX pending ON turns(id)
        WHERE assistant IS NULL AND skipped = 0;
      CREATE INDEX pins ON turns(id) WHERE pinned;
      CREATE INDEX completed ON turns(id)
        WHERE assistant IS NOT NULL;
    `);
    db.prepare('INSERT INTO settings(host, model, seed) VALUES (?, ?, ?)').run(
      host,
      model === undefined ? null : model,
      seed,
    );
  }

  private assertRecognized(db: DatabaseSync): void {
    const application = db.prepare('PRAGMA application_id').get() as unknown as
      { application_id: number } | undefined;
    const version = db.prepare('PRAGMA user_version').get() as unknown as
      { user_version: number } | undefined;
    if (
      application === undefined ||
      version === undefined ||
      application.application_id !== APPLICATION_ID ||
      version.user_version !== USER_VERSION
    ) {
      throw new Error('Journal format is not recognized.');
    }
  }

  private readSettings(db: DatabaseSync): SettingsRow {
    const row = db
      .prepare('SELECT host, model, seed FROM settings')
      .get() as unknown as SettingsRow | undefined;
    if (row === undefined) {
      throw new Error('Journal format is not recognized.');
    }
    return row;
  }

  private assertBinding(
    settings: SettingsRow,
    host: Host,
    model: string | undefined,
  ): void {
    const storedModel = settings.model === null ? undefined : settings.model;
    if (settings.host !== host || storedModel !== model) {
      throw new Error('Journal host or model does not match.');
    }
  }

  private readTurn(db: DatabaseSync, id: number): Turn | undefined {
    const row = this.readTurnRow(db, id);
    return row === undefined ? undefined : this.toTurn(row);
  }

  private readTurnRow(db: DatabaseSync, id: number): TurnRow | undefined {
    return db
      .prepare(
        `SELECT id, user, assistant, pinned, skipped
         FROM turns WHERE id = ?`,
      )
      .get(id) as unknown as TurnRow | undefined;
  }

  private toTurn(row: TurnRow): Turn {
    return {
      id: row.id,
      user: row.user,
      assistant: row.assistant,
      pinned: row.pinned === 1,
      skipped: row.skipped === 1,
    };
  }

  private throwTurnMutation(id: number, message: string): never {
    const turn = this.readTurn(this.requireDb(), id);
    if (turn === undefined) {
      throw new Error('Turn was not found.');
    }
    throw new Error(message);
  }

  private requireDb(): DatabaseSync {
    if (this._db === undefined) {
      throw new Error('Journal is not open.');
    }
    return this._db;
  }

  private release(): void {
    const db = this._db;
    const lock = this._lock;
    this._db = undefined;
    this._lock = undefined;
    this._session = undefined;
    this.closeDb(db);
    this.closeDb(lock);
  }

  private closeDb(db: DatabaseSync | undefined): void {
    if (db === undefined) {
      return;
    }
    try {
      db.close();
    } catch {
      // Closing must not hide the original failure or leak SQLite text.
    }
  }

  private restrictSidecars(root?: string, session?: string): void {
    const storage = root ?? resolve(this._config.storage);
    const id = session ?? this._session;
    if (id === undefined) {
      return;
    }
    for (const suffix of ['.sqlite3-wal', '.sqlite3-shm']) {
      const path = join(storage, `${id}${suffix}`);
      if (this.lstatOrUndefined(path) !== undefined) {
        this.restrictFile(path);
      }
    }
  }

  private syncOpenFiles(): void {
    const root = resolve(this._config.storage);
    this.syncDirectory(root);
  }

  private syncDirectory(path: string): void {
    const fd = openSync(path, constants.O_RDONLY);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  private restrictFile(path: string): void {
    this.assertSafeFile(path);
    chmodSync(path, FILE_MODE);
    this.assertSafeFile(path);
  }

  private assertSafeDirectory(path: string): void {
    const info = lstatSync(path);
    if (info.isSymbolicLink() === true || info.isDirectory() === false) {
      throw new Error('Journal storage is unsafe.');
    }
    this.assertOwnerOnly(info);
  }

  private assertSafeFile(path: string): void {
    const info = lstatSync(path);
    if (info.isSymbolicLink() === true || info.isFile() === false) {
      throw new Error('Journal storage is unsafe.');
    }
    this.assertOwnerOnly(info);
  }

  private assertOwnerOnly(info: Stats): void {
    const uid = process.getuid?.();
    if (uid !== undefined && info.uid !== uid) {
      throw new Error('Journal storage is unsafe.');
    }
    if ((info.mode & 0o077) !== 0) {
      throw new Error('Journal storage is unsafe.');
    }
  }

  private assertNoFollow(path: string): void {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    closeSync(fd);
  }

  private assertHost(host: string): asserts host is Host {
    if (host !== 'cursor' && host !== 'codex' && host !== 'claude') {
      throw new Error('Invalid host.');
    }
  }

  private assertSessionId(session: string): void {
    if (SESSION_ID.test(session) === false) {
      throw new Error('Invalid session.');
    }
  }

  private assertTurnId(id: number): void {
    if (this.isTurnId(id) === false) {
      throw new Error('Turn was not found.');
    }
  }

  private isTurnId(id: number): boolean {
    return Number.isInteger(id) === true && id > 0;
  }

  private asId(value: number | bigint): number {
    const id = typeof value === 'bigint' ? Number(value) : value;
    if (this.isTurnId(id) === false) {
      throw new Error('Journal storage failed.');
    }
    return id;
  }

  private lstatOrUndefined(path: string): Stats | undefined {
    try {
      return lstatSync(path);
    } catch (error) {
      if (this.errno(error) === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
  }

  private errno(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null) {
      return undefined;
    }
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }

  private busy(error: unknown): boolean {
    if (typeof error !== 'object' || error === null) {
      return false;
    }
    const errcode = (error as { errcode?: unknown }).errcode;
    return errcode === 5 || errcode === 6;
  }

  private sanitize(error: unknown): Error {
    if (error instanceof Error && SAFE_MESSAGES.has(error.message)) {
      return error;
    }
    if (this.busy(error) === true) {
      return new Error('Journal is busy.');
    }
    const code = this.errno(error);
    if (code === 'ELOOP' || code === 'EACCES' || code === 'EPERM') {
      return new Error('Journal storage is unsafe.');
    }
    if (code === 'ENOENT') {
      return new Error('Journal was not found.');
    }
    return new Error('Journal storage failed.');
  }

  private guard<T>(fn: () => T): T {
    try {
      return fn();
    } catch (error) {
      throw this.sanitize(error);
    }
  }
}
