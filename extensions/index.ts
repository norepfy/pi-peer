import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Answers, terms } from "./answers.ts";
import * as copy from "./copy.ts";
import { alias, databaseBusy, digest, Mailbox, peekContacts, plain, unnamed, type Contact, type Mail } from "./mailbox.ts";

const operations = ["list", "name", "tell", "ask", "inbox", "sent", "read", "reply"] as const;
const parameters = Type.Object({
  op: StringEnum(operations),
  name: Type.Optional(Type.String()),
  text: Type.Optional(Type.String()),
  id: Type.Optional(Type.String()),
  page: Type.Optional(Type.Integer({ minimum: 1 })),
});
type Request = Static<typeof parameters>;

const label = (owner: string, name: string) => name + "#" + owner.slice(0, 8);
const contact = (c: Contact) => label(c.owner, c.name);
function summary(m: Mail) {
  const from = label(m.sender, m.fromName);
  const to = label(m.recipient, m.toName);
  const source = m.state === "answered" ? (m.model ? " · brief via " + m.model : " · manual") : "";
  return `${m.id} · ${from} → ${to} · ${m.kind} · ${m.state}${source}`;
}

function body(m: Mail) {
  return [copy.untrustedLabel, summary(m), new Date(m.sent).toISOString(), m.body,
    ...(m.answer ? ["Reply:", m.answer] : [])].join("\n");
}

type Authorize = (preview?: string, signal?: AbortSignal) => Promise<void>;

