# @rosetta-foundation/cli

Local-first command line for Rosetta conversations, context, and recovery.

This package promotes the prototype CLI to TypeScript using Handler /
Service / Repository and InversifyJS. The core command interface follows
the prototype, with three environment variables for workspace, storage,
and the optional handoff reader. The desktop commands launch a bundled macOS companion. Live host parity is unverified. See
[docs/parity.md](docs/parity.md).

The selected host keeps its native permissions and billing. Rolling chat
sends a bounded selected context on stdin. Journals are local plaintext.
`--rolling` and `--resume` are explicit consent flags.

A locked desktop tab needs a fresh launch. See [session recovery](prototype/loom/README.md#privacy-and-lifetime).

## Windows quick start

Use a regular PowerShell window on x64 or ARM64 Windows with internet access
and either native Claude Code or WinGet. Review [the installer](bootstrap/windows.ps1)
and [the first-run guide](bootstrap/windows/START.md) before running code.
This command resolves the current main commit once. For a reviewed build,
replace the first expression after `$r=` with its quoted full commit SHA.

```powershell
$r=(irm https://api.github.com/repos/Rosetta-Foundation/rosetta_cli/commits/main).sha; & ([scriptblock]::Create((irm "https://raw.githubusercontent.com/Rosetta-Foundation/rosetta_cli/$r/bootstrap/windows.ps1"))) -Revision $r
```

The installer builds the CLI from that revision with a frozen lockfile and
disabled install scripts, checks Node and Bun downloads against pinned SHA-256
hashes, and keeps a private Node runtime. If needed it asks WinGet to install
Claude Code for the current user. It previews the launch without signing in or
calling a model. The default folder is `$HOME\Rosetta`. Append
`-Destination "$HOME\RosettaPilot"` for a separate installation.

Open **History.cmd** for an optional offline ChatGPT export search or
**Rosetta.cmd** for an interactive Claude Code session. Check your account
and plan before use. You can also run `rosetta archive` in a private terminal
from any project with an existing plain `CHRONICLE.md`. It accepts no
arguments. [From export to first reviewed note](bootstrap/windows/START.md)
covers privacy, limitations, source references and removal.

## Developer requirements

- Node.js `>=24.12`
- Bun 1.3+

## Setup

```bash
bun install --frozen-lockfile
bun run build
bun run test:coverage
bun run format:check
```

`bun install --frozen-lockfile` installs the versions recorded in
`bun.lock` and fails if `package.json` and the lockfile disagree.

After `bun run build`, run `node dist/index.js hosts` from this checkout.
Use `node dist/index.js` in place of `rosetta` below to test this build
without replacing any installed launcher.

## Commands

Run `rosetta` for `rosetta chat --host codex`. Use `rosetta chat` for the
host menu. Neither command loads a private handoff by default.

```text
rosetta
rosetta hosts
rosetta bridge --private
rosetta loom --private
rosetta bridge --stop
rosetta chat [--host NAME] [--model NAME] [--resume] [--dry-run]
             [--rolling] [--session ID] [--window-bytes N]
rosetta history SESSION [--turn N]
rosetta resume [--json] [--before TOKEN]
```

| Host name | Executable |
| --------- | ---------- |
| `cursor`  | `agent`    |
| `codex`   | `codex`    |
| `claude`  | `claude`   |

`hosts` lists local executables and does not start them. Discovery is not
proof of login or plan coverage. Host lookup uses absolute `PATH`
entries. A missing selected host fails; the CLI does not fall back to
another host.

`chat` without `--host` needs an interactive terminal. `--model` requires
`--host` and a host-native model name. `--dry-run` prints the launch
preview and does not start a host or write a journal.

`--session` and `--window-bytes` require `--rolling`. `--session`
requires `--host` and cannot be combined with `--resume`.
`--window-bytes` is 4096–262144 UTF-8 bytes (default 32768).

Interactive `chat --resume` sends a fixed cue to the selected host. The
cue does not include private handoff contents. The CLI sets the child
environment variable `ROSETTA_CLI_ENTRY` to its own absolute entry point.
The host needs this variable and permission to invoke Node for retrieval.
If either is unavailable, the host should report the gap, not run a
workspace-relative script.

`history` reads a local rolling session offline and prints JSONL. It does
not start a host.

`resume` reads the optional handoff reader. `--before` requires `--json`.
JSON output is a Handoff DTO: `bookmark`, `gaps`, and `sources`.

## The Bridge and Temporal Loom

Run `node dist/index.js bridge --private` in a private terminal on macOS.
Select **Open the Loom** to see authorized primary sessions, or run
`node dist/index.js loom --private`. Choose a project to filter the chart,
stream and latest pointers together. Use `node dist/index.js bridge --stop`
to end the login-session server for both views.

The launcher needs Python 3.9+, Node and a graphical macOS login.
The timeline needs an existing Fleet and Chronicle installation.
Desktop commands start no model workers. See the
[desktop guide](prototype/loom/README.md) for setup and limits.

## Environment

| Variable                 | Default                               | Role                              |
| ------------------------ | ------------------------------------- | --------------------------------- |
| `ROSETTA_WORKSPACE`      | current directory                     | Working directory for host launch |
| `ROSETTA_STORAGE`        | `~/.local/share/rosetta/cli/sessions` | Rolling session journals          |
| `ROSETTA_HANDOFF_READER` | unset                                 | Optional absolute executable      |
| `ROSETTA_DESKTOP_PYTHON` | `/usr/bin/python3`                    | Absolute desktop interpreter path |

`ROSETTA_STORAGE` is new isolated storage. The CLI does not migrate
prototype journals automatically.

When set, `ROSETTA_HANDOFF_READER` must be an absolute executable. It
accepts `--json` and optional `--before TOKEN`, and writes a Handoff DTO
on stdout.

## Consent and local data

`--rolling` starts Rosetta-managed text chat and stores local plaintext
history. It requires an interactive terminal. Each submitted message can
incur host charges, just as a native host session can.

`--resume` requests private context. Combined `--rolling --resume` loads
the handoff into the rolling session after the operator has opted in.
`--dry-run` can preview that launch without reading history.

Rolling commands: `/window`, `/show N`, `/pin N`, `/unpin N`, `/retry`,
`/skip`, `/quit`. Use `//` to send a leading slash.

Each rolling request includes the current message plus a bounded
selection of recent turns, pins, and older excerpts. Original journal
rows stay intact. Failed host requests pause; `/retry` may bill again.

Treat `ROSETTA_STORAGE` as sensitive local plaintext. Keep the directory
owner-only.

## Architecture

TypeScript follows Handler → Service → Repository with InversifyJS.
`src/index.ts` is the composition root. Boundary types live in
`src/types.ts`. Tokens live in `src/tokens.ts`.

The host boundary is recorded as a proposed decision in
[docs/ADR-0001-host-boundary.md](docs/ADR-0001-host-boundary.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Changes land through a pull
request. Every commit needs a DCO sign-off (`git commit -s`).

## Optional Codex transcript backup

The [operator guide](prototype/CODEX-BACKUP.md) covers a separate macOS job
for explicitly scoped Codex CLI and editor rollouts. It uses an encrypted
outbox and a dedicated private Git branch. Installing the CLI does not
install the job. Raw rollouts can include prompts, attachments embedded in
messages, tool output and secrets.

## Bridge discovery

For shared daemon sessions, see [project Bridge setup](prototype/bridge/README.md#shared-codex-sessions-on-macos).

The [prototype Bridge](prototype/bridge/README.md) exposes a read-only
`get_bridge_info` tool for worker route discovery. It starts no model job.

## Usage measurement

The prototype supports a local [per-turn token report](prototype/README.md#usage)
for measuring repeated context.

## Shared Living Context

The [Conductor guide](docs/conductor.md) covers a synthetic, opt-in
Chronicle integration for the Python launcher. Run
`prototype/rosetta context demo --engine /absolute/path/to/dist/bin/cli.js`
with a built Chronicle CLI and Codex installed. This uses a throwaway
profile and a loopback model stub. Normal startup has no new enrollment.

## Temporal Loom

The workspace prototype can add a clock to Codex prompts with independent
elapsed and local calendar differences. See [setup and rehearsal](docs/conductor.md#temporal-loom).

## Private paired recall pilot

The Python prototype supports [two explicitly authorized Codex sessions](docs/conductor.md#two-private-codex-sessions).
Full local file capture and bounded model delivery are separate actions.
The TypeScript CLI and synthetic defaults are unchanged. Use synthetic data only in tests.
