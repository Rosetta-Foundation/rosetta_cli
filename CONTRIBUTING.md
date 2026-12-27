# Contributing

Thanks for helping promote the Rosetta CLI.

## Requirements

- Node.js `>=24.12`
- Bun 1.3+

Install from the committed lockfile:

```bash
bun install --frozen-lockfile
```

If `package.json` and `bun.lock` disagree, run `bun install` and commit
the updated lockfile.

## Checks

Run these before opening or updating a pull request:

```bash
bun run build
bun run test:coverage
bun run format:check
```

`test:coverage` enforces the Jest thresholds in `jest.config.js`.
`format:check` runs Prettier. Use `bun run format` to apply formatting.

## Developer Certificate of Origin (DCO)

Every commit must be signed off, certifying the
[Developer Certificate of Origin](https://developercertificate.org).

```bash
git commit -s -m "feat: your change"
```

That appends:

```text
Signed-off-by: Your Name <you@example.com>
```

Pull requests fail the DCO check until every commit carries a valid
sign-off. There is no CLA.

## Workflow

- Branch from up-to-date `main`: `f/short-description` or
  `b/short-description`.
- Use Conventional Commits.
- Open a pull request. Direct commits to `main` are out of scope for
  ordinary product work.
- Keep documentation in the same change when behavior, architecture,
  CLI, storage, or privacy boundaries change.

## Synthetic fixtures

Tests use synthetic fixtures only.

- Use a temporary home, workspace, and `PATH`.
- Install fake host executables. Do not invoke installed assistant
  binaries.
- Point `ROSETTA_HANDOFF_READER` at a fixture executable that returns a
  synthetic Handoff DTO.
- Keep fixture text invented. Do not copy live conversations, exports,
  journals, or operator environment details into the repository.
- Do not commit `*.sqlite*`, `*.db`, `*.jsonl`, logs, or `.env*` files.
- Dry-run and discovery tests must show that hosts stay idle and that
  private fixture tokens stay out of stdout.

Live host runs are outside the automated suite until
[docs/parity.md](docs/parity.md) records verified evidence.

## Transcript backup tests

Run `cd prototype/cursor-continuity && python3 -m unittest` on macOS with
Homebrew age. Use synthetic session metadata and throwaway identities only.
Keep real scopes, recipients, keys, outboxes and logs outside the checkout.

## Default host

Test empty arguments against `chat --host codex` with synthetic hosts.
Keep explicit `chat` interactive and preserve missing-host failures.

## Bridge discovery

Run `python3 -m unittest test_shared_config` from `prototype/bridge` for
the offline project config tests. Keep generated machine paths out of Git.

Test both Bridge routes offline from `prototype/bridge` with
`bun install --frozen-lockfile` and `bun run test`. Keep the public
configuration limited to the documented fields.

## Usage measurement

Run `cd prototype && python3 -m unittest test_codex_usage` for the local token
report. Use synthetic fixtures and keep real session data outside the repo.

## Conductor checks

Run `cd prototype && python3 -m unittest test_conductor test_conductor_mcp`.
Set `SYNTHETIC_CHRONICLE_CLI` to a trusted absolute built Chronicle
`dist/bin/cli.js` for the real engine test. Use the
[host rehearsal](docs/conductor.md) to verify hook delivery and MCP.
Keep the fixture home separate from any personal source or backup.

## Temporal Loom

Run `python3 -m unittest test_temporal_loom` from `prototype`. Verify
the host contract with the [isolated rehearsal](docs/conductor.md#temporal-loom)
and a built Chronicle engine. Keep tests independent of personal sessions.

## Private paired recall pilot

The Python prototype supports [two explicitly authorized Codex sessions](docs/conductor.md#two-private-codex-sessions).
Full local file capture and bounded model delivery are separate actions.
The TypeScript CLI and synthetic defaults are unchanged. Use synthetic data only in tests.

## Desktop companion

Keep the CLI entry points in the handler, service and repository layers.
Keep resource files alongside the Python companion in `prototype/loom`.
Run the synthetic checks from the prototype directory.

```sh
cd prototype
python3 -m unittest loom.test_projects loom.test_server
node --test loom/test_rooms.cjs loom/test_access.cjs
```

Use disposable sources and mocked app launches. Cover duplicate titles,
project identity, consent changes, stream and detail reads, and the
separation of the catalog from the timeline. Never commit real settings,
transcripts, tickets or screenshots of live rooms.

## Windows bootstrap and archive review

Use synthetic conversation mappings only. Run the archive tests with
`bun run test -- archive`. For the Windows smoke test use a clean Windows
runner and `./bootstrap/test-windows.ps1 -Revision <published-commit-sha>`.
It downloads source and verified runtimes and uses a harmless host stub.
Check both launchers, refusal on an occupied directory and note preservation.
Run a separate interactive check before claiming live login or billing parity.
Keep the first-run guide synchronized with prompt, storage and account changes.
