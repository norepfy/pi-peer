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

type Recent = { turn: string; contact: Contact; thread: string; until: number; signal: AbortSignal };

const words = new Intl.Segmenter("zh", { granularity: "word" });

function addressed(input: string, contacts: Contact[]) {
  // Mixed scripts need word boundaries, not spaces. A hyphen belongs to an alias.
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

  clear() { this.recent = undefined; }

  // Only a successful, explicitly addressed send can open a follow-up window.
  // A one-shot card never opens or renews it. Later turns cannot extend its TTL.
  route(origin: Origin, to: Contact | Thread, contacts: Contact[]) {
    const last = this.recent;
    this.clear();
    const input = origin.input.normalize("NFKC").trim().toLowerCase();
    // Conservative vetoes, not a grammar for deciding whom to contact.
    if (!input || /[\n"“”「」『』`]|不要|别|禁止|取消|请勿|\b(?:not|never|don['’]t|cancel)\b/u.test(input)) return;
    const target = contacts.find(c => c.owner === to.owner && c.name === to.name);
    if (!target || ("revision" in to && target.revision !== to.revision)) return;
    const named = addressed(input, contacts);
    const same = last && last.contact.owner === target.owner && last.contact.revision === target.revision;
    if (last && !same && last.contact.name.toLowerCase() === target.name.toLowerCase()) return;
    const now = Date.now();
    const direct = !("thread" in to) && named.length === 1 && named[0] === target;
    let until = now + 10 * 60_000;
    if (!direct) {
      if (!last || !same || last.signal.aborted || origin.previous !== last.turn || now >= last.until) return;
      if ("thread" in to && last.thread !== to.thread) return;
      if (named.some(c => c !== target) || (!named.length && input.includes(target.name.toLowerCase()))) return;
      // An apparent redirect is ambiguous even if the other contact is offline.
      if (/@|改发|改让|换人|换成|转给|另一个|\b(?:instead|switch|redirect|forward to)\b/u.test(input)) return;
      until = last.until;
    }
    return {
      followUp: !direct,
      sent: (thread: string) => {
        if (origin.turn) this.recent = { turn: origin.turn, contact: target, thread, signal: origin.signal, until };
      },
    };
  }
}
