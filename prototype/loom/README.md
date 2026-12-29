# The Bridge and Temporal Loom

Build at the repository root and use an interactive terminal on macOS
with a graphical login, Python 3.9+ and the CLI's supported Node version.

```sh
bun install --frozen-lockfile
bun run build
node dist/index.js bridge --private
node dist/index.js loom --private
node dist/index.js bridge --stop
```

The first desktop command launches the home page. The second goes
directly to the timeline. The last ends both views and invalidates browser
sessions. Stop before switching builds. Keep this directory alongside
the compiled CLI. Set `ROSETTA_DESKTOP_PYTHON` to an absolute interpreter
path if the system Python is unavailable.

## Tool directory

The Bridge works with an empty catalog. To add trusted local tools,
create an owner-only file at `~/.config/rosetta/desktop.json` with mode
`0600`. This example registers a local handbook.

```json
{
  "version": 1,
  "tools": {
    "guide": {
      "title": "Reference guide",
      "description": "Open the local handbook.",
      "path": "~/Documents/Guide.html"
    }
  }
}
```

Use lowercase ASCII letters, digits and hyphens for IDs, up to 48 characters.
Paths must resolve directly to an owned HTML file or an owned macOS
application bundle under the home directory. Avoid symlinks and group or
world writable files. Register only trusted content. macOS opens it with
the user's permissions, and launched apps may have their own network or
storage behavior. Reload to refresh the directory. Missing tools appear
disabled. Each open action resolves the ID again on the server. The home
page never requests room data.

## Timeline prerequisites

The Loom reads an existing private installation. It neither initializes
capture nor adds workspaces. It requires all three sources below.

- An owner-only Fleet v1 file at `~/.config/rosetta/fleet.json` with
  explicit enablement, pinned account owner, exact workspace paths and
  session exclusions.
- The existing personal Chronicle v1 policy, store config with active
  Codex scopes and compiled TemporalService under
  `~/.local/share/rosetta/personal-chronicle/`.
- The local Codex `state_5.sqlite` thread schema and bound original
  rollouts under `~/.codex/sessions/`. Only known, primary user threads
  with matching metadata, source and account pass. Archived, paused,
  excluded, forgotten, forked and worker sources contribute no messages.

Missing configuration or unsupported schemas can make the Loom unavailable.
No alternate account or raw-history fallback is attempted.

## Reading the timeline

**All projects** covers the intersection of authorized workspaces.
The selector filters the time plot, stream and room list. Project identity
uses the full path. Repeated names inside a project include a short ID.
The latest pointer uses source order and stays available outside the plot
window. Search matches names, projects and latest excerpts. Copy resume
quotes the project path and copies a command for the selected session.
Review it before pasting. No terminal is driven automatically.

Gold marks prompts and teal marks final replies. The compressed chart
preserves order. Switch to elapsed time for actual gaps. Chronicle validates
recorded timestamps. Dates display in the browser's local time zone. Missing
and future times stay off the plot. A missing reply is not a completion
signal. Reasoning, progress updates and tools are omitted. Very large
sources, rollback records or failed verification may leave a room unavailable.

## Privacy and lifetime

The temporary login job listens only at `127.0.0.1:47831`. The launcher
uses a one-use 60-second ticket. The browser removes the fragment and
keeps a bearer credential in tab session storage. Browser session restore
can retain it. Use the stop command to invalidate access. The runtime
directory is `~/.local/share/rosetta/loom-web/`.

A restart invalidates earlier tabs. **Locked** clears the previous display,
clock and session, and disables refresh. Open Temporal Loom Live (or run
`node dist/index.js loom --private` from the built CLI) and use the tab it
opens. The bare URL cannot unlock a tab. **Offline** keeps the session and
retries while the page is visible. A fresh launcher ticket delivered to
the same tab re-enters through the usual one-use exchange.

The timeline polls every 15 seconds while visible. It sends event metadata,
workspace paths, room names and latest excerpts to the authorized tab.
Stream adds excerpts in range. Selecting a point requests its exchange
by ID, source line and digest prefix. The in-memory source cache clears
after roughly 90 seconds without reads. Changes to policy cannot retract
data already displayed. Redaction is best effort. Hide text is a display
aid only. Keep this view private and close tabs before sharing a screen.

## Appearance

Both headers offer System, Light and Dark. The two views on one origin share a fixed preference. System clears the override and follows the device. The chart keeps its night background to preserve the event colors. The browser entry is generated from strict TypeScript in source/access.ts. Run `bun run build:viewer` after editing and include the regenerated access.js. No appearance data is sent to the server.
