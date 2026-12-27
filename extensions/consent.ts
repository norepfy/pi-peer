import type { Contact, Thread } from "./mailbox.ts";

// A live entrance vouches for adjacency. Transcripts, tool results and quoted
// content cannot produce a predecessor. Nothing here survives a session reset.
export type Origin = {
  input: string;
  turn?: string;
  previous?: string;
  signal: AbortSignal;
  authorize(preview?: string, signal?: AbortSignal): Promise<void>;
  receipt?(text: string): void;
  defer(): (text: string, signal: AbortSignal) => Promise<void>;
};

type Recent = { turn: string; body: string; contact: Contact; thread: string; until: number; signal: AbortSignal };

// Compare literal aliases only. Word boundaries keep e.g. 王 and 小王 distinct.
const words = new Intl.Segmenter(undefined, { granularity: "word" });
function mentions(raw: string, contacts: Contact[]) {
  const input = raw.normalize("NFKC").toLowerCase();
  const edges = new Set([input.length]);
  for (const { index } of words.segment(input))
    if (input[index] !== "-" && input[index - 1] !== "-") edges.add(index);
  return contacts.filter(({ name }) => {
    const key = name.toLowerCase();
    for (let i = input.indexOf(key); i >= 0; i = input.indexOf(key, i + 1))
      if (edges.has(i) && edges.has(i + key.length)) return true;
    return false;
  });
}

export class ContactWindow {
  private recent?: Recent;
  private attempted?: string;

  clear() { this.recent = undefined; }

  // Only a successful, explicitly addressed send can open a follow-up window.
  // A one-shot card never opens or renews it. Later turns cannot extend its TTL.
  route(origin: Origin, to: Contact | Thread, contacts: Contact[], body: string, dm?: string) {
    const last = this.recent;
    this.clear();
    // Clearing continuity (including on denial) must not let a retry reuse
    // the same instruction, e.g. after a different session reclaimed the name.
    if (origin.turn && origin.turn === this.attempted) return;
    this.attempted = origin.turn;
    // The model quotes the address, not a yes/no claim of consent. Check
    // against the live plain message, never a transcript or an attachment.
    const input = origin.input.trim();
    if (!dm?.trim() || !input.startsWith(dm)) return;
    const payload = input.slice(dm.length).trim();
    const named = mentions(input, contacts);
    const target = contacts.find(c => c.owner === to.owner && c.name === to.name);
    if (!target || ("revision" in to && target.revision !== to.revision)) return;
    if (named.length && (named.length !== 1 || named[0] !== target || !mentions(dm, named).length)) return;
    if (payload ? payload !== body : named.length || body !== last?.body) return;
    const same = last && last.contact.owner === target.owner && last.contact.revision === target.revision;
    if (last && !same && last.contact.name.toLowerCase() === target.name.toLowerCase()) return;
    const now = Date.now();
    const direct = !("thread" in to) && named.length === 1;
    let until = now + 10 * 60_000;
    if (!direct) {
      if (!last || !same || last.signal.aborted || origin.previous !== last.turn || now >= last.until) return;
      if ("thread" in to && last.thread !== to.thread) return;
      until = last.until;
    }
    return {
      followUp: !direct,
      sent: (thread: string) => {
        if (origin.turn) this.recent = { turn: origin.turn, body, contact: target, thread, signal: origin.signal, until };
      },
    };
  }
}
