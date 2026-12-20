import { Container } from 'inversify';
import { GrokRepository, type IModelRepository } from '../src/GrokRepository';
import { BRIDGE_TOKENS, type BridgeConfig, type Turn } from '../src/types';
import {
  GROK_RESPONSES_URL,
  GROK_TOOLS,
  buildGrokRequest,
  hasGrokApiKey,
  isGrokCancelled,
  parseGrokResponse,
  turnsToGrokInput,
} from '../src/utils/grok';

const SECRET_KEY = 'test-secret-key-do-not-leak';
const SECRET_BODY = 'server-body-must-not-leak';

const baseConfig: BridgeConfig = {
  apiKey: SECRET_KEY,
  model: 'grok-4.7',
  effort: 'high',
  parallelism: 2,
  timeoutMs: 30_000,
  maxCalls: 8,
  maxOutputTokens: 2048,
};

function usage(overrides?: {
  input?: number;
  cached?: number;
  output?: number;
}) {
  return {
    input_tokens: overrides?.input ?? 11,
    output_tokens: overrides?.output ?? 7,
    input_tokens_details: { cached_tokens: overrides?.cached ?? 3 },
  };
}

function completed(output: unknown[], extra?: Record<string, unknown>) {
  return {
    object: 'response',
    status: 'completed',
    error: null,
    output,
    usage: usage(),
    ...extra,
  };
}

