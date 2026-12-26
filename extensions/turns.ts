import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, MessageStartEvent } from "@earendil-works/pi-coding-agent";
import { databaseBusy, type Delivery, type Mail, type Mailbox } from "./mailbox.ts";

type Message = MessageStartEvent["message"];
type Destination = (text: string, signal: AbortSignal) => Promise<void>;
type Batch = { token: string; rows: Delivery[]; answer?: string };
export const topic = (m: Mail) => m.thread ?? m.id;
export const label = (owner: string, name: string) => name + "#" + owner.slice(0, 8);

function input(rows: Delivery[]) {
  const lines = rows.map(({ mail: m, event, target, clarification }) => {
    const incoming = event === "message";
    const kind = incoming ? clarification ? "clarify" : target ? m.kind : "progress"
      : event === "answered" ? "reply" : event;
    const from = incoming ? label(m.sender, m.fromName) : label(m.recipient, m.toName);
    return JSON.stringify({ from, kind, thread: topic(m), id: m.id, replyTo: target?.id,
      text: incoming ? m.body : m.answer, question: !incoming ? m.body : undefined,
      original: !incoming && target ? target.body : undefined });
  });
  const instruction = rows.length > 1 && rows.some(r => r.target)
    ? "Use peer reply with each replyTo id separately. Never share the whole batch."
    : rows[0].target ? "Your final answer goes to the sender." : "Report to the local user. Do not reply to the peer.";
  return ["[peer] " + instruction, ...lines].join("\n");
}

function finalText(message: Extract<Message, { role: "assistant" }>) {
  if (message.stopReason !== "stop" || message.content.some(p => p.type === "toolCall")) return;
  return message.content.flatMap(p => {
    if (p.type !== "text") return [];
    if (p.textSignature?.startsWith("{")) {
      try { if (JSON.parse(p.textSignature).phase === "commentary") return []; }
      catch { /* opaque provider signature */ }
    }
    return [p.text];
  }).join("\n").replaceAll("\t", " ").trim() || undefined;
}

// A return route belongs to one consumed input, not the next assistant
// message in the session. No model calls, extra transcript or second queue.
export class Turns {
  private offered?: Batch;
  private active?: Batch;
  private initial = false;
  private pending?: Batch;
  private destinations = new Map<string, { deliver: Destination; signal: AbortSignal }>();

  defer(id: string, deliver: Destination, signal: AbortSignal) {
    this.destinations.set(id, { deliver, signal });
  }

  poll(pi: ExtensionAPI, ctx: ExtensionContext, box: Mailbox) {
    for (const [id, d] of this.destinations) if (d.signal.aborted) this.destinations.delete(id);
    // Pi can report idle while awaiting other agent_settled handlers.
    // Only the corresponding input and settlement events own this route.
    if (this.offered || this.active) return;
    this.flush(box, ctx);
    if (this.pending) return;
    const rows = box.take().filter(({ mail, event }) => {
      const d = event !== "message" && this.destinations.get(mail.id);
      if (!d || (event !== "answered" && event !== "declined")) return true;
      this.destinations.delete(mail.id);
      void d.deliver(mail.answer ?? "Question declined.", d.signal).catch(() =>
        ctx.ui.notify("Could not return peer answer to its original entrance.", "warning"));
      return false;
    });
    if (!rows.length) return;
    const token = randomUUID();
    this.offered = { token, rows };
    try {
      pi.sendMessage({ customType: "peer", display: true, content: input(rows), details: { token } },
        { triggerTurn: true, deliverAs: "followUp" });
    } catch (error) {
      this.offered = undefined;
      box.interrupt();
      throw error;
    }
  }

  start(message: Message, box: Mailbox, ctx: ExtensionContext) {
    if (message.role === "assistant") {
      this.initial = false;
      if (this.active) this.active.answer = undefined;
      return;
    }
    if (message.role !== "user" && message.role !== "custom") return;
    if (message.role === "custom" && message.customType === "peer" && this.offered &&
      (message.details as { token?: string })?.token === this.offered.token) {
      this.active = this.offered;
      this.offered = undefined;
      this.initial = true;
    } else if (this.active && !(this.initial && message.role === "custom")) {
      // A steer or queued user prompt owns its own output. Initial extension
      // context appended alongside the trigger does not change the route.
      this.settle(box, ctx, false);
    }
  }

  end(message: Message) {
    if (this.active && message.role === "assistant") this.active.answer = finalText(message);
  }

  get processing() { return !!this.active; }

  target(id?: string, thread?: string) {
    const rows = this.active?.rows ?? [];
    const matches = rows.filter(r => r.target && (!id || r.target.id === id) && (!thread || topic(r.target) === thread));
    if (matches.length !== 1 || (rows.length > 1 && !id && !thread))
      throw Error("Use one replyTo id from the current batch.");
    return matches[0].target!;
  }

  settle(box: Mailbox, ctx: ExtensionContext, aborted: boolean) {
    const batch = this.active;
    this.active = undefined;
    this.initial = false;
    if (batch?.rows.some(r => r.target)) {
      if (aborted) batch.answer = undefined;
      this.pending = batch;
    }
    this.flush(box, ctx);
  }

  // Retry only a locked SQLite write, never re-run the model or rebroadcast
  // an undifferentiated answer to a mixed batch.
  private flush(box: Mailbox, ctx: ExtensionContext) {
    if (!this.pending) return;
    const { rows, answer } = this.pending;
    const id = rows.length === 1 && rows[0].target?.id;
    try {
      if (id && answer && box.get(id).state === "started") box.respond(id, answer);
    } catch (error) {
      if (databaseBusy(error)) return;
      ctx.ui.notify(String(error), "warning");
    }
    try {
      if (box.interrupt()) ctx.ui.notify("Peer request unfinished. Check /peer inbox; no automatic retry.", "warning");
      this.pending = undefined;
    } catch (error) {
      if (!databaseBusy(error)) throw error;
    }
  }
}
