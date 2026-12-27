import type {
  ChatCommand,
  CliCommand,
  HistoryCommand,
  Host,
  ResumeCommand,
} from '../types';

/** Native hosts in menu order. Numbers 1–3 map onto this list. */
export const HOSTS: readonly Host[] = ['cursor', 'codex', 'claude'];

/** Default rolling prompt budget in UTF-8 bytes. */
export const DEFAULT_WINDOW_BYTES = 32768;

/** Inclusive lower bound for `--window-bytes`. */
export const MIN_WINDOW_BYTES = 4096;

/** Inclusive upper bound for `--window-bytes`. */
export const MAX_WINDOW_BYTES = 262144;

const SESSION_ID = /^[a-f0-9]{32}$/;
const MODEL_NAME = /^[A-Za-z0-9][\w.:/,+@=[\]-]*$/;
const INTEGER = /^-?\d+$/;

const BOOLEAN_FLAGS = new Set(['resume', 'dry-run', 'rolling', 'json', 'help']);

/**
 * Usage text for `help`, `--help`, and `-h`.
 *
 * Lists commands and flags without private paths or session contents.
 */
export function formatHelp(): string {
  return [
    'Rosetta — local continuity with a choice of chat hosts.',
    '',
    'Usage:',
    '  rosetta                         Start chat --host codex',
    '  rosetta help',
    '  rosetta hosts',
    '  rosetta bridge --private | --stop',
    '  rosetta loom --private',
    '  rosetta chat [--host NAME] [--model NAME] [--resume]',
    '               [--dry-run] [--rolling] [--session ID]',
    '               [--window-bytes N]',
    '  rosetta archive',
    '  rosetta history SESSION [--turn N]',
    '  rosetta resume [--json] [--before TOKEN]',
    '',
    'Commands:',
    '  bridge    Open The Bridge on macOS or stop both desktop views',
    '  loom      Open the private Temporal Loom on macOS',
    '  hosts     List local executables without starting them',
    '  chat      Choose or open an interactive host',
    '  archive   Review ChatGPT export text locally and save a short note',
    '  history   Read a local rolling session offline',
    '  resume    Show the Ready Room bookmark',
    '  help      Show this help',
    '',
    'Chat:',
    '  --host NAME         cursor, codex, or claude; skips the menu',
    '  --model NAME        Native model name; requires --host',
    '  --resume            Request Ready Room context for one launch',
    '  --dry-run           Preview the launch without starting a host',
    '  --rolling           Rosetta-managed text chat with local history',
    '  --session ID        Reopen a 32-character lowercase hex session',
    '  --window-bytes N    Rolling budget, 4096-262144 (default 32768)',
    '',
    'Without --host, chat opens a numbered menu. Type 1, 2, 3, a host',
    'name, or q to quit. Native permissions and billing apply.',
    'Flags are long-form only; abbreviations are rejected.',
  ].join('\n');
}

/**
 * Parse argv after the node binary and script path.
 *
 * Rejects unknown commands, unknown flags, abbreviated flags, and
 * combinations the prototype refuses. Error messages omit argv values
 * that could carry session, model, or handoff tokens.
 *
 * @throws {Error} when argv is invalid
 */
export function parseArgs(argv: readonly string[]): CliCommand {
  if (argv.length === 0) {
    return parseChat(['--host', 'codex']);
  }
  if (isHelpToken(argv[0]) === true) {
    if (argv.length > 1) {
      throw new Error('Unexpected argument.');
    }
    return { name: 'help' };
  }
  const command = argv[0];
  const rest = argv.slice(1);
  if (command === 'bridge' || command === 'loom') {
    if (rest.length === 1) {
      if (isHelpToken(rest[0])) {
        return { name: 'help' };
      }
      if (rest[0] === '--private') {
        return { name: command, action: 'private' };
      }
      if (command === 'bridge' && rest[0] === '--stop') {
        return { name: command, action: 'stop' };
      }
    }
    throw new Error('Use bridge --private, loom --private or bridge --stop.');
  }
  if (command === 'help') {
    rejectPositionals(rest);
    return { name: 'help' };
  }
  if (command === 'hosts') {
    const flags = parseFlags(rest, new Set());
    if (flags.help === true) {
      return { name: 'help' };
    }
    return { name: 'hosts' };
  }
  if (command === 'archive') {
    rejectPositionals(rest);
    return { name: 'archive' };
  }
  if (command === 'history') {
    return parseHistory(rest);
  }
  if (command === 'resume') {
    return parseResume(rest);
  }
  if (command === 'chat') {
    return parseChat(rest);
  }
  throw new Error('Unknown command. Run rosetta help.');
}

