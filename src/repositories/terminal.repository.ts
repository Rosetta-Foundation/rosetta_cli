import { inject, injectable } from 'inversify';
import { createInterface } from 'node:readline';
import { CLI_TOKENS } from '../tokens';
import type { TerminalIO } from '../types';

export interface ITerminalRepository {
  interactive(): boolean;
  input(signal?: AbortSignal): AsyncIterable<string>;
  write(text: string): void;
}

/** Own terminal I/O only while Rosetta, rather than a native host, has the floor. */
@injectable()
export class TerminalRepository implements ITerminalRepository {
  constructor(
    @inject(CLI_TOKENS.TerminalIO) private readonly _io: TerminalIO,
  ) {}

  /** Piped text must never implicitly start a billable conversation. */
  interactive(): boolean {
    return this._io.input.isTTY === true;
  }

  /** Release stdin on menu exit or when the conversation stops mid-read. */
  async *input(signal?: AbortSignal): AsyncIterable<string> {
    const lines = createInterface({
      input: this._io.input,
      crlfDelay: Infinity,
      signal,
    });
    try {
      for await (const line of lines) yield line;
    } finally {
      lines.close();
    }
  }

  /** Keep line breaks and Unicode, but strip executable terminal controls. */
  write(text: string): void {
    const safe = text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
    this._io.output.write(safe.endsWith('\n') ? safe : safe + '\n');
  }
}
