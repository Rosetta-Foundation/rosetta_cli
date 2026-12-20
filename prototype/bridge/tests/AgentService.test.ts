import { Container } from 'inversify';
import { AgentService, type IAgentService } from '../src/AgentService';
import type { IModelRepository } from '../src/GrokRepository';
import { BRIDGE_TOKENS } from '../src/types';
import type { BridgeConfig, ModelReply, Turn } from '../src/types';

const task = { task: 'Fix this.', files: [{ path: 'a.ts', content: 'one\n' }] };
const reply = {
  text: 'Ready for review.',
  calls: [],
  usage: { inputTokens: 11, cachedTokens: 5, outputTokens: 7 },
} satisfies ModelReply;
const edit: ModelReply = {
  ...reply,
  text: '',
  calls: [
    {
      name: 'replace_text',
      id: 'call-1',
      arguments: JSON.stringify({ path: 'a.ts', before: 'one', after: 'two' }),
    },
  ],
};

describe('Bridge worker lifecycle', () => {
  let agents: IAgentService;
  let complete: jest.MockedFunction<IModelRepository['complete']>;
  let config: BridgeConfig;

  beforeEach(() => {
    const container = new Container();
    config = {
      apiKey: 'not-a-key',
      model: 'test-model',
      effort: 'high',
      parallelism: 2,
      timeoutMs: 5000,
      maxCalls: 4,
      maxOutputTokens: 8192,
    };
    complete = jest.fn();
    container.bind<BridgeConfig>(BRIDGE_TOKENS.Config).toConstantValue(config);
    container
      .bind<IModelRepository>(BRIDGE_TOKENS.Model)
      .toConstantValue({ complete });
    container.bind<IAgentService>(BRIDGE_TOKENS.Agents).to(AgentService);
    agents = container.get<IAgentService>(BRIDGE_TOKENS.Agents);
  });

  afterEach(() => agents.shutdown());

  it('replays correlated tool calls and returns an isolated cumulative review patch', async () => {
    complete.mockResolvedValueOnce(edit).mockResolvedValue(reply);
    const { id } = agents.spawn(task);
    const result = await agents.wait(id, 500);
    expect(result).toMatchObject({
      phase: 'completed',
      answer: reply.text,
      usage: {
        model: 'test-model',
        inputTokens: 22,
        cachedTokens: 10,
        outputTokens: 14,
        requests: 2,
        meteredResponses: 2,
      },
    });
    expect(result.patch).toContain('-one\n+two');
    expect(task.files[0].content).toBe('one\n');
    expect(complete.mock.calls[1][0]).toEqual(
      expect.arrayContaining([
        { role: 'call', call: edit.calls[0] },
        expect.objectContaining({ role: 'result', id: 'call-1' }),
      ]),
    );
    expect(agents.status(id)).not.toHaveProperty('patch');
    expect(agents.send(id, 'Explain it').phase).toBe('running');
    expect(await agents.wait(id, 500)).toMatchObject({
      phase: 'completed',
      patch: result.patch,
      requests: 3,
    });
    expect(agents.cancel(id).phase).toBe('completed');
  });

  it('delivers messages arriving during generation in order, even on a final reply', async () => {
    const snapshots: Turn[][] = [];
    complete.mockImplementation(async (turns) => {
      snapshots.push([...turns]);
      return reply;
    });
    const { id } = agents.spawn(task);
    expect(agents.send(id, 'first').pendingMessages).toBe(1);
    expect(agents.send(id, 'second').pendingMessages).toBe(2);
    await agents.wait(id, 500);
    expect(snapshots[0]).toHaveLength(2);
    expect(snapshots[1].slice(-2)).toEqual([
      { role: 'user', text: 'first' },
      { role: 'user', text: 'second' },
    ]);
    expect(agents.status(id).pendingMessages).toBe(0);
  });

  it('enforces concurrency, keeps jobs separate and discards late replies', async () => {
    const pending = Promise.withResolvers<ModelReply>();
    complete.mockReturnValue(pending.promise);
    const first = agents.spawn(task);
    const second = agents.spawn({ task: 'unrelated', files: [] });
    expect(JSON.stringify(complete.mock.calls[1][0])).not.toContain('a.ts');
    expect(() => agents.spawn(task)).toThrow(/slots/);
    expect((await agents.wait(first.id, 1)).phase).toBe('running');
    expect(agents.cancel(first.id).phase).toBe('cancelled');
    expect(complete.mock.calls[0][1].aborted).toBe(true);
    expect(complete.mock.calls[1][1].aborted).toBe(false);
    expect(() => agents.send(first.id, 'again')).toThrow(/stopped/);
    pending.resolve(reply);
    expect((await agents.wait(second.id, 500)).patch).toBe('');
    expect(await agents.wait(first.id, 0)).not.toHaveProperty('answer');
    expect(agents.usage(first.id).meteredResponses).toBe(0);
    expect(() => agents.status('not-found')).toThrow(/Unknown/);
  });

  it('aborts a hung request on its deadline and on shutdown', async () => {
    config.timeoutMs = 10;
    complete.mockImplementation(
      (_turns, signal) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const { id } = agents.spawn(task);
    expect(await agents.wait(id, 500)).toMatchObject({
      phase: 'failed',
      error: 'Worker timed out.',
    });
    const next = agents.spawn(task);
    agents.shutdown();
    expect(agents.status(next.id).phase).toBe('cancelled');
    expect(complete.mock.calls[1][1].aborted).toBe(true);
  });

  it('enforces lifetime calls and never publishes partial patches', async () => {
    config.maxCalls = 1;
    complete.mockResolvedValue(edit);
    const { id } = agents.spawn(task);
    expect(() => agents.send(id, 'extra')).toThrow(/limit/);
    const result = await agents.wait(id, 500);
    expect(result.error).toMatch(/request limit/);
    expect(result).not.toHaveProperty('patch');
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('rejects a one-shot proposal with a bad edit without publishing a partial patch', async () => {
    complete.mockResolvedValue({
      text: 'Proposed changes',
      calls: [],
      edits: [...edit.calls, ...edit.calls],
    });
    const result = await agents.wait(agents.spawn(task).id, 500);
    expect(result.phase).toBe('failed');
    expect(result.error).toMatch(/Rejected virtual edit/);
    expect(result.usage.meteredResponses).toBe(0);
    expect(result).not.toHaveProperty('patch');
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('distinguishes absent costs from free and partially priced replies', async () => {
    complete
      .mockResolvedValueOnce(reply)
      .mockResolvedValueOnce({
        ...reply,
        usage: { ...reply.usage, costUsdTicks: 0 },
      })
      .mockResolvedValueOnce({
        ...reply,
        usage: { ...reply.usage, costUsdTicks: 51 },
      });
    const { id } = agents.spawn(task);
    expect((await agents.wait(id, 500)).usage).not.toHaveProperty(
      'reportedCostUsd',
    );
    agents.send(id, 'again');
    expect((await agents.wait(id, 500)).usage.reportedCostUsd).toBe(0);
    agents.send(id, 'and again');
    expect((await agents.wait(id, 500)).usage).toMatchObject({
      pricedResponses: 2,
      requests: 3,
      costUsdTicks: 51,
      reportedCostUsd: 5.1e-9,
    });
  });

  it('limits pending messages, retained jobs and replay context', async () => {
    complete.mockResolvedValue({ ...reply, text: 'x'.repeat(192 * 1024) });
    const { id } = agents.spawn(task);
    for (let i = 0; i < 8; i++) agents.send(id, 'next');
    expect(() => agents.send(id, 'overflow')).toThrow(/limit/);
    expect((await agents.wait(id, 500)).error).toMatch(/context limit/);
    complete.mockResolvedValue(reply);
    for (let i = 1; i < 64; i++) await agents.wait(agents.spawn(task).id, 500);
    expect(() => agents.spawn(task)).toThrow(/Session job limit/);
  });

  it('does not mistake provider failure or empty output for successful work', async () => {
    complete
      .mockRejectedValueOnce(new Error('HTTP 429'))
      .mockRejectedValueOnce(null)
      .mockResolvedValueOnce({ ...reply, text: ' ' });
    for (const error of [
      'HTTP 429',
      'Worker failed.',
      'Empty worker response.',
    ]) {
      const result = await agents.wait(agents.spawn(task).id, 500);
      expect(result).toMatchObject({ phase: 'failed', error });
    }
  });
});
