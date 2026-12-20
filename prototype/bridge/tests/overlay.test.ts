import { applyPatch, parsePatch } from 'diff';
import type { Overlay, SourceFile, WorkerCall } from '../src/types';
import { executeTool, makeOverlay, patchFor } from '../src/utils/overlay';

const MAX_BYTES = 64 * 1024;

function call(name: string, args: Record<string, unknown>): WorkerCall {
  return {
    id: 'c1',
    name,
    arguments: JSON.stringify(args),
  };
}

function applyUnified(original: string, patch: string): string | false {
  return applyPatch(original, patch);
}

describe('makeOverlay', () => {
  it('copies files into independent original and current maps', () => {
    const files: SourceFile[] = [
      { path: 'src/a.ts', content: 'alpha\n' },
      { path: 'README.md', content: 'hello' },
    ];
    const overlay = makeOverlay(files);
    expect(overlay.original.get('src/a.ts')).toBe('alpha\n');
    expect(overlay.current.get('README.md')).toBe('hello');
    overlay.current.set('src/a.ts', 'changed\n');
    expect(overlay.original.get('src/a.ts')).toBe('alpha\n');
    files[0].content = 'mutated';
    expect(overlay.original.get('src/a.ts')).toBe('alpha\n');
  });

  it('accepts an empty snapshot and a 12-file snapshot', () => {
    expect(makeOverlay([]).current.size).toBe(0);
    const files = Array.from({ length: 12 }, (_, i) => ({
      path: `f${i}.txt`,
      content: 'x',
    }));
    expect(makeOverlay(files).current.size).toBe(12);
  });

  it('accepts content at the aggregate size limit', () => {
    const overlay = makeOverlay([
      { path: 'big.txt', content: 'a'.repeat(MAX_BYTES) },
    ]);
    expect(overlay.current.get('big.txt')?.length).toBe(MAX_BYTES);
  });

  it('counts UTF-8 bytes rather than code units', () => {
    const content = 'é'.repeat(MAX_BYTES / 2);
    expect(() =>
      makeOverlay([{ path: 'u.txt', content: `${content}é` }]),
    ).toThrow(/size limit/);
    expect(makeOverlay([{ path: 'u.txt', content }]).current.get('u.txt')).toBe(
      content,
    );
  });

  it('throws when the snapshot is not an array of files', () => {
    expect(() => makeOverlay(null as unknown as SourceFile[])).toThrow(
      /array of source files/,
    );
    expect(() => makeOverlay([{ path: 'a.ts' } as SourceFile])).toThrow(
      /invalid source file/,
    );
    expect(() => makeOverlay([null as unknown as SourceFile])).toThrow(
      /invalid source file/,
    );
  });

  it('rejects too many files, duplicates, and oversized input', () => {
    const tooMany = Array.from({ length: 13 }, (_, i) => ({
      path: `f${i}.txt`,
      content: 'x',
    }));
    expect(() => makeOverlay(tooMany)).toThrow(/file count limit/);
    expect(() =>
      makeOverlay([
        { path: 'a.ts', content: 'one' },
        { path: 'a.ts', content: 'two' },
      ]),
    ).toThrow(/duplicate path/);
    expect(() =>
      makeOverlay([
        { path: 'a.txt', content: 'a'.repeat(MAX_BYTES) },
        { path: 'b.txt', content: 'b' },
      ]),
    ).toThrow(/aggregate size limit/);
    expect(() =>
      makeOverlay([{ path: 'huge.txt', content: 'a'.repeat(MAX_BYTES + 1) }]),
    ).toThrow(/size limit/);
  });

  it('rejects unsafe paths without echoing file contents', () => {
    const secret = 'SUPER_SECRET_PAYLOAD';
    const cases: Array<[string, RegExp]> = [
      ['', /non-empty/],
      ['/abs.ts', /relative POSIX/],
      ['../escape.ts', /traversal/],
      ['src/../a.ts', /traversal/],
      ['src/./a.ts', /traversal/],
      ['src\\a.ts', /relative POSIX/],
      ['src//a.ts', /relative POSIX/],
      ['src/a.ts/', /relative POSIX/],
      ['.git/config', /dot files/],
      ['src/.env', /dot files/],
      ['__MACOSX/a.ts', /metadata/],
      ['id_rsa', /private key/],
      ['certs/server.pem', /private key/],
      ['keys/app.KEY', /private key/],
      ['a'.repeat(257), /length limit/],
      ['has space.ts', /relative POSIX/],
      ['nul\0path.ts', /relative POSIX/],
    ];
    for (const [path, pattern] of cases) {
      try {
        makeOverlay([{ path, content: secret }]);
        throw new Error(`expected rejection for ${path}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        expect(message).toMatch(pattern);
        expect(message).not.toContain(secret);
      }
    }
  });

  it('rejects binary NULs without echoing content', () => {
    const secret = 'leak-me';
    try {
      makeOverlay([{ path: 'a.ts', content: `${secret}\0tail` }]);
      throw new Error('expected binary rejection');
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      expect(message).toMatch(/binary content/);
      expect(message).not.toContain(secret);
    }
  });
});

describe('executeTool', () => {
  let overlay: Overlay;

  beforeEach(() => {
    overlay = makeOverlay([
      { path: 'src/a.ts', content: 'hello world\nhello\n' },
      { path: 'empty.txt', content: '' },
    ]);
  });

  it('reads an existing file and reports a missing file', () => {
    expect(executeTool(overlay, call('read_file', { path: 'src/a.ts' }))).toBe(
      'hello world\nhello\n',
    );
    expect(executeTool(overlay, call('read_file', { path: 'empty.txt' }))).toBe(
      '',
    );
    expect(executeTool(overlay, call('read_file', { path: 'nope.ts' }))).toBe(
      'error: file not found',
    );
  });

  it('replaces a unique exact match and keeps original intact', () => {
    expect(
      executeTool(
        overlay,
        call('replace_text', {
          path: 'src/a.ts',
          before: 'world',
          after: 'bridge',
        }),
      ),
    ).toBe('ok');
    expect(overlay.current.get('src/a.ts')).toBe('hello bridge\nhello\n');
    expect(overlay.original.get('src/a.ts')).toBe('hello world\nhello\n');
  });

  it('treats dollar signs in replacement text as literals', () => {
    overlay.current.set('src/a.ts', 'value=x');
    expect(
      executeTool(
        overlay,
        call('replace_text', {
          path: 'src/a.ts',
          before: 'x',
          after: '$&$1',
        }),
      ),
    ).toBe('ok');
    expect(overlay.current.get('src/a.ts')).toBe('value=$&$1');
  });

  it('rejects missing, non-unique, and overlapping matches', () => {
    expect(
      executeTool(
        overlay,
        call('replace_text', {
          path: 'missing.ts',
          before: 'hello',
          after: 'x',
        }),
      ),
    ).toBe('error: file not found');
    expect(
      executeTool(
        overlay,
        call('replace_text', {
          path: 'src/a.ts',
          before: 'absent',
          after: 'x',
        }),
      ),
    ).toBe('error: replace_text found no match');
    expect(
      executeTool(
        overlay,
        call('replace_text', {
          path: 'src/a.ts',
          before: 'hello',
          after: 'x',
        }),
      ),
    ).toBe('error: replace_text match is not unique');
    overlay.current.set('src/a.ts', 'aaa');
    expect(
      executeTool(
        overlay,
        call('replace_text', {
          path: 'src/a.ts',
          before: 'aa',
          after: 'b',
        }),
      ),
    ).toBe('error: replace_text match is not unique');
    expect(overlay.current.get('src/a.ts')).toBe('aaa');
  });

  it('creates a new file and rejects an existing path', () => {
    expect(
      executeTool(
        overlay,
        call('create_file', {
          path: 'src/b.ts',
          content: 'new\n',
        }),
      ),
    ).toBe('ok');
    expect(overlay.current.get('src/b.ts')).toBe('new\n');
    expect(overlay.original.has('src/b.ts')).toBe(false);
    expect(
      executeTool(
        overlay,
        call('create_file', {
          path: 'src/a.ts',
          content: 'nope',
        }),
      ),
    ).toBe('error: create_file path already exists');
  });

  it('returns retryable errors for invalid calls and arguments', () => {
    expect(
      executeTool(overlay, {
        id: 'c1',
        name: 'read_file',
        arguments: '{',
      }),
    ).toBe('error: tool arguments must be a JSON object');
    expect(
      executeTool(overlay, {
        id: 'c1',
        name: 'read_file',
        arguments: '[]',
      }),
    ).toBe('error: tool arguments must be a JSON object');
    expect(
      executeTool(overlay, call('delete_file', { path: 'src/a.ts' })),
    ).toBe('error: unknown tool');
    expect(executeTool(overlay, call('read_file', { path: 1 }))).toBe(
      'error: read_file requires a string path',
    );
    expect(
      executeTool(
        overlay,
        call('replace_text', { path: 'src/a.ts', before: 'hello' }),
      ),
    ).toBe('error: replace_text requires string path, before, and after');
    expect(
      executeTool(
        overlay,
        call('replace_text', {
          path: 'src/a.ts',
          before: '',
          after: 'x',
        }),
      ),
    ).toBe('error: replace_text before must be a non-empty string');
    expect(executeTool(overlay, call('create_file', { path: 'n.ts' }))).toBe(
      'error: create_file requires string path and content',
    );
    expect(
      executeTool(
        overlay,
        call('create_file', { path: '.secret', content: 'x' }),
      ),
    ).toMatch(/^error: /);
    expect(
      executeTool(
        overlay,
        call('replace_text', {
          path: '../a.ts',
          before: 'hello',
          after: 'x',
        }),
      ),
    ).toMatch(/^error: /);
    expect(
      executeTool(overlay, call('read_file', { path: '../x.ts' })),
    ).toMatch(/^error: /);
    expect(executeTool(null as unknown as Overlay, call('read_file', {}))).toBe(
      'error: overlay is invalid',
    );
    expect(
      executeTool(
        { original: {}, current: {} } as unknown as Overlay,
        call('read_file', { path: 'src/a.ts' }),
      ),
    ).toBe('error: overlay is invalid');
    expect(executeTool(overlay, null as unknown as WorkerCall)).toBe(
      'error: tool call is invalid',
    );
    expect(
      executeTool(overlay, {
        id: 'c1',
        name: 'read_file',
        arguments: 1 as unknown as string,
      }),
    ).toBe('error: tool call is invalid');
  });

  it('rejects oversized tool arguments and mutation results', () => {
    expect(
      executeTool(overlay, {
        id: 'c1',
        name: 'create_file',
        arguments: `{"path":"n.ts","content":"${'a'.repeat(MAX_BYTES)}"}`,
      }),
    ).toBe('error: tool arguments exceed the size limit');

    const filled = makeOverlay([
      { path: 'a.txt', content: `x${'a'.repeat(MAX_BYTES - 1)}` },
    ]);
    expect(
      executeTool(
        filled,
        call('replace_text', {
          path: 'a.txt',
          before: 'x',
          after: 'yy',
        }),
      ),
    ).toBe('error: overlay exceeds the aggregate size limit');
    expect(filled.current.get('a.txt')?.startsWith('x')).toBe(true);
    expect(filled.current.get('a.txt')?.length).toBe(MAX_BYTES);

    expect(
      executeTool(
        filled,
        call('create_file', { path: 'b.txt', content: 'bb' }),
      ),
    ).toBe('error: overlay exceeds the aggregate size limit');
  });

  it('rejects create_file when the overlay already has 12 files', () => {
    const files = Array.from({ length: 12 }, (_, i) => ({
      path: `f${i}.txt`,
      content: 'x',
    }));
    const full = makeOverlay(files);
    expect(
      executeTool(
        full,
        call('create_file', { path: 'extra.txt', content: 'y' }),
      ),
    ).toBe('error: overlay exceeds the file count limit');
    expect(full.current.size).toBe(12);
  });

  it('rejects binary replacement and created content', () => {
    expect(
      executeTool(
        overlay,
        call('replace_text', {
          path: 'src/a.ts',
          before: 'world',
          after: 'x\0y',
        }),
      ),
    ).toBe('error: binary content is not allowed');
    expect(
      executeTool(
        overlay,
        call('create_file', { path: 'bin.ts', content: 'a\0b' }),
      ),
    ).toBe('error: binary content is not allowed');
  });
});

describe('patchFor', () => {
  it('returns an empty string when nothing changed', () => {
    const overlay = makeOverlay([{ path: 'a.ts', content: 'same\n' }]);
    expect(patchFor(overlay)).toBe('');
  });

  it('emits a git-applyable modification and reconstructs text', () => {
    const overlay = makeOverlay([
      { path: 'src/a.ts', content: 'hello world\n' },
    ]);
    executeTool(
      overlay,
      call('replace_text', {
        path: 'src/a.ts',
        before: 'world',
        after: 'bridge',
      }),
    );
    const patch = patchFor(overlay);
    expect(patch).toContain('diff --git a/src/a.ts b/src/a.ts');
    expect(patch).toContain('--- a/src/a.ts');
    expect(patch).toContain('+++ b/src/a.ts');
    expect(applyUnified('hello world\n', patch)).toBe('hello bridge\n');
  });

  it('records trailing newline additions and removals', () => {
    const overlay = makeOverlay([{ path: 'n.txt', content: 'hi' }]);
    overlay.current.set('n.txt', 'hi\n');
    const added = patchFor(overlay);
    expect(added).toContain('\\ No newline at end of file');
    expect(applyUnified('hi', added)).toBe('hi\n');

    overlay.current.set('n.txt', 'hi');
    overlay.original.set('n.txt', 'hi\n');
    const stripped = patchFor(overlay);
    expect(stripped).toContain('\\ No newline at end of file');
    expect(applyUnified('hi\n', stripped)).toBe('hi');
  });

  it('emits new-file headers, including empty files', () => {
    const overlay = makeOverlay([]);
    executeTool(
      overlay,
      call('create_file', { path: 'src/new.ts', content: 'hello' }),
    );
    executeTool(
      overlay,
      call('create_file', { path: 'empty.ts', content: '' }),
    );
    const patch = patchFor(overlay);
    expect(patch).toContain('diff --git a/empty.ts b/empty.ts');
    expect(patch).toContain('new file mode 100644');
    expect(patch).toContain('--- /dev/null');
    expect(patch).toContain('+++ b/src/new.ts');
    expect(patch).toContain('\\ No newline at end of file');

    const parsed = parsePatch(patch);
    expect(parsed).toHaveLength(2);
    const created = parsed.find(
      (entry) => entry.newFileName === 'b/src/new.ts',
    );
    const empty = parsed.find((entry) => entry.newFileName === 'b/empty.ts');
    expect(applyPatch('', created ?? '')).toBe('hello');
    expect(applyPatch('', empty ?? '')).toBe('');
  });

  it('sorts multi-file patches and skips unchanged files', () => {
    const overlay = makeOverlay([
      { path: 'b.ts', content: 'b\n' },
      { path: 'a.ts', content: 'a\n' },
    ]);
    overlay.current.set('b.ts', 'bb\n');
    overlay.current.set('a.ts', 'aa\n');
    const patch = patchFor(overlay);
    expect(patch.indexOf('a/a.ts')).toBeLessThan(patch.indexOf('a/b.ts'));
    overlay.current.set('a.ts', 'a\n');
    expect(patchFor(overlay)).toContain('b/b.ts');
    expect(patchFor(overlay)).not.toContain('b/a.ts');
  });

  it('throws a safe error for an invalid overlay', () => {
    expect(() => patchFor(null as unknown as Overlay)).toThrow(
      /overlay is invalid/,
    );
  });

  it('skips overlay entries whose current value is missing', () => {
    const overlay = makeOverlay([{ path: 'a.ts', content: 'a\n' }]);
    overlay.current.set('a.ts', undefined as unknown as string);
    expect(patchFor(overlay)).toBe('');
  });
});
