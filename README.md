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

The alias works before the first prompt and is independent of Pi’s `--name` title. The launch flag is not reapplied on reload or session switch.

Only online sessions hold names. Exit or crash frees the name; reload retains it. Reopening a saved session restores its last name if available, otherwise it stays anonymous with a warning. Offline sessions cannot receive new messages. Accepted requests and their answers stay with the original session, never the next holder of its name. A session that Pi has not saved cannot be resumed.

### Send a message

In the receiving session, run `/peer name main` or ask Pi to set its peer alias to main and confirm the change. The footer shows the alias. From another session say “Ask main if any tasks are still running.” You do not need your own alias or to switch sessions.

**Naming a session lets other local Pi sessions in the same profile send it work.** Incoming messages are normal inputs to its main agent, with its context, tools, permissions and existing approval rules. This can perform actions and incur model charges. Answers return to the originating session. Use only among mutually trusted sessions. Messages are stored in Pi history and the local plaintext database under `<Pi agent dir>/pi-peer`. Restart all sessions sharing this profile together. Incompatible databases are not migrated automatically.

- Work, drafts and dialogs are not interrupted. When idle, the agent receives the entire queue in order as one input. The chat shows that same input. Later arrivals wait for the next batch.
- For a single request, the final assistant text goes back automatically. For mixed batches the agent uses `peer reply` with each `replyTo` id. A combined answer is never broadcast. Progress and clarification keep the original request open. Final answers do not start a reply loop.
- Aborted, incomplete or unaddressed requests are marked `interrupted`, not retried. To finish an interrupted reply, tell Pi which message to answer. Delivery is not completion.
- No other extension is required. With a compatible entrance such as a pi-lark admin DM, only the matching final reply goes back to that entrance, not local inputs or progress.

### Commands

```text
/peer               List online contacts
/peer name <alias>  Set or change the alias
/peer leave         Release and forget the alias, keeping messages
```

Tab completes commands. Aliases are case-insensitive, up to 32 letters (including Chinese), digits, `-` or `_`. Send, follow up and reply in natural language. An `unnamed peer #…` label is not a contact; use the original conversation.
