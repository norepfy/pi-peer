import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, MessageStartEvent, ToolExecutionEndEvent } from "@earendil-works/pi-coding-agent";
import { databaseBusy, unnamed, type Delivery, type Mail, type Mailbox } from "./mailbox.ts";

type Message = MessageStartEvent["message"];
type Destination = (text: string, signal: AbortSignal) => Promise<void>;
type Batch = { details: { token: string }; rows: Delivery[]; results: string[]; mixed?: boolean; answer?: string };

export interface JobQuery {
  sessionId: string;
  event: ToolExecutionEndEvent | MessageStartEvent;
  add(source: string, id: string): void;
}
export const topic = (m: Mail) => m.thread ?? m.id;
export const label = (owner: string, name: string) => name === unnamed ? name + "#" + owner.slice(0, 8) : name;

function input(rows: Delivery[]) {
  const instruction = rows.length > 1 && rows.some(r => r.target)
    ? "Use peer reply with each replyTo id separately. Never share the whole batch."
    : rows[0].target ? "Your final answer goes to the sender." : "Report to the local user. Do not reply to the peer.";
  let content = "[peer] " + instruction;
  const items = rows.map(({ mail: m, event, target, clarification }) => {
    const incoming = event === "message";
    const kind = incoming ? clarification ? "clarify" : target ? m.kind : "progress"
      : event === "answered" ? "reply" : event;
    const from = incoming ? label(m.sender, m.fromName) : label(m.recipient, m.toName);
    content += "\n";
    const start = content.length;
    content += JSON.stringify({ from, kind, thread: topic(m), id: m.id, replyTo: target?.id,
      text: incoming ? m.body : m.answer, question: !incoming ? m.body : undefined,
      original: !incoming && target ? target.body : undefined });
    // Progress shares a thread, never the result's slot. A peer request is
    // an untrusted event, not a correction from the local user.
    const state = incoming ? target ? "request" : "progress" : event === "answered" ? "result" : "interrupted";
    const key = state === "progress" ? "peer:progress:" + topic(m) : "peer:" + m.id;
    return { key, state, start, end: content.length };
  });
  return { content, history: { kind: "events", items } };
}

function finalText(message: Extract<Message, { role: "assistant" }>) {
  return message.content.flatMap(p => {
    if (p.type !== "text") return [];
    if (p.textSignature?.startsWith("{")) {
      try { if (JSON.parse(p.textSignature).phase === "commentary") return []; }
      catch { /* opaque provider signature */ }
    }
    return [p.text];
  }).join("\n").replaceAll("\t", " ").trim();
}

// A return route belongs to one consumed input, not the next assistant
// message in the session. No model calls, extra transcript or second queue.
export class Turns {
  // Pi owns the queue. A live details object, not a copied token or
  // historical message, identifies its batch in either listener order.
  private deliveries = new WeakMap<object, Batch>();
  private offered?: Batch;
  private opening?: Batch;
  private active?: Batch;
  private unanswered = false;
  private guarded = false;
  private pending?: Batch;
  private destinations = new Map<string, { deliver: Destination; signal: AbortSignal }>();
  private launches = new Map<string, string>();
  private tracked = new Set<string>();

  // A tool result can be rewritten or rejected by another extension. Only
  // the creating call can offer its local reply at the final success hook.
  launch(callId: string, id?: string) {
    if (id) this.launches.set(callId, id);
    else this.launches.delete(callId); // An unqueried, rejected call ID can be reused.
  }

  jobs({ event, add }: JobQuery) {
    if (event.type === "tool_execution_end") {
      if (event.toolName !== "peer") return;
      const id = this.launches.get(event.toolCallId);
      this.launches.delete(event.toolCallId);
      if (!id || event.isError) return;
      add("pi-peer", id);
      this.tracked.add(id);
    } else if (event.type === "message_start") {
      const batch = this.delivery(event.message);
      if (batch) for (const id of batch.results.splice(0)) add("pi-peer", id);
    }
  }

  private delivery(message: Message) {
    if (message.role === "custom" && message.customType === "peer")
      return this.deliveries.get(message.details as object);
  }

