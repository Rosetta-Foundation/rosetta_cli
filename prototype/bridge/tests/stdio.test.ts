import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { applyPatch } from 'diff';

it('runs the built server over stdio, from concurrent launch to review and cancellation', async () => {
  const client = new Client({ name: 'smoke', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      '--require',
      resolve(__dirname, 'offline-grok.cjs'),
      resolve(__dirname, '../dist/index.js'),
    ],
    env: { XAI_API_KEY: 'synthetic' },
  });
  const invoke = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError === true)
      throw new Error(JSON.stringify(result.content));
    return JSON.parse((result.content as { text: string }[])[0].text);
  };
  try {
    await client.connect(transport);
    expect((await client.listTools()).tools).toHaveLength(7);
    expect(await invoke('get_bridge_info', {})).toEqual({
      provider: 'xai',
      billing: 'direct-api',
      model: 'grok-4.7',
      effort: 'xhigh',
      parallelism: 3,
      timeoutMs: 300000,
    });
    expect(client.getInstructions()).toContain('Direct xAI API billing');
    const content = 'const n = 1;\n';
    const [hang, edit] = await Promise.all([
      invoke('spawn_agent', { task: 'hang' }),
      invoke('spawn_agent', {
        task: 'edit',
        files: [{ path: 'a.ts', content }],
      }),
    ]);
    expect(hang.id).not.toBe(edit.id);
    const id = edit.id;
    const result = await invoke('wait_for_agent', { id });
    expect(result).toMatchObject({
      phase: 'completed',
      answer: 'Proposed an edit.',
      usage: {
        requests: 3,
        inputTokens: 60,
        cachedTokens: 12,
        outputTokens: 15,
        pricedResponses: 3,
        costUsdTicks: 475500,
        reportedCostUsd: 0.00004755,
      },
    });
    expect(applyPatch(content, result.patch)).toBe('const n = 2;\n');
    await invoke('send_message', { id, message: 'explain' });
    expect(await invoke('wait_for_agent', { id })).toMatchObject({
      answer: 'Changed n.',
      patch: result.patch,
    });
    expect((await invoke('get_agent_usage', { id })).requests).toBe(4);
    expect((await invoke('get_agent_status', { id: hang.id })).phase).toBe(
      'running',
    );
    expect((await invoke('cancel_agent', { id: hang.id })).phase).toBe(
      'cancelled',
    );
    await expect(
      invoke('spawn_agent', {
        task: 'edit',
        files: [{ path: '../no', content: 'never echo this' }],
      }),
    ).rejects.toThrow(/path/);
  } finally {
    await client.close();
  }
}, 15000);

it('reports the pinned Cursor route even when the worker executable is unavailable', async () => {
  const client = new Client({ name: 'discovery', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      resolve(__dirname, '../dist/index.js'),
      '--workers',
      'cursor',
      '--team-id',
      '123',
      '--agent',
      resolve(__dirname, 'missing-agent'),
    ],
    env: { XAI_API_KEY: 'never disclose' },
  });
  try {
    await client.connect(transport);
    const result = await client.callTool({
      name: 'get_bridge_info',
      arguments: {},
    });
    expect(JSON.parse((result.content as { text: string }[])[0].text)).toEqual({
      provider: 'cursor',
      billing: 'cursor-team',
      teamId: 123,
      model: 'grok-4.7-xhigh-fast',
      effort: 'xhigh',
      parallelism: 3,
      timeoutMs: 300000,
    });
  } finally {
    await client.close();
  }
});
