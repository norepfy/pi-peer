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

### Send a message

In the receiving session, run `/peer name main` or ask Pi to set its peer alias to main and confirm the change. The footer shows the alias. From another session say “Ask main if any tasks are still running.” You do not need your own alias or to switch sessions.

**Naming a session lets other local Pi sessions in the same profile send it work.** Incoming messages are normal inputs to its main agent, with its context, tools, permissions and existing approval rules. This can perform actions and incur model charges. Answers return to the originating session. Use only among mutually trusted sessions. Messages are stored in Pi history and the local plaintext database under `<Pi agent dir>/pi-peer`. When upgrading, existing aliases remain active and unprocessed offline messages are picked up on resume.

- Work, drafts and dialogs are not interrupted. When idle, the agent receives the entire queue in order as one input. The chat shows that same input. Later arrivals wait for the next batch.
- For a single request, the final assistant text goes back automatically. For mixed batches the agent uses `peer reply` with each `replyTo` id. A combined answer is never broadcast. Progress and clarification keep the original request open. Final answers do not start a reply loop.
- Aborted, incomplete or unaddressed requests are marked `interrupted`, not retried. Inspect the message and reply manually if needed. Delivery is not completion.
- No other extension is required. With a compatible entrance such as a pi-lark admin DM, only the matching final reply goes back to that entrance, not local inputs or progress.

### Commands

```text
/peer [list]              List contacts (including offline)
/peer name <alias>        Set or change the alias
/peer leave               Unlist this session, keeping its messages
/peer ask <alias> <text>  Ask a question
/peer tell <alias> <text> Send a message, also handled by the main agent
/peer inbox [page]        Received messages
/peer sent [page]         Sent messages
/peer read <id>           Inspect a message and its reply
/peer reply [id] <text>   Reply manually, choosing the message if ambiguous
/peer decline [id]        Decline an open request
/peer help                Show help
```

Tab completes commands and contacts. Aliases are case-insensitive, up to 32 letters (including Chinese), digits, `-` or `_`. Continue a topic with `/peer ask . <text>` or send progress with `/peer tell . <text>`. An `(unnamed)#…` label is not a contact; use the original conversation. Mail stays with its original session, not the alias. Run `/peer leave` before deleting a session.
