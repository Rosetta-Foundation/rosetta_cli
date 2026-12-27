import 'reflect-metadata';
import { Container } from 'inversify';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { CLI_TOKENS } from '../tokens';
import type { Config, Host, Launch } from '../types';
import {
  HostRepository,
  type IHostRepository,
} from '../repositories/host.repository';
import { RESUME_COMMAND, RESUME_CUE } from '../utils/host';

interface Invocation {
  argv: string[];
  cwd: string;
  stdin: string;
}

interface Fixture {
  root: string;
  workspace: string;
  bindir: string;
  logPath: string;
  readyPath: string;
}

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body, 'utf8');
  chmodSync(path, 0o755);
}

function nativeFake(
  logPath: string,
  exitCode: number,
  signal?: string,
): string {
  const kill = signal
    ? `process.kill(process.pid, ${JSON.stringify(signal)});`
    : `process.exit(${exitCode});`;
  return `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  stdin: '',
}) + '\\n');
${kill}
`;
}

function answerFake(options: {
  logPath: string;
  readyPath: string;
  reply: string | null;
  exitCode: number;
  stderrText: string;
  hang: boolean;
}): string {
  return `#!/usr/bin/env node
const fs = require('fs');
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { stdin += chunk; });
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(options.logPath)}, JSON.stringify({
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    stdin,
  }) + '\\n');
  fs.writeFileSync(${JSON.stringify(options.readyPath)}, 'ready');
  if (${JSON.stringify(options.stderrText)} !== '') {
    process.stderr.write(${JSON.stringify(options.stderrText)});
  }
  if (${options.hang === true ? 'true' : 'false'}) {
    setInterval(() => {}, 1000);
    return;
  }
  if (${options.reply === null ? 'true' : 'false'} === false) {
    process.stdout.write(${JSON.stringify(options.reply ?? '')});
  }
  process.exit(${options.exitCode});
});
`;
}

function createRepo(config: Config): IHostRepository {
  const container = new Container();
  container.bind<Config>(CLI_TOKENS.Config).toConstantValue(config);
  container.bind<IHostRepository>(CLI_TOKENS.HostRepository).to(HostRepository);
  return container.get<IHostRepository>(CLI_TOKENS.HostRepository);
}

function readLog(logPath: string): Invocation[] {
  if (existsSync(logPath) === false) {
    return [];
  }
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Invocation);
}

