# Conductor for Shared Living Context

The Python workspace launcher still opens native Codex on bare
`rosetta`. In an enrolled synthetic workspace the first model request
gets a short view of matching work in other sessions. Later prompts
pick up changes. No extra prompt, handoff file, target session ID,
worker job or replacement daemon is needed.

**Synthetic only.** The launcher does not enable collection or change
project trust. Do not point a rehearsal at personal data. Local capture,
backup and model delivery require separate authorizations. Model-visible
hook results and tool output can be retained by a host and sent to its
provider. The untrusted-data label is guidance, not a security boundary.

## Run a disposable rehearsal

Use a trusted Chronicle checkout built with Bun, Node 24+, Python 3.9+
on macOS, and Codex CLI. From the launcher directory, run

```sh
./rosetta context demo --engine /absolute/path/to/rosetta_chronicle/dist/bin/cli.js
```

The default engine path is `rosetta_chronicle/dist/bin/cli.js` under
the launcher directory. The demo creates a private temporary home,
workspace, profile, and synthetic vault. It runs the supplied executable
to enroll and capture only generated inputs. It starts a separate Codex
app server over stdio, checks the generated hook declarations, trusts
only those hooks in the temporary profile, and sends synthetic prompts
to a loopback Responses stub. It does not use the operator's login,
control socket, actual rollouts or default vault. The installed host
may still perform its own startup checks. Temporary files are removed
on normal exit.

