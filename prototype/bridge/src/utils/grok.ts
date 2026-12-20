import { z } from 'zod';
import type {
  BridgeConfig,
  ModelReply,
  Turn,
  Usage,
  WorkerCall,
} from '../types';

/** Responses API endpoint used for every Grok completion. */
export const GROK_RESPONSES_URL = 'https://api.grok.com/v1/responses';

const tokenCount = z.int().nonnegative();

const usageSchema = z.looseObject({
  input_tokens: tokenCount,
  output_tokens: tokenCount,
  cost_in_usd_ticks: tokenCount.optional(),
  input_tokens_details: z.looseObject({
    cached_tokens: tokenCount,
  }),
});

const outputTextSchema = z.looseObject({
  type: z.literal('output_text'),
  text: z.string(),
});

const otherContentSchema = z.looseObject({
  type: z.string().refine((value) => value !== 'output_text'),
});

const messageItemSchema = z.looseObject({
  type: z.literal('message'),
  content: z.array(z.union([outputTextSchema, otherContentSchema])),
});

const functionCallItemSchema = z.looseObject({
  type: z.literal('function_call'),
  call_id: z.string().min(1),
  name: z.string().min(1),
  arguments: z.string(),
});

const reasoningItemSchema = z.looseObject({
  type: z.literal('reasoning'),
});

const outputItemSchema = z.discriminatedUnion('type', [
  messageItemSchema,
  functionCallItemSchema,
  reasoningItemSchema,
]);

const responseSchema = z.looseObject({
  object: z.literal('response'),
  status: z.literal('completed'),
  error: z.null().optional(),
  output: z.array(outputItemSchema),
  usage: usageSchema,
});

/**
 * Function tools advertised to Grok. Names and JSON argument shapes match
 * the worker overlay: unique literal replace, create only when missing.
 */
export const GROK_TOOLS = [
  {
    type: 'function' as const,
    name: 'read_file',
    description: 'Read a virtual file by path.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Virtual file path' },
      },
      required: ['path'],
    },
  },
  {
    type: 'function' as const,
    name: 'replace_text',
    description:
      'Replace a unique literal substring in a virtual file. The before ' +
      'text must match exactly once.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Virtual file path' },
        before: {
          type: 'string',
          description: 'Exact unique literal to replace',
        },
        after: { type: 'string', description: 'Replacement text' },
      },
      required: ['path', 'before', 'after'],
    },
  },
  {
    type: 'function' as const,
    name: 'create_file',
    description:
      'Create a new virtual file. Fails when the path already exists.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Virtual file path' },
        content: { type: 'string', description: 'Full file contents' },
      },
      required: ['path', 'content'],
    },
  },
];

/**
 * True when the configured key can be sent. Empty or whitespace-only
 * values must fail before any network call.
 */
export function hasGrokApiKey(apiKey: string): boolean {
  return apiKey.trim().length > 0;
}

/**
 * Map an abort, AbortError, or already-aborted signal to cancellation.
 * Other fetch failures stay generic so callers never see transport text.
 */
export function isGrokCancelled(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  return error instanceof Error && error.name === 'AbortError';
}

/**
 * Replay domain turns as stateless Responses API input. Encrypted
 * reasoning is not stored on Turn, so it cannot be sent back.
 */
export function turnsToGrokInput(turns: readonly Turn[]) {
  return turns.map((turn) => {
    if (turn.role === 'call') {
      return {
        type: 'function_call',
        call_id: turn.call.id,
        name: turn.call.name,
        arguments: turn.call.arguments,
      };
    }
    if (turn.role === 'result') {
      return {
        type: 'function_call_output',
        call_id: turn.id,
        output: turn.text,
      };
    }
    return { role: turn.role, content: turn.text };
  });
}

/**
 * Build a store:false request from injected config and domain turns.
 * Does not include credentials; the repository adds the bearer header.
 */
export function buildGrokRequest(config: BridgeConfig, turns: readonly Turn[]) {
  return {
    model: config.model,
    input: turnsToGrokInput(turns),
    tools: GROK_TOOLS,
    store: false,
    reasoning: { effort: config.effort },
    max_output_tokens: config.maxOutputTokens,
  };
}

function parseJsonObject(raw: string): boolean {
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  } catch {
    return false;
  }
}

function toUsage(usage: z.infer<typeof usageSchema>): Usage {
  return {
    inputTokens: usage.input_tokens,
    cachedTokens: usage.input_tokens_details.cached_tokens,
    outputTokens: usage.output_tokens,
    ...(usage.cost_in_usd_ticks === undefined
      ? {}
      : { costUsdTicks: usage.cost_in_usd_ticks }),
  };
}

/**
 * Validate a Grok Responses payload and project it onto ModelReply.
 * Reasoning items are dropped from text. Throws a safe invalid-response
 * error; never includes the payload.
 *
 * @remarks Function-call `arguments` must be a JSON object string.
 * WorkerCall.id is the API `call_id`, not the item `id`.
 */
export function parseGrokResponse(payload: unknown): ModelReply {
  const parsed = responseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error('Grok response was invalid.');
  }

  const texts: string[] = [];
  const calls: WorkerCall[] = [];

  for (const item of parsed.data.output) {
    if (item.type === 'reasoning') continue;
    if (item.type === 'message') {
      for (const part of item.content) {
        if (part.type === 'output_text') {
          if (typeof part.text !== 'string') {
            throw new Error('Grok response was invalid.');
          }
          texts.push(part.text);
        }
      }
      continue;
    }
    if (!parseJsonObject(item.arguments)) {
      throw new Error('Grok response was invalid.');
    }
    calls.push({
      id: item.call_id,
      name: item.name,
      arguments: item.arguments,
    });
  }

  return {
    text: texts.join(''),
    calls,
    usage: toUsage(parsed.data.usage),
  };
}
