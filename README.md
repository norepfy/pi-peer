<p align="center">
  <a href="https://github.com/norepfy/pi-buff"><img src="assets/pi-peer.svg" width="96" height="96" alt="pi-peer"></a>
</p>

<h1 align="center">pi-peer</h1>

<p align="center">
  <a href="README.zh.md">简体中文</a> · <a href="https://github.com/norepfy/pi-buff">pi-buff</a>
</p>

Exchange messages and questions between named local Pi sessions in the same account profile—no tab hunting, task delegation, or copy-pasting between terminals.

> **Not task delegation.** Delegated tasks resume by receipt with no fallback. When running as RPC, a Lark worker, or an agent-delegation subprocess (initial or resume), `pi-peer` is disabled.

## Quick start

Requires a trusted terminal UI (TUI), Pi >= 1.10, Node.js >= 22.20, the same OS user and Pi agent directory (`~/.pi/agent` or `PI_CODING_AGENT_DIR`), and a durable session file (send at least one ordinary prompt first).

```sh
pi install npm:pi-buff-peer
```

Choose one source (Git alternative, also used by `pibuff`: `pi install git:github.com/norepfy/pi-peer`). Before switching sources, remove the old one first in its original scope (`pi remove npm:pi-buff-peer` or `pi remove git:github.com/norepfy/pi-peer`).

Reload both trusted TUI sessions. To load temporarily instead: `pi -e /absolute/path/to/pi-peer/extensions/index.ts`.

### Example

1. In session A run `/peer name alice`; in session B run `/peer name bob`.
2. *(Optional)* In session A run `/peer permit bob` and confirm a short shareable brief. Tradeoff: the entire brief may be disclosed to `bob` and consumes paid model quota.
3. In session B run `/peer ask alice What is the plan?`
4. In session B run `/peer sent` to grab the outbound question `<id>`, then `/peer read <id>` to preview the answer in the TUI—or call the `peer` tool with `op=read` and that `id` to confirm loading it into the main model.

The footer shows the unread count and any active auto-answer permit without injecting unsolicited input into the model.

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
/peer reply <id> <text>  Reply to an open question
/peer decline <id>       Decline an open question
/peer permit <name>      Open brief editor, then confirm auto-answer (UI only)
/peer revoke             Revoke the active auto-answer permit
```

Aliases are case-insensitive and hold up to 32 characters (letters including Chinese, digits, `-`, and `_`). `/peer name Alice` renames the current session without moving mail. `/peer leave` unlists the alias while keeping existing mail here. Because aliases stay registered while offline (the list does not detect presence), run `/peer leave` before deleting a session.

</details>

## Agent tool & controlled auto-answer

- **`peer` tool:** Supports `op` values `list`, `name`, `tell`, `ask`, `inbox`, `sent`, `read`, and `reply` with `name` (for `name`, `tell`, `ask`), `text` (for `tell`, `ask`, `reply`), and `id` (for `read`, `reply`). Model tool actions for alias changes, outbound sends, and loading a message into main model context require confirmation; direct slash commands do not (except `/peer permit`). `/peer read <id>` is TUI-only; `op=read` is what asks to load text into the main model. Peer text never enters live context automatically and never triggers commands or regular model turns.
- **`/peer permit <name>` (UI only):** Opens a brief editor, then a confirmation screen showing the sender, selected model, brief, quota, and duration. Fails closed if the preview overflows the terminal; resizing cancels it.
  - One revocable grant at a time, scoped to a single sender, for **new** questions only (up to 3 questions for 30 minutes).
  - Stops on model change, reload, exit, replacement, or `/peer revoke`.
  - Runs only while idle with no active draft or prompt, as a single tool-free call on your selected physical model using only the authorized brief and the question (no transcript, files, or private history).
  - May disclose the complete brief to the sender and consumes paid model usage.

## Boundaries & security

- **Local plaintext storage:** Data lives under `<Pi agent dir>/pi-peer` as plaintext. Not a sandbox against other processes under the same OS account, and no cross-device messaging.
- **Untrusted external data:** Peer messages are never user authorization.
- **No silent retries:** Interrupted states are never auto-retried.
