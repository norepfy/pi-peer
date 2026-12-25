import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { plain } from "./mailbox.ts";

// The main model can see tools and private history. Independently extract a
// quote from ONLY this input; neither model may invent the outgoing body.
const instruction = 'Extract one explicit user instruction to message a local Pi session. Return JSON only: ' +
  '{"op":"ask"|"tell"|"reply","target":"literal alias or ID","text":"exact contiguous quote of what to send"}. ' +
  'For a reply to the pending peer use target "" unless explicitly named. Exclude addressing words from text. ' +
  'Return {} for negation, quoted commands, mere mentions, ambiguous requests or requests to fetch private data.';

export async function direct(pi: ExtensionAPI, ctx: ExtensionContext, input: string, op: string,
  targets: string[], signal?: AbortSignal) {
  const model = ctx.model;
  if (!model || !input.trim() || input.length > 4000) return;
  const normalize = (value: string) => value.normalize("NFKC").toLowerCase();
  // Aliases are restricted to letters, digits, underscore and hyphen.
  const allowed = targets.filter(target => !target ||
    new RegExp("(?<![a-z0-9_-])" + normalize(target) + "(?![a-z0-9_-])", "u").test(normalize(input)));
  if (!allowed.length) return;
  try {
    const guard = AbortSignal.timeout(30_000);
    const result = await ctx.modelRegistry.complete(model, {
      systemPrompt: instruction, messages: [{ role: "user", content: input, timestamp: Date.now() }],
    }, { maxRetries: 0, maxTokens: 1024, signal: signal ? AbortSignal.any([signal, guard]) : guard });
    if (result.usage) pi.appendUsage({ kind: "pi-peer", provider: result.provider, model: result.model, usage: result.usage });
    if (guard.aborted || result.stopReason !== "stop" || result.content.some(c => c.type === "toolCall")) return;
    const raw = result.content.filter(c => c.type === "text").map(c => c.text).join("");
    const intent = JSON.parse(raw);
    if (intent.op !== op) return;
    const target = allowed.find(value => normalize(intent.target) === normalize(value));
    if (target === undefined) return;
    const quote = plain(intent.text);
    if (input.includes(quote)) return { target, text: quote };
  } catch { /* No verified quote: fall back to the existing preview. */ }
}
