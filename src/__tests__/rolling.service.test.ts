import 'reflect-metadata';
import { Container } from 'inversify';
import { CLI_TOKENS as T } from '../tokens';
import type {
  Chat,
  Exchange,
  Handoff,
  Host,
  Launch,
  Session,
  Snapshot,
  Turn,
} from '../types';
import type { IHandoffRepository } from '../repositories/handoff.repository';
import type { IHostRepository } from '../repositories/host.repository';
import type { IJournalRepository } from '../repositories/journal.repository';
import type { ITerminalRepository } from '../repositories/terminal.repository';
import {
  RollingService,
  type IRollingService,
} from '../services/rolling.service';
import {
  ReadySignal,
  encodeJson,
  headingPrefix,
  idleReserve,
  isWindowFailure,
  parseRollingLine,
  pauseReason,
  plannerBudget,
  renderPrompt,
  utf8Bytes,
} from '../utils/rolling';

const SESSION = 'a'.repeat(32);

function chat(overrides: Partial<Chat> = {}): Chat {
  return {
    host: 'codex',
    rolling: true,
    resume: false,
    windowBytes: 4096,
    dryRun: false,
    ...overrides,
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (predicate() === true) {
      return;
    }
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  throw new Error('condition not reached');
}

class LineQueue implements AsyncIterable<string> {
  private readonly _lines: string[] = [];
  private readonly _waiters: Array<(result: IteratorResult<string>) => void> =
    [];
  private _closed = false;

  push(line: string): void {
    const waiter = this._waiters.shift();
    if (waiter !== undefined) {
      waiter({ value: line, done: false });
      return;
    }
    this._lines.push(line);
  }

  close(): void {
    this._closed = true;
    const waiters = this._waiters.splice(0);
    for (const waiter of waiters) {
      waiter({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: async (): Promise<IteratorResult<string>> => {
        const queued = this._lines.shift();
        if (queued !== undefined) {
          return { value: queued, done: false };
        }
        if (this._closed === true) {
          return { value: undefined, done: true };
        }
        return await new Promise<IteratorResult<string>>((resolve) => {
          this._waiters.push(resolve);
        });
      },
      return: async (): Promise<IteratorResult<string>> => {
        this.close();
        return { value: undefined, done: true };
      },
    };
  }
}

class MemoryJournal implements IJournalRepository {
  readonly turns: Turn[] = [];
  opened:
    | {
        host: Host;
        model: string | undefined;
        session: string | undefined;
        seed: string;
      }
    | undefined;
  closed = 0;
  savedSeed = '';
  failSnapshot: unknown;

  open(
    host: Host,
    model: string | undefined,
    session: string | undefined,
    seed: string,
  ): Session {
    this.opened = { host, model, session, seed };
    if (session === undefined) {
      this.savedSeed = seed;
      return { id: SESSION, seed };
    }
    return { id: session, seed: this.savedSeed };
  }

  close(): void {
    this.closed += 1;
  }

  enqueue(user: string): number {
    const id = this.turns.length + 1;
    this.turns.push({
      id,
      user,
      assistant: null,
      pinned: false,
      skipped: false,
    });
    return id;
  }

  pending(): Turn | undefined {
    return this.turns.find(
      (turn) => turn.assistant === null && turn.skipped === false,
    );
  }

  complete(id: number, assistant: string): void {
    const turn = this.turns.find((item) => item.id === id);
    if (turn === undefined) {
      throw new Error('No such turn.');
    }
    turn.assistant = assistant;
  }

  skip(id: number): void {
    const turn = this.turns.find((item) => item.id === id);
    if (turn === undefined) {
      throw new Error('No such turn.');
    }
    turn.skipped = true;
  }

  pin(id: number, value: boolean): void {
    const turn = this.turns.find((item) => item.id === id);
    if (turn === undefined) {
      throw new Error('No such turn.');
    }
    turn.pinned = value;
  }

  get(id: number): Turn | undefined {
    return this.turns.find((item) => item.id === id);
  }

  snapshot(): Snapshot {
    if (this.failSnapshot !== undefined) {
      throw this.failSnapshot;
    }
    const completed = this.turns.filter((turn) => turn.assistant !== null);
    const history: Exchange[] = [];
    const seen = new Set<number>();
    const add = (turn: Turn): void => {
      if (turn.assistant === null || seen.has(turn.id) === true) {
        return;
      }
      seen.add(turn.id);
      history.push({
        id: turn.id,
        user: turn.user,
        assistant: turn.assistant,
      });
    };
    for (const turn of this.turns) {
      if (turn.pinned === true) {
        add(turn);
      }
    }
    if (completed.length > 0) {
      add(completed[0]);
    }
    for (const turn of completed.slice(-48)) {
      add(turn);
    }
    history.sort((left, right) => left.id - right.id);
    return {
      history,
      total: completed.length,
      pinned: this.turns
        .filter((turn) => turn.pinned === true)
        .map((turn) => turn.id),
    };
  }

  history(session: string, turn?: number): Iterable<Turn> {
    void session;
    if (turn === undefined) {
      return this.turns;
    }
    return this.turns.filter((item) => item.id === turn);
  }
}

describe('rolling helpers', () => {
  test('parses commands, escaped slashes, and ignored blanks', () => {
    expect(parseRollingLine('')).toEqual({ kind: 'empty' });
    expect(parseRollingLine('   ')).toEqual({ kind: 'empty' });
    expect(parseRollingLine('/quit\n')).toEqual({ kind: 'quit' });
    expect(parseRollingLine('/window')).toEqual({ kind: 'window' });
    expect(parseRollingLine('/retry')).toEqual({ kind: 'retry' });
    expect(parseRollingLine('/skip')).toEqual({ kind: 'skip' });
    expect(parseRollingLine('/show 12')).toEqual({
      kind: 'show',
      id: 12,
    });
    expect(parseRollingLine('/pin 1')).toEqual({ kind: 'pin', id: 1 });
    expect(parseRollingLine('/unpin 9')).toEqual({
      kind: 'unpin',
      id: 9,
    });
    expect(parseRollingLine('/pin 01')).toEqual({ kind: 'help' });
    expect(parseRollingLine('/unknown')).toEqual({ kind: 'help' });
    expect(parseRollingLine('//slash')).toEqual({
      kind: 'message',
      text: '/slash',
    });
    expect(parseRollingLine('hello')).toEqual({
      kind: 'message',
      text: 'hello',
    });
  });

  test('counts UTF-8 heading bytes and rejects an oversized bookmark', () => {
    expect(utf8Bytes('🪨')).toBe(4);
    expect(idleReserve(4096)).toBe(819);
    expect(idleReserve(20000)).toBe(2048);
    const prefix = headingPrefix('');
    expect(prefix.startsWith('You are Addi')).toBe(true);
    const seeded = headingPrefix('{"bookmark":"x"}');
    expect(seeded).toContain('Ready Room bookmark (historical):');
    expect(seeded).toContain(encodeJson('{"bookmark":"x"}'));
    expect(plannerBudget(4096, prefix)).toBeGreaterThan(1);
    expect(() => plannerBudget(10, prefix)).toThrow('Bookmark exceeds window.');
    const prompt = renderPrompt(
      prefix,
      {
        current: '',
        recent: [],
        pins: [],
        excerpts: [],
        omitted: 0,
      },
      'now',
    );
    expect(prompt).toContain('"current":"now"');
  });

  test('maps pause reasons without leaking a retry', () => {
    const abort = new Error('stopped');
    abort.name = 'AbortError';
    expect(pauseReason(abort)).toBe('Host timed out.');
    const timeout = new Error('stopped');
    timeout.name = 'TimeoutError';
    expect(pauseReason(timeout)).toBe('Host timed out.');
    expect(pauseReason(new Error('budget too small'))).toBe(
      'Window cannot fit the message and pins.',
    );
    expect(pauseReason(new Error('Bookmark exceeds window.'))).toBe(
      'Window cannot fit the message and pins.',
    );
    expect(pauseReason(new Error('missing pin: 3'))).toBe(
      'Window cannot fit the message and pins.',
    );
    expect(isWindowFailure(new Error('Request exceeds budget.'))).toBe(true);
    expect(isWindowFailure(new Error('Host exit 1'))).toBe(false);
    expect(isWindowFailure('nope')).toBe(false);
    expect(pauseReason(new Error('host timed out'))).toBe('Host timed out.');
    expect(pauseReason(new Error('Host exit 1'))).toBe('Host exit 1');
    expect(pauseReason(new Error(''))).toBe('Host failed.');
    expect(pauseReason('nope')).toBe('Host failed.');
  });

  test('ready signal consumes a wake that arrived first', async () => {
    const ready = new ReadySignal();
    ready.set();
    await ready.wait();
    const pending = ready.wait();
    ready.set();
    await pending;
  });
});

describe('RollingService', () => {
  let container: Container;
  let journal: MemoryJournal;
  let writes: string[];
  let lines: LineQueue;
  let interactive: boolean;
  let host: IHostRepository;
  let handoff: IHandoffRepository;
  let service: IRollingService;
  let answer: jest.MockedFunction<IHostRepository['answer']>;

  beforeEach(() => {
    container = new Container();
    journal = new MemoryJournal();
    writes = [];
    lines = new LineQueue();
    interactive = true;
    answer = jest.fn();
    host = {
      path: jest.fn(),
      preview: jest.fn(),
      launch: jest.fn(),
      answer,
    };
    handoff = {
      read: jest.fn(),
    };
    const terminal: ITerminalRepository = {
      interactive: () => interactive,
      input: () => lines,
      write: (text: string) => {
        writes.push(text);
      },
    };
    container
      .bind<IJournalRepository>(T.JournalRepository)
      .toConstantValue(journal);
    container
      .bind<ITerminalRepository>(T.TerminalRepository)
      .toConstantValue(terminal);
    container.bind<IHostRepository>(T.HostRepository).toConstantValue(host);
    container
      .bind<IHandoffRepository>(T.HandoffRepository)
      .toConstantValue(handoff);
    container.bind<IRollingService>(T.RollingService).to(RollingService);
    service = container.get<IRollingService>(T.RollingService);
  });

  afterEach(() => {
    lines.close();
    jest.restoreAllMocks();
  });

  test('refuses dry-run and non-interactive launches without a host call', async () => {
    await expect(service.run(chat({ dryRun: true }))).rejects.toThrow(
      'Rolling dry-run is handled before launch.',
    );
    interactive = false;
    await expect(service.run(chat())).rejects.toThrow(
      'Rolling chat requires an interactive terminal.',
    );
    expect(answer).not.toHaveBeenCalled();
    expect(journal.opened).toBeUndefined();
  });

  test('loads a resume seed only when asked and blocks evidence gaps', async () => {
    (handoff.read as jest.Mock).mockResolvedValue({
      bookmark: 'SYNTHETIC',
      gaps: ['missing'],
      sources: {},
    } satisfies Handoff);
    await expect(service.run(chat({ resume: true }))).rejects.toThrow(
      'Check evidence gaps with rosetta resume before starting.',
    );
    expect(journal.opened).toBeUndefined();

    (handoff.read as jest.Mock).mockResolvedValue({
      bookmark: 'SYNTHETIC',
      gaps: [],
      sources: { note: 'fixture' },
    } satisfies Handoff);
    answer.mockResolvedValue('seeded reply');
    const running = service.run(chat({ resume: true, model: 'test' }));
    await waitFor(() => writes.some((line) => line.includes('Private')));
    lines.push('hello');
    await waitFor(() => writes.some((line) => line.includes('seeded reply')));
    lines.push('/quit');
    await expect(running).resolves.toBe(0);
    expect(handoff.read).toHaveBeenCalled();
    expect(journal.opened?.seed).toBe(
      encodeJson({
        bookmark: 'SYNTHETIC',
        sources: { note: 'fixture' },
      }),
    );
    const prompt = answer.mock.calls[0][1];
    expect(prompt).toContain('Ready Room bookmark (historical):');
    expect(prompt).toContain('SYNTHETIC');
    expect(utf8Bytes(prompt)).toBeLessThanOrEqual(4096);
    expect(answer.mock.calls[0][0]).toEqual({
      host: 'codex',
      model: 'test',
      rolling: true,
      resume: true,
    } satisfies Launch);
    expect(journal.closed).toBe(1);
  });

  test('does not read a handoff or call a host until the operator speaks', async () => {
    const running = service.run(chat());
    await waitFor(() => writes.length >= 2);
    lines.push('/window');
    await waitFor(() =>
      writes.some((line) => line.includes('No request sent yet.')),
    );
    lines.push('/quit');
    await expect(running).resolves.toBe(0);
    expect(handoff.read).not.toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();
    expect(journal.opened?.seed).toBe('');
  });

  test('queues input while a deferred host is outstanding', async () => {
    let release: ((value: string) => void) | undefined;
    answer.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    answer.mockResolvedValueOnce('second reply');
    const running = service.run(chat());
    await waitFor(() => writes.some((line) => line.includes('/quit')));
    lines.push('message-A');
    await waitFor(() => answer.mock.calls.length === 1);
    lines.push('message-B');
    lines.push('/window');
    await waitFor(() => writes.some((line) => line.includes('Queued #2')));
    expect(writes.some((line) => line.includes('bytes'))).toBe(true);
    expect(writes.some((line) => line.includes('first reply'))).toBe(false);
    expect(release).toBeDefined();
    release?.('first reply\n');
    await waitFor(() => writes.some((line) => line.includes('second reply')));
    lines.push('/show 1');
    lines.push('/pin 1');
    lines.push('/unpin 1');
    await waitFor(() => writes.some((line) => line.includes('unpin #1')));
    lines.push('/quit');
    await expect(running).resolves.toBe(0);
    expect(journal.turns[0].assistant).toBe('first reply\n');
    expect(journal.turns[1].assistant).toBe('second reply');
    expect(writes.some((line) => line.includes('#1 You: message-A'))).toBe(
      true,
    );
    const firstPrompt = answer.mock.calls[0][1];
    expect(firstPrompt).toContain('"current":"message-A"');
  });

  test('pauses on host failure, retries only when asked, then skips', async () => {
    answer.mockRejectedValueOnce(new Error('failed'));
    answer.mockRejectedValueOnce(new Error('failed'));
    answer.mockResolvedValueOnce('after skip');
    const running = service.run(chat());
    await waitFor(() => writes.length >= 2);
    lines.push('first');
    lines.push('second');
    await waitFor(() => writes.some((line) => line.includes('#1 paused')));
    expect(answer).toHaveBeenCalledTimes(1);
    lines.push('queued-while-paused');
    await waitFor(() =>
      writes.some((line) => line.includes('Queued #3 (paused)')),
    );
    lines.push('/retry');
    await waitFor(() => answer.mock.calls.length === 2);
    await waitFor(
      () => writes.filter((line) => line.includes('#1 paused')).length === 2,
    );
    expect(answer.mock.calls[0][1]).toBe(answer.mock.calls[1][1]);
    lines.push('/skip');
    await waitFor(() => writes.some((line) => line.includes('after skip')));
    lines.push('/quit');
    await expect(running).resolves.toBe(0);
    expect(journal.turns[0].skipped).toBe(true);
    expect(journal.turns[1].assistant).toBe('after skip');
    expect(answer.mock.calls[2][1]).toContain('"current":"second"');
  });

  test('reopen stays paused until /retry and never auto-bills', async () => {
    journal.savedSeed = '';
    journal.enqueue('held');
    const running = service.run(chat({ session: SESSION }));
    await waitFor(() =>
      writes.some((line) => line.includes('Unanswered turns found')),
    );
    expect(answer).not.toHaveBeenCalled();
    lines.push('/retry');
    answer.mockResolvedValue('recovered');
    await waitFor(() => writes.some((line) => line.includes('recovered')));
    lines.push('/quit');
    await expect(running).resolves.toBe(0);
    expect(answer).toHaveBeenCalledTimes(1);
  });

  test('EOF stops cleanly and finishes an in-flight reply', async () => {
    let release: ((value: string) => void) | undefined;
    answer.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    const running = service.run(chat());
    await waitFor(() => writes.length >= 2);
    lines.push('stay');
    await waitFor(() => answer.mock.calls.length === 1);
    lines.close();
    await waitFor(() =>
      writes.some((line) => line.includes('Finishing current request')),
    );
    release?.('done');
    await expect(running).resolves.toBe(0);
    expect(journal.turns[0].assistant).toBe('done');
    expect(journal.closed).toBe(1);
  });

  test('inspects missing turns and unknown slash commands locally', async () => {
    answer.mockResolvedValue('ok');
    const running = service.run(chat());
    await waitFor(() => writes.length >= 2);
    lines.push('');
    lines.push('/show 9');
    lines.push('/pin 9');
    lines.push('/retry');
    lines.push('/skip');
    lines.push('/nope');
    lines.push('//literal');
    await waitFor(() => writes.some((line) => line.includes('Addi #1')));
    lines.push('/quit');
    await expect(running).resolves.toBe(0);
    expect(writes.some((line) => line.includes('No such turn.'))).toBe(true);
    expect(writes.some((line) => line.includes('No paused request.'))).toBe(
      true,
    );
    expect(writes.some((line) => line.includes('One line per message'))).toBe(
      true,
    );
    expect(journal.turns[0].user).toBe('/literal');
  });

  test('refuses to pin an unanswered turn and shows no reply yet', async () => {
    let release: ((value: string) => void) | undefined;
    answer.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    const running = service.run(chat());
    await waitFor(() => writes.length >= 2);
    lines.push('hold');
    await waitFor(() => answer.mock.calls.length === 1);
    lines.push('/show 1');
    lines.push('/pin 1');
    await waitFor(() =>
      writes.some((line) =>
        line.includes('Only completed turns can be pinned.'),
      ),
    );
    expect(writes.some((line) => line.includes('[no reply]'))).toBe(true);
    lines.push('/quit');
    await waitFor(() =>
      writes.some((line) => line.includes('Finishing current request')),
    );
    release?.('held reply');
    await expect(running).resolves.toBe(0);
  });

  test('pins survive into the next bounded request', async () => {
    answer.mockResolvedValueOnce('one');
    answer.mockResolvedValueOnce('two');
    const running = service.run(chat());
    await waitFor(() => writes.length >= 2);
    lines.push('first');
    await waitFor(() => writes.some((line) => line.includes('Addi #1')));
    lines.push('/pin 1');
    await waitFor(() => writes.some((line) => line.includes('pin #1')));
    lines.push('second');
    await waitFor(() => writes.some((line) => line.includes('Addi #2')));
    lines.push('/quit');
    await expect(running).resolves.toBe(0);
    const second = answer.mock.calls[1][1];
    expect(second).toContain('"current":"second"');
    expect(second).toContain('first');
    expect(utf8Bytes(second)).toBeLessThanOrEqual(4096);
  });

  test('pauses when the window cannot fit the message', async () => {
    const running = service.run(chat({ windowBytes: 256 }));
    await waitFor(() => writes.length >= 2);
    lines.push('x'.repeat(400));
    await waitFor(() => writes.some((line) => line.includes('paused')));
    expect(answer).not.toHaveBeenCalled();
    lines.push('/skip');
    lines.push('/quit');
    await expect(running).resolves.toBe(0);
  });

  test('closes the journal when snapshot throws a storage error', async () => {
    journal.failSnapshot = new Error('Journal storage failed.');
    const running = service.run(chat());
    await expect(running).rejects.toThrow('Journal storage failed.');
    expect(journal.closed).toBe(1);
    expect(answer).not.toHaveBeenCalled();
  });

  test('closes the journal when planning throws a non-error', async () => {
    journal.failSnapshot = 'boom';
    const running = service.run(chat());
    await expect(running).rejects.toBe('boom');
    expect(journal.closed).toBe(1);
    expect(answer).not.toHaveBeenCalled();
  });

  test('quit during planning skips the host call for that turn', async () => {
    answer.mockResolvedValue('late');
    const running = service.run(chat());
    await waitFor(() => writes.length >= 2);
    lines.push('soon');
    lines.push('/quit');
    await expect(running).resolves.toBe(0);
    expect(journal.closed).toBe(1);
  });

  test('cached idle plans that overflow rebuild against the live line', async () => {
    answer.mockResolvedValue('fit');
    const running = service.run(chat({ windowBytes: 900 }));
    await waitFor(() => writes.length >= 2);
    lines.push('short');
    await waitFor(() => writes.some((line) => line.includes('Addi #1')));
    lines.push('y'.repeat(200));
    await waitFor(() =>
      writes.some(
        (line) =>
          line.includes('Addi #2') === true || line.includes('paused') === true,
      ),
    );
    lines.push('/skip');
    lines.push('/quit');
    await expect(running).resolves.toBe(0);
  });
});