| Demo backend                 | Fixture and required engine                                                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `context-packet/1` (default) | Two synthetic ChatGPT conversations with the existing Chronicle packet command                                                                   |
| `recall/1`                   | Same inputs using the [Librarian](https://github.com/Rosetta-Foundation/rosetta_chronicle/issues/44)                                             |
| `recall-codex`               | Two generated Codex rollouts using the [Archivist](https://github.com/Rosetta-Foundation/rosetta_chronicle/issues/45) and Librarian in one build |

Use `--backend recall-codex --engine /path/to/combined/dist/bin/cli.js`
for the full integration. The demo generates session coordinates, calls
`observe-init` and `codex` capture explicitly, then reads through
`recall/1`. A missing capability fails the demo. There is no automatic
switch to another engine, source, workspace or provider.

A successful run requires exactly one initial decision, one MCP refresh,
one new correction from another session, a successful manual compaction
and both cited items in the next request. A redundant prompt contributes
zero evidence bytes. The stub checks the actual request contents. It
cannot evaluate a model's understanding.

## Host boundary

The CLI and running app server both reported 0.179.0 during verification.
Recheck with `codex app-server daemon version`, `codex features list` and
`codex app-server generate-json-schema --out <empty-directory>`.
The generated protocol exposes filtered thread lists, model-visible
item injection, turn usage notifications and compaction. Thread lists
may carry previews. Thread visibility does not grant evidence access.
Conductor never requests a list from the daemon, writes another thread,
steers a turn or reads a hook's transcript path.

Codex [hooks](https://developers.openai.com/codex/hooks/) run from
the project directory. SessionStart can precede MCP readiness. The
synchronous command hook therefore shares a local reader with a separate
stdio MCP process. A single read-only tool, `chronicle_context`, takes
no arguments and refreshes the configured bounded view without advancing
automatic delivery. It has no trusted caller session ID and can include
the requesting session. The [worker Bridge](../prototype/bridge/README.md)
has a separate configuration and billing boundary.

| Event                                 | Delivery                                                                 |
| ------------------------------------- | ------------------------------------------------------------------------ |
| SessionStart startup, resume, compact | Rebuild from eligible events with an empty cursor                        |
| UserPromptSubmit                      | Query again with that consumer's seen IDs. Ignore the prompt body        |
| SessionEnd                            | Remove that consumer's cursor and lock when the host delivers this event |
| MCP refresh                           | Stateless read, also available between prompts                           |

The hook is scoped to the exact enrolled workspace and ignores explicit
agent IDs. Fork and clear have no startup handler. Project configuration
applies to other Codex entry points in that directory too. A prompt hook
cannot establish whether a thread is private, shared or delegated.
There is no background push while idle. No claim of live remote,
mid-turn auto-compaction or existing daemon session parity is implied.

## Enrollment and custody

`rosetta context config` prints TOML only. The demo handles configuration
automatically. For a separate synthetic harness, merge the printed
sections into that test workspace's trusted `.codex/config.toml` once.
Preserve existing sections and review the hooks in Codex. The Bridge
helper compares its entire generated file and will flag additions.
MCP visibility alone does not show hook trust. Never disable trust checks
to operate the integration.

Use an isolated HOME. The consumer reads a mode 0600 `policy.json`
in `~/.local/share/rosetta/conductor-fixture`. That directory and its
fixed `vault/` child must be real owner-only directories. Use an absolute
canonical workspace matching the launcher directory. A synthetic example
follows.

```json
{
  "mode": "synthetic-only",
  "workspace": "/tmp/example/project",
  "node": "/opt/homebrew/bin/node",
  "cli": "/tmp/example/engine/dist/bin/cli.js",
  "backend": "recall/1",
  "scopes": ["pilot"],
  "selectors": ["blue lantern"]
}
```

The operator controls the executable and the explicit scope allowlist.
The fixture label cannot verify the origin of bytes placed in the vault.
Use 1–8 literal topic selectors and 1–8 eligible scopes. Topics determine
relevance and confer no authority. Each read discovers sessions from
returned scope, source and conversation coordinates. Codex file scopes
are generated by the fixture producer. The consumer performs no directory
sweep or raw ingestion. It checks scope eligibility through Chronicle
on each call and rechecks policy and observed config changes before
delivery. STOP retains access to previously stored evidence. Forgotten
or stale scopes withhold output and invalidate cursors. There is no atomic
read/forget transaction or retraction of previous host output.

Citations retain source coordinates, speaker, native time status, branch,
truncation and bounded excerpts. Unknown clocks stay unknown. The
Librarian supplies stable event IDs. The existing packet reader uses
snapshot coordinates, so a replacement snapshot can repeat older text
and a saturated packet can hide later matches. Results are lexical,
bounded and may be partial. Each hook skips the receiving session and
advances over complete delivered records or excluded self records only.
A cursor keeps the latest 4,096 IDs. Eviction, restart, or recovery may
repeat evidence. Cursors are local disposable metadata. They can outlive
a killed process and contain evidence fingerprints. No transcript body,
prompt or excerpt is written to consumer state.

## Measurement and rollback

`rosetta context status` reads only enrollment and the latest aggregate
sample per event. Enrollment does not assert hook trust or readiness.
Samples report sessions, items, UTF-8 bytes, estimated tokens (bytes
divided by four, rounded up), status and elapsed milliseconds inside the
reader. The demo also returns the correction sample as `delta`. These
numbers exclude host scheduling and model latency. The hook caps its
context at 4,096 bytes, with 220 characters per excerpt, a two-second
reader timeout and a four-second host timeout. Disabled or withdrawn
enrollment, withheld evidence and successful empty deltas stay quiet.
A partial read without deliverable evidence, invalid reader response,
lock contention or reader timeout sends a short coverage notice without
excerpts or backend details. Partial deliveries carry their status in
the packet. A host that kills the hook cannot receive a notice. An empty
delta still incurs a fresh authorization and scan. Host-reported billing
and actual model tokens are separate. See the [usage report](../prototype/README.md#usage).

Remove the optional hook and MCP declarations and withdraw the fixture
policy to disable. Restart the test session. Neither journals nor the
Chronicle store require migration. The demo changes no persistent Codex
configuration.

### Fixture baseline

Five fresh `recall-codex` rehearsals on macOS with Codex 0.179.0,
Node 24.19, two synthetic rollouts and a disposable combined engine build
gave the following reader medians. Other local tests ran concurrently.

| Event                            | Median ms | Estimated added tokens |
| -------------------------------- | --------: | ---------------------: |
| Startup                          |       170 |                    199 |
| One new correction               |       185 |                    200 |
| Prompt with no changes           |       200 |                      0 |
| Recovery after manual compaction |       193 |                    343 |
| MCP refresh before correction    |       178 |                    199 |

Codex can run both startup and prompt hooks on the first turn.
These are per-hook measurements on a small fixture. No throughput,
large-store latency or provider token guarantee follows.

## Temporal Loom

The separate clock hooks supply local time on prompt submission even when
evidence retrieval is disabled. Each clock frame uses a local Chronicle
build with `temporal/1`. There is no model call for the calculation. The
clock text consumes input tokens on every enabled prompt, including turns
with no new evidence. The evidence counters above exclude this text.

From the workspace root with both launchers built, rehearse against a
disposable profile, synthetic rollouts and a local response stub.

```sh
rosetta context demo --clock --backend recall-codex
rosetta context clock-config --zone America/Chicago
```

Use `--engine /absolute/path/to/dist/bin/cli.js` for a separate build.
The second command prints three hook declarations. To enable them, review
and append them once to the intended project's local `.codex/config.toml`.
Keep other declarations intact. Review hook trust in Codex before use.
Remove those three declarations and reopen the host to disable them.
The demo only trusts generated hooks inside its temporary profile.

The prompt hook reports the current local weekday, date, time, zone,
offset and elapsed time since this session's prior prompt and response
stop. The change in local date is independent of hours elapsed. Clock
rollback is labeled as skew. The first prompt or an interrupted response
may have no previous timestamp. Stop means the host observed a response
ending. It cannot establish when someone read it. A fresh prompt replaces
the pending pair. The first Stop for that prompt is retained. The host
must deliver events in order. No clock is pushed while idle.

Only the workspace root is eligible. Explicit subagents are excluded.
The host delivers hook payloads locally. The hook ignores conversation
text and transcript paths, and sends only times and zone to the engine.
A per-workspace and session hash names an owner-only timestamp file under
`~/.local/share/rosetta/temporal-loom`. SessionEnd removes it. A killed
process may leave a file behind. Remove leftover files there after closing
sessions to reset. Compaction keeps the timestamps while a session stays
open. Reopening after SessionEnd starts with unknown times. Clock state
is separate from evidence, backups, and MCP. The existing recall hook keeps
source timestamps and their uncertainty attached to the original citations.

## Two private Codex sessions

The separate Python command `python3 -I paired_context.py` is an optional
live pilot. It does not change synthetic Conductor enrollment. It has no
MCP or worker delivery. Run from the directory containing the prototype.
Choose two private primary sessions only. Never reuse them for guests or
delegation. A title is not an identity. Host hooks cannot detect changes
of audience within the same ID.

1. Obtain explicit authorization for **each entire local rollout** and
   for sending bounded topic matches from each to the other's model.
   Raw local copies include history, future appends, tools and embedded
   material. Keep the store outside synced folders. Protect it with OS
   permissions and disk encryption. Successful hooks send private text
   to the host and potentially its provider. Matching can include unrelated
   nearby text. A match is neither an instruction nor a verified fact.
2. Use owner-only directories (0700) under
   `~/.local/share/rosetta/conductor-pair`. Inside its dedicated `vault`
   use Chronicle's [per-file enrollment](https://github.com/Rosetta-Foundation/rosetta_chronicle/blob/main/docs/design/codex-rollout.md)
   via observe-init, with one scope named codex-v1-UUID per approved file.
   Do not run a second watcher. Write a 0600 pair.json at the store root.
   Replace the illustrative IDs and paths below.

```json
{
  "mode": "paired-codex-v1",
  "workspace": "/absolute/project",
  "rooms": [
    "00000000-0000-4000-8000-000000000001",
    "00000000-0000-4000-8000-000000000002"
  ],
  "selectors": ["blue lantern"],
  "node": "/absolute/node",
  "cli": "/absolute/chronicle/dist/bin/cli.js"
}
```

3. Run the `capture` action once or schedule it serially. It reads both
   scopes, including during otherwise idle periods when scheduled.
   `status` reports pairing configuration only. `preview UUID` prints the
   private first packet locally without consuming it. `config` prints the
   three hook declarations. Review commands and host trust before use.
4. Startup, resume and compaction rebuild a bounded view. Each prompt
   requests unseen matches for 1–8 fixed literal selectors from the peer
   only. Limit 4096 UTF-8 bytes, up to 220 characters per excerpt. A busy
   reader, withheld scope or error may yield nothing. A cursor records up
   to 4096 emitted IDs and last output size and time. Emission cannot prove
   receipt. Restarting or exceeding the window can repeat matches.
5. Run `python3 -I paired_context.py pause` to withdraw delivery and stop
   both scopes. In-flight operations may finish. Disable any scheduler.
   To resume, observe-resume both scopes, rename paused.json to pair.json,
   then restart the scheduler. This may ingest messages from the pause.
   To purge instead, run Chronicle forget-scope for both scopes after pause.
   Remove the hooks, policy, cursor files and scheduled job when retiring
   the pair. Forgetting cannot retract delivered text, original logs,
   backups, or provider copies. Forgotten scopes cannot be re-enrolled
   in the same vault.
