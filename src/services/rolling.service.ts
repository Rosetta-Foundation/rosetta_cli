import { inject, injectable } from 'inversify';
import { CLI_TOKENS } from '../tokens';
import type {
  Chat,
  Handoff,
  Launch,
  Session,
  Snapshot,
  Turn,
  WindowPacket,
} from '../types';
import type { IHandoffRepository } from '../repositories/handoff.repository';
import type { IHostRepository } from '../repositories/host.repository';
import type { IJournalRepository } from '../repositories/journal.repository';
import type { ITerminalRepository } from '../repositories/terminal.repository';
import { plan } from '../utils/window';
import {
  ReadySignal,
  ROLLING_HELP,
  encodeJson,
  headingPrefix,
  idleReserve,
  isWindowFailure,
  parseRollingLine,
  pauseReason,
  plannerBudget,
  renderPrompt,
  utf8Bytes,
  yieldLoop,
} from '../utils/rolling';

/**
 * Rolling chat orchestration. Durable input, serial host replies, and a
 * replaceable bounded window. Never retries a billed request on its own.
 */
export interface IRollingService {
  /**
   * Run one interactive rolling session. Returns 0 after an orderly stop.
   * Dry-run, host selection, and argv validation belong to the CLI layers.
   */
  run(chat: Chat): Promise<number>;
}

interface PreparedWindow {
  generation: number;
  prefix: string;
  packet: WindowPacket;
}

/**
 * Interactive rolling conversation: journal first, one in-flight host call,
 * pause on failure, and speculative windows that drop when history mutates.
 */
@injectable()
export class RollingService implements IRollingService {
  constructor(
    @inject(CLI_TOKENS.JournalRepository)
    private readonly _journal: IJournalRepository,
    @inject(CLI_TOKENS.TerminalRepository)
    private readonly _terminal: ITerminalRepository,
    @inject(CLI_TOKENS.HostRepository)
    private readonly _host: IHostRepository,
    @inject(CLI_TOKENS.HandoffRepository)
    private readonly _handoff: IHandoffRepository,
  ) {}

  /**
   * Open a journal, keep input responsive during host work, and close the
   * writer even when the session fails. Seed is loaded only for `--resume`.
   */
  async run(chat: Chat): Promise<number> {
    if (chat.dryRun === true) {
      throw new Error('Rolling dry-run is handled before launch.');
    }
    if (this._terminal.interactive() !== true) {
      throw new Error('Rolling chat requires an interactive terminal.');
    }
    const seed = await this._resumeSeed(chat);
    const session = this._journal.open(
      chat.host,
      chat.model,
      chat.session,
      seed,
    );
    try {
      this._announce(chat, session);
      const conversation = new RollingConversation(
        this._journal,
        this._terminal,
        this._host,
        chat,
        session.seed,
        chat.windowBytes,
      );
      await conversation.run();
    } finally {
      this._journal.close();
    }
    return 0;
  }

  /**
   * Explicit resume only. Gaps block the session; ordinary chat never reads
   * a handoff and never spends a host call to invent a seed.
   */
  private async _resumeSeed(chat: Chat): Promise<string> {
    if (chat.resume !== true) {
      return '';
    }
    const handoff: Handoff = await this._handoff.read();
    if (handoff.gaps.length > 0) {
      throw new Error(
        'Check evidence gaps with rosetta resume before starting.',
      );
    }
    return encodeJson({
      bookmark: handoff.bookmark,
      sources: handoff.sources,
    });
  }

  private _announce(chat: Chat, session: Session): void {
    const handoffNote = session.seed !== '' ? ' Private handoff included.' : '';
    this._terminal.write(
      `Rosetta · ${chat.host} · session ${session.id}\n` +
        'Local plaintext history; each message uses host billing.' +
        handoffNote,
    );
    this._terminal.write(ROLLING_HELP);
  }
}

/**
 * Per-run conversation state. The service instance may be reused; this object
 * is not. Only this loop mutates the journal.
 */
