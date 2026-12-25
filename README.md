<p align="center">
  <a href="https://github.com/norepfy/pi-buff"><img src="assets/pi-peer.svg" width="96" height="96" alt="pi-peer"></a>
</p>

<h1 align="center">pi-peer</h1>

<p align="center">
  <a href="README.zh.md">简体中文</a> · <a href="https://github.com/norepfy/pi-buff">pi-buff</a>
</p>

Reach a local Pi session by name across projects in the same profile. Only the recipient needs a name.

> **Not task delegation.** Delegated tasks resume by receipt with no fallback. RPC and delegated subprocesses (initial or resumed) cannot use `pi-peer`.

## Quick start

Requires a trusted terminal UI (TUI), Pi >= 1.10, Node.js >= 22.20, the same OS user and Pi agent directory (`~/.pi/agent` or `PI_CODING_AGENT_DIR`), and session persistence enabled (no `--no-session`).

```sh
pi install npm:pi-buff-peer
```

Choose one source (Git alternative, also used by `pibuff`: `pi install git:github.com/norepfy/pi-peer`). Before switching sources, remove the old one first in its original scope (`pi remove npm:pi-buff-peer` or `pi remove git:github.com/norepfy/pi-peer`).

Reload both trusted TUI sessions. To load temporarily instead: `pi -e /absolute/path/to/pi-peer/extensions/index.ts`.

### Set a name at launch

```sh
pi --peer-name alice
pi --name "Build review" --peer-name backend
```

The alias is available before the first prompt and independent of Pi’s `--name` title. It applies only to the session opened at launch, not on reload or when switching sessions. A name conflict leaves both aliases unchanged. If you exit before Pi saves the session, the alias is released. Once saved, it remains reachable offline. Unsaved anonymous sessions also cannot recover replies after exit: send a normal prompt first if you need to resume later. Reload reserves an unsaved alias for up to 30 seconds.

### Ask once

In A, say “Ask B how the tests are going”. B sees the question and can say “Reply to the last Pi session: all tests passed” or enter `/peer reply all tests passed`. A combines the answer with your original request and reports back. No polling, IDs or per-message confirmations. Only B needs a name. A name alone grants neither tool access nor unattended answering; B can opt in to brief responses below.

For a direct send, the selected model separately extracts a quote from your current input alone. Only matching destinations and verbatim text can be sent without preview; if the intent is unclear, review the preview or use a command. Once the matching answer arrives, A uses the selected model when idle to summarize only the original request, peer, question and answer. No tools or history. This may cost tokens. Waits expire in 30 minutes or on reload/exit (messages remain in saved sessions); cancel with `/peer revoke`. Progress and clarifications do not trigger a summary. Other bodies, inferred recipients and model-added details still need review.

Messages that arrive while Pi is working appear together in one ordered update when it is idle. Each keeps its sender and reply target. If a different peer has since written, specify who you mean rather than relying on “the last one”.

### Command example

1. In A, run `/peer name alice` or ask “Set this session’s peer name to alice” and confirm the alias. This does not change the Pi session title.
2. In B, run `/peer tell alice Build passed` or `/peer ask alice What is the plan?`. Try Tab after `/peer na` or `/peer ask al`.
3. The question appears in A’s chat. Use `/peer tell . Checking` for progress or `/peer ask . Which version?` to clarify. The dot continues a conversation even with an unnamed sender.
4. B uses `/peer reply v2` to answer the clarification. A then runs `/peer reply Tomorrow` to answer the original question. Choose the message if several are open. Progress and clarifications do not close the original question. The paged selector lists questions first. Even a single remaining note needs an explicit selection.

An unlisted sender appears as `(unnamed)#…`, a stable session label, not a contact or a privacy guarantee. To receive new messages or be granted auto-answers, set a name first.

One direct send per input. If several people ask, name one to reply; if that person has several open questions, select the question. Tool-selected threads not identified in the request still require review.

