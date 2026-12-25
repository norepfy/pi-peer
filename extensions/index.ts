import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Answers, terms } from "./answers.ts";
import { Chat, chatType, label, topic } from "./chat.ts";
import { Turns, turnScope } from "./turns.ts";
import * as copy from "./copy.ts";
import { alias, databaseBusy, digest, Mailbox, peekContacts, plain, unnamed, type ChatEvent, type Contact, type Mail } from "./mailbox.ts";

const operations = ["list", "name", "tell", "ask", "inbox", "sent", "read", "reply"] as const;
const parameters = Type.Object({
  op: StringEnum(operations),
  name: Type.Optional(Type.String()),
  text: Type.Optional(Type.String()),
  id: Type.Optional(Type.String()),
  thread: Type.Optional(Type.String()),
  page: Type.Optional(Type.Integer({ minimum: 1 })),
});
type Request = Static<typeof parameters>;

const contact = (c: Pick<Contact, "owner" | "name">) => label(c.owner, c.name);
function summary(m: Mail) {
  const from = label(m.sender, m.fromName);
  const to = label(m.recipient, m.toName);
  const source = m.state === "answered" ? (m.model ? " · brief via " + m.model : " · manual") : "";
  return `${m.id} · ${from} → ${to} · ${m.kind} · ${m.state}${source} · thread ${topic(m)}`;
}

function body(m: Mail) {
  return [copy.untrustedLabel, summary(m), new Date(m.sent).toISOString(), m.body,
    ...(m.answer ? ["Reply:", m.answer] : [])].join("\n");
}

type Authorize = (preview?: string, signal?: AbortSignal) => Promise<void>;

