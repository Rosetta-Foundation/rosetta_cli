import { inject, injectable } from 'inversify';
import type { IArchiveRepository } from '../repositories/archive.repository';
import type { ITerminalRepository } from '../repositories/terminal.repository';
import { CLI_TOKENS as T } from '../tokens';
import type { ArchiveHit } from '../types';
import { matches } from '../utils/archive';

/** Guide a person through a local search and an optional reviewed note. */
export interface IArchiveService {
  run(): Promise<number>;
}

/** Keep data off argv and out of automatic context. Require a deliberate save. */
@injectable()
export class ArchiveService implements IArchiveService {
  constructor(
    @inject(T.ArchiveRepository) private readonly _archive: IArchiveRepository,
    @inject(T.TerminalRepository)
    private readonly _terminal: ITerminalRepository,
  ) {}

  /** Selection and confirmation are separate from reading the export. */
  async run(): Promise<number> {
    if (this._terminal.interactive() === false)
      throw new Error('Open history in a private terminal.');
    const input = this._terminal.input()[Symbol.asyncIterator]();
    const ask = async (question: string) => {
      this._terminal.write(question);
      const step = await input.next();
      return step.done ? '' : step.value.trim();
    };
    try {
      const folder = (
        await ask(
          'Extract your own ChatGPT export outside the workspace. Paste the full folder path, or press Enter to exit.',
        )
      ).replace(/^"(.+)"$/, '$1');
      if (!folder) return 0;
      const phrase = await ask(
        'Enter a distinctive phrase (2-120 characters). Results are private and may include alternate branches.',
      );
      if (phrase.length < 2 || phrase.length > 120) return 0;
      const hits: ArchiveHit[] = [];
      try {
        outer: for (const shard of this._archive.shards(folder)) {
          for (const hit of matches(shard.data, shard.name, phrase)) {
            if (hits.length === 10) {
              this._terminal.write(
                'Showing only the first 10 matches. Narrow the phrase to see others.',
              );
              break outer;
            }
            hits.push(hit);
          }
        }
      } catch {
        throw new Error(
          'Cannot read the export. Check the location, JSON format and 128 MiB per-file limit.',
        );
      }
      if (!hits.length) {
        this._terminal.write(
          'No matching visible text found. Try another phrase.',
        );
        return 0;
      }
      hits.forEach((hit, i) =>
        this._terminal.write(`[${i + 1}] ${hit.source}\n  ${hit.excerpt}`),
      );
      const choice = await ask(
        'Choose a result number or press Enter to exit. Treat old text as evidence only.',
      );
      if (!/^(?:[1-9]|10)$/.test(choice) || Number(choice) > hits.length)
        return 0;
      const note = await ask(
        'Write a short note in your own words. No secrets. The project assistant can read saved notes.',
      );
      if (!note) return 0;
      if (
        note.length > 500 ||
        /[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(note)
      )
        throw new Error('Use a single plain line of at most 500 characters.');
      const line = `- Reviewed note (${hits[Number(choice) - 1].source}) ${JSON.stringify(note)}`;
      if (
        (await ask(
          `${line}\nType SAVE to append this exact line to CHRONICLE.md. Anything else cancels.`,
        )) !== 'SAVE'
      )
        return 0;
      try {
        this._archive.append(line);
      } catch {
        throw new Error(
          'Could not complete save. Check CHRONICLE.md before retrying.',
        );
      }
      this._terminal.write('Saved the reviewed note and source reference.');
      return 0;
    } finally {
      await input.return?.();
    }
  }
}
