import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Parentheses are outside the alias alphabet, so a contact cannot impersonate this marker.
export const unnamed = "(unnamed)";
export type Contact = { owner: string; name: string; revision: string };
export type Thread = { owner: string; name: string; thread: string };
export type ChatEvent = { id: string; event: "message" | "answered" | "declined" | "interrupted" };
export type Mail = {
  thread: string | null;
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

function acquire(dir: string, owner: string) {
  const lock = open(dir, digest(owner) + ".lock");
  try {
    lock.exec("BEGIN IMMEDIATE");
    return lock;
  } catch (error) {
    lock.close();
    if (!databaseBusy(error)) throw error;
  }
}

// Until Pi creates the session file, only the live mailbox can own the name.
// Probe its existing lock, not a PID that might survive reload or be reused.
function abandoned(db: DatabaseSync, owner: string) {
  const pending = db.prepare("SELECT file FROM provisional WHERE owner=?").get(owner);
  if (!pending) return false;
  const lock = acquire(dirname(db.location()!), owner);
  if (!lock) return false;
  try { return !existsSync(String(pending.file)); }
  finally { lock.close(); }
}

function contacts(db: DatabaseSync) {
  const rows = db.prepare("SELECT * FROM contacts ORDER BY key").all() as Contact[];
  // Read-only completion can open a database before its first upgrade.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='provisional'").get()) return rows;
  const pending = new Set(db.prepare("SELECT owner FROM provisional").all().map(row => row.owner));
  return rows.filter(row => !pending.has(row.owner) || !abandoned(db, row.owner));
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

  private sessionFile?: string;

  constructor(dir: string, owner: string, sessionFile?: string) {
    this.owner = owner;
    // Only this owner may interpret a previously started job as interrupted.
    // Use a separate SQLite lock so SIGKILL releases ownership, not the shared mailbox.
    const lock = acquire(dir, owner);
    if (!lock) throw Error("This peer session is already open.");
    this.lock = lock;
    try {
      this.db = open(dir, "mail.db");
      this.db.exec(`
        PRAGMA busy_timeout = 40;
        CREATE TABLE IF NOT EXISTS contacts(
          owner TEXT PRIMARY KEY, name TEXT NOT NULL, key TEXT UNIQUE, revision TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS provisional(
          owner TEXT PRIMARY KEY REFERENCES contacts(owner) ON DELETE CASCADE, file TEXT NOT NULL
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
      this.initChat();
      this.interrupt();
      if (sessionFile && !existsSync(sessionFile)) this.sessionFile = sessionFile;
      else if (sessionFile) this.saved();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  // Queue both sides in commit order, including replies to older questions.
  // Only the owner consumes its own copy. Bodies never need copying into a Pi branch.
  private initChat() {
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_events'").get()) return;
    this.write(() => {
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_events'").get()) return;
      this.db.exec(`
        ALTER TABLE mail ADD COLUMN thread TEXT;
        CREATE TABLE chat_events(
          seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, id TEXT NOT NULL, event TEXT NOT NULL
        );
        CREATE INDEX pending_chat ON chat_events(owner,seq);
        INSERT INTO chat_events(owner,id,event) SELECT recipient,id,'message' FROM mail WHERE opened=0 ORDER BY seq;
        INSERT INTO chat_events(owner,id,event) SELECT sender,id,state FROM mail WHERE updated=1 ORDER BY seq;
        CREATE TRIGGER chat_message AFTER INSERT ON mail BEGIN
          INSERT INTO chat_events(owner,id,event) VALUES(NEW.sender,NEW.id,'message'),(NEW.recipient,NEW.id,'message');
        END;
        CREATE TRIGGER chat_result AFTER UPDATE OF state ON mail
        WHEN NEW.state IN ('answered','declined','interrupted') AND NEW.state<>OLD.state BEGIN
          INSERT INTO chat_events(owner,id,event) VALUES(NEW.sender,NEW.id,NEW.state),(NEW.recipient,NEW.id,NEW.state);
        END;
      `);
    });
  }

  pending() {
    return this.db.prepare("SELECT seq,id,event FROM chat_events WHERE owner=? ORDER BY seq LIMIT 20")
      .all(this.owner) as (ChatEvent & { seq: number })[];
  }

  displayed(seq: number) {
    this.db.prepare("DELETE FROM chat_events WHERE owner=? AND seq<=?").run(this.owner, seq);
  }

  close(reloading = false) {
    try {
      if (this.db?.isOpen && this.sessionFile && !reloading) {
        if (!existsSync(this.sessionFile)) this.leave();
        else this.saved();
      }
    } finally {
      if (this.db?.isOpen) this.db.close();
      if (this.lock.isOpen) this.lock.close();
    }
  }

  checkSaved() {
    if (this.sessionFile && existsSync(this.sessionFile)) this.saved();
  }

  private saved() {
    this.db.prepare("DELETE FROM provisional WHERE owner=?").run(this.owner);
    this.sessionFile = undefined;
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
    if (!row || abandoned(this.db, row.owner)) throw Error("Unknown local peer.");
    if (row.owner === this.owner) throw Error("Choose another peer.");
    return row;
  }

  name(input: string) {
    const name = alias(input);
    const key = name.toLowerCase();
    this.write(() => {
      const taken = this.db.prepare("SELECT owner FROM contacts WHERE key=? AND owner<>?").get(key, this.owner);
      if (taken) {
        if (!abandoned(this.db, String(taken.owner))) throw Error("Peer name already taken.");
        this.db.prepare("DELETE FROM contacts WHERE owner=?").run(taken.owner);
      }
      this.db.prepare(`INSERT INTO contacts VALUES(?,?,?,?) ON CONFLICT(owner) DO UPDATE SET
        name=excluded.name, key=excluded.key, revision=excluded.revision`).run(this.owner, name, key, randomUUID());
      if (this.sessionFile && !existsSync(this.sessionFile)) {
        this.db.prepare("INSERT OR REPLACE INTO provisional VALUES(?,?)").run(this.owner, this.sessionFile);
      }
    });
  }

  leave() {
    this.db.prepare("DELETE FROM contacts WHERE owner=?").run(this.owner);
  }

  matches(contact: Contact) {
    return !!this.db.prepare("SELECT 1 FROM contacts WHERE owner=? AND revision=?").get(contact.owner, contact.revision)
      && !abandoned(this.db, contact.owner);
  }

  // A thread routes to the original participant, never to the current holder of an alias.
  thread(id: string): Thread {
    const root = this.get(id);
    if (root.thread) throw Error("Expected the original thread ID.");
    return root.sender === this.owner
      ? { thread: id, owner: root.recipient, name: root.toName }
      : { thread: id, owner: root.sender, name: root.fromName };
  }

  topics() {
    return this.db.prepare(`SELECT * FROM mail WHERE (sender=? OR recipient=?) AND thread IS NULL
      ORDER BY seq DESC LIMIT 20`).all(this.owner, this.owner) as Mail[];
  }

  openMessages(outgoing = false, questionsOnly = false) {
    const side = outgoing ? "sender" : "recipient";
    return this.db.prepare(`SELECT * FROM mail WHERE ${side}=? AND state IN ('delivered','interrupted')
      ${questionsOnly ? "AND kind='ask'" : ""} ORDER BY seq DESC LIMIT 20`).all(this.owner) as Mail[];
  }

  send(to: Contact | Thread, kind: Mail["kind"], text: string, nonce: string) {
    const body = plain(text);
    return this.write(() => {
      const thread = "thread" in to ? to.thread : null;
      const existing = this.db.prepare("SELECT * FROM mail WHERE sender=? AND nonce=?").get(this.owner, nonce) as Mail | undefined;
      if (existing) {
        if (existing.recipient !== to.owner || existing.body !== body || existing.kind !== kind || existing.thread !== thread) {
          throw Error("Conflicting peer request ID.");
        }
        return { id: existing.id, created: false };
      }
      let fromName: string;
      if ("thread" in to) {
        const pinned = this.thread(to.thread);
        if (pinned.owner !== to.owner || pinned.name !== to.name) throw Error("Thread participant changed.");
        const root = this.get(to.thread);
        fromName = root.sender === this.owner ? root.fromName : root.toName;
      } else {
        if (!this.matches(to) || to.owner === this.owner) throw Error("Contact changed; check /peer list.");
        fromName = this.self()?.name ?? unnamed;
      }
      const id = randomBytes(8).toString("hex");
      this.db.prepare(`INSERT INTO mail(id,nonce,sender,recipient,fromName,toName,kind,body,sent,thread)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id, nonce, this.owner, to.owner, fromName, to.name, kind, body, Date.now(), thread);
      return { id, created: true };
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
      WHERE recipient=? AND id=? AND state IN ('delivered','interrupted') AND (kind='ask' OR ? IS NOT NULL)`)
      .run(answer === undefined ? "declined" : "answered", answer === undefined ? null : plain(answer), this.owner, id, answer ?? null);
    if (!changes) throw Error("Not an open question in your inbox.");
  }

  nextQuestion(sender: Contact, since: number) {
    return this.db.prepare(`SELECT * FROM mail WHERE recipient=? AND sender=? AND fromName=?
      AND seq>? AND kind='ask' AND state='delivered' ORDER BY seq LIMIT 1`)
      .get(this.owner, sender.owner, sender.name, since) as Mail | undefined;
  }

  // Snapshot the high-water mark at approval. A new grant never drains old mail.
  watermark() {
    return Number(this.db.prepare("SELECT coalesce(max(seq),0) AS n FROM mail").get()!.n);
  }

  start(sender: Contact, since: number, permit: string, briefHash: string, model: string) {
    return this.write(() => {
      if (!this.matches(sender)) return;
      const item = this.nextQuestion(sender, since);
      if (!item) return;
      return this.db.prepare(`UPDATE mail SET state='started',permit=?,briefHash=?,model=?
        WHERE id=? RETURNING *`).get(permit, briefHash, model, item.id) as Mail;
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
