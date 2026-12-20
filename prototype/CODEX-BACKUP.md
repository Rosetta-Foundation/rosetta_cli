# Codex transcript continuity

The standalone macOS job samples local Codex CLI and VS Code rollouts in
`~/.codex/sessions/YYYY/MM/DD`. A session qualifies by its original metadata,
including the declared start timestamp, UUID and working directory. Approval
covers the **entire** matching session, even if later turns discuss other
subjects. Folder changes after startup do not change scope. Unrelated
workspaces, linked files, subagents, standalone files and live worker state
are excluded. Nothing is added to the handoff reader or Chronicle vault.

## Private installation

Use an owner-only directory named `codex-continuity` outside all repositories.
Copy codex_backup.py, backup.py, verify.py and restore.py from cursor-continuity.
The template backup module must have its private destination, repository ID,
account and Git identity configured by the operator. Use the same verified
recipient.txt as the existing private deployment. Never copy private keys into
the job directory. Only run the Codex entry point for capture.

Create an owner-only scope.json with these fields.

- `workspace` is the canonical absolute project root. Descendants are included.
- `since` is an ISO 8601 timestamp with offset.
- `recipient_sha256` is the SHA-256 of the complete recipient.txt file.

With vault global capture enabled, run `/usr/bin/python3 -I codex_backup.py setup`
once. It refuses existing state or an existing destination branch. The target is
`chronicle/codex-encrypted-v1` in the pinned private repository. Scope and
recipient are pinned at setup. Never reinitialize over a previous deployment.

Use the example LaunchAgent with an absolute path to codex_backup.py and
argument tick. The 30-second sampler checks stable files, encrypts new bytes
or rewritten snapshots with age and queues them locally. A dirty pass targets
a push every five minutes while awake. A push requires matching branch history
and remote confirmation. Git metadata, sizes and timing remain visible.
Inspect health.json for freshness, errors, queued chunks and last sent time.
An offline machine, changing file or locked credentials may delay a backup.
Create PAUSE in the job directory or use global vault STOP to block new passes.
Wait for any active pass to finish. Resume can capture intervening changes.
Deletions never purge history. The recipient key needs separate secure custody.

## Verification and recovery

Run `/usr/bin/python3 -I codex_backup.py flush` then `python3 verify.py`
from the installation. Verification downloads the acknowledged branch, checks
the encrypted restore helper against the installed copy, reconstructs each
session in a temporary directory and checks its digest and corresponding
local bytes. New appends beyond the saved prefix are allowed. If the outbox
has changed, flush and repeat.

For recovery on a clean machine, clone only the Codex branch into a private
directory. Verify the restore helper against trusted source before execution.
Use `python3 restore.py CHECKOUT KEY NEW_DIRECTORY` with the separately held
age identity. The shared restore format writes owner-only JSONL files under
`agent-transcripts/UUID/UUID.jsonl`. These are native Codex records. No host
configuration, session index or live process is restored automatically.
