import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Text } from "@earendil-works/pi-tui";
import { StringEnum } from "@earendil-works/pi-ai";
import { getAgentDir, type MessageStartEvent, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import * as copy from "./copy.ts";
import { databaseBusy, hasPreference, identity, Mailbox, unnamed, type Mail } from "./mailbox.ts";
import { showPeer } from "./herdr.ts";

const operations = ["list", "name", "send"] as const;
const parameters = Type.Object({
  op: StringEnum(operations),
  name: Type.Optional(Type.String()),
  text: Type.Optional(Type.String()),
}, { additionalProperties: false });
type Request = Static<typeof parameters>;

type Origin = {
  signal: AbortSignal;
  authorize(signal?: AbortSignal): Promise<void>;
};

type Entrance = { ctx: ExtensionContext; current(): Origin };
const released = "Name released and forgotten.";

function start(pi: ExtensionAPI, ctx: ExtensionContext, isBound: () => boolean, entry?: Entrance, reason?: string) {
  let local = false;
  let ambient = false;
  let initialUser = false;
  let running = false;
  let revision = 0;
  const manager = ctx.sessionManager;
  const session = manager.getSessionId();
  const file = manager.getSessionFile();
  const flag = !entry && reason === "startup" ? pi.getFlag("peer-name") : undefined;
  let launchName: string | null | undefined = typeof flag === "string" ? flag : undefined;
  const directory = join(getAgentDir(), "pi-peer");
  let store: Mailbox | undefined;
  let retry: NodeJS.Timeout | undefined;
  let pending: Mail[] = [];
  let status: string | undefined;
  let closed = false;
  let prompts = 0;

  function current() {
    if (closed || !isBound() || !ctx.isProjectTrusted() || ctx.sessionManager.getSessionId() !== session ||
      ctx.sessionManager.getSessionFile() !== file) throw Error("Peer session changed.");
  }

  function display(name?: string) {
    const next = name && "😎 " + name;
    if (status === next) return;
    ctx.ui.setStatus("pi-peer", next);
    status = next;
    void showPeer(name);
  }

  function flush() {
    if (!store || closed || !pending.length || !ctx.model || prompts) return;
    try {
      current();
      const idle = ctx.isIdle();
      // Manual compaction and branch summaries are busy but cannot accept steering.
      // A steer joins the running turn without submitting or replacing the editor draft.
      if (idle ? running || ctx.hasPendingMessages() : !running) return;
      const batch = pending;
      pending = [];
      for (const m of batch) {
        const from = m.fromName === unnamed ? `${unnamed} #${m.sender.slice(0, 8)}` : m.fromName;
        const content = `[peer] ${from}\n${m.body}`;
        // A managed host must not mistake a peer for its local operator.
        // Queue a steer synchronously so a later typed correction cannot overtake it.
        if (entry || !idle) pi.sendMessage({ customType: "peer", content, display: true,
          details: { history: { kind: "events", items: [{ key: "peer:" + randomUUID(), state: "instruction", start: 0, end: content.length }] } } },
          { triggerTurn: true, deliverAs: "steer" });
        else pi.sendUserMessage(content, { deliverAs: "steer" });
      }
    } catch (error) { disable(error); }
  }

  function receive(mail: Mail) {
    if (closed) return;
    pending.push(mail);
    flush();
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
    if (closed || !isBound()) return null;
    const input = prefix.trimStart();
    if (/\s/.test(input)) return null;
    return copy.commands.filter(c => c.value.startsWith(input) && c.value !== input);
  }

  function mailbox() {
    current();
    if (!file) throw Error("Use a persistent Pi session.");
    if (!store) {
      store = new Mailbox(directory, owner(), launchName, receive);
      if (store.notice) ctx.ui.notify(store.notice, "warning");
      if (launchName === null) ctx.ui.notify(released, "info");
    }
    return store;
  }

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(retry);
    pending = [];
    display();
    revision++;
    // Cleanup writes can fail for the same reason database access failed. Mailbox.close
    // releases its handles in finally; never let that failure escape.
    try {
      store?.close();
    } catch { ctx.ui.notify("Peer storage unavailable during cleanup.", "warning"); }
  }

  async function authorize(origin: Origin, signal?: AbortSignal) {
    const rev = revision;
    await origin.authorize(signal);
    current();
    signal?.throwIfAborted();
    origin.signal.throwIfAborted();
    if (rev !== revision) throw Error("Request changed.");
  }

  async function action(request: Request) {
    const { op, name = "", text = "" } = request;
    const box = mailbox();
    switch (op) {
      case "send": {
        const to = await box.send(name, text);
        return { text: "Sent to " + to, to };
      }
      case "list":
        return { text: box.contacts().map(c => c.name + (c.owner === box.owner ? " (you)" : "")).join("\n") || "No online peers." };
      case "name": {
        const value = box.name(name);
        revision++;
        display(value);
        return { text: `Your peer name is now ${value}.` };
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
        // Supersede the launch flag even before startup opens the mailbox.
        launchName = null;
        clearInterval(retry);
        retry = undefined;
        initialize();
        return;
      }
      store.leave();
      revision++;
      display();
      return released;
    }
    const match = /^name\s+(\S+)$/.exec(input);
    return match ? (await action({ op: "name", name: match[1] })).text : copy.help;
  }

  pi.registerCommand("peer", {
    description: "List online peers · /peer name <alias> · /peer leave",
    getArgumentCompletions: complete,
    async handler(args, ctx) {
      try {
        const text = await command(args);
        if (text) ctx.ui.notify(text, "info");
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    },
  });

  pi.registerTool<typeof parameters, { to?: string }, { header?: Text }>({
    name: "peer", label: "Peer", executionMode: "sequential", parameters,
    description: copy.toolDescription,
    renderShell: "self",
    renderCall(args, theme, { expanded, outputPad, state }) {
      // Keep the call visible until a result actually replaces its heading.
      const suffix = expanded ? " " + copy.visible(JSON.stringify(args)) : theme.fg("dim", copy.visible(" · " + (args.op ?? "…")));
      state.header = new Text(copy.tag(theme) + suffix, outputPad, 0);
      return state.header;
    },
    renderResult(result, { expanded, isPartial }, theme, { args, outputPad, isError, state }) {
      const to = result.details?.to;
      if (!expanded && !isPartial && !isError && to && typeof args.op === "string" && typeof args.text === "string") {
        state.header?.setText(copy.tag(theme) + " Sent to " + theme.fg("accent", copy.visible(to)));
        return new Text(theme.fg("customMessageText", copy.visible(args.text)), outputPad, 0);
      }
      const text = copy.visible(result.content.flatMap(p => p.type === "text" ? [p.text] : []).join("\n"));
      return new Text(theme.fg(isError ? "error" : "toolOutput", text), outputPad, 0);
    },
    async execute(_, request, signal) {
      current();
      const origin = local ? undefined : entry?.current();
      if (ambient && !origin) throw Error("No permission to contact a peer from this input.");
      signal?.throwIfAborted();
      if (origin) await authorize(origin, signal);
      const { text, to } = await action(request);
      return { content: [{ type: "text", text }], details: { to } };
    },
  });

  // Retry only the open. If a command gets there first, it uses the same
  // launch name and a retry must not rename the live session.
  function initialize() {
    try {
      const box = mailbox();
      clearInterval(retry);
      display(box.self()?.name);
      flush();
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
      display(store?.self()?.name);
    }
  }

  if (launchName !== undefined || (file && (reason === "reload" || existsSync(file)) && existsSync(join(directory, "mail.db")))) {
    try {
      if (launchName !== undefined || hasPreference(directory, owner())) initialize();
    } catch (error) {
      if (databaseBusy(error)) initialize();
      else ctx.ui.notify(String(error), "error");
    }
  }
  // A fast restart after a crash can reuse a pane before Herdr notices the old Pi exited.
  if (!status) void showPeer();

  return {
    close,
    // bindExtensions can re-emit session_start between sendMessage and
    // consumption. Preserve deliveries only for this exact live session.
    rebind(next: ExtensionContext, entrance?: Entrance) {
      if (closed || next.sessionManager !== manager || manager.getSessionId() !== session ||
        manager.getSessionFile() !== file) return false;
      ctx = next;
      entry = entrance;
      revision++;
      if (status) ctx.ui.setStatus("pi-peer", status);
      return true;
    },
    running() { running = true; },
    flush,
    before(user: boolean) { initialUser = user; },
    message(message: MessageStartEvent["message"]) {
      if (message.role === "assistant") initialUser = false;
      if (message.role === "user" || (message.role === "custom" && (!initialUser || message.customType === "peer"))) {
        local = message.role === "user" || !entry && message.role === "custom" && message.customType === "peer";
        ambient = !local;
        revision++;
      }
    },
    settled() {
      local = ambient = initialUser = running = false;
      revision++;
      flush();
    },
    prompt(delta: number) { prompts = Math.max(0, prompts + delta); if (!prompts) flush(); },
  };
}

export default function peer(pi: ExtensionAPI) {
  let active: ReturnType<typeof start> | undefined;
  function activate(ctx: ExtensionContext, entry?: Entrance, reason?: string) {
    const enabled = ctx.mode === "tui" && ctx.isProjectTrusted() && ctx.sessionManager.getSessionFile();
    if (enabled && reason === "startup" && active?.rebind(ctx, entry)) return;
    active?.close();
    // Pi can rebind without shutdown. An unmatched start also blocks the old tool and command.
    active = enabled ? start(pi, ctx, () => !started, entry, reason) : undefined;
  }
  const managed = process.env.PI_SESSION_ENTRY === "managed";
  // Pi can preload a global copy before selecting the project package. Both hear
  // the bus, but only the selected copy gets session_start. Either can arrive first.
  let started: { ctx: ExtensionContext; reason: string } | undefined;
  let offered: Entrance | undefined;
  if (managed) {
    function connect() {
      if (!started || !offered || offered.ctx.sessionManager !== started.ctx.sessionManager) return;
      const { ctx, reason } = started;
      started = undefined;
      activate(ctx, offered, reason);
      offered = undefined;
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
  pi.on("session_shutdown", () => {
    started = offered = undefined;
    active?.close();
    active = undefined;
  });
  pi.on("ui_prompt_start", () => active?.prompt(1));
  pi.on("ui_prompt_end", () => active?.prompt(-1));
  pi.on("before_agent_start", event => active?.before(event.messageType === "user"));
  pi.on("agent_start", () => active?.running());
  pi.on("message_start", ({ message }) => active?.message(message));
  pi.on("agent_settled", () => active?.settled());
  pi.on("session_compact", () => { setImmediate(() => active?.flush()); });
  pi.on("session_compact_failed", () => active?.flush());
  pi.on("model_select", () => active?.flush());
  pi.registerMessageRenderer("peer", (message, { outputPad }, theme) => {
    const text = typeof message.content === "string" ? message.content
      : message.content.flatMap(p => p.type === "text" ? [p.text] : []).join("\n");
    const end = text.indexOf("\n");
    if (text.startsWith("[peer] ") && end !== -1) {
      const from = copy.visible(text.slice(7, end));
      const body = copy.visible(text.slice(end + 1));
      return new Text(copy.tag(theme) + " " + theme.fg("accent", from) + "\n" + theme.fg("customMessageText", body), outputPad, 0);
    }
    return new Text(copy.visible(text), outputPad, 0);
  });
  pi.on("session_tree", () => active?.settled());
}
