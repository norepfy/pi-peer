import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Parentheses are outside the alias alphabet, so a contact cannot impersonate this marker.
export const unnamed = "(unnamed)";
export type Contact = { owner: string; name: string; revision: string };
export type Mail = {
  id: string; sender: string; recipient: string; fromName: string; toName: string;
  kind: "tell" | "ask"; body: string; sent: number;
  state: "delivered" | "started" | "interrupted" | "answered" | "declined";
  answer: string | null; model: string | null;
};

export const databaseBusy = (error: unknown) =>
  error instanceof Error && "errcode" in error && (error.errcode === 5 || error.errcode === 6);

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export function alias(name: string) {
  const value = name.trim().normalize("NFKC");
  if (!/^[\p{L}\p{N}_-]{1,32}$/u.test(value)) throw Error("Use 1–32 letters, digits, _ or -.");
  return value;
}

// Preserve line breaks but never allow peer text to drive a terminal or reorder a prompt.
export function plain(text: string, limit = 4000) {
  const value = text.trim();
  if (!value || value.length > limit || /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(value.replaceAll("\n", ""))) {
    throw Error(`Use 1–${limit} characters of plain text without control codes.`);
  }
  return value;
}

// The directory is the privacy boundary, including SQLite's journal files.
function open(dir: string, file: string, readOnly = false) {
  if (!readOnly) mkdirSync(dir, { mode: 0o700, recursive: true });
  const root = lstatSync(dir);
  if (!root.isDirectory() || (process.getuid && (root.uid !== process.getuid() || root.mode & 0o077))) {
    throw Error("Expected a private pi-peer directory (0700).");
  }
  const path = join(dir, file);
  const previous = lstatSync(path, { throwIfNoEntry: false });
  if (previous && !previous.isFile()) throw Error("Invalid peer storage.");
  return new DatabaseSync(path, { readOnly });
}

function contacts(db: DatabaseSync) {
  return db.prepare("SELECT * FROM contacts ORDER BY key").all() as Contact[];
}

// Completion may precede the first command. Never create or recover a mailbox while typing.
export function peekContacts(dir: string) {
  const db = open(dir, "mail.db", true);
  try { return contacts(db); } finally { db.close(); }
}

export class Mailbox {
  readonly owner: string;
  private lock: DatabaseSync;
  private db: DatabaseSync;

