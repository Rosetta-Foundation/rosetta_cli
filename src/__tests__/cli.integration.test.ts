import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** Exercise the built binary, never an installed assistant or operator home. */
describe('CLI from a clean directory', () => {
  let home: string;
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [resolve(__dirname, '../../dist/index.js'), ...args],
      {
        cwd: home,
        env: {
          HOME: home,
          PATH: home,
          ROSETTA_WORKSPACE: home,
          ROSETTA_HANDOFF_READER: join(home, 'fixture'),
        },
        encoding: 'utf8',
        timeout: 5000,
      },
    );
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'cli-test-'));
    writeFileSync(join(home, 'codex'), '#!/bin/sh\nexit 31\n', { mode: 0o700 });
    writeFileSync(
      join(home, 'fixture'),
      `#!/bin/sh
echo '{"bookmark":"SYNTHETIC_ONLY","sources":{},"gaps":[]}'
`,
      { mode: 0o700 },
    );
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  test('preview works without running a host or reading history', () => {
    const result = run(
      'chat',
      '--host',
      'codex',
      '--rolling',
      '--resume',
      '--dry-run',
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('codex');
    expect(result.stdout).not.toContain('SYNTHETIC_ONLY');
    expect(existsSync(join(home, '.local'))).toBe(false);
  });

  test('explicit handoff is readable offline and never needs a host', () => {
    const result = run('resume', '--json');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).bookmark).toBe('SYNTHETIC_ONLY');
  });

  test('a native host can reopen this exact build from an empty workspace', () => {
    writeFileSync(
      join(home, 'codex'),
      `#!/bin/sh
case "$1" in
  *SYNTHETIC_ONLY*|*./rosetta*) exit 32 ;;
  *'node "$ROSETTA_CLI_ENTRY" resume --json'*) ;;
  *) exit 33 ;;
esac
exec "${process.execPath}" "$ROSETTA_CLI_ENTRY" resume --json
`,
    );
    const result = run('chat', '--host', 'codex', '--resume');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('SYNTHETIC_ONLY');
  });

  test('preserves a native failure and never falls back to another host', () => {
    expect(run('chat', '--host', 'codex').status).toBe(31);
    expect(run('chat', '--host', 'absent').status).not.toBe(0);
  });
});
