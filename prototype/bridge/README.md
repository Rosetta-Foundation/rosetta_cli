# Rosetta Bridge

Keep one interactive Codex conversation and delegate coding tasks to Grok 4.7
via Cursor or the direct Grok API. The lead reviews patches, edits the real
workspace, runs checks and reports back in the same chat. Workers receive
virtual text files the lead supplies, not a checkout.

## Session discovery

Check `get_bridge_info` before the first delegation. The MCP instructions also
announce the route. This reads launch settings locally, without contacting a
provider, sending a task, or disclosing keys, environment variables or paths.
It cannot confirm authentication, remaining quota or actual charges. If the
route differs from the requested one, stop before sending anything. Restart
the Bridge after rebuilding to load a new tool list.

## Start

Requires Node 22+, Bun 1.3+, a Codex login and one of the worker accounts
below. Install once from this directory:

```sh
bun install --frozen-lockfile
bun run build
```

### Shared Codex sessions on macOS

For phone and desktop continuity, use plain `codex` or `codex resume <id>`
at the workspace root. The explicit `rosetta chat --bridge` launcher runs
with `--no-daemon` and cannot take over a thread held by the shared daemon.
Keep that launcher for isolated sessions. Never delete a live lock.

After the build, use a signed-in Cursor CLI and an existing
`~/.config/rosetta/bridge-delegation.json` with `workspace` set to the
absolute workspace root and `cursorTeamId` set to the intended numeric ID.
This opt-in makes the server available to Codex in the project, including
private sessions. It leaves delegation preferences and host approvals alone.
Keep private material out of worker inputs. Cursor overages can apply.

From the root containing `rosetta` and `bridge/`, run

```sh
python3 -I bridge/shared_config.py --print
python3 -I bridge/shared_config.py --install
python3 -I bridge/shared_config.py --check
codex mcp list
```

The helper checks the active team without a model job. It creates a new
`.codex/config.toml` only. If one exists, review and merge the printed
section manually. The check compares the whole generated file. Keep it
local. Review the project before trusting it in Codex, as trust enables
other project settings too. The helper never changes trust.

Start or resume from the root, inspect `/mcp` and verify `get_bridge_info`
reports Cursor and the pinned team. A lazy server may start on first use.
A missing server does not block Codex. Worker job handles are process-local.
After changing Node, agent paths or teams, review a fresh preview and update
the section. Remove the section to opt out and reopen Codex.

### Cursor team

