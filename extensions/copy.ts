export const toolDescription =
  "List online peers or contact a local Pi session: ask or tell with name and text. Its main agent works and responds automatically; do not poll. " +
  "For [peer] batches reply separately with id=replyTo and text. To clarify use ask with thread; tell with thread reports progress. " +
  "Set this session's peer alias with name. Delegated tasks use receipts.";

export const commands = [
  { value: "name ", label: "name <alias>", description: "Set or rename this session's alias" },
  { value: "leave", label: "leave", description: "Release and forget this alias" },
];

export const help = [
  "Local peers can send work to your main agent with its current tools and permissions.",
  "/peer — List online peers",
  ...commands.map(c => "/peer " + c.label + " — " + c.description),
].join("\n");
