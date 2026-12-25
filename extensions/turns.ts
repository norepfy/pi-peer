import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { topic } from "./chat.ts";
import { untrustedLabel } from "./copy.ts";
import type { Contact, Mail, Mailbox } from "./mailbox.ts";

const lifetime = 30 * 60_000;
export const turnScope = "One start · expires in 30 min · may use tools and paid tokens";

// Distinct from the tool-free brief responder. No persisted authorization, no
// inferred consent from a name or from an unrelated request in the same topic.
export class Turns {
  private incoming?: { sender: Contact; since: number; until: number };
  private waiting = new Map<string, number>();

  allow(box: Mailbox, sender: Contact) {
    if (!box.matches(sender) || !box.self()) throw Error("Check /peer list and try again.");
    this.incoming = { sender, since: box.watermark(), until: Date.now() + lifetime };
  }

  wait(id: string) {
    this.waiting.set(id, Date.now() + lifetime);
  }

  stopListening() {
    this.incoming = undefined;
  }

  revoke() {
    this.stopListening();
    this.waiting.clear();
  }

  status(box: Mailbox) {
    const p = this.incoming;
    if (p && (Date.now() >= p.until || !box.matches(p.sender))) this.incoming = undefined;
    for (const [id, until] of this.waiting) {
      if (Date.now() >= until || box.get(id).state === "declined") this.waiting.delete(id);
    }
    return [this.incoming && "wake once ← " + this.incoming.sender.name,
      this.waiting.size && `waiting · ${this.waiting.size}`].filter(Boolean).join(" · ");
  }

  // Called only when idle with no pending input. Consume before entering Pi:
  // a lost handoff may not silently run a second time.
  poll(pi: ExtensionAPI, box: Mailbox) {
    for (const [id, until] of this.waiting) {
      const item = box.get(id);
      if (item.state !== "answered" || Date.now() >= until) continue;
      this.waiting.delete(id);
      this.trigger(pi, item, true);
      return true;
    }
    const p = this.incoming;
    if (!p || Date.now() >= p.until || !box.matches(p.sender)) return false;
    const item = box.nextQuestion(p.sender, p.since);
    if (!item || !box.matches(p.sender)) return false;
    this.incoming = undefined;
    if (item.state !== "delivered") return false;
    this.trigger(pi, item);
    return true;
  }

  handle(pi: ExtensionAPI, box: Mailbox, item: Mail) {
    box.takeOver(item.id);
    const p = this.incoming;
    if (p && box.nextQuestion(p.sender, p.since)?.id === item.id) this.incoming = undefined;
    this.trigger(pi, item);
  }

  private trigger(pi: ExtensionAPI, item: Mail, resume = false) {
    const data = { thread: topic(item), id: item.id, from: resume ? item.toName : item.fromName,
      question: item.body, ...(resume ? { reply: item.answer } : {}) };
    const instruction = resume ? "Continue the task waiting for this reply." :
      "Review this question. To answer use peer op=reply with its id. For clarification use op=ask with its thread.";
    pi.sendMessage({ customType: "pi-peer.turn", display: false,
      content: instruction + "\n" + untrustedLabel + "\n" + JSON.stringify(data) }, { triggerTurn: true });
  }
}