Use the signed-in `agent` CLI, not the `grok` executable. Verify the selected
team and its [plan limits](https://docs.grok.com/build/agents-window/account/teams/pricing).
No API key is needed. The offline preview uses a placeholder team ID.

```sh
command agent team list
rosetta chat --bridge --workers cursor --model gpt-6.3-astra --dry-run
rosetta chat --bridge --workers cursor --model gpt-6.3-astra
```

Cursor runs Grok 4.7 Extra High Fast. The launcher displays the active team,
and the Bridge rechecks its ID before every CLI prompt. If the team changes,
restart the session. Don't switch teams during an invocation. Included usage
depends on your seat and remaining allowance; **overage charges can apply**.
Set spending controls in Cursor. The Bridge cannot enforce included-only usage.

### Direct xAI

`--workers xai` is also the original `--bridge` default if you omit
`--workers`. It uses Grok 4.7 Extra High on the [Grok Console team](https://console.x.ai)
owning the key. This is separate API billing, not Cursor included usage.
Neither route retries through the other.

For a live session in zsh, use a trusted terminal. Only paste the key at the
hidden prompt. If a secret manager already supplies `XAI_API_KEY`, just run
the `rosetta` command. Do not use a Cursor team reporting key.

```zsh
(
  read -rs 'XAI_API_KEY?Grok API key: ' || exit 1
  echo
  export XAI_API_KEY
  rosetta chat --bridge --workers xai --model gpt-6.3-astra
)
```

Omit `--model` for your Codex default. The launcher registers the local Node
server via session-only Codex options. It does not change saved logins or
global MCP settings. In xAI mode the key is in
the environment of the launched Codex process, not on its command line; only
use trusted hosts, plugins and workspaces. `--resume` and `--rolling` are
incompatible with `--bridge`.

The [interactive approval preference](../READY-ROOM-RESUME.md#interactive-approval-preferences)
applies to the Codex lead. `--approval ask` requests confirmation for
`spawn_agent`, `send_message` and `cancel_agent`. `--approval auto` and
`--yolo` pre-approve Bridge tools, including sending source and potentially
billable requests. `auto` keeps Codex workspace-sandboxed; YOLO removes that
sandbox. Neither changes the worker restrictions or selects a billing route.

Check `/mcp` for `rosetta_bridge`. For a small **metered** smoke test ask:

> Use the Bridge to spawn a Grok worker. Give it only the virtual file
> `sum.ts` containing `export const sum = (a: number, b: number) => a - b;`.
> Ask it to correct addition. Wait for the patch, review it, and report
> worker usage without writing anything to disk.

Expect a change from `a - b` to `a + b`. If the key or team access is wrong,
check the selected provider and its billing. The launcher checks key presence
or team selection, not entitlement or remaining credits.

## Boundaries

- Codex uses its current account. For sensitive projects, use `--approval ask`
  to review outgoing tasks, messages and files. Path checks are not a
  content scanner. Text the lead includes can still contain secrets.
- Cursor receives the job's task, prior worker messages and current virtual
  file contents via stdin. Each turn starts a fresh CLI in a disposable
  directory with Ask mode, sandbox enabled, and deny rules for shell, reads
  and writes. `--trust` applies only to that generated directory. The CLI
  environment permits only HOME, PATH, TMPDIR, LANG and LC_ALL, for normal
  login and runtime discovery. These controls aren't an OS isolation boundary:
  Cursor's own settings, hooks, retention and permissions still apply.
- The direct API receives the task, virtual filenames, tool calls, accessed text and
  follow-ups. Only messages and selected files explicitly submitted to MCP
  are available to the worker. Codex may retain tool inputs and results. The
  adapter requests `store: false`; this is not a provider retention guarantee.
- Job state is in memory per server process. Closing the session aborts work
  and loses handles, patches and usage. No Chronicle capture or automatic
  publication. Cancellation cannot undo a request already sent.
- Treat replies and diffs as untrusted. Compare against the current source
  before applying, especially if several workers changed the same path.
  Follow-ups return a cumulative patch against the original input.
  Keep assignments small: a host can truncate large tool results.

## MCP contract

| Tool               | Behavior                                                                                                                     |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `get_bridge_info`  | Read the configured worker provider, billing route, Cursor team ID when applicable, model, effort, parallelism and timeout.  |
| `spawn_agent`      | Send `task` and optional `files: [{path, content}]`. Returns an `id` immediately.                                            |
| `send_message`     | Send `id` and `message`. Queues during generation or reopens a completed worker. May incur additional usage.                 |
| `get_agent_status` | Poll `id` for `running`, `completed`, `failed` or `cancelled`.                                                               |
| `wait_for_agent`   | Pass `id` and optional `timeoutMs` (0–30000, default 10000). Repeat if running. Returns answer and unified patch on success. |
| `cancel_agent`     | Abort by `id`. Does not discard previously completed work.                                                                   |
| `get_agent_usage`  | Read cumulative per-worker token counts and reported API costs by `id`.                                                      |

`requests` counts attempts (including failed preflights), `meteredResponses`
counts responses with recognized token usage, and `pricedResponses` counts
responses with a reported cost. When counts are missing, token totals can
be partial or zero. For Cursor, reconcile `sessionIds` when returned with
team usage records to determine actual included vs additional usage.
`reportedCostUsd` sums only those charges, using integer
[Grok cost ticks](https://docs.grok.com/developers/cost-tracking) before
conversion. Missing costs are unknown, not free. These are not invoice totals
and exclude Codex. For direct xAI, cached input is a subset of input.

Default limits: three concurrent jobs, 64 handles per process, 12 model
invocations per job including follow-ups, 8,192 output tokens per direct API request,
five minutes per run, eight pending messages, 8,192 characters per task or
message, 192 KiB serialized turn history, and 12 simple relative paths with
64 KiB total UTF-8 text per overlay. These are not a dollar cap.
Set team spending controls before use.

## Development and verification

`BridgeHandler` maps MCP calls to `AgentService`, which owns job lifecycles,
virtual tool execution and usage. `GrokRepository` implements the model port
with the [Responses API](https://docs.grok.com/developers/quickstart).
Its worker tools are `read_file`, `replace_text` (unique literal match)
and `create_file`. `CursorAgentRepository` implements the same port using
a structured one-shot proposal. The same overlay validates both edit paths.
Bindings and limits live in `src/index.ts`.

```sh
bun run test
cd ..
/usr/bin/python3 -B -m unittest test_rosetta test_rolling_chat test_rolling_window
```

Tests use synthetic input and fake hosts. The stdio tests launch the compiled
server with a fake `agent` or offline `fetch` replacement. They do not verify
live provider access.
