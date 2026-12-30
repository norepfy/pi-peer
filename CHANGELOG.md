# pi-peer

## [0.11.0]

- Corrections can reach a busy session before its next step. Waiting messages still arrive in batches.
- Local input no longer closes an open reply or forwards a private answer. Peer results stay separate from steering.

## [0.10.0]

- Set or change the current session's name without another confirmation. Name conflicts and access checks still apply.
- Keep pending replies and background follow-ups scoped to the original request. Update hosts using the session entry together.

## [0.9.0]

- Admin DM messages, follow-ups and replies are sent without confirmation cards; only naming or renaming requires approval. Recipients are resolved at delivery and access is checked for each action.
- A peer name is an address, not a permanent identity: changing hands affects only new messages. Existing messages, replies and threads stay with the original session.
- Managed sessions, including delegated Pi sessions, require a matching session entry and never fall back to local privileges.

## [0.8.0]

- A saved session again reclaims its last name on resume if available. If it is taken, Pi warns once and continues unnamed. Use `/peer leave` to forget the name. Set names discarded by 0.7.x once more after upgrading.

## [0.7.0]

- Resuming a saved session no longer reclaims its alias, even if the name is free. Only a live `/reload` keeps the name. Replies still belong to the original session, not a new holder of the alias.
- A goal can wait for a peer review. The final reply or interruption reopens the goal; progress updates and unrelated requests do not.

## [0.6.0]

- Use `/peer` to list online peers, `/peer name <alias>` to set a name and `/peer leave` to forget it. Send messages and follow up in natural language instead of using mailbox commands.
- Names are released on exit or crash and restored on resume if available. Offline sessions no longer accept new messages. Accepted requests and replies stay with the original session.
- Restart all sessions sharing the same Pi profile when upgrading.

## [0.5.0]

- Messages now run in the recipient’s main session with its context, tools and existing approvals. Use aliases only among trusted local sessions. This also applies to existing aliases and pending offline messages.
- Busy sessions take one ordered input per batch and reply to each origin separately. Removed the separate responder and its permission and wake controls.

## [0.4.0]

- Ask a named session in your own words and receive a final answer automatically. Direct exchanges no longer need per-step confirmations. Separate reads, alias changes and sensitive actions still require approval.
- Messages received while working appear in one ordered update when idle. Reply targets remain separate.
- Compatible chat entrances can return that final answer to the original conversation without forwarding local activity. Local use requires no other extension.

## [0.3.0]

- Conversations and replies now appear in the local chat instead of an unread counter. Continue a topic with `/peer ask .` or `/peer tell .`; `/peer reply` offers a choice if needed.
- Let Pi handle one question or resume once on the matching answer with explicit, revocable permission. Normal delivery does not start the model.
- Keep anonymous senders reachable in their own conversations, complete commands and contacts with Tab, and show the session alias in the footer.
- With pi-lark 0.5.0 or newer, the bot admin can contact peers from a DM with per-action confirmations.