  // Another run started and settled since the offer. Pi may have removed
  // a queued notice or still be deferring it. Keep its weak identity only;
  // never resend, and never give up an unresolved reply route.
  releaseNotice() {
    const batch = this.offered;
    if (!batch || batch.rows.some(r => r.target)) return [];
    this.offered = undefined;
    return batch.results;
  }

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
    // Do not mix a tracked outcome with a request that owns a return route.
    const tracked = this.tracked.size ? new Set(this.tracked) : undefined;
    const rows = box.take(tracked).filter(({ mail, event }) => {
      if (event !== "answered" || !mail.answer) return true;
      const d = this.destinations.get(mail.id);
      if (!d) return true;
      this.destinations.delete(mail.id);
      void d.deliver(mail.answer, d.signal).catch(() =>
        ctx.ui.notify("Could not return peer answer to its original entrance.", "warning"));
      return false;
    });
    if (!rows.length) return;
    const { content, history } = input(rows);
    const details = Object.freeze({ token: randomUUID(), history });
    const results = rows.flatMap(({ mail, event }) =>
      event !== "message" && this.tracked.delete(mail.id) ? [mail.id] : []);
    this.offered = { details, rows, results };
    this.deliveries.set(details, this.offered);
    try {
      pi.sendMessage({ customType: "peer", display: true, content, details },
        { triggerTurn: true, deliverAs: "followUp" });
    } catch (error) {
      this.deliveries.delete(details);
      this.offered = undefined;
      box.interrupt();
      throw error;
    }
  }

  before(message?: Message) {
    // Only the actual trigger can have startup context appended by Pi.
    this.opening = message && this.delivery(message) === this.offered ? this.offered : undefined;
  }

  start(message: Message, box: Mailbox, ctx: ExtensionContext) {
    if (message.role === "assistant" || message.role === "user") this.opening = undefined;
    if (message.role !== "user" && message.role !== "custom") return;
    const batch = this.delivery(message);
    if (message.role === "custom" && message.customType === "peer" &&
      (batch !== this.opening || this.unanswered)) this.opening = undefined;
    if (batch && batch === this.active) return;
    // Inputs consumed together share one answer. Keep explicit replies
    // possible, but never automatically send that joint answer to a peer.
    const mixed = this.unanswered;
    this.unanswered = true;
    if (message.role === "user") this.guarded = false;
    if (this.active && mixed && !batch && message.role === "custom") {
      if (this.active !== this.opening) this.active.mixed = true;
      return;
    }
    if (this.active) this.finish(box, ctx, false);
    if (!batch) return;
    if (batch === this.offered) this.offered = undefined;
    batch.mixed = mixed;
    this.active = batch;
    this.guarded = true;
  }

  end(message: Message) {
    // A successful stop closes the reply, even if empty. An automatic
    // continuation can produce private output without a new message_start.
    if (message.role !== "assistant" || message.stopReason !== "stop" ||
      message.content.some(p => p.type === "toolCall")) return;
    this.unanswered = false;
    if (this.active) this.active.answer ??= finalText(message);
  }

  // A custom follow-up can end a route but cannot grant a new one.
  get processing() { return !!this.active && !this.active.mixed; }
  get replyOnly() { return this.guarded; }

  target(id?: string, thread?: string) {
    const rows = this.active && this.active.answer === undefined ? this.active.rows : [];
    const matches = rows.filter(r => r.target && (!id || r.target.id === id) && (!thread || topic(r.target) === thread));
    if (matches.length !== 1 || ((rows.length > 1 || this.active?.mixed) && !id && !thread))
      throw Error("Use one replyTo id from the current batch.");
    return matches[0].target!;
  }

  settle(box: Mailbox, ctx: ExtensionContext, aborted: boolean) {
    this.opening = undefined;
    this.guarded = this.unanswered = false;
    this.launches.clear();
    this.finish(box, ctx, aborted);
  }

  private finish(box: Mailbox, ctx: ExtensionContext, aborted: boolean) {
    const batch = this.active;
    if (batch) this.deliveries.delete(batch.details);
    this.active = undefined;
    if (batch?.rows.some(r => r.target)) {
      if (aborted || batch.mixed) batch.answer = undefined;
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
      if (box.interrupt()) ctx.ui.notify("Peer request unfinished. No automatic retry.", "warning");
      this.pending = undefined;
    } catch (error) {
      if (!databaseBusy(error)) throw error;
    }
  }
}
