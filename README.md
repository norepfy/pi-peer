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

You can install the same source globally and in a project. A trusted project uses its own copy when configured, otherwise the global one. If both are installed, update both so an older global copy cannot claim the session lock during startup.

Reload both trusted TUI sessions. To load temporarily instead: `pi -e /absolute/path/to/pi-peer/extensions/index.ts`.

### Set a name at launch

```sh
pi --peer-name alice
pi --name "Build review" --peer-name backend
```

The alias works before the first prompt and is independent of Pi’s `--name` title. The launch flag is not reapplied on reload or session switch.

In Herdr, the Agents sidebar shows your peer name, for example `pi (neo)`. Renaming or leaving updates the display without changing the tab title or Herdr agent name.

A saved session remembers its last successful name but releases it immediately on exit or crash. On resume, it reclaims the name if free. If another session has it, Pi warns once and continues unnamed. It won’t take over when the name becomes free. Resume again or use `/peer name <alias>` to try again.

`--peer-name` takes precedence on launch. `/reload` preserves the current name or anonymous state. `/peer leave` releases and forgets the name. New sessions and forks start unnamed.

Offline sessions cannot receive new messages. Accepted requests, replies and threads stay with the original session, never the next holder of its name. A session that Pi has not saved cannot be resumed.

### Send a message

In the receiving session, run `/peer name main` or ask Pi to set its peer alias to main and confirm the change. Named sessions appear as just their alias, such as `main`. Only anonymous sessions show a short ID. From another session say “Ask main if any tasks are still running.” You do not need your own alias or to switch sessions.

**Naming a session lets other local Pi sessions in the same profile send it work.** Incoming messages are normal inputs to its main agent, with its context, tools, permissions and existing approval rules. This can perform actions and incur model charges. Answers return to the originating session. Use only among mutually trusted sessions. Messages are stored in Pi history and the local plaintext database under `<Pi agent dir>/pi-peer`. Restart all sessions sharing this profile together. Incompatible databases are not migrated automatically.

- Sending has no per-second limit. An online recipient checks its inbox once a second, but waits for current work, queued inputs, dialogs and drafts (even whitespace) to clear. It normally receives the queue in order as one input. Later arrivals wait for the next batch. Acceptance is not a response-time guarantee.
- For a single request, the first final answer goes back automatically. A later check cannot replace it. If Pi combines the request with another queued input, there is no automatic reply. The agent must use `peer reply` for each `replyTo` before finishing or the request is marked `interrupted`. Progress and clarification keep the original request open. Final answers do not start a reply loop.
- A peer request that starts its own turn may include startup context. Before the first assistant response, Pi cannot distinguish an extension’s custom `steer` from that context. Its content may be included in the automatic reply. Use `followUp` for separate inputs.
- Aborted, incomplete or unaddressed requests are marked `interrupted`, not retried. To finish an interrupted reply, tell Pi which message to answer. Delivery is not completion.
- No other extension is required. With a compatible entrance such as a pi-lark admin DM, only the matching final reply goes back to that entrance, not local inputs or progress.

### Contacting peers from a Lark or Feishu DM (optional)

With `pi-lark` and `pi-peer` installed and updated, the bot admin can DM “Set this session’s peer name to alpha” and confirm the card. Both naming and renaming require approval. The same resume rules apply. Groups and other users cannot use this entrance.

Say who should receive the message and what to send. For example: “Ask the reviewer: has the build passed?” A clear request to one online peer can go through without a card if Pi can relay your exact words. If the recipient or text needs confirmation, review the preview. Discussing a branch name alone is not a request to contact someone.

After “Ask neo for an update” is delivered, “Ask them” can follow without another prompt for up to 10 minutes. This is limited to consecutive messages in the same DM to the same live recipient. The bot shows who received the follow-up. Follow-ups do not extend the window. Name the recipient, especially when switching. For quotes, attachments, unclear recipients or a reassigned name, check the recipient, action and message on the card. A one-time approval does not authorize future sends.

`/stop` breaks the sequence. `/new` starts a fresh anonymous session. Reusing a name does not transfer threads or stop tasks running in other sessions.

Other trusted hosts can implement the same [`pi:session-entry` contract](https://github.com/norepfy/pi-buff/blob/main/README.md#session-entry). Local sessions need no provider.

### Local reviews

Try `/goal Ask main to review the patch, address the findings and rerun the tests` with `pi-goal`. No `pi-wake` is needed. A review arrives as an ordinary input. The agent can use it to continue the work, but it neither grants permission nor restarts a stopped goal. To prevent reply loops, a turn processing a reply cannot start a new conversation.

**Esc** doesn't cancel work in the other session. If a reviewer exits before picking up the request or a reply is removed from Pi's queue, check the other session before retrying. Removed replies are not automatically resent. Removing a request that itself needs a reply can block further mail until reload.

### Commands

```text
/peer               List online contacts
/peer name <alias>  Set or change the alias
/peer leave         Release and forget the alias, keeping messages
```

Tab completes commands. Aliases are case-insensitive, up to 32 letters (including Chinese), digits, `-` or `_`. Send, follow up and reply in natural language. An `unnamed peer #…` label is not a contact; use the original conversation.
