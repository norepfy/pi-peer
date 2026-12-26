import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Text } from "@earendil-works/pi-tui";
import { StringEnum } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Turns, label, topic } from "./turns.ts";
import * as copy from "./copy.ts";
import { alias, databaseBusy, identity, Mailbox, pageSize, peekContacts, unnamed, type Contact, type Mail } from "./mailbox.ts";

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
  return `${m.id} · ${from} → ${to} · ${m.kind} · ${m.state} · thread ${topic(m)}`;
}

type Origin = {
  input: string;
  signal: AbortSignal;
  authorize(preview?: string, signal?: AbortSignal): Promise<void>;
  defer(): (text: string, signal: AbortSignal) => Promise<void>;
};
type Entrance = { ctx: ExtensionContext; current(): Origin };

function start(pi: ExtensionAPI, ctx: ExtensionContext, entry?: Entrance, reason?: string) {
  let local = false;
  let initialUser = false;
  let running = false;
  let revision = 0;
  const turns = new Turns();
  const session = ctx.sessionManager.getSessionId();
  const file = ctx.sessionManager.getSessionFile();
  const directory = join(getAgentDir(), "pi-peer");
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
      const name = store.self()?.name;
      const next = name && "😎 " + name;
      if (status !== next) {
        ctx.ui.setStatus("pi-peer", next);
        status = next;
      }
      if (checkAnswers && ctx.model && !running && !prompts && ctx.isIdle() && !ctx.hasPendingMessages() && !ctx.ui.getEditorText())
        turns.poll(pi, ctx, store);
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
    const match = /^(tell|ask)\s+(\S*)$/.exec(input);
    if (!match) return null;
    const [, op, partial] = match;
    const key = partial.normalize("NFKC").toLowerCase();
    try {
      current();
      if (!file) return null;
      const me = owner();
      const rows = store?.contacts() ?? peekContacts(directory);
      return rows.filter(c => c.owner !== me && c.name.toLowerCase().startsWith(key))
        .map(c => ({ value: op + " " + c.name + " ", label: c.name }));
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
    revision++;
    // Cleanup writes can fail for the same reason polling failed. Mailbox.close
    // releases its handles in finally; never let that failure escape the timer.
    try { store?.close(reloading); }
    catch { ctx.ui.notify("Peer storage unavailable during cleanup.", "warning"); }
  }

  function free() {
    current();
    if (prompts || ctx.ui.getEditorText()) throw Error("Finish the active prompt or draft first.");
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

  async function action(request: Request, call?: { nonce: string; signal?: AbortSignal; origin?: Origin }) {
    const { op, name = "", id = "", text = "", page = 1, thread } = request;
    const box = mailbox();
    if (thread !== undefined && (name || !["ask", "tell", "reply"].includes(String(op)))) throw Error("Use a name or a thread, not both.");
    const batch = call && turns.processing;
    switch (op) {
      case "list":
        return box.contacts().map(c => contact(c) + (c.owner === box.owner ? " (you)" : "")).join("\n") || "No peers yet.";
      case "name": {
        const value = alias(name);
        if (call) {
          const before = box.self();
          const rev = revision;
          const preview = `${before?.name ?? unnamed} → ${value}. Local peers can send tasks to this agent with its current tools and permissions.`;
          if (call.origin) await call.origin.authorize(preview, call.signal);
          else {
            free();
            if (!await ctx.ui.confirm("Publish this peer name?", preview, { signal: call.signal }))
              throw Error("Cancelled.");
          }
          current();
          call.signal?.throwIfAborted();
          if (revision !== rev || box.self()?.revision !== before?.revision) throw Error("Session changed.");
        }
        clearInterval(retry);
        box.name(value);
        refresh();
        return label(box.owner, value);
      }
      case "ask":
      case "tell": {
        // Only a live request can start a clarification. No autonomous
        // forwarding, new conversations or replies to final answers.
        const parent = batch ? turns.target(id, thread) : undefined;
        if (parent && (name || (!id && !thread))) throw Error("Continue this request with its thread or replyTo id.");
        const key = parent ? topic(parent) : thread;
        const to = key ? box.thread(key) : box.lookup(name);
        if (parent && box.get(parent.id).state !== "started") throw Error("Request is no longer active.");
        const result = box.send(to, op, text, call?.nonce ?? randomUUID(), op === "ask" ? parent?.id : undefined);
        if (result.created && call?.origin && !(op === "tell" && key))
          turns.defer(result.id, call.origin.defer(), call.origin.signal);
        return (call ? summary(box.get(result.id)) : result.id + " delivered.") + (box.temporary ? " · Unsaved session: replies cannot reach you after exit." : "");
      }
      case "inbox":
      case "sent":
        return box.list(op, page).map(summary).join("\n") || "No messages on this page.";
      case "read": {
        const mail = box.read(id);
        return [summary(mail), new Date(mail.sent).toISOString(), mail.body,
          ...(mail.answer ? ["Reply:", mail.answer] : [])].join("\n");
      }
      case "reply": {
        if (name) throw Error("Use a reply id, not a name.");
        if (call && !batch && !id) throw Error("Use the specific message id.");
        const mail = batch ? turns.target(id, thread) : id ? box.get(id) : await choose(box, "reply", "Reply to which message?");
        if (thread && thread !== topic(mail)) throw Error("Wrong thread for this reply.");
        box.respond(mail.id, text);
        return "Message answered → " + label(mail.sender, mail.fromName);
      }
      default: throw Error("Unknown peer operation.");
    }
  }

  async function command(args: string) {
    const [, op = "list", target = "", text = ""] = /^(\S+)?(?:\s+(\S+))?(?:\s+([\s\S]*))?$/.exec(args.trim())!;
    if (text && !["tell", "ask", "reply"].includes(op)) return copy.help;
    if (op === "leave" && !target) {
      const box = mailbox();
      clearInterval(retry);
      box.leave();
      refresh();
      return "Unlisted.";
    }
    if (op === "reply") {
      if (/^[a-f0-9]{16}$/.test(target)) return action({ op, id: target, text });
      if (text && /^[a-f0-9]{8,}$/i.test(target)) throw Error("Use the full 16-character message ID.");
      return action({ op, text: args.trim().slice(op.length).trimStart() });
    }
    if ((op === "ask" || op === "tell") && target === ".") {
      const root = await choose(mailbox(), "topic", "Continue which conversation?");
      return action({ op, thread: root.id, text });
    }
    if (op === "decline") {
      const box = mailbox();
      const item = target ? box.get(target) : await choose(box, "decline", "Which message?");
      box.respond(item.id);
      return "Message declined.";
    }
    const match = operations.find(key => key === op);
    if (!match) return copy.help;
    return action({ op: match, name: target, id: target, text, page: Number(target || 1) });
  }

  pi.registerTool({
    name: "peer", label: "Peer", executionMode: "sequential", description: copy.toolDescription, parameters,
    async execute(callId, request, signal) {
      current();
      const nonce = JSON.stringify([ctx.sessionManager.getLeafId(), callId]);
      const origin = local || turns.processing ? undefined : entry?.current();
      if (origin) {
        const rev = revision;
        await origin.authorize(undefined, signal);
        // Quoted context is not the entrance's user input.
        if (request.op === "read" || request.op === "reply" || ((request.op === "ask" || request.op === "tell") &&
          (!request.name || !origin.input.includes(request.name)))) {
          await origin.authorize(JSON.stringify(request), signal);
        }
        origin.signal.throwIfAborted();
        if (rev !== revision) throw Error("Request changed.");
      }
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
    before(user: boolean) { initialUser = user; },
    running() { running = true; },
    message(message: Parameters<Turns["start"]>[0]) {
      // Context appended to the initial prompt is not a new entrance.
      // A follow-up consumed in the same run is, even without settlement.
      if (message.role === "assistant") initialUser = false;
      if (message.role === "user" || (message.role === "custom" && !initialUser)) {
        local = message.role === "user";
        revision++;
      }
      if (store && !closed) turns.start(message, store, ctx);
    },
    end(message: Parameters<Turns["end"]>[0]) { turns.end(message); },
    settled(aborted: boolean) {
      local = initialUser = running = false;
      revision++;
      if (store && !closed) {
        try { current(); turns.settle(store, ctx, aborted); }
        catch (error) { disable(error); }
      }
    },
    prompt(delta: number) { prompts = Math.max(0, prompts + delta); },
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
  pi.registerMessageRenderer("peer", message => new Text(String(message.content), 1, 0));
  pi.on("before_agent_start", event => { active?.before(event.messageType === "user"); });
  pi.on("agent_start", () => active?.running());
  pi.on("message_start", ({ message }) => active?.message(message));
  pi.on("message_end", ({ message }) => active?.end(message));
  pi.on("agent_settled", ({ aborted }) => active?.settled(aborted));
  pi.on("session_tree", () => active?.settled(true));
  pi.registerCommand("peer", {
    description: "Message local Pi sessions",
    getArgumentCompletions: prefix => active?.complete(prefix) ?? null,
    async handler(args, ctx) {
      if (!active) return ctx.ui.notify("Peer needs a trusted, persistent Pi TUI.", "warning");
      try { ctx.ui.notify(await active.command(args), "info"); }
      catch (error) { ctx.ui.notify(String(error), "error"); }
    },
  });
}
