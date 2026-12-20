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
import { join } from 'node:path';
import { CLI_TOKENS } from '../tokens';
import type { Config } from '../types';
import {
  HandoffRepository,
  type IHandoffRepository,
} from '../repositories/handoff.repository';
import { assertHandoffToken, parseHandoff } from '../utils/handoff';

interface Invocation {
  argv: string[];
  cwd: string;
}

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body, 'utf8');
  chmodSync(path, 0o755);
}

function readerFake(options: {
  logPath: string;
  stdout: string;
  exitCode: number;
  stderrText: string;
}): string {
  return `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(options.logPath)}, JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
}) + '\\n');
if (${JSON.stringify(options.stderrText)} !== '') {
  process.stderr.write(${JSON.stringify(options.stderrText)});
}
process.stdout.write(${JSON.stringify(options.stdout)});
process.exit(${options.exitCode});
`;
}

function createRepo(config: Config): IHandoffRepository {
  const container = new Container();
  container.bind<Config>(CLI_TOKENS.Config).toConstantValue(config);
  container
    .bind<IHandoffRepository>(CLI_TOKENS.HandoffRepository)
    .to(HandoffRepository);
  return container.get<IHandoffRepository>(CLI_TOKENS.HandoffRepository);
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

describe('HandoffRepository', () => {
  let root: string;
  let workspace: string;
  let reader: string;
  let logPath: string;
  let decoy: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'rosetta-handoff-'));
    workspace = join(root, 'workspace');
    mkdirSync(workspace);
    reader = join(root, 'reader');
    logPath = join(root, 'invocations.jsonl');
    decoy = join(root, 'private-decoy.json');
    writeFileSync(
      decoy,
      JSON.stringify({ bookmark: 'DECOY_PRIVATE', gaps: [], sources: {} }),
      'utf8',
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function config(readerPath?: string): Config {
    return {
      workspace,
      storage: join(root, 'storage'),
      searchPath: join(root, 'bin'),
      reader: readerPath,
    };
  }

  function installReader(stdout: string, exitCode = 0, stderrText = ''): void {
    writeExecutable(
      reader,
      readerFake({ logPath, stdout, exitCode, stderrText }),
    );
  }

  test('reads a validated handoff with --json from the absolute reader', async () => {
    installReader(
      JSON.stringify({
        bookmark: 'Ready Room bookmark',
        gaps: ['missing shard'],
        sources: { cursor: { laterUserTurns: [] } },
        nextBefore: 'abc123',
      }),
    );
    const repo = createRepo(config(reader));
    await expect(repo.read()).resolves.toEqual({
      bookmark: 'Ready Room bookmark',
      gaps: ['missing shard'],
      sources: { cursor: { laterUserTurns: [] } },
    });
    expect(readLog(logPath)).toEqual([
      { argv: ['--json'], cwd: realpathSync(workspace) },
    ]);
    expect(readFileSync(decoy, 'utf8')).toContain('DECOY_PRIVATE');
  });

  test('passes a validated --before token and rejects unsafe tokens', async () => {
    installReader(JSON.stringify({ bookmark: 'page', gaps: [], sources: {} }));
    const repo = createRepo(config(reader));
    await expect(repo.read('pageToken_1')).resolves.toEqual({
      bookmark: 'page',
      gaps: [],
      sources: {},
    });
    expect(readLog(logPath)[0]?.argv).toEqual([
      '--json',
      '--before',
      'pageToken_1',
    ]);
    await expect(repo.read('--json')).rejects.toThrow('Invalid handoff token');
    await expect(repo.read('bad token')).rejects.toThrow(
      'Invalid handoff token',
    );
    expect(() => assertHandoffToken('ok-token')).not.toThrow();
    expect(readLog(logPath)).toHaveLength(1);
  });

  test('fails closed without a reader and never opens the decoy file', async () => {
    const repo = createRepo(config(undefined));
    await expect(repo.read()).rejects.toThrow(
      'Handoff reader is not configured',
    );
    await expect(createRepo(config('')).read()).rejects.toThrow(
      'Handoff reader is not configured',
    );
    await expect(createRepo(config('relative-reader')).read()).rejects.toThrow(
      'Handoff reader must be an absolute executable',
    );
    await expect(
      createRepo(config(join(root, 'missing-reader'))).read(),
    ).rejects.toThrow('Handoff reader is not an executable file');
    writeFileSync(reader, 'not executable', 'utf8');
    await expect(createRepo(config(reader)).read()).rejects.toThrow(
      'Handoff reader is not an executable file',
    );
    mkdirSync(join(root, 'reader-dir'));
    const dirReader = join(root, 'reader-dir');
    chmodSync(dirReader, 0o755);
    await expect(createRepo(config(dirReader)).read()).rejects.toThrow(
      'Handoff reader is not an executable file',
    );
    expect(readLog(logPath)).toEqual([]);
    expect(readFileSync(decoy, 'utf8')).toContain('DECOY_PRIVATE');
  });

  test('rejects invalid reader output and hides stderr', async () => {
    const repoFor = (
      stdout: string,
      exitCode = 0,
      stderrText = '',
    ): IHandoffRepository => {
      installReader(stdout, exitCode, stderrText);
      return createRepo(config(reader));
    };
    await expect(repoFor('not-json').read()).rejects.toThrow(
      'Invalid handoff output',
    );
    await expect(repoFor('[]').read()).rejects.toThrow(
      'Invalid handoff output',
    );
    await expect(
      repoFor(JSON.stringify({ gaps: [], sources: {} })).read(),
    ).rejects.toThrow('Invalid handoff output');
    await expect(
      repoFor(JSON.stringify({ bookmark: 'x', gaps: [1], sources: {} })).read(),
    ).rejects.toThrow('Invalid handoff output');
    await expect(
      repoFor(JSON.stringify({ bookmark: 'x', gaps: [], sources: [] })).read(),
    ).rejects.toThrow('Invalid handoff output');
    await expect(
      repoFor('{"bookmark":"x"}', 9, 'SECRET_READER_STDERR').read(),
    ).rejects.toThrow('Handoff unavailable');
    try {
      await repoFor('nope', 3, 'SECRET_READER_STDERR').read();
    } catch (error) {
      expect(String(error)).not.toContain('SECRET_READER_STDERR');
    }
  });

  test('maps a missing workspace spawn failure to unavailable', async () => {
    installReader(JSON.stringify({ bookmark: 'x', gaps: [], sources: {} }));
    const repo = createRepo({
      ...config(reader),
      workspace: join(root, 'missing-workspace'),
    });
    await expect(repo.read()).rejects.toThrow('Handoff unavailable');
  });

  test('parseHandoff accepts a minimal valid packet', () => {
    expect(
      parseHandoff(JSON.stringify({ bookmark: '', gaps: [], sources: {} })),
    ).toEqual({ bookmark: '', gaps: [], sources: {} });
    expect(() => parseHandoff('null')).toThrow('Invalid handoff output');
  });
});
