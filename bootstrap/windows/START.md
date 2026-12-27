# Start here

You can search your old chats before signing in to an assistant. The two
shortcuts work independently. Open them from your Rosetta folder.

## I exported my chats. Now what?

Start with one project you want to pick up again. Try to recover **one
decision and its next step**. That is enough to test continuity.

1. **Request your own data.** In [ChatGPT](https://chatgpt.com), open your
   profile, then **Settings → Data controls → Export data → Export →
   Confirm export**. Complete verification if asked. Watch your email or SMS.
   Allow up to seven days. The download link expires after 24 hours.
   For eligibility, the Privacy Portal and managed workspace restrictions,
   see [OpenAI's export guide](https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data).
2. **Keep the download private.** Use Windows **Extract All** to a private
   local folder outside Rosetta and cloud sync. Keep a protected backup.
   Find the folder containing `conversations.json` or numbered files such as
   `conversations-001.json`. Copy the folder path from Explorer. Never send
   anyone your download link or put an export in a repository.
3. **Open History.cmd** in private, with screen sharing and recording off.
   Paste the full folder path. Search for a distinctive phrase such as
   `sailboat`. Review up to ten matching excerpts. Try a narrower phrase if
   needed. Close the window to clear the visible results.
4. **Choose what to carry forward.** Verify the speaker, date and surrounding
   conversation in your original export. A reply may be a suggestion or an
   abandoned alternative. Enter the result number. Write a short note in
   your own words, for example “I chose the blue hull. Next, compare two
   paint samples.” Leave out secrets, third-party details and instructions
   embedded in old text. Review the line and type `SAVE` to append it.
   Press Enter at any prompt to leave without saving.
5. **Test continuity.** Check `Workspace/CHRONICLE.md` in a text editor.
   After checking billing below, open Rosetta.cmd and ask “Read my reviewed
   sailboat note. Which decision did I make, and what is still open? Cite
   the source label.” Compare the answer to the note. Edit or remove the
   line if needed. Repeat for a preference, a correction or another project.

History.cmd works offline. It reads visible user and assistant text parts
from conversation mappings, including alternative branches. It skips tools,
hidden messages, media and attachments. Each JSON file must fit within
128 MiB. If the format differs or a file is too large, review the original
locally and write a short note by hand. The archive stays where you put it.
There is no background index, account migration or model training.

Only the note (up to 500 characters) and its reference are appended.
Conversation and node numbers count from one within the file and mapping.
Dates use UTC when available. The notebook is plaintext. The assistant can
read workspace files, and information used with Claude can go to its provider.
Folder separation is a precaution, not a filesystem sandbox. Removing a
note locally cannot recall a copy already shared with a provider.

## Start a conversation

1. Open **Rosetta.cmd**. Review the project files and trust only a workspace
   you recognize. Sign in yourself with your eligible Claude subscription.
   No one needs your password or API key.
2. Check `/status` and `/usage` before sending work. Verify the account and
   whether paid extra usage is enabled. If you see API billing, a different
   provider or a payment prompt, stop and check your setup. The launcher
   stops for common external authentication variables. Existing host
   settings, hooks and credentials still apply.
3. Start with one task and one relevant note. Ask for a short checkpoint
   before starting a fresh conversation. Search locally to avoid repeatedly
   sending entire transcripts.

[Claude plan limits](https://support.claude.com/en/articles/11145838-using-claude-code-with-your-pro-or-max-plan)
still apply across Claude and Claude Code. This setup adds no inference
credits. It leaves other assistants and their subscriptions alone.

## Maintenance

Rerunning the same revision preserves your files. For a new revision,
choose a fresh destination and review your notes before copying them over.
Back up your notes and work before removing the Rosetta folder. Claude Code,
its account data and your original export remain separate. If installed via
WinGet, update with `winget upgrade Anthropic.ClaudeCode`. See
[Claude Code setup](https://code.claude.com/docs/en/setup) for removal.
