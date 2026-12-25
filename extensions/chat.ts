import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { type ChatEvent, type Mail, type Mailbox, unnamed } from "./mailbox.ts";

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
      entry.type === "custom" && entry.customType === chatType && entry.data ? [key(entry.data as ChatEvent)] : []));
    for (const { id, event } of pending) {
      const ref = { id, event };
      if (this.shown.has(key(ref))) continue;
      pi.appendEntry(chatType, ref);
      this.shown.add(key(ref));
    }
    box.displayed(pending[pending.length - 1].seq);
  }

  render(box: Mailbox, ref: ChatEvent, expanded: boolean, theme: Theme) {
    let m: Mail;
    try { m = box.get(ref.id); } catch { return undefined; }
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
    return new Text(header + quote + (content ? "\n" + content : "") + hint + details, 0, 0);
  }
}
