# rosetta_cli

Local-first command line for Rosetta conversations, context, and
recovery. This repository promotes the prototype CLI to TypeScript.

Public docs: [README.md](README.md), [CONTRIBUTING.md](CONTRIBUTING.md),
[docs/ADR-0001-host-boundary.md](docs/ADR-0001-host-boundary.md),
[docs/parity.md](docs/parity.md).

Live host parity is unverified. Do not document the TypeScript CLI as a
drop-in replacement until the parity matrix records evidence.

## Runtime and checks

- Node.js `>=24.12`
- Bun: `bun install --frozen-lockfile`
- `bun run build`
- `bun run test:coverage`
- `bun run format:check`

TypeScript is strict. Prettier uses single quotes, semicolons, 2-space
indent, and 80-character width.

## Architecture: Handler / Service / Repository

All TypeScript follows Handler → Service → Repository with InversifyJS.

- Handler: parse argv, dispatch, return status. No business logic.
- Service: validation, consent, windowing, orchestration.
- Repository: host process, journal files, handoff reader, terminal I/O.
- Bind interfaces to tokens. Tokens are `Symbol.for(...)` values in
  `CLI_TOKENS`.
- Inject config. Read environment only in `src/index.ts`.
- Boundary DTOs live in `src/types.ts`. Vendor types stay out of
  exported signatures.

Composition root layout:

```text
src/index.ts
src/tokens.ts
src/types.ts
src/cli.handler.ts
src/services/
src/repositories/
```

## Configuration

| Variable                 | Default                               |
| ------------------------ | ------------------------------------- |
| `ROSETTA_WORKSPACE`      | current directory                     |
| `ROSETTA_STORAGE`        | `~/.local/share/rosetta/cli/sessions` |
| `ROSETTA_HANDOFF_READER` | unset                                 |

`ROSETTA_STORAGE` is isolated from prototype journals. Do not add
automatic migration.

`ROSETTA_HANDOFF_READER`, when set, is an absolute executable. It accepts
`--json` and optional `--before TOKEN` and writes a Handoff DTO.

## Invariants

- Host permissions and billing stay with the selected host.
- Rolling prompts go on stdin as bounded selected context.
- Journals are local plaintext.
- `--rolling` and `--resume` require explicit consent.
- Piped stdin must not start a rolling conversation.
- A missing host fails closed. No silent fallback.
- Tests use synthetic fixtures. Keep private data out of this repo.

## Documentation sync

Update README, CONTRIBUTING, the ADR, and the parity matrix in the same
change when CLI behavior, storage, host launch, or privacy boundaries
change.
