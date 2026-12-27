import { existsSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { join } from "node:path";
import { Text } from "@earendil-works/pi-tui";
import { StringEnum } from "@earendil-works/pi-ai";
import { getAgentDir, type BeforeAgentStartEvent, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Turns, label, topic } from "./turns.ts";
import * as copy from "./copy.ts";
import { alias, databaseBusy, identity, Mailbox, plain, unnamed, type Contact, type Mail } from "./mailbox.ts";
import { ContactWindow, type Origin } from "./consent.ts";
import { showPeer } from "./herdr.ts";

const operations = ["list", "name", "tell", "ask", "reply"] as const;
const fields = {
  op: StringEnum(operations),
  name: Type.Optional(Type.String()),
  text: Type.Optional(Type.String()),
  id: Type.Optional(Type.String()),
  thread: Type.Optional(Type.String({ pattern: "^[a-f0-9]{16}$", description: "Existing thread ID only, instead of name" })),
};
const parameters = Type.Object(fields);
const dmParameters = Type.Object({ ...fields, dm: Type.Optional(Type.String({
  description: "Only for an explicit request to contact a peer now in this DM: quote the opening instruction through the addressee (name or reference to the last peer), excluding the task in text. Omit if uncertain or preview needed.",
})) });
type Request = Static<typeof dmParameters>;

const contact = (c: Pick<Contact, "owner" | "name">) => label(c.owner, c.name);
function summary(m: Mail) {
  const from = label(m.sender, m.fromName);
  const to = label(m.recipient, m.toName);
  return `${m.id} · ${from} → ${to} · ${m.kind} · ${m.state} · thread ${topic(m)}`;
}

type Entrance = { ctx: ExtensionContext; current(): Origin };
const released = "Name released and forgotten.";

function start(pi: ExtensionAPI, ctx: ExtensionContext, entry?: Entrance, reason?: string) {
  let local = false;
  let initialUser = false;
  let running = false;
  let revision = 0;
  const turns = new Turns();
  const conversation = new ContactWindow();
  const manager = ctx.sessionManager;
  const session = manager.getSessionId();
  const file = manager.getSessionFile();
  const flag = !entry && reason === "startup" ? pi.getFlag("peer-name") : undefined;
  let launchName: string | null | undefined = typeof flag === "string" ? flag : undefined;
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

  function display(name?: string) {
    const next = name && "😎 " + name;
    if (status === next) return;
    ctx.ui.setStatus("pi-peer", next);
    status = next;
    void showPeer(name);
  }

  function refresh(checkAnswers = false) {
    if (!store || closed) return;
    try {
      current();
      display(store.self()?.name);
      if (checkAnswers && ctx.model && !running && !prompts && ctx.isIdle() && !ctx.hasPendingMessages() && !ctx.ui.getEditorText())
        turns.poll(pi, ctx, store);
    } catch (error) { disable(error); }
  }

  function disable(error: unknown) {
    if (closed || databaseBusy(error)) return;
    close();
    ctx.ui.notify("Peer unavailable; reload to recover.", "warning");
  }

  function owner() {
    // Moving the file preserves identity. Reusing a --session-id for a new file doesn't.
    const birth = ctx.sessionManager.getHeader()?.timestamp;
    if (!birth) throw Error("Missing session header.");
    return identity(session, birth);
  }

  function complete(prefix: string) {
    const input = prefix.trimStart();
    if (/\s/.test(input)) return null;
    return copy.commands.filter(c => c.value.startsWith(input) && c.value !== input);
  }

  function mailbox() {
    current();
    if (!file) throw Error("Use a persistent Pi session.");
    if (!store) {
      store = new Mailbox(directory, owner(), launchName, manager);
      if (store.notice) ctx.ui.notify(store.notice, "warning");
      if (launchName === null) ctx.ui.notify(released, "info");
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
    display();
    revision++;
    // Cleanup writes can fail for the same reason polling failed. Mailbox.close
    // releases its handles in finally; never let that failure escape the timer.
    try {
      if (store) store.close(reloading ? manager : undefined);
      else if (!reloading) Mailbox.cancelReload(manager);
    } catch { ctx.ui.notify("Peer storage unavailable during cleanup.", "warning"); }
  }

  function free() {
    current();
    if (prompts || ctx.ui.getEditorText()) throw Error("Finish the active prompt or draft first.");
  }

  async function authorize(origin: Origin, signal?: AbortSignal, preview?: string) {
    const rev = revision;
    await origin.authorize(preview, signal);
    current();
    signal?.throwIfAborted();
    origin.signal.throwIfAborted();
    if (rev !== revision) throw Error("Request changed.");
  }

  async function action(request: Request, call?: { nonce: string; signal?: AbortSignal; origin?: Origin }) {
    const { op, name = "", id = "", text = "", thread } = request;
    const box = mailbox();
    if (thread !== undefined && (name || !["ask", "tell", "reply"].includes(String(op)))) throw Error("Use a name or a thread, not both.");
    const replyOnly = call && turns.replyOnly;
    if (replyOnly && call.origin && (op === "ask" || op === "tell" || op === "reply"))
      throw Error("Wait for the peer turn to finish before sending from another entrance.");
    switch (op) {
      case "list":
        return { text: box.contacts().map(c => contact(c) + (c.owner === box.owner ? " (you)" : "")).join("\n") || "No online peers." };
      case "name": {
        const value = alias(name);
        if (call) {
          const before = box.self();
          const rev = revision;
          const change = `${before?.name ?? unnamed} → ${value}`;
          conversation.clear();
          if (call.origin) await authorize(call.origin, call.signal,
            `设置当前会话的名称：${change}\n恢复此会话时，若名字空闲会自动取回。其他本机会话可按此名称发来任务，使用当前会话的工具和权限。`);
          else {
            const preview = change + ". On resume, this session reclaims the name if available. Local peers can send tasks to this agent with its current tools and permissions.";
            free();
            if (!await ctx.ui.confirm("Publish this peer name?", preview, { signal: call.signal }))
              throw Error("Cancelled.");
          }
          current();
          call.signal?.throwIfAborted();
          if (revision !== rev || box.self()?.revision !== before?.revision) throw Error("Session changed.");
        }
        box.name(value);
        refresh();
        return { text: `Your peer name is now ${value}.` };
      }
      case "ask":
      case "tell": {
        // Only a live request can start a clarification. No autonomous
        // forwarding, new conversations or replies to final answers.
        const parent = replyOnly ? turns.target(id, thread) : undefined;
        if (parent && (name || (!id && !thread))) throw Error("Continue this request with its thread or replyTo id.");
        const key = parent ? topic(parent) : thread;
        const to = key ? box.thread(key) : box.lookup(name);
        if (parent && box.get(parent.id).state !== "started") throw Error("Request is no longer active.");
        if (!call) throw Error("Missing peer call.");
        const body = plain(text);
        const route = call.origin && conversation.route(call.origin, to, box.contacts(), body, request.dm);
        if (call.origin && !route) {
          const action = op === "ask" ? "询问" : key ? "汇报进展给" : "发送消息给";
          await authorize(call.origin, call.signal,
            `${action} ${contact(to)}${key ? "（原话题 " + key + "）" : ""}\n\n${body}`);
        }
        // Send to the very contact shown above. The mailbox checks its revision
        // under the write lock; never re-resolve an alias after a card click.
        const result = box.send(to, op, body, call.nonce, op === "ask" ? parent?.id : undefined);
        if (result.created && call.origin) {
          route?.sent(key ?? result.id);
          if (route?.followUp) call.origin.receipt?.(`已发给 ${contact(to)}`);
          if (!(op === "tell" && key)) turns.defer(result.id, call.origin.defer(), call.origin.signal);
        }
        return { text: summary(box.get(result.id)), to: contact(to) };
      }
      case "reply": {
        if (name) throw Error("Use a reply id, not a name.");
        if (!replyOnly && !id) throw Error("Use the specific message id.");
        const mail = replyOnly ? turns.target(id, thread) : box.get(id);
        if (thread && thread !== topic(mail)) throw Error("Wrong thread for this reply.");
        const to = label(mail.sender, mail.fromName);
        if (call?.origin) {
          conversation.clear();
          await authorize(call.origin, call.signal, `回复 ${to}（消息 ${mail.id}）\n\n${plain(text, 64_000)}`);
        }
        box.respond(mail.id, text);
        return { text: "Message answered → " + to, to };
      }
      default: throw Error("Unknown peer operation.");
    }
  }

  async function command(args: string) {
    const input = args.trim();
    if (!input) return (await action({ op: "list" })).text;
    if (input === "leave") {
      current();
      if (!store) {
        // Supersede both the launch flag and any pending reload reservation.
        launchName = null;
        Mailbox.cancelReload(manager);
        clearInterval(retry);
        retry = undefined;
        initialize();
        return;
      }
      store.leave();
      refresh();
      return released;
    }
    const match = /^name\s+(\S+)$/.exec(input);
    return match ? (await action({ op: "name", name: match[1] })).text : copy.help;
  }

  pi.registerTool<typeof parameters | typeof dmParameters, { to?: string }, { header?: Text }>({
    name: "peer", label: "Peer", executionMode: "sequential", parameters: entry ? dmParameters : parameters,
    description: copy.toolDescription + (entry
      ? " In a DM, contact a peer only if the user clearly wants to message that person now. Distinguish a person from a same-named object; if ambiguous, clarify instead. Relay the user's task verbatim."
      : ""),
    renderShell: "self",
    renderCall(args, theme, { expanded, outputPad, state }) {
      // Keep the call visible until a result actually replaces its heading.
      const suffix = expanded ? " " + JSON.stringify(args) : theme.fg("dim", " · " + (args.op ?? "…"));
      state.header = new Text(copy.tag(theme) + suffix, outputPad, 0);
      return state.header;
    },
    renderResult(result, { expanded, isPartial }, theme, { args, outputPad, isError, state }) {
      const to = result.details?.to;
      if (!expanded && !isPartial && !isError && to && typeof args.op === "string" && typeof args.text === "string") {
        state.header?.setText(copy.line(theme, "to", to, args.op, null));
        return new Text(theme.fg("customMessageText", stripVTControlCharacters(args.text.trim())), outputPad, 0);
      }
      const text = stripVTControlCharacters(result.content.flatMap(p => p.type === "text" ? [p.text] : []).join("\n"));
      return new Text(theme.fg(isError ? "error" : "toolOutput", text), outputPad, 0);
    },
    async execute(callId, request, signal) {
      current();
      const nonce = JSON.stringify([ctx.sessionManager.getLeafId(), callId]);
      const origin = local || turns.processing ? undefined : entry?.current();
      try {
        if (origin) await authorize(origin, signal);
        signal?.throwIfAborted();
        const { text, to } = await action(request, { nonce, signal, origin });
        return { content: [{ type: "text", text }], details: { to } };
      } catch (error) {
        // Never silently fall back to the last contact after a failed lookup.
        if (origin) conversation.clear();
        throw error;
      }
    },
  });

  // Retry only the open. If a command gets there first, it uses the same
  // launch name and a retry must not rename the live session.
  function initialize() {
    try {
      mailbox();
      clearInterval(retry);
      refresh();
    } catch (error) {
      if (databaseBusy(error)) {
        if (!retry) {
          ctx.ui.notify(launchName === null
            ? "Peer database busy. Keep this session open until the name is forgotten."
            : "Peer database busy; retrying startup.", "warning");
          retry = setInterval(initialize, 1000);
          retry.unref();
        }
        return;
      }
      clearInterval(retry);
      ctx.ui.notify((typeof launchName === "string" ? "--peer-name: " : "") + String(error), "error");
      refresh();
    }
  }

  if (launchName !== undefined || (file && (reason === "reload" || existsSync(file)) && existsSync(join(directory, "mail.db"))))
    initialize();
  // A fast restart after a crash can reuse a pane before Herdr notices the old Pi exited.
  if (!status) void showPeer();

  return {
    command, complete, close,
    // bindExtensions can re-emit session_start between sendMessage and
    // consumption. Preserve deliveries only for this exact live session.
    rebind(next: ExtensionContext, entrance?: Entrance) {
      if (closed || next.sessionManager !== manager || manager.getSessionId() !== session ||
        manager.getSessionFile() !== file) return false;
      ctx = next;
      entry = entrance;
      conversation.clear();
      revision++;
      if (status) ctx.ui.setStatus("pi-peer", status);
      return true;
    },
    before(event: BeforeAgentStartEvent) {
      initialUser = event.messageType === "user";
      turns.before(event.messageType === "custom" ? event.message : undefined);
    },
    running() { running = true; },
    message(message: Parameters<Turns["start"]>[0]) {
      // Context appended to the initial prompt is not a new entrance.
      // A follow-up consumed in the same run is, even without settlement.
      if (message.role === "assistant") initialUser = false;
      if (message.role === "user" || (message.role === "custom" && !initialUser)) {
        local = message.role === "user";
        if (local) conversation.clear();
        revision++;
      }
      if (store && !closed) turns.start(message, store, ctx);
    },
    end(message: Parameters<Turns["end"]>[0]) { turns.end(message); },
    settled(aborted: boolean, from: "agent" | "tree") {
      // Polling never runs between agent_start and agent_settled.
      if (from === "agent" && running) turns.releaseNotice();
      local = initialUser = running = false;
      if (aborted || from === "tree") conversation.clear();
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
    const enabled = ctx.mode === "tui" && ctx.isProjectTrusted() && ctx.sessionManager.getSessionFile();
    if (enabled && reason === "startup" && active?.rebind(ctx, entry)) return;
    active?.close();
    if (!enabled || (!entry && reason !== "reload")) Mailbox.cancelReload(ctx.sessionManager);
    active = enabled ? start(pi, ctx, entry, reason) : undefined;
  }
  const managed = process.env.PI_SESSION_ENTRY === "managed";
  // A background worker without an entrance must never fall back to
  // the trusted interactive surface. Only the host can opt into managed input.
  if (!managed && Object.keys(process.env).some(key => /^PI_.+_WORKER$/.test(key) && process.env[key] === "1")) return;
  // Pi can preload a global copy before selecting the project package. Both hear
  // the bus, but only the selected copy gets session_start. Either can arrive first.
  let started: { ctx: ExtensionContext; reason: string } | undefined;
  let offered: Entrance | undefined;
  if (managed) {
    function connect() {
      if (!started || !offered || offered.ctx.sessionManager !== started.ctx.sessionManager) return;
      activate(started.ctx, offered, started.reason);
      started = offered = undefined;
    }
    pi.events.on("pi:session-entry", data => {
      const entry = data as Entrance;
      if (typeof entry?.current !== "function") return;
      offered = entry;
      connect();
    });
    pi.on("session_start", ({ reason }, ctx) => { started = { ctx, reason }; connect(); });
  } else {
    pi.registerFlag("peer-name", { type: "string", description: "Set this session’s local peer alias at launch" });
    pi.on("session_start", (event, ctx) => {
      activate(ctx, undefined, event.reason);
      if (!active && event.reason === "startup" && typeof pi.getFlag("peer-name") === "string") {
        ctx.ui.notify("--peer-name needs a trusted, persistent Pi TUI.", "warning");
      }
    });
  }
  pi.on("session_shutdown", event => {
    started = offered = undefined;
    active?.close(event.reason === "reload");
    active = undefined;
  });
  pi.on("ui_prompt_start", () => active?.prompt(1));
  pi.on("ui_prompt_end", () => active?.prompt(-1));
  pi.registerMessageRenderer("peer", copy.incoming);
  pi.on("before_agent_start", event => { active?.before(event); });
  pi.on("agent_start", () => active?.running());
  pi.on("message_start", ({ message }) => active?.message(message));
  pi.on("message_end", ({ message }) => active?.end(message));
  pi.on("agent_settled", ({ aborted }) => active?.settled(aborted, "agent"));
  pi.on("session_tree", () => active?.settled(true, "tree"));
  pi.registerCommand("peer", {
    description: "List online peers · /peer name <alias> · /peer leave",
    getArgumentCompletions: prefix => active?.complete(prefix) ?? null,
    async handler(args, ctx) {
      if (!active) return ctx.ui.notify("Peer needs a trusted, persistent Pi TUI.", "warning");
      try {
        const text = await active.command(args);
        if (text) ctx.ui.notify(text, "info");
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    },
  });
}