function start(pi: ExtensionAPI, ctx: ExtensionContext, remote?: Authorize) {
  const session = ctx.sessionManager.getSessionId();
  const file = ctx.sessionManager.getSessionFile();
  const directory = join(getAgentDir(), "pi-peer");
  const answers = new Answers();
  let store: Mailbox | undefined;
  let timer: NodeJS.Timeout | undefined;
  let status: string | undefined;
  let closed = false;
  let prompts = 0;

  function current() {
    if (closed || !ctx.isProjectTrusted() || ctx.sessionManager.getSessionId() !== session ||
      ctx.sessionManager.getSessionFile() !== file) throw Error("Peer session changed.");
  }

  function refresh(checkAnswers = false) {
    if (!store || closed) return;
    try {
      current();
      const count = store.unread();
      const permit = answers.status(store, ctx);
      const name = store.self()?.name;
      const next = [name ? `🏷️ ${name}` : count && "peer", count && `${count} unread`, permit]
        .filter(Boolean).join(" · ") || undefined;
      if (status !== next) {
        ctx.ui.setStatus("pi-peer", next);
        status = next;
      }
      if (checkAnswers) void answers.poll(pi, ctx, store, () => !prompts && ctx.isIdle() &&
        !ctx.hasPendingMessages() && !ctx.ui.getEditorText()).catch(disable);
    } catch (error) { disable(error); }
  }

  function disable(error: unknown) {
    if (closed || databaseBusy(error)) return;
    close();
    ctx.ui.notify("Peer mailbox unavailable; reload to recover.", "warning");
  }

  function owner() {
    // Moving the file preserves identity. Reusing a --session-id for a new file doesn't.
    const birth = ctx.sessionManager.getHeader()?.timestamp;
    if (!birth) throw Error("Missing session header.");
    return digest(JSON.stringify([session, birth]));
  }

  function complete(prefix: string) {
    const input = prefix.trimStart();
    if (!/\s/.test(input)) {
      return copy.commands.flatMap(([op, args, description]) => {
        const value = args.startsWith("<") ? op + " " : op;
        return op.startsWith(input) && input !== value
          ? [{ value, label: (op + " " + args).trimEnd(), description }] : [];
      });
    }
    const match = /^(tell|ask|permit)\s+(\S*)$/.exec(input);
    if (!match) return null;
    const [, op, partial] = match;
    const key = partial.normalize("NFKC").toLowerCase();
    try {
      current();
      if (!file || !existsSync(file)) return null;
      const me = owner();
      const rows = store?.contacts() ?? peekContacts(directory);
      if (op === "permit" && rows.some(c => c.name.toLowerCase() === key)) return null;
      return rows.filter(c => c.owner !== me && c.name.toLowerCase().startsWith(key))
        .map(c => ({ value: op + " " + c.name + (op === "permit" ? "" : " "), label: c.name }));
    } catch { return null; } // Unavailable or busy; report errors only on submission.
  }

  function mailbox() {
    current();
    if (!file || !existsSync(file)) throw Error("Use a saved session. Send a normal prompt first.");
    if (!store) {
      store = new Mailbox(directory, owner());
      timer = setInterval(() => refresh(true), 1000);
      timer.unref();
    }
    return store;
  }

  function close() {
    closed = true;
    clearInterval(timer);
    if (status) ctx.ui.setStatus("pi-peer", undefined);
    answers.revoke();
    store?.close();
  }

  function free() {
    current();
    if (prompts || ctx.ui.getEditorText()) throw Error("Finish the active prompt or draft first.");
  }

  async function approve(title: string, detail: string, signal?: AbortSignal) {
    free();
    const preview = title + "\n" + detail;
    if (remote) {
      await remote(preview, signal);
      free();
      return;
    }
    // Reserve space for Pi's non-scrolling selector so Allow never authorizes unseen text.
    const { columns, rows } = process.stdout;
    if (!columns || columns < 48 || !rows || wrapTextWithAnsi(preview, columns - 6).length > rows - 16) {
      throw Error(copy.previewError);
    }
    const resized = new AbortController();
    const cancel = () => resized.abort();
    const guard = signal ? AbortSignal.any([signal, resized.signal]) : resized.signal;
    process.stdout.once("resize", cancel);
    try {
      const result = await ctx.ui.select(preview, ["Cancel", "Allow"], { signal: guard, blockedKind: "permission" });
      current();
      if (result !== "Allow" || guard.aborted) throw Error("Cancelled.");
    } finally {
      process.stdout.off("resize", cancel);
    }
  }

  async function action(request: Request, call?: { nonce: string; signal?: AbortSignal }) {
    const { op, name = "", id = "", text = "", page = 1 } = request;
    const box = mailbox();
    switch (op) {
      case "list":
        return box.contacts().map(c => contact(c) + (c.owner === box.owner ? " (you)" : "")).join("\n") || "No peers yet. /peer name Alice";
      case "name": {
        const value = alias(name);
        if (call) {
          const before = box.self();
          await approve(copy.nameWarning, `${before?.name ?? unnamed} → ${value}`, call.signal);
          if (box.self()?.revision !== before?.revision) throw Error("Peer name changed. Try again.");
        }
        box.name(value);
        answers.revoke();
        refresh();
        return label(box.owner, value);
      }
      case "tell":
      case "ask": {
        const to = box.lookup(name);
        const payload = plain(text);
        if (call) await approve(copy.sendWarning, `${op} → ${contact(to)}\n${payload}`, call.signal);
        const key = box.send(to, op, payload, call?.nonce ?? randomUUID());
        return summary(box.get(key));
      }
      case "inbox":
      case "sent":
        return box.list(op, page).map(summary).join("\n") || "No messages on this page.";
      case "read": {
        const mail = box.get(id);
        if (call) await approve(copy.readWarning, summary(mail), call.signal);
        return body(box.read(id));
      }
      case "reply": {
        const mail = box.get(id);
        const payload = plain(text);
        if (call) await approve(copy.replyWarning, summary(mail) + "\n" + payload, call.signal);
        box.respond(id, payload);
        return summary(box.get(id));
      }
      default: throw Error("Unknown peer operation.");
    }
  }

  async function command(args: string) {
    const [, op = "list", target = "", text = ""] = /^(\S+)?(?:\s+(\S+))?(?:\s+([\s\S]*))?$/.exec(args.trim())!;
    if (op === "help") return copy.help;
    if (op === "revoke") {
      answers.revoke();
      return "Auto-answers off.";
    }
    if (text && !["tell", "ask", "reply"].includes(op)) return copy.help;
    if (op === "leave" && !target) {
      const box = mailbox();
      answers.revoke();
      box.leave();
      refresh();
      return "Unlisted.";
    }
    if (op === "decline") {
      const box = mailbox();
      box.respond(target);
      return summary(box.get(target));
    }
    if (op === "permit") {
      const box = mailbox();
      const sender = box.lookup(target);
      const model = ctx.model;
      if (!box.self()) throw Error("Set /peer name first.");
      if (!model || model.api === "pi-virtual") throw Error("Select a physical model first.");
      free();
      const draft = await ctx.ui.editor("Shareable brief → " + contact(sender));
      if (!draft) return "Cancelled.";
      const brief = plain(draft, 2000);
      const scope = `${contact(sender)} · ${model.provider}/${model.id} · ${terms}`;
      await approve(copy.grantWarning, scope + "\n" + brief);
      if (model !== ctx.model) throw Error("Model changed.");
      answers.grant(box, sender, brief, model);
      return "Auto-answers → " + scope;
    }
    const match = operations.find(key => key === op);
    if (!match) return copy.help;
    return action({ op: match, name: target, id: target, text, page: Number(target || 1) });
  }

  pi.registerTool({
    name: "peer", label: "Peer", description: copy.toolDescription, parameters,
    async execute(callId, request, signal) {
      // Some providers reuse call IDs across turns. Only deduplicate within one source entry.
      const nonce = JSON.stringify([ctx.sessionManager.getLeafId(), callId]);
      // Even metadata is available only during an authenticated admin DM delivery.
      if (remote) await remote(undefined, signal);
      const text = await action(request, { nonce, signal });
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  if (file && existsSync(file) && existsSync(join(directory, "mail.db"))) {
    try { mailbox(); refresh(); } catch (error) { ctx.ui.notify(String(error), "warning"); }
  }

  return {
    command, complete, close,
    prompt(delta: number) { prompts = Math.max(0, prompts + delta); },
    modelChanged() { answers.revoke(); },
  };
}

export default function peer(pi: ExtensionAPI) {
  // getFlag() is extension-scoped. The bridge passes its own flag on both launch and resume.
  if (process.argv.some(arg => /^--delegation-socket(?:=|$)/.test(arg))) return;

  let active: ReturnType<typeof start> | undefined;
  function activate(ctx: ExtensionContext, remote?: Authorize) {
    active?.close();
    active = ctx.mode === "tui" && ctx.isProjectTrusted() && ctx.sessionManager.getSessionFile()
      ? start(pi, ctx, remote) : undefined;
  }
  const worker = process.env.PI_LARK_WORKER === "1";
  if (worker) {
    if (!process.env.PI_LARK_SOCKET) return;
    pi.events.on("pi-lark:peer", data => {
      const { ctx, authorize } = data as { ctx: ExtensionContext; authorize: Authorize };
      if (typeof authorize === "function") activate(ctx, authorize);
    });
  } else pi.on("session_start", (_, ctx) => activate(ctx));
  pi.on("session_shutdown", () => { active?.close(); active = undefined; });
  pi.on("ui_prompt_start", () => active?.prompt(1));
  pi.on("ui_prompt_end", () => active?.prompt(-1));
  pi.on("model_select", () => active?.modelChanged());
  if (worker) return;
  pi.registerCommand("peer", {
    description: copy.commandDescription,
    getArgumentCompletions: prefix => active?.complete(prefix) ?? null,
    async handler(args, ctx) {
      if (!active) return ctx.ui.notify("Peer needs a trusted, persistent Pi TUI.", "warning");
      try { ctx.ui.notify(await active.command(args), "info"); }
      catch (error) { ctx.ui.notify(String(error), "error"); }
    },
  });
}
