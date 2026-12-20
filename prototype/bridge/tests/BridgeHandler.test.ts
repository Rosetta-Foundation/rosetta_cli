import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Container } from 'inversify';
import type { IAgentService } from '../src/AgentService';
import type { IBridgeHandler } from '../src/BridgeHandler';
import { BRIDGE_TOKENS } from '../src/types';

jest.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({
  StdioServerTransport: jest.fn(),
}));
const { BridgeHandler } =
  require('../src/BridgeHandler') as typeof import('../src/BridgeHandler');

it('dispatches validated MCP inputs, scopes disclosures, and shuts down on EOF', async () => {
  const id = 'b76768f4-acb7-48d5-9343-5e6173126597';
  const service = {
    spawn: jest.fn().mockReturnValue({ id }),
    send: jest.fn().mockReturnValue({ id }),
    status: jest.fn().mockReturnValue({ id }),
    cancel: jest.fn().mockReturnValue({ id }),
    usage: jest.fn().mockReturnValue({ requests: 1 }),
    wait: jest.fn().mockResolvedValue({ phase: 'running' }),
    shutdown: jest.fn(),
  };
  const container = new Container();
  container.bind<IAgentService>(BRIDGE_TOKENS.Agents).toConstantValue(service);
  container.bind<IBridgeHandler>(BRIDGE_TOKENS.Handler).to(BridgeHandler);
  container.bind(BRIDGE_TOKENS.Info).toConstantValue({
    provider: 'cursor',
    billing: 'cursor-team',
    model: 'grok-4.7-xhigh-fast',
    teamId: 123,
    effort: 'xhigh',
    parallelism: 3,
    timeoutMs: 300000,
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  jest
    .mocked(StdioServerTransport)
    .mockImplementation(
      () => serverTransport as unknown as StdioServerTransport,
    );
  const client = new Client({ name: 'bridge-test', version: '1' });
  const handler = container.get<IBridgeHandler>(BRIDGE_TOKENS.Handler);
  await handler.start();
  await client.connect(clientTransport);
  try {
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(7);
    expect(
      tools.find((t) => t.name === 'get_bridge_info')?.annotations,
    ).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    expect(client.getInstructions()).toContain('Cursor team billing');
    await client.callTool({ name: 'get_bridge_info', arguments: {} });
    expect(service.spawn).not.toHaveBeenCalled();
    expect(service.send).not.toHaveBeenCalled();
    expect(
      tools
        .filter((t) => t.annotations?.openWorldHint)
        .map((t) => t.name)
        .sort(),
    ).toEqual(['send_message', 'spawn_agent']);
    const bad = await client.callTool({
      name: 'spawn_agent',
      arguments: { task: '   ' },
    });
    expect(bad.isError).toBe(true);
    expect(service.spawn).not.toHaveBeenCalled();
    const started = await client.callTool({
      name: 'spawn_agent',
      arguments: { task: 'test' },
    });
    expect(started.content).toEqual([
      { type: 'text', text: JSON.stringify({ id }) },
    ]);
    expect(service.spawn).toHaveBeenCalledWith({ task: 'test', files: [] });
    await client.callTool({
      name: 'send_message',
      arguments: { id, message: 'more' },
    });
    expect(service.send).toHaveBeenCalledWith(id, 'more');
    for (const name of [
      'get_agent_status',
      'wait_for_agent',
      'get_agent_usage',
      'cancel_agent',
    ]) {
      await client.callTool({ name, arguments: { id } });
    }
    expect(service.status).toHaveBeenCalledWith(id);
    expect(service.wait).toHaveBeenCalledWith(id, 10000);
    expect(service.usage).toHaveBeenCalledWith(id);
    expect(service.cancel).toHaveBeenCalledWith(id);
    const invalid = await client.callTool({
      name: 'wait_for_agent',
      arguments: { id, timeoutMs: 30001 },
    });
    expect(invalid.isError).toBe(true);
    expect(service.wait).toHaveBeenCalledTimes(1);
  } finally {
    process.stdin.emit('end');
    await client.close();
  }
  expect(service.shutdown).toHaveBeenCalled();
});
