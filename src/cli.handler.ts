import { inject, injectable } from 'inversify';
import { CLI_TOKENS } from './tokens';
import type { Chat, ChatCommand } from './types';
import type { IDesktopService } from './services/desktop.service';
import type { IArchiveService } from './services/archive.service';
import type { ICliService } from './services/cli.service';
import type { IRollingService } from './services/rolling.service';
import { parseArgs } from './utils/args';

/**
 * CLI entry handler.
 *
 * `run` receives argv without the node binary or script path. Parsing is
 * delegated to a pure helper; this class only dispatches.
 */
export interface ICliHandler {
  run(argv: string[]): Promise<number>;
}

/**
 * Parse argv, then dispatch to the selected service.
 *
 * Services never call each other. Live rolling chat is the only path
 * that reaches {@link IRollingService.run}, and only after a host is
 * known. Dry-run rolling stays on the CLI service as a preview.
 */
@injectable()
export class CliHandler implements ICliHandler {
  constructor(
    @inject(CLI_TOKENS.DesktopService)
    private readonly _desktop: IDesktopService,
    @inject(CLI_TOKENS.CliService)
    private readonly _cli: ICliService,
    @inject(CLI_TOKENS.ArchiveService)
    private readonly _archive: IArchiveService,
    @inject(CLI_TOKENS.RollingService)
    private readonly _rolling: IRollingService,
  ) {}

  /**
   * Validate argv and run the selected command.
   *
   * Validation errors throw. Successful commands return a process status.
   */
  async run(argv: string[]): Promise<number> {
    const command = parseArgs(argv);
    if (command.name === 'bridge' || command.name === 'loom') {
      return this._desktop.run(command);
    }
    if (command.name === 'help') {
      return this._cli.help();
    }
    if (command.name === 'hosts') {
      return this._cli.hosts();
    }
    if (command.name === 'archive') {
      return this._archive.run();
    }
    if (command.name === 'history') {
      return this._cli.history(command.session, command.turn);
    }
    if (command.name === 'resume') {
      return this._cli.resume(command.json, command.before);
    }
    if (command.rolling === true && command.dryRun === false) {
      return this._runRolling(command);
    }
    return this._cli.chat(command);
  }

  /**
   * Select a host when needed, then start rolling chat.
   *
   * Quitting the menu returns 0 without opening a session.
   */
  private async _runRolling(command: ChatCommand): Promise<number> {
    const host = command.host ?? (await this._cli.selectHost(command.resume));
    if (host === undefined) {
      return 0;
    }
    const chat: Chat = {
      host,
      rolling: true,
      resume: command.resume,
      windowBytes: command.windowBytes,
      dryRun: false,
    };
    if (command.model !== undefined) {
      chat.model = command.model;
    }
    if (command.session !== undefined) {
      chat.session = command.session;
    }
    return this._rolling.run(chat);
  }
}
