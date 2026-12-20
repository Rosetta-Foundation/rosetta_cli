import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { inject, injectable } from 'inversify';
import { CLI_TOKENS } from '../tokens';
import type { Config, Handoff } from '../types';
import { assertHandoffToken, parseHandoff } from '../utils/handoff';

/**
 * Private Ready Room handoff reader. Executes only the configured absolute
 * executable; never falls back to a home-directory or workspace file.
 */
export interface IHandoffRepository {
  /**
   * Read one handoff packet as JSON.
   *
   * @param before Optional pagination token from a previous `nextBefore`.
   */
  read(before?: string): Promise<Handoff>;
}

/**
 * Runs {@link Config.reader} with `--json` and optional `--before TOKEN`.
 *
 * Missing, relative, or non-executable readers fail closed. Stderr is
 * discarded so private reader diagnostics cannot leak through errors.
 */
@injectable()
export class HandoffRepository implements IHandoffRepository {
  constructor(@inject(CLI_TOKENS.Config) private readonly _config: Config) {}

  /**
   * Invoke the configured reader and validate the Handoff DTO.
   *
   * Does not read user files when the reader is unset or fails.
   */
  async read(before?: string): Promise<Handoff> {
    const reader = this.requireReader();
    if (before !== undefined) {
      assertHandoffToken(before);
    }
    const args = ['--json'];
    if (before !== undefined) {
      args.push('--before', before);
    }
    const stdout = await spawnReader(reader, args, this._config.workspace);
    return parseHandoff(stdout);
  }

  /**
   * Return the configured absolute executable, or throw.
   *
   * Empty, relative, missing, and non-executable values are rejected.
   * There is no default private path.
   */
  private requireReader(): string {
    const reader = this._config.reader;
    if (reader === undefined || reader.length === 0) {
      throw new Error('Handoff reader is not configured');
    }
    if (isAbsolute(reader) === false) {
      throw new Error('Handoff reader must be an absolute executable');
    }
    if (isExecutableFile(reader) === false) {
      throw new Error('Handoff reader is not an executable file');
    }
    return reader;
  }
}

/**
 * True when `candidate` is an executable regular file.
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
 * Run the reader, capture stdout, and discard stderr.
 *
 * Non-zero exits and spawn failures become a generic unavailable error.
 */
function spawnReader(
  reader: string,
  args: string[],
  cwd: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(reader, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: false,
    });
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (error: Error | undefined, value?: string): void => {
      if (settled === true) {
        return;
      }
      settled = true;
      if (error !== undefined) {
        reject(error);
        return;
      }
      resolve(value ?? '');
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    child.on('error', () => {
      finish(new Error('Handoff unavailable'));
    });
    child.on('close', (code) => {
      if (code !== 0) {
        finish(new Error('Handoff unavailable'));
        return;
      }
      finish(undefined, Buffer.concat(chunks).toString('utf8'));
    });
  });
}