function jsonResponse(
  body: unknown,
  init?: { status?: number; ok?: boolean },
): Response {
  const status = init?.status ?? 200;
  return {
    ok: init?.ok ?? (status >= 200 && status < 300),
    status,
    json: async () => body,
    arrayBuffer: async () => new ArrayBuffer(0),
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as Response;
}

describe('GrokRepository', () => {
  let container: Container;
  let repo: IModelRepository;
  let fetchMock: jest.MockedFunction<typeof fetch>;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    container = new Container();
    container
      .bind<BridgeConfig>(BRIDGE_TOKENS.Config)
      .toConstantValue({ ...baseConfig });
    container.bind<IModelRepository>(BRIDGE_TOKENS.Model).to(GrokRepository);
    repo = container.get<IModelRepository>(BRIDGE_TOKENS.Model);
    fetchMock = jest.fn() as jest.MockedFunction<typeof fetch>;
    globalThis.fetch = fetchMock;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  function bindConfig(config: BridgeConfig): void {
    container.unbind(BRIDGE_TOKENS.Config);
    container.bind<BridgeConfig>(BRIDGE_TOKENS.Config).toConstantValue(config);
    container.unbind(BRIDGE_TOKENS.Model);
    container.bind<IModelRepository>(BRIDGE_TOKENS.Model).to(GrokRepository);
    repo = container.get<IModelRepository>(BRIDGE_TOKENS.Model);
  }

  it('replays domain turns and returns text, calls, and usage', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        completed([
          {
            type: 'reasoning',
            summary: [{ type: 'summary_text', text: 'secret plan' }],
            encrypted_content: 'cipher',
          },
          {
            type: 'message',
            role: 'assistant',
            content: [
              { type: 'output_text', text: 'Reading ' },
              { type: 'refusal', refusal: 'nope' },
              { type: 'output_text', text: 'now.' },
            ],
          },
          {
            type: 'function_call',
            id: 'fc_item',
            call_id: 'call-1',
            name: 'read_file',
            arguments: '{"path":"src/a.ts"}',
          },
        ]),
      ),
    );

    const turns: Turn[] = [
      { role: 'system', text: 'sys' },
      { role: 'user', text: 'task' },
      { role: 'assistant', text: 'ok' },
      {
        role: 'call',
        call: {
          id: 'call-0',
          name: 'read_file',
          arguments: '{"path":"old.ts"}',
        },
      },
      { role: 'result', id: 'call-0', text: 'old contents' },
    ];
    const signal = new AbortController().signal;
    const reply = await repo.complete(turns, signal);

    expect(reply).toEqual({
      text: 'Reading now.',
      calls: [
        {
          id: 'call-1',
          name: 'read_file',
          arguments: '{"path":"src/a.ts"}',
        },
      ],
      usage: { inputTokens: 11, cachedTokens: 3, outputTokens: 7 },
    });
    expect(reply.text).not.toContain('secret plan');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(GROK_RESPONSES_URL);
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('error');
    expect(init?.signal).toBe(signal);
    expect(init?.headers).toEqual({
      Authorization: `Bearer ${SECRET_KEY}`,
      'Content-Type': 'application/json',
    });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body).toEqual({
      model: 'grok-4.7',
      store: false,
      reasoning: { effort: 'high' },
      max_output_tokens: 2048,
      tools: GROK_TOOLS,
      input: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'task' },
        { role: 'assistant', content: 'ok' },
        {
          type: 'function_call',
          call_id: 'call-0',
          name: 'read_file',
          arguments: '{"path":"old.ts"}',
        },
        {
          type: 'function_call_output',
          call_id: 'call-0',
          output: 'old contents',
        },
      ],
    });
    expect(GROK_TOOLS.map((tool) => tool.name)).toEqual([
      'read_file',
      'replace_text',
      'create_file',
    ]);
  });

  it('sends xhigh effort and configured model limits', async () => {
    bindConfig({ ...baseConfig, effort: 'xhigh', model: 'grok-4.6' });
    fetchMock.mockResolvedValue(
      jsonResponse(
        completed([
          {
            type: 'message',
            content: [{ type: 'output_text', text: 'done' }],
          },
        ]),
      ),
    );
    await repo.complete(
      [{ role: 'user', text: 'hi' }],
      new AbortController().signal,
    );
    const body = JSON.parse(
      String(fetchMock.mock.calls[0]?.[1]?.body),
    ) as Record<string, unknown>;
    expect(body.model).toBe('grok-4.6');
    expect(body.reasoning).toEqual({ effort: 'xhigh' });
  });

  it('fails before fetch when the API key is missing', async () => {
    bindConfig({ ...baseConfig, apiKey: '   ' });
    await expect(
      repo.complete(
        [{ role: 'user', text: 'hi' }],
        new AbortController().signal,
      ),
    ).rejects.toThrow('Grok API key is missing.');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails before fetch when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      repo.complete([{ role: 'user', text: 'hi' }], controller.signal),
    ).rejects.toThrow('Grok request was cancelled.');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps abort during fetch to a safe cancellation error', async () => {
    const controller = new AbortController();
    fetchMock.mockImplementation((_url, init) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const error = new Error('aborted with ' + SECRET_KEY);
          error.name = 'AbortError';
          reject(error);
        });
      });
    });
    const pending = repo.complete(
      [{ role: 'user', text: 'hi' }],
      controller.signal,
    );
    controller.abort();
    await expect(pending).rejects.toThrow('Grok request was cancelled.');
    await expect(pending).rejects.not.toThrow(SECRET_KEY);
  });

  it('does not retry and redacts HTTP error bodies', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ error: SECRET_BODY }),
      arrayBuffer: async () => new TextEncoder().encode(SECRET_BODY),
      text: async () => SECRET_BODY,
    } as unknown as Response);

    await expect(
      repo.complete(
        [{ role: 'user', text: 'hi' }],
        new AbortController().signal,
      ),
    ).rejects.toThrow('Grok request failed (401).');

    try {
      await repo.complete(
        [{ role: 'user', text: 'hi' }],
        new AbortController().signal,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      expect(message).toBe('Grok request failed (401).');
      expect(message).not.toContain(SECRET_BODY);
      expect(message).not.toContain(SECRET_KEY);
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('maps network and redirect failures without leaking details', async () => {
    fetchMock.mockRejectedValue(
      new Error(`redirect to https://evil.test/?key=${SECRET_KEY}`),
    );
    await expect(
      repo.complete(
        [{ role: 'user', text: 'hi' }],
        new AbortController().signal,
      ),
    ).rejects.toThrow('Grok request failed.');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid JSON bodies', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error(SECRET_BODY);
      },
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as Response);
    await expect(
      repo.complete(
        [{ role: 'user', text: 'hi' }],
        new AbortController().signal,
      ),
    ).rejects.toThrow('Grok response was invalid.');
  });

  it('maps abort while reading JSON to cancellation', async () => {
    const controller = new AbortController();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        controller.abort();
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      },
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as Response);
    await expect(
      repo.complete([{ role: 'user', text: 'hi' }], controller.signal),
    ).rejects.toThrow('Grok request was cancelled.');
  });

  it('maps abort while discarding an error body to cancellation', async () => {
    const controller = new AbortController();
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({}),
      arrayBuffer: async () => {
        controller.abort();
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      },
    } as unknown as Response);
    await expect(
      repo.complete([{ role: 'user', text: 'hi' }], controller.signal),
    ).rejects.toThrow('Grok request was cancelled.');
  });

  it('ignores non-abort discard failures on HTTP errors', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({}),
      arrayBuffer: async () => {
        throw new Error(SECRET_BODY);
      },
    } as unknown as Response);
    await expect(
      repo.complete(
        [{ role: 'user', text: 'hi' }],
        new AbortController().signal,
      ),
    ).rejects.toThrow('Grok request failed (503).');
  });

  it('rejects incomplete, errored, or malformed payloads', async () => {
    const cases: unknown[] = [
      completed([], { status: 'incomplete' }),
      completed([], { object: 'chat.completion' }),
      { object: 'response', status: 'completed', output: [] },
      completed([], {
        usage: {
          input_tokens: 1,
          output_tokens: 1,
        },
      }),
      completed([], {
        usage: {
          input_tokens: 1.5,
          output_tokens: 1,
          input_tokens_details: { cached_tokens: 0 },
        },
      }),
      completed([{ type: 'web_search_call' }]),
      completed([
        {
          type: 'message',
          content: [{ type: 'output_text' }],
        },
      ]),
      completed([
        {
          type: 'function_call',
          call_id: 'call-1',
          name: 'read_file',
          arguments: 'not-json',
        },
      ]),
      completed([
        {
          type: 'function_call',
          call_id: 'call-1',
          name: 'read_file',
          arguments: '["path"]',
        },
      ]),
      completed([
        {
          type: 'function_call',
          call_id: '',
          name: 'read_file',
          arguments: '{"path":"a.ts"}',
        },
      ]),
      'nope',
    ];

    for (const payload of cases) {
      fetchMock.mockResolvedValueOnce(jsonResponse(payload));
      await expect(
        repo.complete(
          [{ role: 'user', text: 'hi' }],
          new AbortController().signal,
        ),
      ).rejects.toThrow('Grok response was invalid.');
    }
  });

  it('rejects a completed payload whose error field is set', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        completed(
          [
            {
              type: 'message',
              content: [{ type: 'output_text', text: 'x' }],
            },
          ],
          { error: { message: SECRET_BODY } },
        ),
      ),
    );
    await expect(
      repo.complete(
        [{ role: 'user', text: 'hi' }],
        new AbortController().signal,
      ),
    ).rejects.toThrow('Grok response was invalid.');
  });
});