function start(pi: ExtensionAPI, ctx: ExtensionContext, remote?: Authorize, reload = false) {
  const session = ctx.sessionManager.getSessionId();
  const file = ctx.sessionManager.getSessionFile();
  const directory = join(getAgentDir(), "pi-peer");
  const answers = new Answers();
  const turns = new Turns();
  const chat = new Chat();
  let policyRevision = 0;
  function revoke() {
    policyRevision++;
    answers.revoke();
    turns.revoke();
  }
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
      store.checkSaved();
      const permit = answers.status(store, ctx);
      const name = store.self()?.name;
      const next = [name && `😎 ${name}`, permit, turns.status(store)]
        .filter(Boolean).join(" · ") || undefined;
      if (status !== next) {
        ctx.ui.setStatus("pi-peer", next);
        status = next;
      }
      if (!checkAnswers || remote) return;
      if (!prompts && ctx.isIdle()) chat.display(pi, ctx, store);
      if (ready() && turns.poll(pi, store)) return;
      void answers.poll(pi, ctx, store, ready).catch(disable);
    } catch (error) { disable(error); }
  }

  function ready() {
    return !prompts && ctx.isIdle() && !ctx.hasPendingMessages() && !ctx.ui.getEditorText();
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
        const value = args.startsWith("<") || op === "reply" ? op + " " : op;
        return op.startsWith(input) && input !== value
          ? [{ value, label: (op + " " + args).trimEnd(), description }] : [];
      });
    }
    const match = /^(tell|ask|permit|allow)\s+(\S*)$/.exec(input);
    if (!match) return null;
    const [, op, partial] = match;
    const key = partial.normalize("NFKC").toLowerCase();
    try {
      current();
      if (!file) return null;
      const me = owner();
      const rows = store?.contacts() ?? peekContacts(directory);
      const needsText = op === "ask" || op === "tell";
      if (!needsText && rows.some(c => c.name.toLowerCase() === key)) return null;
      return rows.filter(c => c.owner !== me && c.name.toLowerCase().startsWith(key))
        .map(c => ({ value: op + " " + c.name + (needsText ? " " : ""), label: c.name }));
    } catch { return null; } // Unavailable or busy; report errors only on submission.
  }

  function mailbox() {
    current();
    if (!file) throw Error("Use a persistent Pi session.");
    if (!store) {
      store = new Mailbox(directory, owner(), file);
      timer = setInterval(() => refresh(true), 1000);
      timer.unref();
    }
    return store;
  }

  function close(reloading = false) {
    closed = true;
    clearInterval(timer);
    if (status) ctx.ui.setStatus("pi-peer", undefined);
    revoke();
    store?.close(reloading);
  }

  function free() {
    current();
    if (prompts || ctx.ui.getEditorText()) throw Error("Finish the active prompt or draft first.");
  }

  async function approve(title: string, detail: string, signal?: AbortSignal, alternative?: "resume" | "progress") {
    free();
    const revision = policyRevision;
    const preview = title + "\n" + detail + (alternative === "resume" && !remote
      ? "\nOptional: resume once on reply (main model, tools, paid tokens; 30 min)." : "");
    if (remote) {
      await remote(preview, signal);
      free();
      if (revision !== policyRevision) throw Error("Cancelled.");
      return;
    }
    // Reserve space for Pi's non-scrolling selector so Allow never authorizes unseen text.
    const { columns, rows } = process.stdout;
    if (!columns || columns < 48 || !rows || wrapTextWithAnsi(preview, columns - 6).length > rows - (alternative ? 17 : 16)) {
      throw Error(copy.previewError);
    }
    const resized = new AbortController();
    const cancel = () => resized.abort();
    const guard = signal ? AbortSignal.any([signal, resized.signal]) : resized.signal;
    process.stdout.once("resize", cancel);
    try {
      const choices = alternative === "progress"
        ? ["Cancel", "Send final answer (close request)", "Send progress instead (keep open)"]
        : ["Cancel", "Allow"];
      if (alternative === "resume") choices.push("Allow + resume once");
      const result = await ctx.ui.select(preview, choices, { signal: guard, blockedKind: "permission" });
      current();
      if (!result || result === "Cancel" || !choices.includes(result) || guard.aborted || revision !== policyRevision) throw Error("Cancelled.");
      return result === choices[2] ? alternative : undefined;
    } finally {
      process.stdout.off("resize", cancel);
    }
  }

  async function choose(box: Mailbox, items: Mail[], title: string) {
    if (!items.length) throw Error("No matching conversation.");
    if (items.length === 1) return items[0];
    if (remote) throw Error("Choose a specific message ID.");
    free();
    const options = items.map((m, i) => {
      const peer = m.sender === box.owner ? label(m.recipient, m.toName) : label(m.sender, m.fromName);
      return `${i + 1}. ${peer} · ${m.kind} · ${m.body.replaceAll("\n", " ").slice(0, 60)}`;
    });
    const selected = await ctx.ui.select(title, options);
    current();
    if (!selected || !options.includes(selected)) throw Error("Cancelled.");
    return items[options.indexOf(selected)];
  }

  async function action(request: Request, call?: { nonce: string; signal?: AbortSignal }) {
    const { op, name = "", id = "", text = "", page = 1 } = request;
    const box = mailbox();
    if (request.thread !== undefined && (name || (op !== "ask" && op !== "tell" && op !== "reply"))) {
      throw Error("Use a name or a thread, not both.");
    }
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
        revoke();
        refresh();
        return label(box.owner, value);
      }
      case "tell":
      case "ask": {
        const to = request.thread !== undefined ? box.thread(request.thread) : box.lookup(name);
        const payload = plain(text);
        const preview = `${op} → ${contact(to)}${request.thread ? " · thread " + request.thread : ""}\n${payload}`;
        const resume = call && await approve(copy.sendWarning, preview, call.signal, op === "ask" ? "resume" : undefined);
        const { id: key, created } = box.send(to, op, payload, call?.nonce ?? randomUUID());
        if (!call) return op === "ask" ? "Question delivered · /peer wait to resume on reply" : "Message delivered.";
        const sent = box.get(key);
        // A fast reply can commit between send() and get(). Only a replay of the
        // original tool call must not arm another continuation.
        if (resume === "resume" && created) turns.wait(key);
        return summary(sent) + (sent.state === "delivered" && op === "ask" ? " · not yet answered" : "");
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
        if (call && (!id || name)) throw Error("Reply with the specific message id, not a name.");
        const mail = id ? box.get(id) : await choose(box, box.openMessages(), "Reply to which message?");
        if (request.thread !== undefined && request.thread !== topic(mail)) throw Error("Wrong thread for this reply.");
        const payload = plain(text);
        if (mail.recipient !== box.owner || !["delivered", "interrupted"].includes(mail.state)) {
          throw Error("Not an open message in your inbox.");
        }
        if (call) {
          const choice = await approve(copy.replyWarning, summary(mail) + "\n" + payload, call.signal,
            mail.kind === "ask" ? "progress" : undefined);
          if (choice === "progress") {
            const { id: key } = box.send(box.thread(topic(mail)), "tell", payload, call.nonce);
            return summary(box.get(key)) + " · progress only, not a final answer";
          }
        }
        box.respond(mail.id, payload);
        return call ? summary(box.get(mail.id)) : "Message answered.";
      }
      default: throw Error("Unknown peer operation.");
    }
  }

  async function command(args: string) {
    const [, op = "list", target = "", text = ""] = /^(\S+)?(?:\s+(\S+))?(?:\s+([\s\S]*))?$/.exec(args.trim())!;
    if (op === "help") return copy.help;
    if (op === "revoke") {
      revoke();
      refresh();
      return "Auto-answers and pending wake-ups off.";
    }
    if (text && !["tell", "ask", "reply"].includes(op)) return copy.help;
    if (op === "leave" && !target) {
      const box = mailbox();
      revoke();
      box.leave();
      refresh();
      return "Unlisted.";
    }
    if (op === "reply" && !/^[a-f0-9]{16}$/.test(target)) {
      return action({ op, text: [target, text].filter(Boolean).join(" ") });
    }
    if ((op === "ask" || op === "tell") && target === ".") {
      const box = mailbox();
      const root = await choose(box, box.topics(), "Continue which conversation?");
      return action({ op, thread: root.id, text });
    }
    if (op === "decline" || op === "handle" || op === "wait") {
      const box = mailbox();
      const item = target ? box.get(target) :
        await choose(box, box.openMessages(op === "wait", true), "Which question?");
      if (item.kind !== "ask" || (item.sender === box.owner) !== (op === "wait")) throw Error("Wrong question.");
      if (op === "decline") {
        box.respond(item.id);
        return "Question declined.";
      }
      const waiting = op === "wait";
      if (!waiting && !ready()) throw Error("Finish the current turn or draft first.");
      await approve(waiting ? copy.waitWarning : copy.handleWarning,
        summary(item) + "\n" + turnScope + "\n" + item.body);
      if (box.get(item.id).state !== "delivered") throw Error("Question is no longer pending.");
      if (waiting) {
        turns.wait(item.id);
        refresh();
        return "Will resume once on reply. /peer revoke to cancel.";
      }
      if (!ready()) throw Error("Finish the current turn or draft first.");
      turns.handle(pi, box, item);
      return "Sent to this session’s model.";
    }
    if (op === "allow" || op === "permit") {
      const box = mailbox();
      const sender = box.lookup(target);
      const model = ctx.model;
      if (!box.self()) throw Error("Set /peer name first.");
      if (!model || model.api === "pi-virtual") throw Error("Select a physical model first.");
      free();
      if (op === "allow") {
        await approve(copy.allowWarning, contact(sender) + "\n" + turnScope);
        if (model !== ctx.model) throw Error("Model changed.");
        turns.allow(box, sender);
        answers.revoke();
        refresh();
        return "Wake once ← " + contact(sender) + ". /peer revoke to cancel.";
      }
      const draft = await ctx.ui.editor("Shareable brief → " + contact(sender));
      if (!draft) return "Cancelled.";
      const brief = plain(draft, 2000);
      const scope = `${contact(sender)} · ${model.provider}/${model.id} · ${terms}`;
      await approve(copy.grantWarning, scope + "\n" + brief);
      if (model !== ctx.model) throw Error("Model changed.");
      answers.grant(box, sender, brief, model);
      turns.stopListening();
      refresh();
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

  if (file && (reload || existsSync(file)) && existsSync(join(directory, "mail.db"))) {
    try { mailbox(); refresh(); } catch (error) { ctx.ui.notify(String(error), "warning"); }
  }

  return {
    command, complete, close,
    name: (name: string) => action({ op: "name", name }),
    prompt(delta: number) { prompts = Math.max(0, prompts + delta); },
    revoke,
    render(ref: ChatEvent, expanded: boolean, theme: Parameters<Chat["render"]>[3]) {
      if (store && !closed) return chat.render(store, ref, expanded, theme);
    },
  };
}

export default function peer(pi: ExtensionAPI) {
  // getFlag() is extension-scoped. The bridge passes its own flag on both launch and resume.
  if (process.argv.some(arg => /^--delegation-socket(?:=|$)/.test(arg))) return;

  let active: ReturnType<typeof start> | undefined;
  function activate(ctx: ExtensionContext, remote?: Authorize, reload = false) {
    active?.close();
    active = ctx.mode === "tui" && ctx.isProjectTrusted() && ctx.sessionManager.getSessionFile()
      ? start(pi, ctx, remote, reload) : undefined;
  }
  const worker = process.env.PI_LARK_WORKER === "1";
  if (worker) {
    if (!process.env.PI_LARK_SOCKET) return;
    pi.events.on("pi-lark:peer", data => {
      const { ctx, authorize } = data as { ctx: ExtensionContext; authorize: Authorize };
      if (typeof authorize === "function") activate(ctx, authorize);
    });
  } else {
    pi.registerFlag("peer-name", { type: "string", description: "Set this session’s local peer alias at launch" });
    pi.on("session_start", async (event, ctx) => {
      activate(ctx, undefined, event.reason === "reload");
      if (event.reason !== "startup") return;
      const name = pi.getFlag("peer-name");
      if (typeof name !== "string") return;
      if (!active) return ctx.ui.notify("--peer-name needs a trusted, persistent Pi TUI.", "warning");
      try { await active.name(name); }
      catch (error) { ctx.ui.notify(`--peer-name: ${error}`, "error"); }
    });
  }
  pi.on("session_shutdown", event => { active?.close(event.reason === "reload"); active = undefined; });
  pi.on("ui_prompt_start", () => active?.prompt(1));
  pi.on("ui_prompt_end", () => active?.prompt(-1));
  pi.on("model_select", () => active?.revoke());
  pi.on("session_tree", () => active?.revoke());
  if (worker) return;
  pi.registerEntryRenderer<ChatEvent>(chatType, (entry, { expanded }, theme) =>
    entry.data && active?.render(entry.data, expanded, theme));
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
