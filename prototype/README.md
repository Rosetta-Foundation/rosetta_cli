# Workspace launcher and Bridge reference implementation

This snapshot preserves the Python launcher separately from the TypeScript CLI.
Run `./rosetta` for Codex or `./rosetta chat` to choose a host.
Preview with `./rosetta hosts` or `./rosetta chat --host codex --dry-run`.
See [launch and handoff](READY-ROOM-RESUME.md) and [Bridge](bridge/README.md).
The original installation paths in those notes are examples. Rolling journals
are local plaintext. Bridge worker jobs are held in process memory.

## Usage

Run `python3 codex_usage.py` inside a Codex CLI command environment.
It uses CODEX_THREAD_ID and CODEX_HOME (default ~/.codex) to find the active
session. It prints only the latest Codex token and limit sample with reset times.
A missing field is unknown. The sample can lag the current turn. Cached input
is part of input. Session totals are cumulative and must not be summed across
samples. Account limits and balance cannot establish a per-turn charge.

Use `python3 codex_usage.py --last-turn` to measure how many model responses
a task needed and how many cached input, uncached input and output tokens
those responses used. This counts each response ID once per turn. It shows
the latest turn with valid records, possibly in progress. Incomplete or
invalid records are skipped. Older clients may lack these records. No
message text, identifiers or estimates of monetary cost are printed.

## Private deployment boundary

The handoff reader and Cursor continuity scripts are reference copies. No
sessions, private profile, original session identifiers, credentials, journals,
or keys are included. The example paths, scope, enrollment time and destination
are placeholders. The remote repository ID is deliberately invalid. One
private attachment exception has been removed. Never run backup jobs in a
checkout or install these templates as-is.

For an authorized deployment, keep handoff scripts in an owner-only directory
at ~/.local/share/rosetta/ready-room, with a private notebook and explicit
source mapping. Keep the backup scripts separate in a private directory.
Review enrollment, vault controls, exclusions, recipient, key recovery,
operator identity and pinned private target before initialization. The example
macOS jobs sample Cursor transcripts and evidence separately. Confirm both
health files, remote acknowledgement and a restore drill. This Cursor job does not
enroll Codex, rolling sessions or Bridge workers.

## Local checks

On macOS with Python 3, Node 22+, Bun and Homebrew age installed, run from here.

```sh
python3 -m unittest
(cd handoff && python3 -m unittest)
(cd cursor-continuity && python3 -m unittest)
(cd bridge && bun install --frozen-lockfile && bun run test)
```

## Synthetic Chronicle continuity

See [Conductor](../docs/conductor.md) for the local Codex app-server
rehearsal, MCP and trusted hook configuration. `./rosetta context status`
reports only enrollment and aggregate metrics. No real sessions are
enrolled by the launcher.

## Clock hooks

Use `./rosetta context clock-config --zone America/Chicago` to preview the
optional clock hooks. See [Temporal Loom](../docs/conductor.md#temporal-loom).