async function waitForFile(path: string): Promise<void> {
  const start = Date.now();
  while (existsSync(path) === false) {
    if (Date.now() - start > 5000) {
      throw new Error('timed out waiting for fake host');
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
}

describe('HostRepository', () => {
  let fixture: Fixture;

  beforeEach(() => {
    const root = mkdtempSync(join(tmpdir(), 'rosetta-host-'));
    const workspace = join(root, 'workspace');
    const bindir = join(root, 'bin');
    mkdirSync(workspace);
    mkdirSync(bindir);
    fixture = {
      root,
      workspace,
      bindir,
      logPath: join(root, 'invocations.jsonl'),
      readyPath: join(root, 'ready'),
    };
  });

  afterEach(() => {
    rmSync(fixture.root, { recursive: true, force: true });
  });

  function installNative(names: string[], exitCode = 0, signal?: string): void {
    for (const name of names) {
      writeExecutable(
        join(fixture.bindir, name),
        nativeFake(fixture.logPath, exitCode, signal),
      );
    }
  }

  function installAnswer(
    names: string[],
    options?: Partial<{
      reply: string | null;
      exitCode: number;
      stderrText: string;
      hang: boolean;
    }>,
  ): void {
    for (const name of names) {
      writeExecutable(
        join(fixture.bindir, name),
        answerFake({
          logPath: fixture.logPath,
          readyPath: fixture.readyPath,
          reply:
            options?.reply === undefined ? 'hello from host' : options.reply,
          exitCode: options?.exitCode ?? 0,
          stderrText: options?.stderrText ?? '',
          hang: options?.hang ?? false,
        }),
      );
    }
  }

  function config(searchPath = fixture.bindir, hostTimeoutMs?: number): Config {
    return {
      workspace: fixture.workspace,
      storage: join(fixture.root, 'storage'),
      searchPath,
      hostTimeoutMs,
    };
  }

  function nativeLaunch(host: Host, extra?: Partial<Launch>): Launch {
    return {
      host,
      rolling: false,
      resume: false,
      ...extra,
    };
  }

  test('Windows resolves the native exe only and skips shell shims', () => {
    const repo = createRepo({ ...config(), executableSuffix: '.exe' });
    installNative(['claude']);
    writeExecutable(join(fixture.bindir, 'claude.cmd'), 'exit 1');
    expect(repo.path('claude')).toBeUndefined();
    const exe = join(fixture.bindir, 'claude.exe');
    writeExecutable(exe, 'native placeholder');
    expect(repo.path('claude')).toBe(exe);
    expect(repo.preview(nativeLaunch('claude')).argv).toEqual([exe]);
  });

  test('resolves mapped binaries from absolute PATH entries only', () => {
    installNative(['agent', 'codex', 'claude']);
    const repo = createRepo(
      config(['relative-bin', fixture.bindir].join(delimiter)),
    );
    expect(repo.path('cursor')).toBe(join(fixture.bindir, 'agent'));
    expect(repo.path('codex')).toBe(join(fixture.bindir, 'codex'));
    expect(repo.path('claude')).toBe(join(fixture.bindir, 'claude'));
    expect(readLog(fixture.logPath)).toEqual([]);
  });

  test('ignores relative PATH entries and missing or non-executable files', () => {
    writeFileSync(join(fixture.bindir, 'agent'), 'not executable', 'utf8');
    mkdirSync(join(fixture.bindir, 'codex'));
    const relativeDir = join(fixture.root, 'rel');
    mkdirSync(relativeDir);
    writeExecutable(
      join(relativeDir, 'claude'),
      nativeFake(fixture.logPath, 0),
    );
    const repo = createRepo(config(['rel', fixture.bindir].join(delimiter)));
    expect(repo.path('cursor')).toBeUndefined();
    expect(repo.path('codex')).toBeUndefined();
    expect(repo.path('claude')).toBeUndefined();
    expect(createRepo(config('')).path('cursor')).toBeUndefined();
  });

  test('does not fall back to another host binary', () => {
    installNative(['claude']);
    const repo = createRepo(config());
    expect(repo.path('cursor')).toBeUndefined();
    expect(repo.path('claude')).toBe(join(fixture.bindir, 'claude'));
  });

  test('previews native and rolling argv without starting a host', () => {
    installNative(['agent', 'codex', 'claude']);
    const repo = createRepo(config());
    expect(repo.preview(nativeLaunch('cursor'))).toEqual({
      host: 'cursor',
      argv: [join(fixture.bindir, 'agent')],
      cwd: fixture.workspace,
    });
    expect(
      repo.preview(nativeLaunch('claude', { model: 'sonnet', resume: true })),
    ).toEqual({
      host: 'claude',
      argv: [join(fixture.bindir, 'claude'), '--model', 'sonnet', RESUME_CUE],
      cwd: fixture.workspace,
    });
    expect(
      repo.preview({
        host: 'codex',
        model: 'o3',
        rolling: true,
        resume: true,
      }),
    ).toEqual({
      host: 'codex',
      argv: [
        join(fixture.bindir, 'codex'),
        'exec',
        '--ephemeral',
        '--skip-git-repo-check',
        '--sandbox',
        'read-only',
        '--no-subagents',
        '--color',
        'never',
        '--model',
        'o3',
        '-',
      ],
      cwd: fixture.workspace,
    });
    expect(readLog(fixture.logPath)).toEqual([]);
  });

  test('preview and launch reject unsafe models and missing hosts', async () => {
    installNative(['agent']);
    const repo = createRepo(config());
    expect(() =>
      repo.preview(nativeLaunch('cursor', { model: '--force' })),
    ).toThrow('Invalid model name');
    await expect(
      repo.launch(nativeLaunch('cursor', { model: '--force' })),
    ).rejects.toThrow('Invalid model name');
    expect(() => repo.preview(nativeLaunch('codex'))).toThrow(
      'Host executable not found',
    );
    expect(readLog(fixture.logPath)).toEqual([]);
  });

  test('launches the mapped native host from the workspace', async () => {
    installNative(['agent', 'codex', 'claude']);
    const repo = createRepo(config());
    await expect(repo.launch(nativeLaunch('cursor'))).resolves.toBe(0);
    await expect(
      repo.launch(nativeLaunch('codex', { model: 'o3' })),
    ).resolves.toBe(0);
    await expect(
      repo.launch(nativeLaunch('claude', { resume: true })),
    ).resolves.toBe(0);
    const rows = readLog(fixture.logPath);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual({
      argv: [],
      cwd: realpathSync(fixture.workspace),
      stdin: '',
    });
    expect(rows[1]?.argv).toEqual(['--model', 'o3']);
    expect(rows[2]?.argv).toEqual([RESUME_CUE]);
    expect(rows[2]?.argv.join(' ')).toContain(RESUME_COMMAND);
    expect(rows[2]?.argv.join(' ')).not.toContain('./rosetta');
  });

  test('propagates native exit status and missing-host 127', async () => {
    installNative(['codex'], 42);
    const repo = createRepo(config());
    await expect(repo.launch(nativeLaunch('codex'))).resolves.toBe(42);
    await expect(repo.launch(nativeLaunch('cursor'))).resolves.toBe(127);
  });

  test('maps spawn failure to 126 and signal death to 128+signal', async () => {
    installNative(['agent', 'claude'], 0);
    writeExecutable(
      join(fixture.bindir, 'claude'),
      nativeFake(fixture.logPath, 0, 'SIGTERM'),
    );
    const missingWorkspace = createRepo({
      ...config(),
      workspace: join(fixture.root, 'missing-workspace'),
    });
    await expect(missingWorkspace.launch(nativeLaunch('cursor'))).resolves.toBe(
      126,
    );
    const repo = createRepo(config());
    await expect(repo.launch(nativeLaunch('claude'))).resolves.toBe(143);
  });

  test('unknown host names resolve to no executable', () => {
    installNative(['agent']);
    const repo = createRepo(config());
    expect(repo.path('not-a-host' as Host)).toBeUndefined();
  });

  test('answers with rolling flags and private prompt on stdin only', async () => {
    installAnswer(['agent', 'codex', 'claude']);
    const repo = createRepo(config());
    const prompt = 'PRIVATE_ROLLING_PROMPT';
    await expect(
      repo.answer(
        { host: 'cursor', rolling: true, resume: false },
        prompt,
        new AbortController().signal,
      ),
    ).resolves.toBe('hello from host');
    await expect(
      repo.answer(
        { host: 'claude', model: 'sonnet', rolling: true, resume: true },
        prompt,
        new AbortController().signal,
      ),
    ).resolves.toBe('hello from host');
    await expect(
      repo.answer(
        { host: 'codex', rolling: true, resume: false },
        prompt,
        new AbortController().signal,
      ),
    ).resolves.toBe('hello from host');
    const rows = readLog(fixture.logPath);
    expect(rows).toHaveLength(3);
    expect(rows[0]?.argv).toEqual([
      '--print',
      '--mode',
      'ask',
      '--output-format',
      'text',
    ]);
    expect(rows[0]?.stdin).toBe(prompt);
    expect(rows[0]?.argv.join(' ')).not.toContain(prompt);
    expect(rows[1]?.argv).toEqual([
      '--print',
      '--tools',
      '',
      '--no-session-persistence',
      '--model',
      'sonnet',
    ]);
    expect(rows[2]?.argv[rows[2]!.argv.length - 1]).toBe('-');
    expect(rows[2]?.stdin).toBe(prompt);
  });

  test('failed or empty rolling replies throw without stderr or retry', async () => {
    installAnswer(['agent'], {
      reply: 'ignored',
      exitCode: 7,
      stderrText: 'SECRET_STDERR_TOKEN',
    });
    const repo = createRepo(config());
    await expect(
      repo.answer(
        { host: 'cursor', rolling: true, resume: false },
        'hello',
        new AbortController().signal,
      ),
    ).rejects.toThrow('Host reply failed');
    try {
      await repo.answer(
        { host: 'cursor', rolling: true, resume: false },
        'hello',
        new AbortController().signal,
      );
    } catch (error) {
      expect(String(error)).not.toContain('SECRET_STDERR_TOKEN');
    }
    expect(readLog(fixture.logPath)).toHaveLength(2);

    rmSync(fixture.logPath, { force: true });
    installAnswer(['agent'], { reply: '   ', exitCode: 0 });
    await expect(
      repo.answer(
        { host: 'cursor', rolling: true, resume: false },
        'hello',
        new AbortController().signal,
      ),
    ).rejects.toThrow('Host reply failed');
  });

  test('answer rejects missing hosts, bad models, timeout, and abort', async () => {
    const repoMissing = createRepo(config());
    await expect(
      repoMissing.answer(
        { host: 'cursor', rolling: true, resume: false },
        'hello',
        new AbortController().signal,
      ),
    ).rejects.toThrow('Host executable not found');

    installAnswer(['agent'], { hang: true });
    const repo = createRepo(config());
    await expect(
      repo.answer(
        { host: 'cursor', model: '--force', rolling: true, resume: false },
        'hello',
        new AbortController().signal,
      ),
    ).rejects.toThrow('Invalid model name');

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      repo.answer(
        { host: 'cursor', rolling: true, resume: false },
        'hello',
        aborted.signal,
      ),
    ).rejects.toThrow('Host cancelled');

    const timed = createRepo(config(fixture.bindir, 150));
    await expect(
      timed.answer(
        { host: 'cursor', rolling: true, resume: false },
        'hello',
        new AbortController().signal,
      ),
    ).rejects.toThrow('Host timed out');

    const controller = new AbortController();
    const pending = repo.answer(
      { host: 'cursor', rolling: true, resume: false },
      'hello',
      controller.signal,
    );
    await waitForFile(fixture.readyPath);
    controller.abort();
    await expect(pending).rejects.toThrow('Host cancelled');
  });

  test('answer ignores a closed stdin and still reports the host reply', async () => {
    writeExecutable(
      join(fixture.bindir, 'agent'),
      `#!/usr/bin/env node
process.stdin.destroy();
process.stdout.write('closed-stdin-ok');
setTimeout(() => process.exit(0), 50);
`,
    );
    const repo = createRepo(config());
    await expect(
      repo.answer(
        { host: 'cursor', rolling: true, resume: false },
        'x'.repeat(1024 * 64),
        new AbortController().signal,
      ),
    ).resolves.toBe('closed-stdin-ok');
  });

  test('answer maps spawn failure without leaking the prompt', async () => {
    installAnswer(['agent']);
    const repo = createRepo({
      ...config(),
      workspace: join(fixture.root, 'missing-workspace'),
    });
    await expect(
      repo.answer(
        { host: 'cursor', rolling: true, resume: false },
        'PRIVATE_PROMPT',
        new AbortController().signal,
      ),
    ).rejects.toThrow('Host could not be started');
  });
});
