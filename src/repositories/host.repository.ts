import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { join } from 'node:path';
import { inject, injectable } from 'inversify';
import { CLI_TOKENS } from '../tokens';
import type { Config, Host, Launch, Preview } from '../types';
import {
  HOST_BINARIES,
  absoluteSearchDirs,
  assertValidModel,
  exitStatusFromClose,
  nativeArgv,
  resolveHostTimeoutMs,
  rollingArgv,
} from '../utils/host';

/**
 * Local host discovery and process launch. Does not interpret prompts or
 * choose a provider when the selected executable is missing.
 */
export interface IHostRepository {
  /**
   * Resolve the mapped host binary on absolute PATH entries only.
   *
   * @returns Absolute executable path, or `undefined` when it is absent.
   */
  path(host: Host): string | undefined;

  /**
   * Describe the argv that {@link launch} or {@link answer} would run.
   * Does not start a process.
   */
  preview(launch: Launch): Preview;

  /**
   * Start an interactive native host in the configured workspace.
   *
   * @returns The host exit status. Missing binaries yield `127`; spawn
   * failures yield `126`. Does not retry.
   */
  launch(launch: Launch): Promise<number>;

  /**
   * Send one rolling prompt on stdin and return stdout.
   *
   * Stderr is discarded. Timeout and `signal` abort kill the child.
   * Failed or empty replies throw; the caller must not assume a retry.
   */
  answer(launch: Launch, prompt: string, signal: AbortSignal): Promise<string>;
}

/**
 * Host adapter for Cursor (`agent`), Codex, and Claude.
 *
 * PATH lookup uses {@link Config.searchPath} and ignores relative entries.
 * Native resume sends only the fixed cue. Rolling private text never
 * appears on argv.
 */
@injectable()
export class HostRepository implements IHostRepository {
  constructor(@inject(CLI_TOKENS.Config) private readonly _config: Config) {}

  /**
   * Resolve the mapped host binary on absolute PATH entries only.
   *
   * A missing `agent` does not fall back to another Cursor binary or host.
   */
  path(host: Host): string | undefined {
    const binary = HOST_BINARIES[host];
    if (binary === undefined) {
      return undefined;
    }
    for (const dir of absoluteSearchDirs(this._config.searchPath)) {
      const candidate = join(
        dir,
        binary + (this._config.executableSuffix ?? ''),
      );
      if (isExecutableFile(candidate) === true) {
        return candidate;
      }
    }
    return undefined;
  }

  /**
   * Describe the argv that would run for this launch without starting it.
   *
   * Rolling previews use print-mode flags. Native previews stay interactive.
   */
  preview(launch: Launch): Preview {
    const program = this.requireProgram(launch);
    const argv =
      launch.rolling === true
        ? rollingArgv(launch.host, program, launch.model)
        : nativeArgv(program, launch.model, launch.resume);
    return {
      host: launch.host,
      argv,
      cwd: this._config.workspace,
    };
  }

  /**
   * Start an interactive native host with inherited stdio.
   *
   * Does not add permission-bypass flags. Resume appends the fixed cue
   * and does not invoke the private reader.
   */
  async launch(launch: Launch): Promise<number> {
    assertValidModel(launch.model);
    const program = this.path(launch.host);
    if (program === undefined) {
      return 127;
    }
    const argv = nativeArgv(program, launch.model, launch.resume);
    return await spawnInteractive(
      program,
      argv.slice(1),
      this._config.workspace,
    );
  }

  /**
   * Run one rolling print-mode request with the prompt on stdin only.
   *
   * Honors timeout and cancellation, discards stderr, and never retries.
   */
  async answer(
    launch: Launch,
    prompt: string,
    signal: AbortSignal,
  ): Promise<string> {
    const program = this.requireProgram(launch);
    const argv = rollingArgv(launch.host, program, launch.model);
    return await spawnAnswer(
      program,
      argv.slice(1),
      this._config.workspace,
      prompt,
      signal,
      resolveHostTimeoutMs(this._config.hostTimeoutMs),
    );
  }

  /**
   * Resolve the host executable or throw a sanitized missing-host error.
   */
  private requireProgram(launch: Launch): string {
    assertValidModel(launch.model);
    const program = this.path(launch.host);
    if (program === undefined) {
      throw new Error('Host executable not found');
    }
    return program;
  }
}

/**
 * True when `candidate` is an executable regular file.
 *
 * Directories and non-executable files are skipped so PATH lookup can
 * continue to the next absolute entry.
 */
function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return statSync(candidate).isFile() === true;
  } catch {
    return false;
  }
}

/**
 * Spawn an interactive host and resolve its exit status.
 *
 * Spawn errors become `126`. The child is never retried.
 */
function spawnInteractive(
  program: string,
  args: string[],
  cwd: string,
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(program, args, {
      cwd,
      stdio: 'inherit',
      shell: false,
    });
    let settled = false;
    const finish = (status: number): void => {
      if (settled === true) {
        return;
      }
      settled = true;
      resolve(status);
    };
    child.on('error', () => {
      finish(126);
    });
    child.on('close', (code, signal) => {
      const signalNumber =
        signal === null ? undefined : osConstants.signals[signal];
      finish(exitStatusFromClose(code, signalNumber));
    });
  });
}

/**
 * Spawn a rolling host, write `prompt` to stdin, and return stdout.
 *
 * Stderr is ignored. Timeout and abort kill the child with SIGKILL.
 */
function spawnAnswer(
  program: string,
  args: string[],
  cwd: string,
  prompt: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal.aborted === true) {
      reject(new Error('Host cancelled'));
      return;
    }
    const child = spawn(program, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'ignore'],
      shell: false,
      signal,
      killSignal: 'SIGKILL',
    });
    const chunks: Buffer[] = [];
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error: Error | undefined, value?: string): void => {
      if (settled === true) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (error !== undefined) {
        reject(error);
        return;
      }
      resolve(value ?? '');
    };
    timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    child.stdin?.on('error', () => {
      // A closed stdin is reported through the close status.
    });
    child.stdin?.end(prompt, 'utf8');
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (signal.aborted === true || error.name === 'AbortError') {
        finish(new Error('Host cancelled'));
        return;
      }
      finish(new Error('Host could not be started'));
    });
    child.on('close', (code) => {
      if (timedOut === true) {
        finish(new Error('Host timed out'));
        return;
      }
      if (signal.aborted === true) {
        finish(new Error('Host cancelled'));
        return;
      }
      const output = Buffer.concat(chunks).toString('utf8');
      if (code !== 0 || output.trim() === '') {
        finish(new Error('Host reply failed'));
        return;
      }
      finish(undefined, output);
    });
  });
}
