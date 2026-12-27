# Prototype parity

This matrix compares the prototype CLI with the TypeScript promotion.
The matrix tracks **live** parity, not unit coverage. **Dry run** means
the built CLI was exercised without starting an assistant. **Gap** means
an intentional difference that needs an operator decision before cutover.
**Unverified** means a live comparison is outstanding.

Prototype sources for the command contract: the prototype `rosetta`
launcher and `rolling_chat.py`.

**Local smoke** covers one macOS login, an authenticated browser and a
preconfigured Fleet installation. Native chat parity remains unverified.

## Matrix

| Capability                                                                  | Prototype                               | TypeScript target                                               | Status      |
| --------------------------------------------------------------------------- | --------------------------------------- | --------------------------------------------------------------- | ----------- |
| Desktop home and Loom                                                       | Bundled macOS companion                 | Explicit interactive CLI launch                                 | local smoke |
| `hosts` lists three mapped executables without starting them                | Yes                                     | Same                                                            | dry run     |
| Host map: `cursor`→`agent`, `codex`→`codex`, `claude`→`claude`              | Yes                                     | Same                                                            | dry run     |
| Absolute `PATH` lookup; missing host fails closed                           | Yes                                     | Same                                                            | unverified  |
| Bare `rosetta`                                                              | Same as `chat --host codex`             | Same                                                            | dry run     |
| `chat --host` launches in the workspace directory                           | Script directory                        | `ROSETTA_WORKSPACE` or cwd                                      | gap         |
| `chat --model` forwards a validated model name                              | Yes                                     | Same                                                            | unverified  |
| Interactive `chat --resume` sends a fixed cue without private contents      | Yes                                     | Same                                                            | unverified  |
| `chat --dry-run` previews without starting a host                           | Yes                                     | Same                                                            | dry run     |
| `--rolling` requires a TTY and stores local plaintext                       | Yes                                     | Same                                                            | unverified  |
| Rolling prompt on stdin; bounded selected context                           | Yes                                     | Same                                                            | unverified  |
| `--window-bytes` 4096–262144, default 32768                                 | Yes                                     | Same                                                            | unverified  |
| `--session` reopens with the same host and model                            | Yes                                     | Same                                                            | unverified  |
| `--rolling --resume` loads handoff after gap check                          | Yes                                     | Same, via reader                                                | unverified  |
| Rolling commands `/window` `/show` `/pin` `/unpin` `/retry` `/skip` `/quit` | Yes                                     | Same                                                            | unverified  |
| Failed host request pauses; no automatic retry                              | Yes                                     | Same                                                            | unverified  |
| `history` offline JSONL, optional `--turn`                                  | Yes                                     | Same                                                            | unverified  |
| `resume --json [--before TOKEN]` Handoff DTO                                | Home-relative reader script             | `ROSETTA_HANDOFF_READER` absolute executable                    | gap         |
| Journal directory                                                           | Prototype rolling store                 | `ROSETTA_STORAGE` default `~/.local/share/rosetta/cli/sessions` | gap         |
| Automatic journal migration                                                 | None                                    | None; isolated store                                            | target      |
| Owner-only storage permissions                                              | Directory and files restricted to owner | Same intent                                                     | unverified  |
| Native host permissions and billing                                         | Yes                                     | Same                                                            | target      |
| Synthetic fixture tests                                                     | Prototype Python tests                  | Jest with temp home and fake hosts                              | passed      |

## Offline verification

The built CLI found all three host executables and previewed rolling launches
with `--dry-run` on macOS. The integration suite uses an empty workspace and
stand-in executables to check handoff routing, native exit status and opt-in
behavior. Repository tests exercise writer exclusion, crash recovery and
rejection of foreign databases without rewriting their bytes. Planner tests
cover exact pins, byte budgets, omitted turns and Unicode clipping. These
checks do not demonstrate live host behavior or authorize replacing a launcher.

## Live tests

Outstanding before any live parity statement:

- Launch each mapped host from a clean workspace with `--dry-run` and
  without `--dry-run`.
- Confirm rolling stdin, timeout, pause, `/retry`, and `/skip` against
  fake hosts first, then against installed hosts in an isolated account.
- Confirm `resume --json` against a fixture reader, then against an
  operator-supplied absolute reader.
- Confirm journals stay inside `ROSETTA_STORAGE` and that prototype
  journals remain untouched.

Until those runs exist, treat TypeScript behavior as unverified even
when unit tests pass.

## Cutover gaps

1. Workspace default moves from the prototype script directory to
   `ROSETTA_WORKSPACE` or the current directory.
2. Storage default moves to `~/.local/share/rosetta/cli/sessions`. No
   automatic migration.
3. Handoff reading moves from a fixed home-relative script to optional
   `ROSETTA_HANDOFF_READER`.
4. Host print-mode flags and context rollover still need live comparison.
5. ADR-0001 remains PROPOSED.

## Rollback

Keep the prototype launcher available.

1. Stop using the TypeScript binary.
2. Resume the prototype commands. Prototype journals stay in the
   prototype store because the TypeScript store is isolated.
3. Leave `ROSETTA_STORAGE` in place or archive it. Do not copy it over
   prototype journals as part of rollback.
4. Unset `ROSETTA_HANDOFF_READER` if the prototype reader path is still
   the operator's source of handoff data.

Rollback does not require reverse migration.

The opt-in [Codex backup](../prototype/CODEX-BACKUP.md) is an operator
script. The TypeScript launcher does not install or enroll it.

## Bridge discovery

The optional `prototype/bridge/shared_config.py` prepares project settings
for direct Codex launches. The isolated launcher remains unchanged.

Worker discovery via `get_bridge_info` belongs to the prototype MCP server.
The TypeScript CLI does not configure that server.

## Usage measurement

The prototype’s `codex_usage.py --last-turn` requires native Codex usage
records. The TypeScript CLI does not provide this report.

## Chronicle context

The Python prototype adds `context config`, `context status` and
`context demo`. Codex 0.179.0 app-server startup, per-prompt changes,
manual compaction and MCP were exercised with a loopback stub and temporary
profile. Resume and session end have fixture hook tests. Shared production
daemon delivery and remote clients remain unverified. The TypeScript CLI
does not expose these commands. See [Conductor](conductor.md).

## Clock delivery

The Python prototype previews optional clock hooks and supports a
[synthetic Codex rehearsal](conductor.md#temporal-loom). The TypeScript
launcher does not install or emit these hooks.

## Private paired recall pilot

The Python prototype supports [two explicitly authorized Codex sessions](conductor.md#two-private-codex-sessions).
Full local file capture and bounded model delivery are separate actions.
The TypeScript CLI and synthetic defaults are unchanged. Use synthetic data only in tests.

The desktop companion distinguishes a locked tab from a retryable outage. Synthetic checks cover rejected credentials, replay, same-tab navigation and the tool directory.

## TypeScript additions

- Windows native executable discovery and bootstrap have a synthetic
  Windows smoke test. Live sign-in and plan verification remain manual.
- `archive` adds local export review and optional notebook append. There is
  no equivalent prototype command. See [the guide](../bootstrap/windows/START.md).