class RollingConversation {
  private readonly _ready = new ReadySignal();
  private readonly _launch: Launch;
  private _prepared: PreparedWindow | undefined;
  private _stopping = false;
  private _busy = false;
  private _paused: boolean;
  private _revision = 0;
  private _last = 'No request sent yet.';
  private _workerError: unknown;

  constructor(
    private readonly _journal: IJournalRepository,
    private readonly _terminal: ITerminalRepository,
    private readonly _host: IHostRepository,
    chat: Chat,
    private readonly _seed: string,
    private readonly _budget: number,
  ) {
    this._launch = {
      host: chat.host,
      model: chat.model,
      rolling: true,
      resume: chat.resume,
    };
    this._paused = this._journal.pending() !== undefined;
  }

  /**
   * Keep the terminal live while the worker talks to the host. EOF is an
   * orderly `/quit`. An in-flight request is allowed to finish.
   */
  async run(): Promise<void> {
    if (this._paused === true) {
      this._terminal.write(
        'Unanswered turns found. /retry may bill again; /skip keeps the original.',
      );
    }
    const worker = this._worker().catch((error: unknown) => {
      this._workerError = error;
      this._stopping = true;
      this._ready.set();
    });
    const input = new AbortController();
    const iterator = this._terminal.input(input.signal)[Symbol.asyncIterator]();
    try {
      while (this._stopping !== true) {
        const nextLine = iterator.next();
        const event = await Promise.race([
          nextLine.then((result) => ({ kind: 'input' as const, result })),
          worker.then(() => ({ kind: 'worker' as const })),
        ]);
        if (event.kind === 'worker') {
          break;
        }
        if (event.result.done === true) {
          break;
        }
        this._accept(event.result.value);
      }
      if (this._stopping !== true) {
        this._accept('/quit');
      }
      if (this._busy === true) {
        this._terminal.write(
          'Finishing current request. Other queued messages stay local.',
        );
      }
    } finally {
      this._stopping = true;
      this._ready.set();
      // Generator return alone waits behind any outstanding readline request.
      input.abort();
      await iterator.return?.();
      await worker;
    }
    if (this._workerError !== undefined) {
      throw this._workerError;
    }
  }

  /**
   * Speculate while idle, then send pending turns one at a time. Failures
   * pause; they never enqueue an automatic second host call.
   */
  private async _worker(): Promise<void> {
    while (this._stopping !== true) {
      if (this._paused !== true && this._journal.pending() === undefined) {
        try {
          this._prepared = await this._prepare(undefined);
        } catch (error: unknown) {
          if (isWindowFailure(error) === true) {
            this._prepared = undefined;
          } else {
            throw error;
          }
        }
      }
      await this._ready.wait();
      while (this._paused !== true) {
        if (this._halted() === true) {
          break;
        }
        const row = this._journal.pending();
        if (row === undefined) {
          break;
        }
        await this._answerTurn(row);
      }
    }
  }

  /** Read the stop flag through a method so awaits can observe `/quit`. */
  private _halted(): boolean {
    return this._stopping;
  }

  /** Build, send, and journal one pending turn, or pause without retrying. */
  private async _answerTurn(row: Turn): Promise<void> {
    this._busy = true;
    try {
      const built = await this._request(row.user);
      if (this._stopping === true) {
        return;
      }
      this._last =
        `#${row.id} · ${utf8Bytes(built.prompt)}/${this._budget} bytes · ` +
        `${built.packet.recent.length} recent · ` +
        `${built.packet.pins.length} pinned · ` +
        `${built.packet.excerpts.length} excerpts · ` +
        `${built.packet.omitted} omitted`;
      const reply = await this._host.answer(
        this._launch,
        built.prompt,
        new AbortController().signal,
      );
      this._journal.complete(row.id, reply);
      this._revision += 1;
      this._prepared = undefined;
      this._terminal.write(`\nAddi #${row.id}: ${reply.replace(/\s+$/u, '')}`);
    } catch (error: unknown) {
      this._paused = true;
      this._terminal.write(
        `#${row.id} paused. ${pauseReason(error)} /retry or /skip; no automatic retry.`,
      );
    } finally {
      this._busy = false;
    }
  }