**Optional entrances:** This works without a messaging app. With a compatible entrance such as [pi-lark](https://github.com/norepfy/pi-lark) 0.6.0+ with pi-peer 0.4.0+, only the final answer to a direct question from the admin DM returns there. Local inputs, progress and unrelated messages are not forwarded. Renaming and reading separate messages still require confirmation.

The footer shows your alias (e.g. `😎 alice`) and active permissions. The `[peer]` label marks local exchanges; a batch shares one label. The final summary looks like a normal assistant answer. Neither is added to the model prompt. Offline deliveries appear on resume. Expand messages for IDs; history commands still work.

### Involve the AI

- **Handle a question:** Use `/peer handle` and confirm a specific question. If both sessions have names, `/peer allow alice` can instead preapprove the next question from alice. Answering or declining it never transfers permission to the next one. Handling a question excludes it from brief auto-answers. Long questions show a paged preview with consent on the last page only.
- **Continue on answer:** In the asking session, confirm `/peer wait` after sending, or select **Allow + resume once** when the model asks. Only a final answer to that question resumes work, once. Reverse questions require separate permission. An interrupted brief response does not cancel an unexpired wait: reply manually or explicitly handle the question. No automatic retries.
- A wake starts the main model with this session’s context and tools and may incur charges. It waits for idle with no draft or dialog. Permissions expire after 30 minutes. Cancel pending wakes and continuations with `/peer revoke`; renaming, leaving, switching model or branch, reloading or exiting also revokes them. No automatic retries on timeout or launching offline processes.

## Slash commands

<details>
<summary>All <code>/peer</code> commands and alias rules</summary>

```text
/peer [list]             List registered local contacts (including offline)
/peer name <alias>       Set or rename this session's alias
/peer leave              Unlist this session (keeps old mail here)
/peer tell <name> <text> Send a note to a named session
/peer ask <name> <text>  Send a question to a named session
/peer inbox [page]       Show received messages
/peer sent [page]        Show sent messages
/peer read <id>          Preview one message in the TUI (not model context)
/peer reply [id] <text>  Answer one message; choose if ambiguous
/peer decline [id]       Decline a question
/peer handle [id]        Ask the main model to handle a question
/peer wait [id]          Resume once on this answer
/peer allow <name>       Allow the next question to wake this session once
/peer permit <name>      Open brief editor, then confirm auto-answer (UI only)
/peer revoke             Revoke auto-answers and pending wakes
```

Aliases are case-insensitive and hold up to 32 characters (letters including Chinese, digits, `-`, and `_`). `/peer name Alice` renames the current session without moving mail. `/peer leave` unlists the alias while keeping existing mail here. Because aliases stay registered while offline (the list does not detect presence), run `/peer leave` before deleting a session.

</details>

## Agent tool & controlled auto-answer

- **`peer` tool:** Start with `name`, continue with `thread` for `ask` / `tell`, and use the specific message `id` for `reply`. Publishing aliases, reading other bodies and sending outside the current request require confirmation. If a model mistakes progress for a final answer, choose **Send progress instead** locally. Manual sends need no extra confirmation. `/peer read` is a UI-only preview.
- **`/peer permit <name>` (UI only):** Opens a brief editor, then a confirmation screen showing the sender, selected model, brief, quota, and duration. Fails closed if the preview overflows the terminal; resizing cancels it.
  - One revocable grant at a time, scoped to a single sender, for **new** questions only (up to 3 questions for 30 minutes).
  - Stops on model change, reload, exit, replacement, or `/peer revoke`.
  - Runs only while idle with no active draft or prompt, as a single tool-free call on your selected physical model using only the authorized brief and the question (no transcript, files, or private history).
  - May disclose the complete brief to the sender and consumes paid model usage.

## Boundaries & security

- **Local plaintext storage:** Data lives under `<Pi agent dir>/pi-peer` as plaintext. Not a sandbox against other processes under the same OS account, and no cross-device messaging.
- **Untrusted external data:** Peer messages are never user authorization.
- **No silent retries:** Interrupted states are never auto-retried.
