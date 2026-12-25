import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { direct } from "./direct.ts";
import { Answers, terms } from "./answers.ts";
import { Chat, chatType, label, topic, type ChatEntry } from "./chat.ts";
import { Turns, turnScope, type Destination } from "./turns.ts";
import * as copy from "./copy.ts";
import { alias, canAnswer, databaseBusy, identity, Mailbox, pageSize, peekContacts, plain, unnamed, type Contact, type Mail } from "./mailbox.ts";

const operations = ["list", "name", "tell", "ask", "inbox", "sent", "read", "reply"] as const;
const parameters = Type.Object({
  op: StringEnum(operations),
  name: Type.Optional(Type.String()),
  text: Type.Optional(Type.String()),
  id: Type.Optional(Type.String()),
  thread: Type.Optional(Type.String({ pattern: "^[a-f0-9]{16}$", description: "Existing thread ID only, instead of name" })),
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

type Origin = { input: string; signal?: AbortSignal; authorize?: Authorize; defer?: () => Destination };
type Entrance = { ctx: ExtensionContext; current(): Required<Origin> };
type Call = { nonce: string; signal?: AbortSignal; origin?: Origin };

function start(pi: ExtensionAPI, ctx: ExtensionContext, entry?: Entrance, reason?: string) {
  let localInput: Origin | undefined;
  let inputRevision = 0;
  let ordinaryUsed = false;
  let pending: ReturnType<Mailbox["replyRoutes"]> | undefined;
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
  let retry: NodeJS.Timeout | undefined;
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
      if (!checkAnswers) return;
      if (!prompts && ctx.isIdle() && !ctx.hasPendingMessages()) chat.display(pi, ctx, store);
      if (ready() && turns.poll(pi, store, ctx)) return;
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
    return identity(session, birth);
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
    if (closed) return;
    closed = true;
    clearInterval(timer);
    clearInterval(retry);
    if (status) ctx.ui.setStatus("pi-peer", undefined);
    revoke();
    // Cleanup writes can fail for the same reason polling failed. Mailbox.close
    // releases its handles in finally; never let that failure escape the timer.
    try { store?.close(reloading); }
    catch { ctx.ui.notify("Peer storage unavailable during cleanup.", "warning"); }
  }

  function free() {
    current();
    if (prompts || ctx.ui.getEditorText()) throw Error("Finish the active prompt or draft first.");
  }

  async function approve(title: string, detail: string, signal?: AbortSignal, alternative?: "resume" | "progress", question?: string, remote?: Authorize) {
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
    if (!columns || columns < 48 || !rows) throw Error(copy.previewError);
    const available = rows - (alternative ? 17 : 16) - wrapTextWithAnsi(preview, columns - 6).length;
    if (available < 0) throw Error(copy.previewError);
    // Large incoming questions can't be shortened by the recipient. Present all
    // pages with the same scope/identity and never offer consent mid-preview.
    const lines = question ? wrapTextWithAnsi(question, columns - 6) : [];
    const pageLines = lines.length <= available ? available : available - 1;
    if (question && pageLines < 1) throw Error(copy.previewError);
    const resized = new AbortController();
    const cancel = () => resized.abort();
    const guard = signal ? AbortSignal.any([signal, resized.signal]) : resized.signal;
    process.stdout.once("resize", cancel);
    try {
      const choices = alternative === "progress"
        ? ["Cancel", "Send final answer (close request)", "Send progress instead (keep open)"]
        : ["Cancel", "Allow"];
      if (alternative === "resume") choices.push("Allow + resume once");
      const pages = question ? Math.ceil(lines.length / pageLines) : 1;
      for (let i = 0; i < pages; i++) {
        const last = i + 1 === pages;
        const options = last ? choices : ["Cancel", "Next page"];
        const heading = pages > 1 ? "\nPreview " + (i + 1) + "/" + pages : "";
        const chunk = question ? "\n" + lines.slice(i * pageLines, (i + 1) * pageLines).join("\n") : "";
        const result = await ctx.ui.select(preview + heading + chunk, options, { signal: guard, blockedKind: "permission" });
        current();
        if (!result || result === "Cancel" || !options.includes(result) || guard.aborted || revision !== policyRevision) throw Error("Cancelled.");
        if (last) return result === choices[2] ? alternative : undefined;
      }
      throw Error("Cancelled.");
    } finally {
      process.stdout.off("resize", cancel);
    }
  }

  async function choose(box: Mailbox, mode: Parameters<Mailbox["choices"]>[0], title: string) {
    let offset = 0;
    for (;;) {
      const rows = box.choices(mode, offset);
      if (!rows.length) throw Error("No matching conversation.");
      const note = mode === "reply" && rows[0].kind === "tell";
      if (!offset && rows.length === 1 && !note) return rows[0];
      free();
      const items = rows.slice(0, pageSize);
      const labels = items.map(m => {
        const peer = m.sender === box.owner ? label(m.recipient, m.toName) : label(m.sender, m.fromName);
        return `${peer} · ${m.kind} · ${m.id} · ${m.body.replaceAll("\n", " ").slice(0, 60)}`;
      });
      const options = note ? ["Cancel", ...labels] : [...labels];
      if (offset) options.push("Previous page");
      if (rows.length > pageSize) options.push("Next page");
      const selected = await ctx.ui.select(title, options);
      current();
      if (!selected || selected === "Cancel" || !options.includes(selected)) throw Error("Cancelled.");
      if (selected === "Next page") offset += pageSize;
      else if (selected === "Previous page") offset -= pageSize;
      else return items[labels.indexOf(selected)];
    }
  }

  async function action(request: Request, call?: Call) {
    const origin = call?.origin;
    const confirm = (title: string, preview: string, alternative?: "resume" | "progress") =>
      approve(title, preview, call?.signal, alternative, undefined, origin?.authorize);
    const { op, name = "", id = "", text = "", page = 1 } = request;
    const box = mailbox();
    if (request.thread !== undefined && (name || (op !== "ask" && op !== "tell" && op !== "reply"))) {
      throw Error("Use a name or a thread, not both.");
    }
    async function quote(...targets: string[]) {
      if (!origin || ordinaryUsed) return;
      const revision = inputRevision, policy = policyRevision;
      const value = await direct(pi, ctx, origin.input, String(op), targets, call?.signal);
      current();
      call?.signal?.throwIfAborted();
      origin.signal?.throwIfAborted();
      if (revision !== inputRevision || policy !== policyRevision) throw Error("Request changed.");
      if (value) ordinaryUsed = true;
      return value;
    }
    switch (op) {
      case "list":
        return box.contacts().map(c => contact(c) + (c.owner === box.owner ? " (you)" : "")).join("\n") || "No peers yet. /peer name Alice";
      case "name": {
        const value = alias(name);
        if (call) {
          const before = box.self();
          await confirm(copy.nameWarning, `${before?.name ?? unnamed} → ${value}`);
          if (box.self()?.revision !== before?.revision) throw Error("Peer name changed. Try again.");
        }
        clearInterval(retry);
        box.name(value);
        revoke();
        refresh();
        return label(box.owner, value);
      }
      case "tell":
      case "ask": {
        const to = request.thread !== undefined ? box.thread(request.thread) : box.lookup(name);
        const ordinary = await quote(request.thread ?? to.name);
        const payload = ordinary?.text ?? plain(text);
        const preview = `${op} → ${contact(to)}${request.thread ? " · thread " + request.thread : ""}\n${payload}`;
        const resume = call && !ordinary && await confirm(copy.sendWarning, preview, op === "ask" ? "resume" : undefined);
        const conversation = ordinary && origin && op === "ask"
          ? { request: origin.input, deliver: origin.defer?.(), signal: origin.signal } : undefined;
        call?.signal?.throwIfAborted();
        const { id: key, created } = box.send(to, op, payload, call?.nonce ?? randomUUID());
        if (!call) {
          const ack = op === "ask" ? "Question delivered · /peer wait to resume on reply" : "Message delivered.";
          return ack + (box.temporary ? " · Unsaved session: replies cannot reach you after exit." : "");
        }
        if (created && (conversation || resume === "resume")) turns.wait(key, conversation);
        const sent = box.get(key);
        if (conversation) return summary(sent) + (created
          ? " · Reply will be summarized automatically. Acknowledge dispatch only; do not poll or read."
          : " · Duplicate; no new wait.");
        return summary(sent) + (sent.state === "delivered" && op === "ask" ? " · not yet answered" : "");
      }
      case "inbox":
      case "sent":
        return box.list(op, page).map(summary).join("\n") || "No messages on this page.";
      case "read": {
        const mail = box.get(id);
        if (call) await confirm(copy.readWarning, summary(mail));
        return body(box.read(id));
      }
      case "reply": {
        if (call && !origin && (name || !id)) throw Error("Reply with the specific message id, not a name.");
        // Only a target independently extracted from this user's words
        // may disambiguate two senders. A model-supplied ID cannot do so.
        const routes = new Map(call ? pending?.routes : undefined);
        if (call && !id && pending?.unique && !canAnswer(box.get(pending.unique.id)))
          throw Error("Choose a specific question ID from inbox.");
        if (origin?.authorize || (routes.has("") && chat.lastSender(ctx, box) !== pending?.unique?.sender))
          routes.delete("");
        for (const [target, key] of routes) if (id && key !== id) routes.delete(target);
        const explicit = !!id && origin?.input.includes(id);
        const ordinary = await quote(...(explicit ? [id] : routes.keys()));
        const key = id || (call && (ordinary ? routes.get(ordinary.target) : pending?.unique?.id));
        if (call && !key) throw Error("Choose a specific question ID from inbox.");
        const mail = key ? box.get(key) : await choose(box, "reply", "Reply to which message?");
        if (request.thread !== undefined && request.thread !== topic(mail)) throw Error("Wrong thread for this reply.");
        if (mail.recipient !== box.owner || !canAnswer(mail)) {
          throw Error("Not an open message in your inbox.");
        }
        if (call && name && box.lookup(name).owner !== mail.sender) throw Error("Reply recipient mismatch.");
        const payload = ordinary?.text ?? plain(text);
        if (call && !ordinary) {
          const choice = await confirm(copy.replyWarning, summary(mail) + "\n" + payload,
            mail.kind === "ask" ? "progress" : undefined);
          if (choice === "progress") {
            const { id: key } = box.send(box.thread(topic(mail)), "tell", payload, call.nonce);
            return summary(box.get(key)) + " · progress only, not a final answer";
          }
        }
        box.respond(mail.id, payload, explicit ? undefined : ordinary?.target);
        return call ? summary(box.get(mail.id)) : "Message answered → " + label(mail.sender, mail.fromName);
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
      clearInterval(retry);
      box.leave();
      refresh();
      return "Unlisted.";
    }
    if (op === "reply" && !/^[a-f0-9]{16}$/.test(target)) {
      if (text && /^[a-f0-9]{8,}$/i.test(target)) throw Error("Use the full 16-character message ID.");
      return action({ op, text: args.trim().slice(op.length).trimStart() });
    }
    if ((op === "ask" || op === "tell") && target === ".") {
      const box = mailbox();
      const root = await choose(box, "topic", "Continue which conversation?");
      return action({ op, thread: root.id, text });
    }
    if (op === "decline" || op === "handle" || op === "wait") {
      const box = mailbox();
      const item = target ? box.get(target) :
        await choose(box, op, "Which question?");
      if (item.kind !== "ask" || (item.sender === box.owner) !== (op === "wait")) throw Error("Wrong question.");
      if (op === "decline") {
        box.respond(item.id);
        return "Question declined.";
      }
      const waiting = op === "wait";
      if (!canAnswer(item) && !(waiting && item.state === "started")) {
        throw Error(item.state === "started" ? "Auto-answer in progress." : "Question is no longer pending.");
      }
      if (!waiting && !ready()) throw Error("Finish the current turn or draft first.");
      await approve(waiting ? copy.waitWarning : copy.handleWarning,
        summary(item) + "\n" + turnScope, undefined, undefined, item.body);
      // Only an initially pending question can get here. If its answer arrived
      // during consent, arm that exact ID; never reopen an already settled wait.
      const latest = box.get(item.id);
      if (waiting ? latest.state === "declined" : !canAnswer(latest)) throw Error("Question is no longer pending.");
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
    name: "peer", label: "Peer", executionMode: "sequential", description: copy.toolDescription, parameters,
    async execute(callId, request, signal) {
      // Some providers reuse call IDs across turns. Only deduplicate within one source entry.
      const nonce = JSON.stringify([ctx.sessionManager.getLeafId(), callId]);
      const origin = localInput ?? entry?.current();
      if (origin?.authorize) await origin.authorize(undefined, signal);
      signal?.throwIfAborted();
      const text = await action(request, { nonce, signal, origin });
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  // Only retry startup, never messages or model calls. An explicit rename/leave
  // supersedes any pending CLI name, and closing the session cancels the timer.
  function initialize(name?: string) {
    try {
      const box = mailbox();
      if (name !== undefined) box.name(name);
      clearInterval(retry);
      refresh();
    } catch (error) {
      if (databaseBusy(error)) {
        if (!retry) {
          ctx.ui.notify("Peer database busy; retrying startup.", "warning");
          retry = setInterval(() => initialize(name), 1000);
          retry.unref();
        }
        return;
      }
      clearInterval(retry);
      ctx.ui.notify((name === undefined ? "" : "--peer-name: ") + String(error), "error");
      refresh();
    }
  }

  const flag = reason === "startup" ? pi.getFlag("peer-name") : undefined;
  if (typeof flag === "string") initialize(flag);
  else if (file && (reason === "reload" || existsSync(file)) && existsSync(join(directory, "mail.db"))) initialize();

  return {
    command, complete, close,
    input(value?: string) {
      inputRevision++;
      ordinaryUsed = false;
      // Never route a bare reply to a question that arrived during inference.
      pending = undefined;
      try { pending = store?.replyRoutes(); } catch { /* no implicit recipient on storage errors */ }
      localInput = value ? { input: value } : undefined;
    },
    prompt(delta: number) { prompts = Math.max(0, prompts + delta); },
    revoke,
    render(ref: ChatEntry, expanded: boolean, theme: Parameters<Chat["render"]>[3]) {
      if (store && !closed) return chat.render(store, ref, expanded, theme);
    },
  };
}

export default function peer(pi: ExtensionAPI) {
  // getFlag() is extension-scoped. The bridge passes its own flag on both launch and resume.
  if (process.argv.some(arg => /^--delegation-socket(?:=|$)/.test(arg))) return;

  let active: ReturnType<typeof start> | undefined;
  function activate(ctx: ExtensionContext, entry?: Entrance, reason?: string) {
    active?.close();
    active = ctx.mode === "tui" && ctx.isProjectTrusted() && ctx.sessionManager.getSessionFile()
      ? start(pi, ctx, entry, reason) : undefined;
  }
  const managed = process.env.PI_SESSION_ENTRY === "managed";
  // A legacy/background worker without an entrance must never fall back to
  // the trusted interactive surface. Only the host can opt into managed input.
  if (!managed && Object.keys(process.env).some(key => /^PI_.+_WORKER$/.test(key) && process.env[key] === "1")) return;
  if (managed) {
    pi.events.on("pi:session-entry", data => {
      const entry = data as Entrance;
      if (typeof entry.current === "function") activate(entry.ctx, entry);
    });
  } else {
    pi.registerFlag("peer-name", { type: "string", description: "Set this session’s local peer alias at launch" });
    pi.on("session_start", (event, ctx) => {
      activate(ctx, undefined, event.reason);
      if (!active && event.reason === "startup" && typeof pi.getFlag("peer-name") === "string") {
        ctx.ui.notify("--peer-name needs a trusted, persistent Pi TUI.", "warning");
      }
    });
  }
  pi.on("session_shutdown", event => { active?.close(event.reason === "reload"); active = undefined; });
  pi.on("ui_prompt_start", () => active?.prompt(1));
  pi.on("ui_prompt_end", () => active?.prompt(-1));
  pi.on("model_select", () => active?.revoke());
  pi.on("session_tree", () => active?.revoke());
  // Pi may append extension context to the initial input batch. Later
  // steering/continuations, unlike that context, start a distinct request.
  let initialUser = false;
  pi.on("before_agent_start", event => { initialUser = event.messageType !== "custom"; });
  pi.on("message_start", ({ message }) => {
    if (message.role === "assistant") initialUser = false;
    if (message.role === "user") {
      const text = typeof message.content === "string" ? message.content :
        message.content.filter(c => c.type === "text").map(c => c.text).join("\n");
      active?.input(text);
    } else if (message.role === "custom" && !initialUser) active?.input();
  });
  pi.on("agent_settled", () => { initialUser = false; active?.input(); });
  pi.registerEntryRenderer<ChatEntry>(chatType, (entry, { expanded }, theme) =>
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
