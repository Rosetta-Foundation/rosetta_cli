/** Neutral contracts. The selected host is a policy choice, not a session ID. */
export type Host = 'cursor' | 'codex' | 'claude';
export interface TerminalIO {
  input: NodeJS.ReadableStream & { isTTY?: boolean };
  output: NodeJS.WritableStream;
}
export interface Config {
  workspace: string;
  storage: string;
  searchPath: string;
  /** Resolve native executables only. Never start command or shell shims. */
  executableSuffix?: '.exe';
  reader?: string;
  hostTimeoutMs?: number;
}
export interface Exchange {
  id: number;
  user: string;
  assistant: string;
}
export interface Turn {
  id: number;
  user: string;
  assistant: string | null;
  pinned: boolean;
  skipped: boolean;
}
export interface Snapshot {
  history: Exchange[];
  total: number;
  pinned: number[];
}
export interface Session {
  id: string;
  seed: string;
}
export interface WindowPacket {
  current: string;
  recent: Exchange[];
  pins: Exchange[];
  excerpts: Exchange[];
  omitted: number;
}
export interface Launch {
  host: Host;
  model?: string;
  rolling: boolean;
  resume: boolean;
}
export interface Preview {
  host: Host;
  argv: string[];
  cwd: string;
}
export interface Chat extends Launch {
  session?: string;
  windowBytes: number;
  dryRun: boolean;
}
export interface Handoff {
  bookmark: string;
  gaps: string[];
  sources: Record<string, unknown>;
}

/** Parsed `chat` request. Host may be omitted so the service can prompt. */
export type ChatRequest = Omit<Chat, 'host'> & { host?: Host };

export type HelpCommand = { name: 'help' };

export type HostsCommand = { name: 'hosts' };

export type HistoryCommand = {
  name: 'history';
  session: string;
  turn?: number;
};

export type ResumeCommand = {
  name: 'resume';
  json: boolean;
  before?: string;
};

export type ChatCommand = ChatRequest & { name: 'chat' };

/** Discriminated CLI command after strict argv validation. */
export type CliCommand =
  | DesktopCommand
  | { name: 'archive' }
  | HelpCommand
  | HostsCommand
  | HistoryCommand
  | ResumeCommand
  | ChatCommand;

/** Desktop launch parameters, independent of host chat and worker routing. */
export type DesktopCommand =
  | { name: 'bridge'; action: 'private' | 'stop' }
  | { name: 'loom'; action: 'private' };

/** Executable paths supplied by the CLI composition root. */
export interface DesktopConfig {
  platform: string;
  python: string;
  node: string;
  launcher: string;
}

/** A temporary search result. The original text is never appended automatically. */
export interface ArchiveHit {
  source: string;
  excerpt: string;
}