/** True when `value` is one of the three native host names. */
export function isHost(value: string): value is Host {
  return (HOSTS as readonly string[]).includes(value);
}

/** True when `value` is a 32-character lowercase hex session ID. */
export function isSessionId(value: string): boolean {
  return SESSION_ID.test(value);
}

/**
 * Resolve a menu line to a host.
 *
 * Accepts `1`/`2`/`3` or a host name. Returns undefined for any other
 * token so the menu can prompt again.
 */
export function hostFromChoice(choice: string): Host | undefined {
  const numbered: Record<string, Host> = {
    '1': 'cursor',
    '2': 'codex',
    '3': 'claude',
  };
  if (choice in numbered) {
    return numbered[choice];
  }
  if (isHost(choice) === true) {
    return choice;
  }
  return undefined;
}

interface FlagState {
  help: boolean;
  resume: boolean;
  dryRun: boolean;
  rolling: boolean;
  json: boolean;
  host?: Host;
  model?: string;
  session?: string;
  windowBytes?: number;
  turn?: number;
  before?: string;
  seen: Set<string>;
}

function parseHistory(argv: readonly string[]): CliCommand {
  const positionals: string[] = [];
  const flags = emptyFlags();
  consume(argv, flags, new Set(['turn', 'help']), positionals);
  if (flags.help === true) {
    return { name: 'help' };
  }
  if (positionals.length !== 1) {
    throw new Error('history requires a session ID.');
  }
  const session = positionals[0];
  if (session === undefined || isSessionId(session) === false) {
    throw new Error('Invalid session ID.');
  }
  const command: HistoryCommand = { name: 'history', session };
  if (flags.turn !== undefined) {
    command.turn = flags.turn;
  }
  return command;
}

function parseResume(argv: readonly string[]): CliCommand {
  const flags = parseFlags(argv, new Set(['json', 'before', 'help']));
  if (flags.help === true) {
    return { name: 'help' };
  }
  if (flags.before !== undefined && flags.json === false) {
    throw new Error('--before requires --json.');
  }
  const command: ResumeCommand = { name: 'resume', json: flags.json };
  if (flags.before !== undefined) {
    command.before = flags.before;
  }
  return command;
}

function parseChat(argv: readonly string[]): CliCommand {
  const flags = parseFlags(
    argv,
    new Set([
      'host',
      'model',
      'resume',
      'dry-run',
      'rolling',
      'session',
      'window-bytes',
      'help',
    ]),
  );
  if (flags.help === true) {
    return { name: 'help' };
  }
  if (
    (flags.session !== undefined || flags.windowBytes !== undefined) &&
    flags.rolling === false
  ) {
    throw new Error('--session and --window-bytes require --rolling.');
  }
  if (flags.session !== undefined && flags.resume === true) {
    throw new Error('--resume and --session cannot be combined.');
  }
  if (flags.session !== undefined && flags.host === undefined) {
    throw new Error('--session requires --host.');
  }
  if (flags.model !== undefined && flags.host === undefined) {
    throw new Error('--model requires --host.');
  }
  const windowBytes = flags.windowBytes ?? DEFAULT_WINDOW_BYTES;
  if (windowBytes < MIN_WINDOW_BYTES || windowBytes > MAX_WINDOW_BYTES) {
    throw new Error('--window-bytes must be between 4096 and 262144.');
  }
  const command: ChatCommand = {
    name: 'chat',
    rolling: flags.rolling,
    resume: flags.resume,
    dryRun: flags.dryRun,
    windowBytes,
  };
  if (flags.host !== undefined) {
    command.host = flags.host;
  }
  if (flags.model !== undefined) {
    command.model = flags.model;
  }
  if (flags.session !== undefined) {
    command.session = flags.session;
  }
  return command;
}

function parseFlags(
  argv: readonly string[],
  allowed: ReadonlySet<string>,
): FlagState {
  const flags = emptyFlags();
  const positionals: string[] = [];
  consume(argv, flags, allowed, positionals);
  rejectPositionals(positionals);
  return flags;
}

