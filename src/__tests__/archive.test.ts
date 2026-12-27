import 'reflect-metadata';
import { Container } from 'inversify';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ArchiveRepository,
  type IArchiveRepository,
} from '../repositories/archive.repository';
import type { ITerminalRepository } from '../repositories/terminal.repository';
import {
  ArchiveService,
  type IArchiveService,
} from '../services/archive.service';
import { CLI_TOKENS as T } from '../tokens';
import type { Config } from '../types';
import { matches } from '../utils/archive';

const visible = {
  author: { role: 'user' },
  content: {
    content_type: 'text',
    parts: ['Sailboat choice', { asset: 'private' }],
  },
  create_time: 100,
};
function fixture(...messages: unknown[]) {
  return [
    {
      mapping: Object.fromEntries(
        messages.map((message, i) => [i, { message }]),
      ),
    },
  ];
}
describe('local archive review', () => {
  let root: string, folder: string, notebook: string, workspace: string;
  let service: IArchiveService;
  let entries: string[], output: string[], interactive: boolean;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'rosetta review '));
    workspace = join(root, 'project');
    folder = join(root, 'export');
    notebook = join(workspace, 'CHRONICLE.md');
    mkdirSync(workspace);
    mkdirSync(folder);
    writeFileSync(notebook, 'original');
    writeFileSync(
      join(folder, 'conversations-001.json'),
      JSON.stringify(fixture(visible)),
    );
    entries = [folder, 'sailboat', '1', 'Use a blue hull.', 'SAVE'];
    output = [];
    interactive = true;
    const container = new Container();
    container
      .bind<Config>(T.Config)
      .toConstantValue({ workspace, storage: root, searchPath: '' });
    container.bind<ITerminalRepository>(T.TerminalRepository).toConstantValue({
      interactive: () => interactive,
      async *input() {
        yield* entries;
      },
      write: (text) => {
        output.push(text);
      },
    });
    container
      .bind<IArchiveRepository>(T.ArchiveRepository)
      .to(ArchiveRepository);
    container.bind<IArchiveService>(T.ArchiveService).to(ArchiveService);
    service = container.get<IArchiveService>(T.ArchiveService);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  test('saves exactly the previewed line without raw content, phrase or path', async () => {
    entries[0] = '"' + folder + '"';
    expect(await service.run()).toBe(0);
    expect(output.join(' ')).toContain('Sailboat choice');
    const line =
      '- Reviewed note (conversations-001.json / conversation 1 / node 1 / user / 1970-01-01T00:01:40.000Z) "Use a blue hull."';
    expect(output.join(' ')).toContain(line);
    expect(readFileSync(notebook, 'utf8')).toBe('original\n' + line + '\n');
  });
  test('accepts unnumbered exports and omits hidden, nontext and internal messages', async () => {
    writeFileSync(
      join(folder, 'conversations.json'),
      '\uFEFF' +
        JSON.stringify(
          fixture(
            null,
            { ...visible, author: { role: 'system' } },
            { ...visible, author: { role: 'tool' } },
            { ...visible, recipient: 'tool' },
            { ...visible, channel: 'analysis' },
            {
              ...visible,
              metadata: { is_visually_hidden_from_conversation: true },
            },
            {
              ...visible,
              content: { content_type: 'code', parts: ['sailboat'] },
            },
            {
              author: { role: 'assistant' },
              content: {
                content_type: 'multimodal_text',
                parts: ['Sailboat answer'],
              },
            },
          ),
        ),
    );
    await service.run();
    const hits = output.filter((l) => l.startsWith('['));
    expect(hits).toHaveLength(2);
    expect(hits.join('')).toContain('node 8 / assistant / undated');
    expect(hits.join('')).not.toContain('private');
  });
  test.each(
    [
      [],
      ['x'],
      ['missing'],
      ['sailboat', '11'],
      ['sailboat', '1', ''],
      ['sailboat', '1', 'test', 'yes'],
    ].map((args) => ({ args })),
  )('cancels with $args', async ({ args }) => {
    entries = args.length ? [folder, ...args] : [];
    await service.run();
    expect(readFileSync(notebook, 'utf8')).toBe('original');
  });
  test('bounds displayed matches', async () => {
    writeFileSync(
      join(folder, 'conversations.json'),
      JSON.stringify(fixture(...Array(12).fill(visible))),
    );
    await service.run();
    expect(output.filter((l) => l.startsWith('['))).toHaveLength(10);
  });
  test('rejects unsafe notes, duplicate notebook links and piped input', async () => {
    entries[3] = 'out\u001bside';
    await expect(service.run()).rejects.toThrow('plain line');
    entries[3] = 'ok';
    linkSync(notebook, join(root, 'duplicate'));
    await expect(service.run()).rejects.toThrow('save');
    interactive = false;
    await expect(service.run()).rejects.toThrow('private terminal');
    expect(readFileSync(notebook, 'utf8')).toBe('original');
  });
  test('reports generic errors without disclosing folders or malformed data', async () => {
    writeFileSync(join(folder, 'conversations.json'), 'secret');
    for (const path of [folder, workspace, root, 'relative']) {
      entries[0] = path;
      await expect(service.run()).rejects.toThrow(
        /^Cannot read the export\. Check the location, JSON format and 128 MiB per-file limit\.$/,
      );
    }
    expect(() => Array.from(matches({}, 'a', 'b'))).toThrow('array');
    expect(() => Array.from(matches([{}], 'a', 'b'))).toThrow('mapping');
  });
});
