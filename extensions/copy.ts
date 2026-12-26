export const toolDescription =
  "Contact a local Pi session: ask or tell with name and text. Its main agent works and responds automatically; do not poll. " +
  "For [peer] batches reply separately with id=replyTo and text. To clarify use ask with thread; tell with thread reports progress. " +
  "Set this session's peer alias with name. Delegated tasks use receipts.";

export const commands = [
  ["list", "", "List local contacts (including offline)"],
  ["name", "<alias>", "Set or rename this session's alias"],
  ["leave", "", "Unlist this session"],
  ["tell", "<name> <text>", "Message a peer; use . for progress"],
  ["ask", "<name> <text>", "Ask a peer; use . to continue a topic"],
  ["inbox", "[page]", "Show received messages"],
  ["sent", "[page]", "Show sent messages"],
  ["read", "<id>", "Read one message"],
  ["reply", "[id] <text>", "Answer an open message"],
  ["decline", "[id]", "Decline an open message"],
  ["help", "", "Show this help"],
] as const;

export const help = [
  "pi-peer — a name lets local peers send work to your main agent with its current tools and permissions.",
  ...commands.map(([op, args, description]) =>
    "  /peer " + ((op === "list" ? "[list]" : op) + " " + args).padEnd(21) + description),
].join("\n");
