import 'reflect-metadata';
import { isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { Container } from 'inversify';
import { AgentService, type IAgentService } from './AgentService';
import { BridgeHandler, type IBridgeHandler } from './BridgeHandler';
import { CursorAgentRepository } from './CursorAgentRepository';
import { GrokRepository, type IModelRepository } from './GrokRepository';
import {
  BRIDGE_TOKENS,
  type BridgeInfo,
  type BridgeConfig,
  type CursorConfig,
} from './types';

const { values } = parseArgs({
  options: {
    workers: { type: 'string', default: 'xai' },
    agent: { type: 'string' },
    'team-id': { type: 'string' },
  },
});
const container = new Container();
const cursor = values.workers === 'cursor';
if (cursor) {
  const teamId = Number(values['team-id']);
  if (
    values.agent === undefined ||
    !isAbsolute(values.agent) ||
    !Number.isSafeInteger(teamId) ||
    teamId < 1
  ) {
    throw new Error(
      'Cursor workers require an absolute agent path and active team ID.',
    );
  }
  const environment: Record<string, string> = {};
  for (const name of ['HOME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL']) {
    const value = process.env[name];
    if (value !== undefined) environment[name] = value;
  }
  container.bind<CursorConfig>(BRIDGE_TOKENS.Cursor).toConstantValue({
    executable: values.agent,
    teamId,
    environment,
  });
  container
    .bind<IModelRepository>(BRIDGE_TOKENS.Model)
    .to(CursorAgentRepository);
} else if (
  values.workers === 'xai' &&
  values.agent === undefined &&
  values['team-id'] === undefined
) {
  container.bind<IModelRepository>(BRIDGE_TOKENS.Model).to(GrokRepository);
} else {
  throw new Error('Invalid Bridge worker configuration.');
}
const config: BridgeConfig = {
  apiKey: cursor ? '' : (process.env.XAI_API_KEY?.trim() ?? ''),
  model: cursor ? 'grok-4.7-xhigh-fast' : 'grok-4.7',
  effort: 'xhigh',
  parallelism: 3,
  timeoutMs: 300_000,
  maxCalls: 12,
  maxOutputTokens: 8192,
};
container.bind<BridgeConfig>(BRIDGE_TOKENS.Config).toConstantValue(config);
container.bind<BridgeInfo>(BRIDGE_TOKENS.Info).toConstantValue({
  model: config.model,
  effort: config.effort,
  parallelism: config.parallelism,
  timeoutMs: config.timeoutMs,
  ...(cursor
    ? ({
        provider: 'cursor',
        teamId: Number(values['team-id']),
        billing: 'cursor-team',
      } as const)
    : ({ provider: 'xai', billing: 'direct-api' } as const)),
});
container.bind<IAgentService>(BRIDGE_TOKENS.Agents).to(AgentService);
container.bind<IBridgeHandler>(BRIDGE_TOKENS.Handler).to(BridgeHandler);
const handler = container.get<IBridgeHandler>(BRIDGE_TOKENS.Handler);
handler.start().catch(() => {
  console.error('Rosetta Bridge failed to start.');
  process.exitCode = 1;
});