  constructor(dir: string, owner: string) {
    this.owner = owner;
    // Only this owner may interpret a previously started job as interrupted.
    // Use a separate SQLite lock so SIGKILL releases ownership, not the shared mailbox.
    this.lock = open(dir, digest(owner) + ".lock");
    try {
      this.lock.exec("BEGIN IMMEDIATE");
    } catch (error) {
      this.lock.close();
      if (databaseBusy(error)) throw Error("This peer session is already open.");
      throw error;
    }
    try {
      this.db = open(dir, "mail.db");
      this.db.exec(`
        PRAGMA busy_timeout = 40;
        CREATE TABLE IF NOT EXISTS contacts(
          owner TEXT PRIMARY KEY, name TEXT NOT NULL, key TEXT UNIQUE, revision TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS mail(
          seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, nonce TEXT NOT NULL,
          sender TEXT NOT NULL, recipient TEXT NOT NULL, fromName TEXT NOT NULL, toName TEXT NOT NULL,
          kind TEXT NOT NULL, body TEXT NOT NULL, sent INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'delivered',
          opened INTEGER DEFAULT 0, updated INTEGER DEFAULT 0, answer TEXT, model TEXT, permit TEXT, briefHash TEXT,
          UNIQUE(sender, nonce)
        );
        CREATE INDEX IF NOT EXISTS inbox ON mail(recipient, seq);
        CREATE INDEX IF NOT EXISTS outbox ON mail(sender, seq);
      `);
      this.interrupt();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() {
    if (this.db?.isOpen) this.db.close();
    if (this.lock.isOpen) this.lock.close();
  }

  private write<T>(action: () => T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  self() {
    return this.db.prepare("SELECT * FROM contacts WHERE owner=?").get(this.owner) as Contact | undefined;
  }

  contacts() {
    return contacts(this.db);
  }

  lookup(name: string) {
    const row = this.db.prepare("SELECT * FROM contacts WHERE key=?").get(alias(name).toLowerCase()) as Contact | undefined;
    if (!row) throw Error("Unknown local peer.");
    if (row.owner === this.owner) throw Error("Choose another peer.");
    return row;
  }

  name(input: string) {
    const name = alias(input);
    const key = name.toLowerCase();
    this.write(() => {
      if (this.db.prepare("SELECT 1 FROM contacts WHERE key=? AND owner<>?").get(key, this.owner)) {
        throw Error("Peer name already taken.");
      }
      this.db.prepare(`INSERT INTO contacts VALUES(?,?,?,?) ON CONFLICT(owner) DO UPDATE SET
        name=excluded.name, key=excluded.key, revision=excluded.revision`).run(this.owner, name, key, randomUUID());
    });
  }

  leave() {
    this.db.prepare("DELETE FROM contacts WHERE owner=?").run(this.owner);
  }

  matches(contact: Contact) {
    return !!this.db.prepare("SELECT 1 FROM contacts WHERE owner=? AND revision=?").get(contact.owner, contact.revision);
  }

  send(to: Contact, kind: Mail["kind"], text: string, nonce: string) {
    const body = plain(text);
    return this.write(() => {
      const existing = this.db.prepare("SELECT * FROM mail WHERE sender=? AND nonce=?").get(this.owner, nonce) as Mail | undefined;
      if (existing) {
        if (existing.recipient !== to.owner || existing.body !== body || existing.kind !== kind) {
          throw Error("Conflicting peer request ID.");
        }
        return existing.id;
      }
      const fromName = this.self()?.name ?? unnamed;
      if (!this.matches(to) || to.owner === this.owner) throw Error("Contact changed; check /peer list.");
      const id = randomBytes(8).toString("hex");
      this.db.prepare(`INSERT INTO mail(id,nonce,sender,recipient,fromName,toName,kind,body,sent)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(id, nonce, this.owner, to.owner, fromName, to.name, kind, body, Date.now());
      return id;
    });
  }

  list(side: "inbox" | "sent", page: number) {
    if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000) throw Error("Invalid page.");
    const column = side === "inbox" ? "recipient" : "sender";
    return this.db.prepare(`SELECT * FROM mail WHERE ${column}=? ORDER BY seq DESC LIMIT 10 OFFSET ?`)
      .all(this.owner, (page - 1) * 10) as Mail[];
  }

  unread() {
    return Number(this.db.prepare(`SELECT (SELECT count(*) FROM mail WHERE recipient=? AND opened=0)
      + (SELECT count(*) FROM mail WHERE sender=? AND updated=1) AS n`).get(this.owner, this.owner)!.n);
  }

  get(id: string) {
    const mail = this.db.prepare("SELECT * FROM mail WHERE id=? AND (recipient=? OR sender=?)")
      .get(id, this.owner, this.owner) as Mail | undefined;
    if (!mail) throw Error("Unknown peer message.");
    return mail;
  }

  read(id: string) {
    return this.write(() => {
      const mail = this.get(id);
      if (mail.recipient === this.owner) this.db.prepare("UPDATE mail SET opened=1 WHERE id=?").run(id);
      else this.db.prepare("UPDATE mail SET updated=0 WHERE id=?").run(id);
      return mail;
    });
  }

  respond(id: string, answer?: string) {
    const { changes } = this.db.prepare(`UPDATE mail SET state=?,answer=?,model=NULL,updated=1,opened=1
      WHERE recipient=? AND id=? AND kind='ask' AND state IN ('delivered','interrupted')`)
      .run(answer === undefined ? "declined" : "answered", answer === undefined ? null : plain(answer), this.owner, id);
    if (!changes) throw Error("Not an open question in your inbox.");
  }

  // Snapshot the high-water mark at approval. A new grant never drains old mail.
  watermark() {
    return Number(this.db.prepare("SELECT coalesce(max(seq),0) AS n FROM mail").get()!.n);
  }

  start(sender: Contact, since: number, permit: string, briefHash: string, model: string) {
    return this.write(() => {
      if (!this.matches(sender)) return;
      return this.db.prepare(`UPDATE mail SET state='started',permit=?,briefHash=?,model=?
        WHERE seq=(SELECT seq FROM mail WHERE recipient=? AND sender=? AND seq>? AND kind='ask'
          AND state='delivered' ORDER BY seq LIMIT 1) RETURNING *`)
        .get(permit, briefHash, model, this.owner, sender.owner, since) as Mail | undefined;
    });
  }

  finish(id: string, sender: Contact, answer: string, valid: () => boolean) {
    this.write(() => {
      if (valid() && this.matches(sender)) {
        this.db.prepare(`UPDATE mail SET state='answered',answer=?,updated=1
          WHERE recipient=? AND id=? AND state='started'`).run(plain(answer), this.owner, id);
      } else this.interrupt();
    });
  }

  interrupt() {
    if (!this.db.isOpen) return; // Closed during generation; the next owner recovers instead.
    this.db.prepare(`UPDATE mail SET state='interrupted',updated=1,opened=0
      WHERE recipient=? AND state='started'`).run(this.owner);
  }
}
