import { inject, injectable } from 'inversify';
import {
  BRIDGE_TOKENS,
  type BridgeConfig,
  type ModelReply,
  type Turn,
} from './types';
import {
  GROK_RESPONSES_URL,
  buildGrokRequest,
  hasGrokApiKey,
  isGrokCancelled,
  parseGrokResponse,
} from './utils/grok';

/**
 * Worker inference port. Adapters with native tools can request individual
 * files via calls; one-shot adapters receive the job's current snapshot and
 * may return proposed edits. Errors must be safe to show to the lead.
 */
export interface IModelRepository {
  complete(
    turns: readonly Turn[],
    signal: AbortSignal,
    files?: ReadonlyMap<string, string>,
  ): Promise<ModelReply>;
}

/**
 * Grok Responses API adapter. Replays caller-owned turns with `store:
 * false` and never keeps vendor conversation state.
 *
 * @remarks Missing API keys fail before fetch. Redirects, HTTP errors,
 * abort, and schema failures throw short messages with no response
 * bodies or credentials. The adapter does not retry.
 */
@injectable()
export class GrokRepository implements IModelRepository {
  constructor(
    @inject(BRIDGE_TOKENS.Config)
    private readonly _config: BridgeConfig,
  ) {}

  /**
   * Send the current turn list and return validated text, tool calls,
   * and token usage. Raw reasoning is omitted from `text`.
   *
   * @remarks Honors `signal`. Does not retry. Callers own timeouts.
   */
  async complete(
    turns: readonly Turn[],
    signal: AbortSignal,
  ): Promise<ModelReply> {
    if (signal.aborted) {
      throw new Error('Grok request was cancelled.');
    }
    if (!hasGrokApiKey(this._config.apiKey)) {
      throw new Error('Grok API key is missing.');
    }

    let response: Response;
    try {
      response = await fetch(GROK_RESPONSES_URL, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          Authorization: `Bearer ${this._config.apiKey.trim()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(buildGrokRequest(this._config, turns)),
      });
    } catch (error) {
      if (isGrokCancelled(error, signal)) {
        throw new Error('Grok request was cancelled.');
      }
      throw new Error('Grok request failed.');
    }

    if (!response.ok) {
      await discardBody(response, signal);
      throw new Error(`Grok request failed (${response.status}).`);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      if (isGrokCancelled(error, signal)) {
        throw new Error('Grok request was cancelled.');
      }
      throw new Error('Grok response was invalid.');
    }

    return parseGrokResponse(payload);
  }
}

async function discardBody(
  response: Response,
  signal: AbortSignal,
): Promise<void> {
  try {
    await response.arrayBuffer();
  } catch (error) {
    if (isGrokCancelled(error, signal)) {
      throw new Error('Grok request was cancelled.');
    }
  }
}
