# pi-peer

[简体中文](README.zh.md)

Exchange messages and questions between named local Pi sessions in the same account profile—without finding tabs, delegating tasks, or copy-pasting between terminals.

> **Not task delegation.** Do not confuse `pi-peer` with task delegation. A delegated task is resumed by receipt with no fallback. When running as RPC, a Lark worker, or an agent-delegation subprocess (initial or resume), `pi-peer` itself is disabled.

## Requirements & setup

- Trusted terminal UI (TUI)
- Pi >= 1.10, Node.js >= 22.20
- Same OS user and Pi agent directory (`~/.pi/agent` or `PI_CODING_AGENT_DIR`)
- A durable session file (send at least one ordinary prompt first)

Install it and reload both trusted TUI sessions:

```sh
pi install git:github.com/norepfy/pi-peer
```

Or load it temporarily in both sessions:

```sh
pi -e /absolute/path/to/pi-peer/extensions/index.ts
```

## Slash commands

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

Aliases are case-insensitive and hold up to 32 characters (letters including Chinese, digits, `-`, and `_`). Running `/peer name Alice` renames the current session without moving mail. `/peer leave` removes the alias from the directory while keeping existing mail in that session. A registered alias remains registered even while offline (the list does not show or detect presence) after a session exits, so run `/peer leave` before deleting a session.

The footer shows the unread count and any active auto-answer permit without injecting unsolicited input into the model.

## Agent tool

The `peer` tool supports `op` values `list`, `name`, `tell`, `ask`, `inbox`, `sent`, `read`, and `reply`:

- `name`: target or alias for `name`, `tell`, and `ask`
- `text`: body for `tell`, `ask`, and `reply`
- `id`: message ID for `read` and `reply`

Only model tool actions for alias changes, outbound sends, and reading a message into the main model context require confirmation; direct slash commands do not require an extra confirmation (aside from `/peer permit`'s consent screen). `/peer read <id>` is a TUI-only preview; the `peer` tool with `op=read` is what asks to load that message into the main model. Peer text is never added to the live context automatically, and it never triggers commands or regular model turns (auto-answer requires an active permit and runs only an isolated, tool-free reply).

## Controlled auto-answer

`/peer permit <name>` is UI-only. It opens an editor for the shareable brief, then shows a confirmation screen displaying the sender, selected model, and brief, with quota and duration shown separately. If the consent preview is too long for the terminal, it fails closed; resizing cancels it.

- One revocable grant at a time, scoped to a single sender
- Answers **new** questions only (up to 3 questions for 30 minutes)
- Stops on model change, reload, exit, replacement, or `/peer revoke`
- Runs only while the session is idle with no active draft or prompt
- Produces only one-way automatic answers from the brief, not a live agent with access to files or tools
- Uses one tool-free call on your currently selected physical model with only the authorized brief and the sender's question (no transcript or private history)
- May disclose the complete brief to the sender and consumes paid model usage

## Quick example

1. With `pi-peer` loaded in both sessions, run `/peer name alice` in session A and `/peer name bob` in session B.
2. In session A, run `/peer permit bob` and confirm a short brief (tradeoff: the entire brief may be disclosed to `bob` and uses paid model quota).
3. In session B, run `/peer ask alice What is the plan?`
4. In session B, run `/peer sent` to find the original outbound question `<id>`, then `/peer read <id>` to preview the answer in the TUI (or call the `peer` tool with `op=read` and that `id` to confirm loading it into the main model).

## Boundaries & security

- **Local plaintext storage:** data lives in `<Pi agent dir>/pi-peer` as plaintext. It is not a sandbox against other processes under the same OS account, and it does not support cross-device messaging.
- **Untrusted external data:** peer messages are never user authorization.
- **No silent retries:** interrupted states are never auto-retried.
