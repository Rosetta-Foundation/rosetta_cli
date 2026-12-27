import { inject, injectable } from 'inversify';
import { isAbsolute } from 'node:path';
import type { DesktopCommand, DesktopConfig } from '../types';
import type { IDesktopRepository } from '../repositories/desktop.repository';
import type { ITerminalRepository } from '../repositories/terminal.repository';
import { CLI_TOKENS as T } from '../tokens';

/** Authorize an explicit local desktop action. */
export interface IDesktopService {
  run(command: DesktopCommand): Promise<number>;
}

/** Keep ambient chat, piped input and unsupported hosts out of the viewer. */
@injectable()
export class DesktopService implements IDesktopService {
  constructor(
    @inject(T.DesktopConfig) private readonly _config: DesktopConfig,
    @inject(T.DesktopRepository) private readonly _desktop: IDesktopRepository,
    @inject(T.TerminalRepository)
    private readonly _terminal: ITerminalRepository,
  ) {}

  /** Stop needs no private browser session. Opening a view requires a TTY. */
  async run(command: DesktopCommand): Promise<number> {
    if (this._config.platform !== 'darwin') {
      throw new Error('Desktop views require macOS.');
    }
    if (isAbsolute(this._config.python) === false) {
      throw new Error('Configure an absolute Python 3 path.');
    }
    if (
      command.action === 'private' &&
      this._terminal.interactive() === false
    ) {
      throw new Error(
        'Open a private desktop view from an interactive terminal.',
      );
    }
    await this._desktop.launch(
      command.action === 'stop' ? 'stop' : command.name,
    );
    return 0;
  }
}
