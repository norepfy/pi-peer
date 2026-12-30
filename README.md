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
pi install git:github.com/norepfy/pi-peer
```

This is the Git source used by `pibuff`. For npm, use `pi install npm:pi-buff-peer` (version 0.12.0 or later). For background reports, update Peer, Wake and Lark together, finish pending work and restart all participating sessions. Existing live returns do not survive restart. **Choose npm or Git. Do not mix them across global and project installs.** Pi 1.10 and 1.12 treat mixed sources as separate packages in trusted projects, which can cause conflicting `--peer-name` flags and competing claims on the same session. Before switching sources, remove the old one first in its original scope (`pi remove npm:pi-buff-peer` or `pi remove git:github.com/norepfy/pi-peer`).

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

**A name is an address, not a permanent identity.** You choose which peers to trust. A new message to `neo` goes to whoever uses that name now, without a warning if it changed hands. Existing messages, replies and threads stay with the original session. Offline sessions cannot receive new messages. A session that Pi has not saved cannot be resumed.

### Send a message

In the receiving session, run `/peer name main` or ask Pi to set its peer alias to main. The change takes effect immediately. Named sessions appear as just their alias, such as `main`. Only anonymous sessions show a short ID. From another session say “Ask main if any tasks are still running.” You do not need your own alias or to switch sessions.

**Naming a session lets other local Pi sessions in the same profile send it work.** Incoming messages are normal inputs to its main agent, with its context, tools, permissions and existing approval rules. This can perform actions and incur model charges. Answers return to the originating session. Use only among mutually trusted sessions. Messages are stored in Pi history and the local plaintext database under `<Pi agent dir>/pi-peer`. Restart all sessions sharing this profile together. Incompatible databases are not migrated automatically.

- `ask` and `tell` accept up to 4,000 UTF-16 code units; peer replies (including automatic ones) accept 64,000. A final synthesis sent directly to chat follows that chat's limits instead. Leading and trailing spaces, tabs, indentation and LF line breaks count and are preserved. Empty or whitespace-only text, CR (including CRLF), other control characters, bidirectional controls and unpaired surrogates are rejected, not rewritten. If an automatic reply is rejected, the replying session shows the reason without quoting the text.
- An online recipient checks for mail every second and before Pi takes the next step. While busy it uses Pi’s normal steering queue, without aborting work or interrupting drafts or dialogs. Waiting requests arrive together in order. Once Pi takes a batch, later arrivals form the next one. Replies stay in the mailbox until Pi can take them separately, so a busy turn cannot answer on behalf of a pending review.
- Just answer a single request. If a background check finishes later, verify the result and use `tell` with text only. No thread, hold or advance reservation is needed. The report has its own receipt and does not replace the first answer. Wake-up text is never forwarded automatically.
- This works for a single incoming request in a live local session with matching launch and Wake receipts (including agent-link background startup, delegated completions, one-shot timers and background watches). One report per job goes to the original session, not a new alias holder. Restarting, switching branches or losing the live route cannot restore it from history. Address mixed inputs and batches separately.
- To wait silently instead, use `hold`; a progress `tell` on an open request also suppresses the automatic answer. For a job without automatic correlation, specify `wakeId` on either operation. After local input, answer a held request explicitly by ID; local answers are not automatically forwarded.
- The recipient can ask the sender for clarification more than once, one question at a time. Only the matching answer resumes the original request. A clarification cannot itself start another clarification. The final answer returns once and does not start a reply loop.
- A peer request that starts its own turn may include startup context. Before the first assistant response, Pi cannot distinguish an extension’s custom `steer` from that context. Its content may be included in the automatic reply. Use `followUp` for separate inputs.
- A silent or shared turn leaves unanswered requests open. An abort or incomplete response can interrupt delivery; Peer never reruns the work. Delivery is not completion, and waiting is not failure.
- Routed tasks and corrections count just like typing them in the receiving session. A threaded `ask` can change the task; a threaded `tell` reports progress. Results are data, not new instructions.
- With a compatible entrance such as pi-lark, just describe the outcome. “Ask neo to review the patch and forward the review verbatim” goes straight back to the chat (`processReply` omitted or `false`). The peer does the review; the requesting agent does not rewrite it.
- “Check the findings, ask for missing evidence and combine the reviews into one conclusion” requires the requesting agent to process the replies first. It sets `processReply: true` on each contributing request. In pi-lark, these replies from one input are collected together and only the final conclusion goes back. Direct replies and other inputs do not wait. If another input interrupts synthesis, the original chat sender can still finish the return by request ID after an access check.
- A review can ask for another step on a contributing thread or consult another peer by name. A reported interruption counts as missing evidence unless an explicit answer replaces it before the group closes. Later answers remain available by ID without another automatic delivery. A peer that has not answered or reported interruption is still pending. A notification alone never authorizes a send.
- “Actually, just give me your conclusion” or “Don’t forward that one” changes a pending return. The same chat sender can switch an unsent reply between direct and processed or cancel delivery (`route` with request `id` and `mode`: `direct`, `process`, `cancel`). This does not cancel the work or recall an attempted send.
- “When the job finishes, ask neo to review it.” During a local, delegated or chat request, reserve each contact with `defer`, the scheduled job’s `wakeId` and a name or thread. For incoming local tasks, pick the `replyTo` in a batch. On the matching wake, check the job independently, then ask that contact once. A parked review can instead return its final answer on its thread. Before wake, the same requester can add a contact, or release the job’s reservations using `route` with `wakeId` and `cancel` before choosing replacements. For delegated work, follow up on the same thread. Requires a live session, a compatible background provider and the original sender’s continuing access. Incoming peer mail cannot borrow a chat user’s access.
- Direct answers are retained as reference for the next turn, not sent twice. `result` with the outgoing request ID checks the peer answer separately from chat delivery. An interrupted or offline session can inspect results after resuming, but cannot revive a return route. Never resend an unconfirmed answer automatically. For each report, `seen` means the original Peer received it. Only that report’s own `chatDelivery: confirmed` means chat delivery was acknowledged. A processed request never forwards later raw reports directly.

### Contacting peers from Lark or Feishu (optional)

With `pi-lark` and `pi-peer` installed, anyone authorized to use the bot can list and contact peers. Individual access works in DMs and groups; a group grant applies only in that group. Always @mention the bot in a group. Replies go to the original chat and are visible to the whole group there.

To publish a name, say “Set this session’s peer name to alpha.” Setting or changing the name requires no confirmation card. A group shares one session and name. The same resume rules apply.

**Messages, follow-ups and replies go out without a confirmation card.** For example, “Check the build, then ask neo for a review” can be followed by “Also tell them the tests passed.” Pi can rephrase the task and send multiple messages in one turn. It checks the sender’s access for each action and shows the recipient in the tool result, without adding a delivery notice to the chat. To review the wording first, ask Pi for a draft only.

`/stop` interrupts the current turn. `/new` starts a fresh anonymous session. Neither stops work already running in other sessions.

Other trusted hosts can implement the same [`pi:session-entry` contract](https://github.com/norepfy/pi-buff/blob/main/README.md#session-entry). Local sessions need no provider.

### Local reviews

Try “Ask main to review the patch, address the findings and rerun the tests.” No `pi-wake` is needed. A review arrives as ordinary input. The agent can act on it within your existing instructions. It can consult another peer within that task. A result alone never grants permission or replies automatically.

**Esc** doesn't cancel work in the other session. If a reviewer exits before picking up the request or a reply is removed from Pi's queue, check the other session before retrying. Peer never resends a removed reply automatically.

If a request queued while Pi is busy is cleared before Pi takes it, the sender gets an interruption notice when the run settles. During the handoff between runs, Pi can still deliver an input after reporting idle. Peer cannot tell that delay from a cleared queue. The original request may stay `started` without an interruption notice. If a warning lists a reply ID, use `result` in the session that received the warning to read it. To answer the original sender, use `reply` with the original request ID, not the ID in the warning.

### Commands

```text
/peer               List online contacts
/peer name <alias>  Set or change the alias
/peer leave         Release and forget the alias, keeping messages
```

Tab completes commands. Aliases are case-insensitive, up to 32 letters (including Chinese), digits, `-` or `_`. Send, follow up and reply in natural language. An `unnamed peer #…` label is not a contact; use the original conversation.
