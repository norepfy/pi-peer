import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";

export const toolDescription = "List online peers, name this session, or send text by name.";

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
