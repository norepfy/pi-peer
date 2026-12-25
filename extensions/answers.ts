import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { answerInstruction } from "./copy.ts";
import { digest, plain, type Contact, type Mailbox } from "./mailbox.ts";

const quota = 3;
const minutes = 30;
export const terms = `${quota} questions · ${minutes} min`;

type Permit = {
  sender: Contact; brief: string; model: NonNullable<ExtensionContext["model"]>;
  id: string; since: number; remaining: number; expires: number; controller: AbortController;
};

// Only one in-memory permit, never restored. A request's durable 'started' transition
// consumes a use before the provider sees anything, even if the process dies.
export class Answers {
  private permit?: Permit;
  private busy = false;
  private interrupted = false;

  revoke() {
    const old = this.permit;
    this.permit = undefined;
    old?.controller.abort();
  }

  grant(box: Mailbox, sender: Contact, brief: string, model: Permit["model"]) {
    if (!box.matches(sender) || !box.self()) throw Error("Check /peer list and try again.");
    this.revoke();
    this.permit = {
      sender, brief, model, id: randomUUID(), since: box.watermark(), remaining: quota,
      expires: Date.now() + minutes * 60_000, controller: new AbortController(),
    };
  }

  private valid(p: Permit, ctx: ExtensionContext) {
    return this.permit === p && Date.now() < p.expires && ctx.model === p.model && ctx.isProjectTrusted();
  }

  status(box: Mailbox, ctx: ExtensionContext) {
    const p = this.permit;
    if (!p) return "";
    if (!this.valid(p, ctx) || !box.matches(p.sender) || (!p.remaining && !this.busy)) {
      this.revoke();
      return "";
    }
    return `auto → ${p.sender.name} · ${p.remaining} left${this.busy ? " · answering" : ""}`;
  }

  async poll(pi: ExtensionAPI, ctx: ExtensionContext, box: Mailbox, ready: () => boolean) {
    if (this.busy) return;
    // Retry only the status write, never the model request.
    if (this.interrupted) {
      box.interrupt();
      this.interrupted = false;
    }
    const p = this.permit;
    if (!p || !p.remaining || !this.valid(p, ctx) || !ready()) return;
    const model = p.model.provider + "/" + p.model.id;
    const item = box.start(p.sender, p.since, p.id, digest(p.brief), model);
    if (!item) return;
    this.busy = true;
    this.interrupted = true;
    p.remaining--;
    try {
      if (!this.valid(p, ctx) || !ready()) throw Error();
      const signal = AbortSignal.any([p.controller.signal, AbortSignal.timeout(60_000)]);
      const message = await ctx.modelRegistry.complete(p.model, {
        systemPrompt: answerInstruction,
        messages: [{ role: "user", content: JSON.stringify({ brief: p.brief, question: item.body }), timestamp: Date.now() }],
      }, { maxTokens: 512, maxRetries: 0, signal });
      if (message.usage && box.isOpen) {
        pi.appendUsage({ kind: "pi-peer", provider: message.provider, model: message.model, usage: message.usage });
      }
      if (this.permit !== p) return;
      if (message.stopReason !== "stop" || message.content.some(part => part.type === "toolCall")) throw Error();
      const answer = plain(message.content.filter(part => part.type === "text").map(part => part.text).join("\n"));
      box.finish(item.id, p.sender, answer, () => !signal.aborted && this.valid(p, ctx));
      this.interrupted = false;
    } catch {
      // A provider error or partial result might contain private diagnostics.
    } finally {
      this.busy = false;
      if (this.interrupted) {
        box.interrupt();
        this.interrupted = false;
      }
    }
  }
}
