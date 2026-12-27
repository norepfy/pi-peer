import { stripVTControlCharacters } from "node:util";
import type { MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { plain, unnamed } from "./mailbox.ts";

export const toolDescription =
  "List online peers or contact a local Pi session: ask or tell with name and text. Its main agent works and responds automatically; do not poll. " +
  "For [peer] batches reply separately with id=replyTo and text. To clarify use ask with thread; tell with thread reports progress. " +
  "Set this session's peer alias with name. Delegated tasks use receipts.";

export const commands = [
  { value: "name ", label: "name <alias>", description: "Set or rename this session's alias" },
  { value: "leave", label: "leave", description: "Release and forget this session's alias" },
];

export const help = [
  "Local peers can send work to your main agent with its current tools and permissions.",
  "/peer — List online peers",
  ...commands.map(c => "/peer " + c.label + " — " + c.description),
].join("\n");

export const tag = (theme: Theme) => theme.fg("customMessageLabel", theme.bold("[peer]"));

const incomingVerbs = new Map([
  ["ask", "asks"],
  ["tell", "says"],
  ["reply", "replies"],
  ["clarify", "follows up"],
  ["progress", "reports progress"],
  ["interrupted", "was interrupted"],
]);
const outgoingVerbs = new Map([["ask", "ask"], ["tell", "tell"], ["reply", "reply to"]]);

export function line(theme: Theme, direction: "from" | "to", peer: string, kind: string, body: string | null) {
  const name = peer.startsWith(unnamed + "#")
    ? "unnamed peer " + peer.slice(unnamed.length)
    : peer.replace(/#[a-f0-9]{8}$/, "");
  const contact = theme.fg("accent", name);
  const verb = (direction === "from" ? incomingVerbs : outgoingVerbs).get(kind);
  const phrase = !verb ? `${direction} ${contact} · ${kind}`
    : direction === "from" ? `${contact} ${verb}` : `${verb} ${contact}`;
  const header = tag(theme) + " " + phrase;
  return header + (body ? "\n" + theme.fg("customMessageText", body) : "");
}

// Render the recorded input, not a second copy or a lookup by today's alias.
export const incoming: MessageRenderer = (message, { expanded, outputPad }, theme) => {
  const raw = stripVTControlCharacters(typeof message.content === "string" ? message.content
    : message.content.flatMap(p => p.type === "text" ? [p.text] : []).join("\n"));
  if (!expanded && raw.startsWith("[peer] ") && raw.includes("\n")) {
    try {
      const rows = raw.split("\n").slice(1).map(row => {
        const { from, kind, text, question } = JSON.parse(row);
        return line(theme, "from", plain(from), plain(kind), plain(text ?? question, 64_000));
      });
      return new Text(rows.join("\n\n"), outputPad, 0);
    } catch { /* Show unfamiliar transcript formats verbatim. */ }
  }
  return new Text(raw, outputPad, 0);
};
