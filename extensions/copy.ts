import { stripVTControlCharacters } from "node:util";
import type { MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { plain, unnamed } from "./mailbox.ts";

export const toolDescription =
  "List online peers or set this session's alias with name. Ask or tell with name and text sends work. Ask with thread follows up. " +
  "Outgoing answers arrive automatically. Result with id checks a request; answered does not imply chat delivery. " +
  "For incoming requests, id=replyTo selects the return address, including after other input. Reply with id and text answers once. Ask by id for clarification; locally add name or thread for onward work linked to that return. Hold waits silently; tell by id or thread sends progress. Both suppress automatic final text. " +
  "Locally, wakeId reserves a held reply for a job event. Defer with wakeId and name or thread reserves one ask on wake. Route with mode=cancel and wakeId releases those reservations.";

export const commands = [
  { value: "name ", label: "name <alias>", description: "Set or rename this session's alias" },
  { value: "leave", label: "leave", description: "Release and forget this session's alias" },
];

export const help = [
  "Local peers can send work to your main agent with its current tools and permissions.",
  "/peer — List online peers",
  ...commands.map(c => "/peer " + c.label + " — " + c.description),
].join("\n");

// Transcripts and partial tool calls can contain text that never passed validation.
export const visible = (text: string) =>
  stripVTControlCharacters(text).replace(/(?![\t\n])[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu, "�");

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
  const raw = visible(typeof message.content === "string" ? message.content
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
