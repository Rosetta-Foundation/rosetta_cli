import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inject, injectable } from 'inversify';
import type { IModelRepository } from './GrokRepository';
import { BRIDGE_TOKENS } from './types';
import type { BridgeConfig, CursorConfig, ModelReply, Turn } from './types';
import { checkTeam, cursorPrompt, cursorReply } from './utils/cursor';

/**
 * Run the signed-in Cursor CLI with a clean environment and a disposable
 * workspace. Ask mode, deny rules and the CLI sandbox are defense in depth,
 * not a separate OS account. No shell, inherited API keys, or API fallback.
 */
@injectable()
export class CursorAgentRepository implements IModelRepository {
  constructor(
    @inject(BRIDGE_TOKENS.Cursor) private readonly _cursor: CursorConfig,
    @inject(BRIDGE_TOKENS.Config) private readonly _config: BridgeConfig,
  ) {}

  /** One team check and one fresh headless invocation per model turn.
   * Send only over stdin; proposed edits still pass through the overlay.
   */
  async complete(
    turns: readonly Turn[],
    signal: AbortSignal,
    files: ReadonlyMap<string, string> = new Map(),
  ): Promise<ModelReply> {
    signal.throwIfAborted();
    const cwd = await mkdtemp(join(tmpdir(), 'rosetta-bridge-'));
    try {
      await mkdir(join(cwd, '.cursor'));
      await writeFile(
        join(cwd, '.cursor/cli.json'),
        JSON.stringify({
          permissions: {
            allow: [],
            deny: ['Shell(*)', 'Read(**/*)', 'Write(**/*)'],
          },
        }),
        { mode: 0o600 },
      );
      const teams = await this.run(
        cwd,
        ['team', 'list', '--format', 'json'],
        signal,
      );
      checkTeam(teams, this._cursor.teamId);
      const output = await this.run(
        cwd,
        [
          '--print',
          '--mode',
          'ask',
          '--sandbox',
          'enabled',
          '--workspace',
          cwd,
          // Only the fresh private directory containing our deny rules.
          '--trust',
          '--model',
          this._config.model,
          '--output-format',
          'json',
        ],
        signal,
        cursorPrompt(turns, files),
      );
      return cursorReply(output);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }

  private run(
    cwd: string,
    args: string[],
    signal: AbortSignal,
    input = '',
  ): Promise<string> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const child = spawn(this._cursor.executable, args, {
        cwd,
        env: this._cursor.environment,
        detached: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      const chunks: Buffer[] = [];
      let length = 0;
      let stopped = false;
      const stop = () => {
        if (stopped) return;
        stopped = true;
        if (child.pid !== undefined) {
          // Kill only our own detached process group, including CLI helpers.
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            child.kill('SIGKILL');
          }
        }
      };
      signal.addEventListener('abort', stop, { once: true });
      child.on('error', stop);
      child.stdin.on('error', stop);
      child.stdout.on('error', stop);
      child.stdout.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > 1024 * 1024) stop();
        else chunks.push(chunk);
      });
      child.once('close', (code) => {
        signal.removeEventListener('abort', stop);
        if (code !== 0 || stopped) {
          reject(
            new Error(
              args[0] === 'team'
                ? 'Cursor team lookup failed. Check the CLI installation, login and permissions.'
                : 'Cursor CLI failed. Check agent login, team and model access.',
            ),
          );
        } else {
          resolve(Buffer.concat(chunks).toString('utf8'));
        }
      });
      child.stdin.end(input);
    });
  }
}
