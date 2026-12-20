export const BRIDGE_TOKENS = {
  Info: Symbol.for('Bridge.Info'),
  Config: Symbol.for('Bridge.Config'),
  Cursor: Symbol.for('Bridge.Cursor'),
  Model: Symbol.for('Bridge.Model'),
  Agents: Symbol.for('Bridge.Agents'),
  Handler: Symbol.for('Bridge.Handler'),
} as const;

// Public, session-scoped launch metadata. Never serialize the private config.
export type BridgeInfo = {
  model: string;
  effort: BridgeConfig['effort'];
  parallelism: number;
  timeoutMs: number;
} & (
  | { provider: 'cursor'; teamId: number; billing: 'cursor-team' }
  | { provider: 'xai'; billing: 'direct-api' }
);

export type CursorConfig = {
  executable: string;
  teamId: number;
  environment: Record<string, string>;
};

export type BridgeConfig = {
  apiKey: string;
  model: string;
  effort: 'high' | 'xhigh';
  parallelism: number;
  timeoutMs: number;
  maxCalls: number;
  maxOutputTokens: number;
};

export type Usage = {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  /** One tick = 10^-10 USD. Absence is not a zero charge. */
  costUsdTicks?: number;
};

export type WorkerCall = {
  id: string;
  name: string;
  arguments: string;
};

export type Turn =
  | { role: 'system' | 'user' | 'assistant'; text: string }
  | { role: 'call'; call: WorkerCall }
  | { role: 'result'; id: string; text: string };

export type ModelReply = {
  text: string;
  calls: WorkerCall[];
  /** Terminal edits from a one-shot adapter; no further inference required. */
  edits?: WorkerCall[];
  usage?: Usage;
  sessionId?: string;
};

export type SourceFile = { path: string; content: string };
export type Overlay = {
  original: Map<string, string>;
  current: Map<string, string>;
};
export type Assignment = { task: string; files: SourceFile[] };
export type Phase = 'running' | 'completed' | 'failed' | 'cancelled';
export type AgentStatus = {
  id: string;
  phase: Phase;
  requests: number;
  pendingMessages: number;
  error?: string;
};
export type Accounting = Usage & {
  model: string;
  sessionIds: string[];
  requests: number;
  meteredResponses: number;
  pricedResponses: number;
  reportedCostUsd?: number;
};
export type AgentResult = AgentStatus & {
  answer?: string;
  patch?: string;
  usage: Accounting;
};

/** Owned by one MCP process. Never serialize the full job to callers. */
export type Job = {
  id: string;
  phase: Phase;
  error?: string;
  answer?: string;
  patch?: string;
  overlay: Overlay;
  turns: Turn[];
  inbox: string[];
  usage: Accounting;
  controller: AbortController;
  done: Promise<void>;
};
