import { inject, injectable } from 'inversify';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CLI_TOKENS as T } from '../tokens';
import type { DesktopConfig } from '../types';

/** Invoke only the bundled desktop companion. */
export interface IDesktopRepository {
  launch(action: 'bridge' | 'loom' | 'stop'): Promise<void>;
}

/** Browser tickets and source content never cross the CLI boundary. */
@injectable()
export class DesktopRepository implements IDesktopRepository {
  constructor(
    @inject(T.DesktopConfig) private readonly _config: DesktopConfig,
  ) {}

  /** Use fixed argv, never a shell. Omit child diagnostics from CLI errors. */
  async launch(action: 'bridge' | 'loom' | 'stop'): Promise<void> {
    const { python, launcher, node } = this._config;
    try {
      await promisify(execFile)(
        python,
        ['-I', '-B', launcher, '--' + action, '--node', node],
        { timeout: 20000, maxBuffer: 65536 },
      );
    } catch {
      throw new Error(
        'Desktop launcher failed. Check Python 3, the login session and port 47831.',
      );
    }
  }
}
