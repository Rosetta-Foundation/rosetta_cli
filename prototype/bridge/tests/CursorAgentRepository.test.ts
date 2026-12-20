import { chmod, copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Container } from 'inversify';
import { CursorAgentRepository } from '../src/CursorAgentRepository';
import type { IModelRepository } from '../src/GrokRepository';
import {
  BRIDGE_TOKENS,
  type BridgeConfig,
  type CursorConfig,
} from '../src/types';
import { checkTeam, cursorReply } from '../src/utils/cursor';

describe('signed-in Cursor CLI', () => {
  let dir: string;
  let config: CursorConfig;
  let repo: IModelRepository;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'bridge-fake-'));
    const executable = join(dir, 'agent stub');
    await copyFile(join(__dirname, 'offline-agent.cjs'), executable);
    await chmod(executable, 0o700);
    config = {
      executable,
      teamId: 123,
      environment: { PATH: process.env.PATH ?? '' },
    };
    const container = new Container();
    container.bind<CursorConfig>(BRIDGE_TOKENS.Cursor).toConstantValue(config);
    container.bind<BridgeConfig>(BRIDGE_TOKENS.Config).toConstantValue({
      apiKey: '',
      model: 'grok-4.7-xhigh-fast',
      effort: 'xhigh',
      parallelism: 3,
      timeoutMs: 5000,
      maxCalls: 12,
      maxOutputTokens: 8192,
    });
    container
      .bind<IModelRepository>(BRIDGE_TOKENS.Model)
      .to(CursorAgentRepository);
    repo = container.get<IModelRepository>(BRIDGE_TOKENS.Model);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function run(text: string, signal = new AbortController().signal) {
    return repo.complete([{ role: 'user', text }], signal);
  }

  it('passes virtual files via stdin and supports follow-ups over real MCP stdio', async () => {
    const client = new Client({ name: 'cursor-smoke', version: '1' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        join(__dirname, '../dist/index.js'),
        '--workers',
        'cursor',
        '--agent',
        config.executable,
        '--team-id',
        '123',
      ],
      env: {
        XAI_API_KEY: 'not-for-cli',
        CURSOR_API_KEY: 'not-for-cli',
        GROK_BUILD_API_KEY: 'not-for-cli',
        CURSOR_API_ENDPOINT: 'not-for-cli',
      },
    });
    const invoke = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).not.toBe(true);
      return JSON.parse((result.content as { text: string }[])[0].text);
    };
    try {
      await client.connect(transport);
      const { id } = await invoke('spawn_agent', {
        task: 'edit',
        files: [{ path: 'demo.ts', content: '1\n' }],
      });
      const result = await invoke('wait_for_agent', { id });
      expect(result).toMatchObject({
        phase: 'completed',
        answer: 'edit done',
        usage: {
          model: 'grok-4.7-xhigh-fast',
          requests: 1,
          meteredResponses: 1,
          pricedResponses: 0,
          sessionIds: ['c143b6f8-2902-40b1-aa71-caae15acd73d'],
        },
      });
      expect(result.patch).toContain('-1\n+2');
      await invoke('send_message', { id, message: 'review' });
      expect(await invoke('wait_for_agent', { id })).toMatchObject({
        answer: 'review done',
        patch: result.patch,
        usage: { requests: 2, inputTokens: 24 },
      });
    } finally {
      await client.close();
    }
  }, 15000);

  it('checks team before each prompt, rejects ambiguous results and never switches accounts', async () => {
    expect((await run('hello')).text).toBe('hello done');
    config.teamId = 234;
    await expect(run('hello')).rejects.toThrow(/team changed/);
    for (const result of [
      'bad',
      '{"teams":[]}',
      '{"teams":[{"id":123,"isActive":true},{"id":234,"isActive":true}]}',
    ]) {
      expect(() => checkTeam(result, 123)).toThrow(/team changed/);
    }
  });
  it('fails on executable errors, too much output or nonzero exit without echoing diagnostics', async () => {
    await expect(run('fail')).rejects.toThrow(
      /^Cursor CLI failed\. Check agent login, team and model access\.$/,
    );
    await expect(run('oversize')).rejects.toThrow(/CLI failed/);
    config.executable = join(dir, 'missing');
    await expect(run('hello')).rejects.toThrow(/team lookup failed/);
  });
  it('aborts before launch or during an in-flight process', async () => {
    await expect(run('hello', AbortSignal.abort())).rejects.toThrow();
    await expect(run('hang', AbortSignal.timeout(300))).rejects.toThrow();
  });
});

describe('Cursor response contract', () => {
  const envelope = { type: 'result', subtype: 'success', is_error: false };
  it('accepts fenced JSON and preserves unknown metering', () => {
    const result =
      '```json\n{"text":"ok","edits":[{"name":"create_file","path":"a","content":"1"}]}\n```';
    const parsed = cursorReply(JSON.stringify({ ...envelope, result }));
    expect(parsed.usage).toBeUndefined();
    expect(parsed.edits?.[0].name).toBe('create_file');
  });
  it('never interprets native operations, tool output or error envelopes as edits', () => {
    for (const output of [
      'error',
      JSON.stringify({ ...envelope, is_error: true, result: '{}' }),
      JSON.stringify({
        ...envelope,
        result: '{"text":"ok","edits":[{"name":"shell"}]}',
      }),
    ]) {
      expect(() => cursorReply(output)).toThrow(/invalid/);
    }
  });
});
