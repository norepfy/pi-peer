import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { type ChatEvent, type Mail, type Mailbox, unnamed } from "./mailbox.ts";

// Older transcripts contain a single reference, not an array.
export type ChatEntry = ChatEvent | ChatEvent[];
const events = (entry: ChatEntry) => Array.isArray(entry) ? entry : [entry];
export const chatType = "pi-peer.chat";
export const label = (owner: string, name: string) => name + "#" + owner.slice(0, 8);
export const topic = (m: Mail) => m.thread ?? m.id;
const key = (event: ChatEvent) => event.id + ":" + event.event;

// Record only references: Pi can replay the UI without including peer text in model
// context, and a fork cannot display the parent's messages using copied references.
export class Chat {
  private shown?: Set<string>;

  display(pi: ExtensionAPI, ctx: ExtensionContext, box: Mailbox) {
    const pending = box.pending();
    if (!pending.length) return;
    // A crash can occur after Pi appends an entry but before SQLite sees its receipt.
    this.shown ??= new Set(ctx.sessionManager.getEntries().flatMap(entry =>
      entry.type === "custom" && entry.customType === chatType && entry.data ? events(entry.data as ChatEntry).map(key) : []));
    const batch = pending.filter(ref => !this.shown!.has(key(ref))).map(({ id, event }) => ({ id, event }));
    if (batch.length) {
      pi.appendEntry(chatType, batch.length === 1 ? batch[0] : batch);
      for (const ref of batch) this.shown.add(key(ref));
    }
    box.displayed(pending[pending.length - 1].seq);
  }

  // Inbox order alone misses replies to older outgoing questions. Resolve
  // "last peer" against the visible branch, including those replies.
  lastSender(ctx: ExtensionContext, box: Mailbox) {
    const branch = ctx.sessionManager.getBranch();
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry.type !== "custom" || entry.customType !== chatType || !entry.data) continue;
      const batch = events(entry.data as ChatEntry);
      for (let j = batch.length - 1; j >= 0; j--) {
        const ref = batch[j];
        let mail: Mail;
        try { mail = box.get(ref.id); } catch { return; }
        if (ref.event === "message") {
          if (mail.recipient === box.owner) return mail.sender;
        } else if (mail.sender === box.owner) return mail.recipient;
      }
    }
  }

  render(box: Mailbox, entry: ChatEntry, expanded: boolean, theme: Theme) {
    const lines = events(entry).map(ref => this.line(box, ref, expanded, theme)).filter(Boolean);
    if (!lines.length) return;
    if (lines.length > 1) lines.unshift(theme.fg("accent", "Peer · " + lines.length + " updates"));
    return new Text(lines.join("\n"), 0, 0);
  }

  private line(box: Mailbox, ref: ChatEvent, expanded: boolean, theme: Theme) {
    let m: Mail;
    try { m = box.get(ref.id); } catch { return undefined; }
    if (ref.event === "final") {
      if (m.sender !== box.owner) return undefined;
      const text = box.final(m.id);
      return text ? theme.fg("accent", "Answer · " + m.toName) + "\n" + text : undefined;
    }
    const original = ref.event === "message";
    const incoming = (m.recipient === box.owner) === original;
    const other = m.sender === box.owner ? m.toName : m.fromName;
    const otherOwner = m.sender === box.owner ? m.recipient : m.sender;
    const peer = other === unnamed ? label(otherOwner, other) : other;
    const kind = original ? m.kind : ref.event === "answered" ? "reply" : ref.event;
    const header = theme.fg("accent", (incoming ? "← " : "→ ") + peer) + theme.fg("dim", " · " + kind);
    const content = original ? m.body : ref.event === "answered" ? m.answer : null;
    const quote = original ? "" : theme.fg("dim", " · " + m.body.replaceAll("\n", " ").slice(0, 64));
    const details = expanded ? theme.fg("dim", `\nthread ${topic(m)} · id ${m.id}`) : "";
    const hint = incoming && original && m.state === "delivered" && m.kind === "ask"
      ? theme.fg("dim", "\n/peer reply <text> · /peer handle") : "";
    return header + quote + (content ? "\n" + content : "") + hint + details;
  }
}
