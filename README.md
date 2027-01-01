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

This is the Git source used by `pibuff`. For npm, use `pi install npm:pi-buff-peer` (version 0.12.0 or later). **Choose npm or Git. Do not mix them across global and project installs.** Pi 1.10 and 1.12 treat mixed sources as separate packages in trusted projects, which can cause conflicting `--peer-name` flags and competing claims on the same session. Before switching sources, remove the old one first in its original scope (`pi remove npm:pi-buff-peer` or `pi remove git:github.com/norepfy/pi-peer`).

You can install the same source globally and in a project. A trusted project uses its own copy when configured, otherwise the global one. If both are installed, update both so an older global copy cannot claim the session lock during startup.

Reload both trusted TUI sessions. To load temporarily instead: `pi -e /absolute/path/to/pi-peer/extensions/index.ts`.

### Set a name at launch

```sh
pi --peer-name alice
pi --name "Build review" --peer-name backend
```

The alias works before the first prompt and is independent of Pi’s `--name` title. The launch flag is not reapplied on reload or session switch.

In Herdr, the Agents sidebar shows your peer name, for example `pi (neo)`. Renaming or leaving updates the display without changing the tab title or Herdr agent name.

A saved session remembers its last successful name and releases it on exit, crash, or `/reload` without reserving it. On resume or reload, it reclaims the name if free. If another session has it, Pi warns and continues unnamed without taking it over. Resume or reload again, or use `/peer name <alias>` to choose a name.

`--peer-name` takes precedence on launch. `/peer leave` releases and forgets the name. New sessions and forks start unnamed.

`/peer` and the model’s `peer list` show this session first: `buff *` or `#a1b2c3d4 *`. The eight characters match the hash on your anonymous messages. Other names follow, one per line. Check the list for current identity; history is a snapshot. Peer adds no identity to the system prompt.

**A name is an address, not a permanent identity.** You choose which peers to trust. A new message to `neo` goes to whoever uses that name now, without a warning if it changed hands. Offline sessions cannot receive new messages. A session that Pi has not saved cannot be resumed.

### Send a message

Run `/peer name main` in the receiving session, or ask Pi to name it. In another session say “Tell main to hold off on publishing.” Send another message to change your mind. Both directions use `send` with a name. Peer never sends assistant output automatically.

Both sessions show the same heading, `[peer] neo → buff`, with the message on the next line. A reply shows `[peer] buff → neo`. Renaming a session does not change earlier headings. Anonymous senders appear only as a short hash, e.g. `[peer] #a1b2c3d4 → buff`. It is not an address or proof of identity.

**Use only among mutually trusted sessions.** Incoming messages reach the main model and may cause tool use, file access and charges. Idle sessions start a turn; busy sessions use Pi’s steering mode without submitting the editor draft. A successful send means the online peer accepted the message, not that it was acted on. Clearing the queue or interrupting a run does not trigger a resend.

- Up to 4,000 UTF-16 code units. Spaces, tabs and LF line breaks are preserved. Blank messages, CR, other controls, bidirectional controls and unpaired surrogates are rejected.
- Messages are delivered directly over a private local socket to the online Pi session and are never written to the database or an offline mailbox. Pi keeps the history. Peer does not deduplicate tool calls. Only name preferences and online contacts are stored in `<Pi agent dir>/pi-peer`.
- Managed sessions check access through the [`pi:session-entry` contract](https://github.com/norepfy/pi-buff/blob/main/README.md#session-entry). Delivery is to a Pi session, not automatic forwarding to an external chat.

### Commands

```text
/peer               List online contacts
/peer name <alias>  Set or change the alias
/peer leave         Release and forget the alias, keeping messages
```

Tab completes commands. Aliases are case-insensitive, up to 32 letters (including Chinese), digits, `-` or `_`. Send, follow up and reply in natural language.