  /**
   * Reuse a still-valid idle plan when the live line still fits; otherwise
   * plan against the actual current text.
   */
  private async _request(
    text: string,
  ): Promise<{ prompt: string; packet: WindowPacket }> {
    const cached = this._prepared;
    if (cached !== undefined && cached.generation === this._revision) {
      const prompt = renderPrompt(cached.prefix, cached.packet, text);
      if (utf8Bytes(prompt) <= this._budget) {
        return { prompt, packet: cached.packet };
      }
    }
    const prepared = await this._prepare(text);
    const prompt = renderPrompt(prepared.prefix, prepared.packet, text);
    if (utf8Bytes(prompt) > this._budget) {
      throw new Error('Request exceeds budget.');
    }
    return { prompt, packet: prepared.packet };
  }

  /**
   * Plan from a journal snapshot. Concurrent pin/complete bumps `_revision`
   * and forces a rebuild so new pins are not dropped.
   */
  private async _prepare(current: string | undefined): Promise<PreparedWindow> {
    for (;;) {
      const generation = this._revision;
      const snapshot: Snapshot = this._journal.snapshot();
      const prefix = headingPrefix(this._seed);
      const reserved = current === undefined ? idleReserve(this._budget) : 0;
      const available = plannerBudget(this._budget - reserved, prefix);
      await yieldLoop();
      const packet = plan(snapshot, current ?? '', available);
      await yieldLoop();
      if (generation === this._revision) {
        return { generation, prefix, packet };
      }
    }
  }

  /**
   * Journal before acknowledgement. Commands never become provider prompts.
   */
  private _accept(raw: string): void {
    const command = parseRollingLine(raw);
    if (command.kind === 'empty') {
      return;
    }
    if (command.kind === 'quit') {
      this._stopping = true;
    } else if (command.kind === 'window') {
      this._terminal.write(this._last);
    } else if (command.kind === 'retry' || command.kind === 'skip') {
      this._resumePaused(command.kind);
    } else if (
      command.kind === 'show' ||
      command.kind === 'pin' ||
      command.kind === 'unpin'
    ) {
      this._inspectTurn(command.kind, command.id);
    } else if (command.kind === 'help') {
      this._terminal.write(ROLLING_HELP);
    } else {
      const id = this._journal.enqueue(command.text);
      const paused = this._paused === true ? ' (paused)' : '';
      this._terminal.write(`Queued #${id}${paused}`);
    }
    this._ready.set();
  }

  /** `/retry` and `/skip` apply only to a paused unanswered turn. */
  private _resumePaused(kind: 'retry' | 'skip'): void {
    const row = this._journal.pending();
    if (this._paused !== true || row === undefined) {
      this._terminal.write('No paused request.');
      return;
    }
    if (kind === 'skip') {
      this._journal.skip(row.id);
    }
    this._paused = false;
  }

  /** Show any stored turn; pin only completed replies. */
  private _inspectTurn(kind: 'show' | 'pin' | 'unpin', id: number): void {
    const row = this._journal.get(id);
    if (row === undefined) {
      this._terminal.write('No such turn.');
      return;
    }
    if (kind === 'show') {
      const reply = row.assistant === null ? '[no reply]' : row.assistant;
      this._terminal.write(`#${id} You: ${row.user}\nAddi: ${reply}`);
      return;
    }
    if (row.assistant === null) {
      this._terminal.write('Only completed turns can be pinned.');
      return;
    }
    this._journal.pin(id, kind === 'pin');
    this._revision += 1;
    this._prepared = undefined;
    this._terminal.write(`${kind} #${id} · applies to the next request`);
  }
}
