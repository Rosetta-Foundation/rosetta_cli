import 'reflect-metadata';
import { Container } from 'inversify';
import { CLI_TOKENS } from '../tokens';
import { CliService, type ICliService } from '../services/cli.service';
import type { IHandoffRepository } from '../repositories/handoff.repository';
import type { IHostRepository } from '../repositories/host.repository';
import type { IJournalRepository } from '../repositories/journal.repository';
import type { ITerminalRepository } from '../repositories/terminal.repository';
import { laterTurnCount, toLaunch } from '../utils/cli';
import type {
  ChatRequest,
  Handoff,
  Host,
  Launch,
  Preview,
  Turn,
} from '../types';

const SESSION = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const PRIVATE = 'PRIVATE_CONVERSATION_TOKEN_DO_NOT_LEAK';

function nativeRequest(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    rolling: false,
    resume: false,
    dryRun: false,
    windowBytes: 32768,
    ...overrides,
  };
}

describe('CliService', () => {
  let container: Container;
  let hosts: jest.Mocked<IHostRepository>;
  let journal: jest.Mocked<IJournalRepository>;
  let handoff: jest.Mocked<IHandoffRepository>;
  let lines: string[];
  let writes: string[];
  let interactive: boolean;
  let service: ICliService;

  beforeEach(() => {
    container = new Container();
    lines = [];
    writes = [];
    interactive = true;
    hosts = {
      path: jest.fn((host: Host) =>
        host === 'codex' ? undefined : `/fake/${host}`,
      ),
      preview: jest.fn((launch: Launch): Preview => ({
        host: launch.host,
        argv: [`/fake/${launch.host}`],
        cwd: '/workspace',
      })),
      launch: jest.fn(async (_launch: Launch) => 0),
      answer: jest.fn(
        async (_launch: Launch, _prompt: string, _signal: AbortSignal) =>
          'unused',
      ),
    };
    journal = {
      open: jest.fn(),
      close: jest.fn(),
      enqueue: jest.fn(),
      pending: jest.fn(),
      complete: jest.fn(),
      skip: jest.fn(),
      pin: jest.fn(),
      get: jest.fn(),
      snapshot: jest.fn(),
      history: jest.fn((): Iterable<Turn> => []),
    } as unknown as jest.Mocked<IJournalRepository>;
    handoff = {
      read: jest.fn(async (): Promise<Handoff> => ({
        bookmark: 'SYNTHETIC_BOOKMARK',
        gaps: [],
        sources: {},
      })),
    };
    const terminal: ITerminalRepository = {
      interactive: () => interactive,
      write: (text: string) => {
        writes.push(text);
      },
      input: async function* input() {
        while (lines.length > 0) {
          const next = lines.shift();
          if (next !== undefined) {
            yield next;
          }
        }
      },
    };
    container
      .bind<IHostRepository>(CLI_TOKENS.HostRepository)
      .toConstantValue(hosts);
    container
      .bind<IJournalRepository>(CLI_TOKENS.JournalRepository)
      .toConstantValue(journal);
    container
      .bind<IHandoffRepository>(CLI_TOKENS.HandoffRepository)
      .toConstantValue(handoff);
    container
      .bind<ITerminalRepository>(CLI_TOKENS.TerminalRepository)
      .toConstantValue(terminal);
    container.bind<ICliService>(CLI_TOKENS.CliService).to(CliService);
    service = container.get<ICliService>(CLI_TOKENS.CliService);
  });

  test('help writes usage and does not touch hosts', () => {
    expect(service.help()).toBe(0);
    expect(writes.join('\n')).toContain('rosetta chat');
    expect(hosts.launch).not.toHaveBeenCalled();
  });

  test('hosts lists availability without launching', () => {
    expect(service.hosts()).toBe(0);
    const output = writes.join('\n');
    expect(output).toContain('cursor');
    expect(output).toContain('/fake/cursor');
    expect(output).toContain('codex');
    expect(output).toContain('not installed');
    expect(output).toContain('claude');
    expect(hosts.launch).not.toHaveBeenCalled();
    expect(hosts.preview).not.toHaveBeenCalled();
  });

  test('history prints JSONL and errors on a missing turn', () => {
    const rows: Turn[] = [
      {
        id: 1,
        user: 'hello',
        assistant: 'hi',
        pinned: false,
        skipped: false,
      },
    ];
    journal.history.mockReturnValueOnce(rows);
    expect(service.history(SESSION)).toBe(0);
    expect(writes[0]).toBe(JSON.stringify(rows[0]));
    expect(writes.join('\n')).not.toContain(PRIVATE);

    journal.history.mockReturnValueOnce([]);
    expect(() => service.history(SESSION, 9)).toThrow('No such turn');
    journal.history.mockReturnValueOnce([]);
    expect(service.history(SESSION)).toBe(0);
  });

  test('resume json writes the packet; text mode shows bookmark and gaps', async () => {
    await expect(service.resume(true)).resolves.toBe(0);
    expect(JSON.parse(writes[0] ?? '{}').bookmark).toBe('SYNTHETIC_BOOKMARK');
    expect(handoff.read).toHaveBeenCalledWith(undefined);

    writes.length = 0;
    await expect(service.resume(false)).resolves.toBe(0);
    expect(writes.join('\n')).toContain('SYNTHETIC_BOOKMARK');
    expect(writes.join('\n')).not.toContain('later turns available');

    writes.length = 0;
    handoff.read.mockResolvedValueOnce({
      bookmark: 'SYNTHETIC_BOOKMARK',
      gaps: ['missing source'],
      sources: {
        room: { laterUserTurns: ['a', 'b'], olderTurnsOmitted: 3 },
        skip: 'nope',
        empty: null,
      },
    });
    await expect(service.resume(false, 'page')).resolves.toBe(0);
    expect(handoff.read).toHaveBeenLastCalledWith('page');
    const text = writes.join('\n');
    expect(text).toContain('Evidence gap: missing source');
    expect(text).toContain('SYNTHETIC_BOOKMARK');
    expect(text).toContain('5 later turns available');
    expect(text).not.toContain('"laterUserTurns"');
  });

  test('native dry-run previews without launching or reading history', async () => {
    await expect(
      service.chat(nativeRequest({ host: 'codex', dryRun: true })),
    ).resolves.toBe(0);
    expect(hosts.preview).toHaveBeenCalledWith({
      host: 'codex',
      rolling: false,
      resume: false,
    });
    expect(hosts.launch).not.toHaveBeenCalled();
    expect(journal.history).not.toHaveBeenCalled();
    expect(writes.join('\n')).toContain('codex');
  });

  test('rolling dry-run preview omits bookmark text', async () => {
    await service.chat(
      nativeRequest({
        host: 'claude',
        rolling: true,
        resume: true,
        dryRun: true,
        model: 'test-model',
      }),
    );
    const preview = JSON.parse(writes[0] ?? '{}') as {
      privateBookmark: boolean;
      input: string;
      windowBytes: number;
    };
    expect(preview.privateBookmark).toBe(true);
    expect(preview.input).toBe('stdin');
    expect(preview.windowBytes).toBe(32768);
    expect(writes.join('\n')).not.toContain('SYNTHETIC_BOOKMARK');
    expect(hosts.launch).not.toHaveBeenCalled();
    expect(handoff.read).not.toHaveBeenCalled();
  });

  test('direct native launch returns the host status', async () => {
    hosts.launch.mockResolvedValueOnce(31);
    await expect(service.chat(nativeRequest({ host: 'codex' }))).resolves.toBe(
      31,
    );
    expect(hosts.launch).toHaveBeenCalledWith({
      host: 'codex',
      rolling: false,
      resume: false,
    });
  });

  test('menu selects by number or name, retries, and quits', async () => {
    lines.push('nope', '2');
    await expect(service.selectHost(false)).resolves.toBe('codex');
    expect(writes.join('\n')).toContain('Host number or name');

    lines.push('Claude');
    await expect(service.selectHost(true)).resolves.toBe('claude');
    expect(writes.join('\n')).toContain('private context');

    lines.push('q');
    await expect(service.selectHost(false)).resolves.toBeUndefined();
    lines.push('quit');
    await expect(service.selectHost(false)).resolves.toBeUndefined();
    await expect(service.selectHost(false)).resolves.toBeUndefined();
  });

  test('menu chat loops after success and stops on resume, dry-run, or failure', async () => {
    lines.push('1');
    hosts.launch.mockResolvedValueOnce(0);
    lines.push('q');
    await expect(service.chat(nativeRequest())).resolves.toBe(0);
    expect(hosts.launch).toHaveBeenCalledTimes(1);

    hosts.launch.mockClear();
    lines.push('cursor');
    await expect(service.chat(nativeRequest({ resume: true }))).resolves.toBe(
      0,
    );
    expect(hosts.launch).toHaveBeenCalledTimes(1);

    hosts.launch.mockClear();
    lines.push('3');
    await expect(service.chat(nativeRequest({ dryRun: true }))).resolves.toBe(
      0,
    );
    expect(hosts.preview).toHaveBeenCalled();
    expect(hosts.launch).not.toHaveBeenCalled();

    lines.push('2');
    hosts.launch.mockResolvedValueOnce(9);
    await expect(service.chat(nativeRequest())).resolves.toBe(9);
  });

  test('noninteractive selection throws and live rolling is refused', async () => {
    interactive = false;
    await expect(service.selectHost(false)).rejects.toThrow(
      'Interactive selection needs a terminal',
    );
    await expect(
      service.chat(nativeRequest({ rolling: true, host: 'codex' })),
    ).rejects.toThrow('Rolling chat is dispatched');
  });
});

describe('cli helpers', () => {
  test('toLaunch copies host flags and optional model', () => {
    expect(toLaunch('codex', nativeRequest({ host: 'codex' }))).toEqual({
      host: 'codex',
      rolling: false,
      resume: false,
    });
    expect(
      toLaunch(
        'claude',
        nativeRequest({ host: 'claude', model: 'test-model', resume: true }),
      ),
    ).toEqual({
      host: 'claude',
      model: 'test-model',
      rolling: false,
      resume: true,
    });
  });

  test('laterTurnCount ignores unknown source shapes', () => {
    expect(laterTurnCount({})).toBe(0);
    expect(laterTurnCount({ a: 1, b: null })).toBe(0);
    expect(
      laterTurnCount({
        room: { laterUserTurns: ['x'], olderTurnsOmitted: 2 },
      }),
    ).toBe(3);
  });
});