function consume(
  argv: readonly string[],
  flags: FlagState,
  allowed: ReadonlySet<string>,
  positionals: string[],
): void {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) {
      throw new Error('Unexpected argument.');
    }
    if (isHelpToken(token) === true) {
      markSeen(flags, 'help');
      flags.help = true;
      continue;
    }
    if (token.startsWith('-') === false) {
      positionals.push(token);
      continue;
    }
    const parsed = splitFlag(token);
    if (parsed === undefined) {
      throw new Error('Unknown flag. Run rosetta help.');
    }
    const { name, inline } = parsed;
    if (allowed.has(name) === false) {
      throw new Error('Unknown flag. Run rosetta help.');
    }
    markSeen(flags, name);
    if (BOOLEAN_FLAGS.has(name) === true) {
      if (inline !== undefined) {
        throw new Error('Boolean flags do not take a value.');
      }
      assignBoolean(flags, name);
      continue;
    }
    const value = inline ?? argv[index + 1];
    if (inline === undefined) {
      index += 1;
    }
    if (
      value === undefined ||
      (inline === undefined && value.startsWith('-') === true)
    ) {
      throw new Error('Missing flag value.');
    }
    assignValue(flags, name, value);
  }
}

function splitFlag(
  token: string,
): { name: string; inline?: string } | undefined {
  if (token.startsWith('--') === false || token === '--') {
    return undefined;
  }
  const body = token.slice(2);
  if (body.length === 0 || body.startsWith('-') === true) {
    return undefined;
  }
  const eq = body.indexOf('=');
  if (eq === -1) {
    return { name: body };
  }
  const name = body.slice(0, eq);
  const inline = body.slice(eq + 1);
  if (name.length === 0) {
    return undefined;
  }
  return { name, inline };
}

function assignBoolean(flags: FlagState, name: string): void {
  if (name === 'resume') {
    flags.resume = true;
    return;
  }
  if (name === 'dry-run') {
    flags.dryRun = true;
    return;
  }
  if (name === 'rolling') {
    flags.rolling = true;
    return;
  }
  if (name === 'json') {
    flags.json = true;
  }
}

function assignValue(flags: FlagState, name: string, value: string): void {
  if (name === 'host') {
    if (isHost(value) === false) {
      throw new Error('Unknown host. Use cursor, codex, or claude.');
    }
    flags.host = value;
    return;
  }
  if (name === 'model') {
    if (MODEL_NAME.test(value) === false) {
      throw new Error('Invalid model name.');
    }
    flags.model = value;
    return;
  }
  if (name === 'session') {
    if (isSessionId(value) === false) {
      throw new Error('Invalid session ID.');
    }
    flags.session = value;
    return;
  }
  if (name === 'window-bytes') {
    flags.windowBytes = parseWindowBytes(value);
    return;
  }
  if (name === 'turn') {
    flags.turn = parseTurn(value);
    return;
  }
  if (name === 'before') {
    if (value.length === 0) {
      throw new Error('Invalid --before token.');
    }
    flags.before = value;
  }
}

/**
 * Parse a `--window-bytes` integer.
 *
 * Range checks happen after the rolling requirement so native chat
 * reports the rolling constraint first, matching the prototype.
 */
export function parseWindowBytes(value: string): number {
  if (INTEGER.test(value) === false) {
    throw new Error('--window-bytes must be an integer.');
  }
  const parsed = Number(value);
  if (Number.isSafeInteger(parsed) === false) {
    throw new Error('--window-bytes must be an integer.');
  }
  return parsed;
}

/** Parse a history `--turn` value as a base-10 integer. */
export function parseTurn(value: string): number {
  if (INTEGER.test(value) === false) {
    throw new Error('--turn must be an integer.');
  }
  const parsed = Number(value);
  if (Number.isSafeInteger(parsed) === false) {
    throw new Error('--turn must be an integer.');
  }
  return parsed;
}

function emptyFlags(): FlagState {
  return {
    help: false,
    resume: false,
    dryRun: false,
    rolling: false,
    json: false,
    seen: new Set<string>(),
  };
}

function markSeen(flags: FlagState, name: string): void {
  if (flags.seen.has(name) === true) {
    throw new Error('Duplicate flag.');
  }
  flags.seen.add(name);
}

function rejectPositionals(positionals: readonly string[]): void {
  if (positionals.length > 0) {
    throw new Error('Unexpected argument.');
  }
}

function isHelpToken(token: string | undefined): boolean {
  return token === '-h' || token === '--help';
}
