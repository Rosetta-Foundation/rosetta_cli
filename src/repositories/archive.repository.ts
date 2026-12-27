import { inject, injectable } from 'inversify';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeSync,
} from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { CLI_TOKENS as T } from '../tokens';
import type { Config } from '../types';

/** Local exports and the single project notebook. No network or host calls. */
export interface IArchiveRepository {
  shards(folder: string): Iterable<{ name: string; data: unknown }>;
  append(line: string): void;
}

/** Reject links, non-regular files and files with multiple names. */
function regular(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe file.');
  return stat;
}

/** Keep the extracted directory outside the launch workspace. */
@injectable()
export class ArchiveRepository implements IArchiveRepository {
  constructor(@inject(T.Config) private readonly _config: Config) {}

  /** Read one bounded, explicitly selected JSON shard at a time. */
  *shards(folder: string): Iterable<{ name: string; data: unknown }> {
    if (!isAbsolute(folder) || !lstatSync(folder).isDirectory())
      throw new Error('Choose the extracted folder.');
    const root = realpathSync(folder);
    const rel = relative(realpathSync(this._config.workspace), root);
    if (!(isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)))
      throw new Error('Export inside workspace.');
    const names = readdirSync(root)
      .filter((n) => /^conversations(?:-\d+)?\.json$/.test(n))
      .sort();
    if (names.length === 0) throw new Error('No conversation files.');
    for (const name of names) {
      const path = join(root, name);
      if (regular(path).size > 128 * 1024 * 1024)
        throw new Error('Oversize shard.');
      const data: unknown = JSON.parse(
        readFileSync(path, 'utf8').replace(/^\uFEFF/, ''),
      );
      yield { name, data };
    }
  }

  /** Append only to the existing reviewed notebook, checking the opened file identity. */
  append(line: string): void {
    const path = join(this._config.workspace, 'CHRONICLE.md');
    const before = regular(path);
    const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND);
    try {
      const after = fstatSync(fd);
      if (
        after.dev !== before.dev ||
        after.ino !== before.ino ||
        after.nlink !== 1
      )
        throw new Error('Notebook changed.');
      const bytes = Buffer.from('\n' + line + '\n');
      if (writeSync(fd, bytes) !== bytes.length)
        throw new Error('Incomplete write.');
    } finally {
      closeSync(fd);
    }
  }
}
