import { inject, injectable } from 'inversify';
import { CLI_TOKENS } from '../tokens';
import type { ChatRequest, Handoff, Host, Launch, Turn } from '../types';
import type { IHandoffRepository } from '../repositories/handoff.repository';
import type { IHostRepository } from '../repositories/host.repository';
import type { IJournalRepository } from '../repositories/journal.repository';
import type { ITerminalRepository } from '../repositories/terminal.repository';
import { formatHelp, HOSTS, hostFromChoice } from '../utils/args';
import { laterTurnCount, toLaunch } from '../utils/cli';

/**
 * Native CLI operations that do not start a rolling conversation.
 *
 * Host selection, help, discovery, offline history, dry-run preview,
 * native launch, and explicit resume live here. Rolling execution is
 * dispatched by the handler so this service never calls another service.
 */
export interface ICliService {
  help(): number;
  hosts(): number;
  history(session: string, turn?: number): number;
  resume(asJson: boolean, before?: string): Promise<number>;
  selectHost(resume: boolean): Promise<Host | undefined>;
  chat(request: ChatRequest): Promise<number>;
}

/**
 * Local launcher for native hosts and offline reads.
 *
 * Interactive menus run only while the terminal is a TTY. Dry-run never
 * starts a host or opens a journal. Resume prints the handoff the
 * operator explicitly requested.
 */
@injectable()
export class CliService implements ICliService {
  constructor(
    @inject(CLI_TOKENS.HostRepository)
    private readonly _hosts: IHostRepository,
    @inject(CLI_TOKENS.JournalRepository)
    private readonly _journal: IJournalRepository,
    @inject(CLI_TOKENS.HandoffRepository)
    private readonly _handoff: IHandoffRepository,
    @inject(CLI_TOKENS.TerminalRepository)
    private readonly _terminal: ITerminalRepository,
  ) {}

  /** Write usage and return success. */
  help(): number {
    this._terminal.write(formatHelp());
    return 0;
  }

  /**
   * List mapped host executables without starting them.
   *
   * Discovery is local. A resolved path is not proof of login.
   */
  hosts(): number {
    this._writeHosts();
    return 0;
  }

  /**
   * Export a rolling session as JSONL without inference.
   *
   * Includes pending or skipped turns. A missing requested turn is an
   * error. Seed and bookmark text are not part of this export.
   */
  history(session: string, turn?: number): number {
    let found = false;
    const rows: Iterable<Turn> = this._journal.history(session, turn);
    for (const row of rows) {
      found = true;
      this._terminal.write(JSON.stringify(row));
    }
    if (found === false && turn !== undefined) {
      throw new Error('No such turn.');
    }
    return 0;
  }

  /**
   * Read the Ready Room handoff without selecting a chat host.
   *
   * `--json` writes the packet. Otherwise gaps and the bookmark are
   * shown, plus a count of later turns when the packet reports them.
   */
  async resume(asJson: boolean, before?: string): Promise<number> {
    const packet = await this._handoff.read(before);
    if (asJson === true) {
      this._terminal.write(JSON.stringify(packet));
      return 0;
    }
    this._writeResume(packet);
    return 0;
  }

  /**
   * Prompt until the operator picks a host or quits.
   *
   * Returns undefined on `q`, `quit`, or end of input. Piped stdin
   * cannot open the menu.
   *
   * @throws {Error} when stdin is not a terminal
   */
  async selectHost(resume: boolean): Promise<Host | undefined> {
    if (this._terminal.interactive() === false) {
      throw new Error(
        'Interactive selection needs a terminal. Specify chat --host NAME.',
      );
    }
    while (true) {
      this._writeMenu(resume);
      const raw = await this._readLine();
      if (raw === undefined) {
        this._terminal.write('');
        return undefined;
      }
      const choice = raw.trim().toLowerCase();
      if (choice === 'q' || choice === 'quit') {
        return undefined;
      }
      const host = hostFromChoice(choice);
      if (host !== undefined) {
        return host;
      }
    }
  }

  /**
   * Native chat or any dry-run preview, including rolling preview.
   *
   * A direct `--host` is one-shot. The menu outlives a successful native
   * host unless `--resume` or `--dry-run` applies to that selection.
   * Live rolling chat is not started here.
   */
  async chat(request: ChatRequest): Promise<number> {
    if (request.rolling === true && request.dryRun === false) {
      throw new Error('Rolling chat is dispatched after host selection.');
    }
    if (request.host !== undefined) {
      return this._launchOrPreview(request.host, request);
    }
    while (true) {
      const host = await this.selectHost(request.resume);
      if (host === undefined) {
        return 0;
      }
      const status = await this._launchOrPreview(host, request);
      if (request.resume === true || request.dryRun === true || status !== 0) {
        return status;
      }
    }
  }

  /** Preview or start one native host. Rolling dry-run stays a preview. */
  private async _launchOrPreview(
    host: Host,
    request: ChatRequest,
  ): Promise<number> {
    const launch = toLaunch(host, request);
    if (request.dryRun === true) {
      this._writePreview(launch, request);
      return 0;
    }
    return this._hosts.launch(launch);
  }

  /** Numbered host list used by `hosts` and the chooser. */
  private _writeHosts(): void {
    HOSTS.forEach((host, offset) => {
      const path = this._hosts.path(host);
      const label = path ?? 'not installed';
      this._terminal.write(`${offset + 1}. ${host.padEnd(7)} ${label}`);
    });
  }

  /** Chooser banner. Resume warns that private context will be requested. */
  private _writeMenu(resume: boolean): void {
    this._terminal.write('');
    this._terminal.write(
      'Rosetta · select a host (native permissions and billing apply)',
    );
    this._writeHosts();
    if (resume === true) {
      this._terminal.write(
        'Selecting a host requests private context from the Ready Room.',
      );
    }
    this._terminal.write('Host number or name · q to quit: ');
  }

  /**
   * Read one menu line and release stdin.
   *
   * Breaking out of the iterable lets a native host take the TTY.
   */
  private async _readLine(): Promise<string | undefined> {
    for await (const line of this._terminal.input()) {
      return line;
    }
    return undefined;
  }

  /**
   * Print a launch preview as JSON.
   *
   * Rolling preview records the byte budget and whether a bookmark
   * would be attached, never the bookmark text.
   */
  private _writePreview(launch: Launch, request: ChatRequest): void {
    const preview = this._hosts.preview(launch);
    if (request.rolling === true) {
      this._terminal.write(
        JSON.stringify({
          host: preview.host,
          argv: preview.argv,
          cwd: preview.cwd,
          windowBytes: request.windowBytes,
          privateBookmark: request.resume,
          input: 'stdin',
        }),
      );
      return;
    }
    this._terminal.write(JSON.stringify(preview));
  }

  /** Non-JSON resume: gaps, bookmark, later-turn hint. */
  private _writeResume(packet: Handoff): void {
    for (const gap of packet.gaps) {
      this._terminal.write(`Evidence gap: ${gap}`);
    }
    this._terminal.write(packet.bookmark);
    const later = laterTurnCount(packet.sources);
    if (later > 0) {
      this._terminal.write(
        `\n${later} later turns available. Use resume --json to review them.`,
      );
    }
  }
}