describe('grok helpers', () => {
  it('detects missing keys and cancellation', () => {
    expect(hasGrokApiKey('')).toBe(false);
    expect(hasGrokApiKey('  ')).toBe(false);
    expect(hasGrokApiKey('k')).toBe(true);
    const signal = new AbortController().signal;
    expect(isGrokCancelled(new Error('x'), signal)).toBe(false);
    const abort = new Error('stop');
    abort.name = 'AbortError';
    expect(isGrokCancelled(abort, signal)).toBe(true);
    const aborted = new AbortController();
    aborted.abort();
    expect(isGrokCancelled('nope', aborted.signal)).toBe(true);
  });

  it('maps turns and builds a store-false request', () => {
    const turns: Turn[] = [
      { role: 'user', text: 'go' },
      {
        role: 'call',
        call: {
          id: 'c1',
          name: 'create_file',
          arguments: '{"path":"n.ts","content":"x"}',
        },
      },
      { role: 'result', id: 'c1', text: 'created' },
    ];
    expect(turnsToGrokInput(turns)).toEqual([
      { role: 'user', content: 'go' },
      {
        type: 'function_call',
        call_id: 'c1',
        name: 'create_file',
        arguments: '{"path":"n.ts","content":"x"}',
      },
      {
        type: 'function_call_output',
        call_id: 'c1',
        output: 'created',
      },
    ]);
    expect(buildGrokRequest(baseConfig, turns).store).toBe(false);
  });

  it('parses usage and drops reasoning text', () => {
    const reply = parseGrokResponse(
      completed([
        { type: 'reasoning', summary: [{ text: 'hidden' }] },
        {
          type: 'message',
          content: [{ type: 'output_text', text: 'visible' }],
        },
      ]),
    );
    expect(reply.text).toBe('visible');
    expect(reply.calls).toEqual([]);
  });
});
