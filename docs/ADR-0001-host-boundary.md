# ADR-0001: Host boundary

**Status:** PROPOSED

**Date:** 2026-12-19

## Context

The prototype CLI launches a selected local chat host and, in rolling
mode, owns the conversation journal. The TypeScript promotion keeps that
split: Rosetta owns mechanism around launch, consent, bounded context,
and local storage. The host owns model execution, native permissions,
and billing.

The selected host is a policy choice. A session ID is not a host.

## Decision

Rosetta discovers and launches one selected host. It does not replace
that host's permission model.

1. **Discovery.** `hosts` reports whether `agent`, `codex`, or `claude`
   is present on absolute `PATH` entries. Presence is not proof of login.
2. **Launch.** Interactive `chat` starts the mapped executable in
   `ROSETTA_WORKSPACE` (default: current directory). Exit status comes
   from that process. A missing host fails. The CLI does not fall back
   to another host.
3. **Rolling stdin.** Rolling chat starts the host in a non-interactive
   print mode and writes the bounded selected context to stdin. Message
   text stays off argv.
4. **Consent.** `--rolling` stores local plaintext history and requires
   an interactive terminal. `--resume` requests private context.
   Combined `--rolling --resume` includes the handoff only after that
   opt-in. `--dry-run` previews without starting a host or writing a
   journal.
5. **Handoff reader.** `ROSETTA_HANDOFF_READER` is optional. When set, it
   is an absolute executable that accepts `--json` and optional
   `--before TOKEN` and writes a Handoff DTO (`bookmark`, `gaps`,
   `sources`). Interactive `chat --resume` sends a fixed cue and does
   not place private handoff contents on argv.
6. **Storage.** Rolling journals live under `ROSETTA_STORAGE` (default
   `~/.local/share/rosetta/cli/sessions`). This store is isolated. The
   CLI does not migrate prototype journals automatically.
7. **Terminal.** Rosetta owns stdin only while it has the floor. After
   host selection, stdin is released so the native host can use the TTY.
   Rolling mode requires a TTY. Rosetta strips terminal control characters
   from its own text output; native hosts control their own display.

## Consequences

- Host billing applies in both modes. Native launches inherit the host's
  interactive tools and permissions; rolling calls use host-specific
  non-interactive options.
- Rolling mode trades native host interactivity for a local journal and
  a bounded prompt.
- Cutover can proceed without rewriting prototype journals, because the
  new storage path is separate.
- This decision stays PROPOSED until implementation and parity evidence
  are reviewed. See [parity.md](parity.md).

## Out of scope

- Choosing a default host for an operator
- Encrypting local journals
- Automatic import of prototype sessions
- Live claims that TypeScript launch flags already match every host

### Operator-managed Codex backup

An explicitly installed sampler may copy native rollouts to a separate
encrypted branch. The launcher never enables it. Capture consent, retention
and recovery are independent of permission to send context to a model.
Restoring transcript bytes does not recreate a running host or worker.

## Default host

Empty arguments select `chat --host codex` at the parser boundary. The
existing launch path owns workspace and permission settings. A missing
Codex executable remains an error. Explicit `chat` keeps the menu.

## Bridge discovery

A trusted project may register the Cursor Bridge for daemon-backed Codex.
Codex owns thread locks and approvals. The prototype helper never edits
global trust or takes over a running thread.

Bridge startup instructions describe the configured provider. The read-only
`get_bridge_info` response uses a separate public data structure. Credentials,
paths, environment variables and conversation content stay private.

## Usage measurement

The optional per-turn report counts existing local response records and
prints aggregates only. It performs no inference and creates no new journal.

## Optional Chronicle delivery in the prototype

Keep the host in charge of session lifetime and hook trust. Command hooks
can supply a bounded view even during MCP startup. A separate local stdio
tool uses the same retrieval code for refresh. The worker Bridge receives
no context. Discover sessions from scoped Chronicle evidence and use the
host's session ID only for consumer isolation and self-exclusion. Avoid
unscoped thread enumeration, transcript reads and history mutation.
[Conductor](conductor.md) is limited to synthetic fixtures.

## Clock observations

The prototype observes host prompt and stop times locally. Chronicle
computes the [temporal frame](conductor.md#temporal-loom) from explicit
instants. Enabling clocks grants no additional evidence access.

## Private paired recall pilot

The Python prototype supports [two explicitly authorized Codex sessions](conductor.md#two-private-codex-sessions).
Full local file capture and bounded model delivery are separate actions.
The TypeScript CLI and synthetic defaults are unchanged. Use synthetic data only in tests.

## Private desktop companion

The Bridge is an explicit desktop command. It uses its own repository
and never routes through a chat host, a worker bridge or the handoff
reader. The TypeScript handler parses a fixed action. The service checks
the platform, interpreter path and interactive consent. The repository
invokes the bundled Python companion with fixed arguments. Only launch
success or a generic error crosses back to the CLI.

The companion owns the login-session server, browser ticket, desktop
allowlist and source access. The home page requests the catalog only.
The timeline requires the intersection of Fleet and Chronicle scope on
every read. An account, consent or binding change during a read invalidates
the result. The client receives room pointers and source references, with
exchange text requested on selection. The browser never supplies a local
file path for execution. Desktop settings remain outside the checkout.

A rejected desktop credential clears the current view. A fresh launch exchanges a one-use ticket, including when the browser reuses a tab. A transient source failure keeps the session for retry.

## Windows and reviewed exports

Windows host discovery adds the native .exe suffix. Launch remains direct,
without command interpreter fallback. The Windows installer previews the
host and installs independent project templates. Its subscription launcher
checks common auth overrides but cannot establish actual billing.

The archive command uses a separate service with terminal and filesystem
access only. No host, handoff, network, worker, journal or background import
is involved. An explicit SAVE appends a user-written line and a source
locator to an existing project notebook. The project assistant can read
this file. Exported text stays outside the project and is untrusted.
