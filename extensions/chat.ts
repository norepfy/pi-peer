import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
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
    const view = new Container();
    const lines: string[] = [];
    const flush = () => {
      if (!lines.length) return;
      const tag = theme.fg("customMessageLabel", theme.bold("[peer]"));
      const body = lines.length === 1 ? lines[0]
        : theme.fg("dim", lines.length + " messages") + "\n\n" + lines.join("\n\n");
      if (view.children.length) view.addChild(new Spacer(1));
      view.addChild(new Text(tag + " " + body, 1, 0));
      lines.length = 0;
    };
    for (const ref of events(entry)) {
      let mail: Mail;
      try { mail = box.get(ref.id); } catch { continue; }
      if (ref.event !== "final") {
        lines.push(this.line(box, mail, ref, expanded, theme));
        continue;
      }
      // Keep the local synthesis out of the count, even on replay of a mixed batch.
      if (mail.sender !== box.owner) continue;
      const answer = box.final(mail.id);
      if (!answer) continue;
      flush();
      if (view.children.length) view.addChild(new Spacer(1));
      view.addChild(new Markdown(answer, 1, 0, getMarkdownTheme()));
    }
    flush();
    return view.children.length ? view : undefined;
  }

  private line(box: Mailbox, m: Mail, ref: ChatEvent, expanded: boolean, theme: Theme) {
    const original = ref.event === "message";
    const incoming = (m.recipient === box.owner) === original;
    const other = m.sender === box.owner ? m.toName : m.fromName;
    const otherOwner = m.sender === box.owner ? m.recipient : m.sender;
    const peer = other === unnamed ? label(otherOwner, other) : other;
    const kind = original ? m.kind : ref.event === "answered" ? "reply" : ref.event;
    const header = theme.fg("accent", (incoming ? "← " : "→ ") + peer) + theme.fg("dim", " · " + kind);
    const content = original ? m.body : ref.event === "answered" ? m.answer : null;
    const quote = original || (content && !expanded) ? "" : theme.fg("dim", " · " + m.body.replaceAll("\n", " ").slice(0, 64));
    const details = expanded ? theme.fg("dim", `\nthread ${topic(m)} · id ${m.id}`) : "";
    const hint = expanded && incoming && original && m.state === "delivered" && m.kind === "ask"
      ? theme.fg("dim", "\n/peer reply <text> · /peer handle") : "";
    return header + quote + (content ? "\n" + theme.fg("customMessageText", content) : "") + hint + details;
  }
}
