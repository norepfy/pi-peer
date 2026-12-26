import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Parentheses are outside the alias alphabet, so a contact cannot impersonate this marker.
export const unnamed = "(unnamed)";
export type Contact = { owner: string; name: string; revision: string };
export type Thread = { owner: string; name: string; thread: string };
export type ChatEvent = { id: string; event: "message" | "answered" | "declined" | "interrupted" | "final" };
export type Mail = {
  thread: string | null;
  id: string; sender: string; recipient: string; fromName: string; toName: string;
  kind: "tell" | "ask"; body: string; sent: number;
  state: "delivered" | "started" | "waiting" | "seen" | "interrupted" | "answered" | "declined";
  answer: string | null;
};

export const databaseBusy = (error: unknown) =>
  error instanceof Error && "errcode" in error && (error.errcode === 5 || error.errcode === 6);

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export const identity = (id: string, birth: string) => digest(JSON.stringify([id, birth]));
export const pageSize = 20;
export type Delivery = {
  mail: Mail; event: ChatEvent["event"]; target?: Mail; clarification?: boolean;
};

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

function acquire(dir: string, owner: string, probe = false) {
  const lock = open(dir, digest(owner) + ".lock");
  try {
    // A real owner may briefly race an availability probe. Probes never wait.
    if (!probe) lock.exec("PRAGMA busy_timeout = 50");
    lock.exec("BEGIN IMMEDIATE");
    return lock;
  } catch (error) {
    lock.close();
    if (!databaseBusy(error)) throw error;
  }
}

// A reused --session path is not proof that Pi persisted the original owner.
// Read only the bounded JSONL header, never the transcript.
function savedSession(file: string, owner: string) {
  if (!existsSync(file)) return false;
  try {
    if (!lstatSync(file).isFile()) return false;
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(65536);
      const bytes = readSync(fd, buf, 0, buf.length, 0);
      const header = JSON.parse(buf.toString("utf8", 0, bytes).split("\n", 1)[0]);
      return header.type === "session" && identity(header.id, header.timestamp) === owner;
    } finally { closeSync(fd); }
  } catch { return false; }
}

// A transient endpoint, named or anonymous, needs a live mailbox or a verified
// session. Probe the owner lock, not a PID that can survive reload or be reused.
function abandoned(db: DatabaseSync, owner: string, reclaim = false) {
  const pending = db.prepare("SELECT file,reserved FROM transient WHERE owner=?").get(owner);
  if (!pending) return false;
  if (reclaim && Number(pending.reserved) > Date.now()) return false;
  if (!pending.file) return true;
  const dir = dirname(db.location()!);
  const lock = existsSync(join(dir, digest(owner) + ".lock")) ? acquire(dir, owner, true) : null;
  if (lock === undefined) return false;
  try { return !savedSession(String(pending.file), owner); }
  finally { lock?.close(); }
}

function contacts(db: DatabaseSync) {
  const rows = db.prepare("SELECT * FROM contacts ORDER BY key").all() as Contact[];
  // Read-only completion can open a database before its first upgrade.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='transient'").get()) return rows;
  const pending = new Set(db.prepare("SELECT owner FROM transient WHERE file IS NOT NULL").all().map(row => row.owner));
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
        CREATE TABLE IF NOT EXISTS transient(owner TEXT PRIMARY KEY, file TEXT, reserved INTEGER DEFAULT 0);
        CREATE TABLE IF NOT EXISTS clarifications(id TEXT PRIMARY KEY, parent TEXT NOT NULL UNIQUE);
        CREATE TABLE IF NOT EXISTS mail(
          seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, nonce TEXT NOT NULL,
          sender TEXT NOT NULL, recipient TEXT NOT NULL, fromName TEXT NOT NULL, toName TEXT NOT NULL,
          kind TEXT NOT NULL, body TEXT NOT NULL, sent INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'delivered',
          opened INTEGER DEFAULT 0, updated INTEGER DEFAULT 0, answer TEXT,
          UNIQUE(sender, nonce)
        );
        CREATE INDEX IF NOT EXISTS inbox ON mail(recipient, seq);
        CREATE INDEX IF NOT EXISTS outbox ON mail(sender, seq);
      `);
      this.initChat();
      this.interrupt();
      this.write(() => {
        if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='provisional'").get()) {
          this.db.exec("INSERT OR IGNORE INTO transient(owner,file) SELECT owner,file FROM provisional; DROP TABLE provisional");
        }
        const recovering = this.db.prepare("SELECT 1 FROM transient WHERE owner=?").get(owner);
        if (sessionFile && (!existsSync(sessionFile) || (recovering && !savedSession(sessionFile, owner)))) {
          this.db.prepare("INSERT OR REPLACE INTO transient(owner,file) VALUES(?,?)").run(owner, sessionFile);
          this.sessionFile = sessionFile;
        } else if (sessionFile) this.saved();
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  // Queue both sides in commit order, including replies to older questions.
  // Only the owner consumes its own copy; older installations use the same queue.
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
        INSERT INTO chat_events(owner,id,event) SELECT sender,id,state FROM mail
          WHERE updated=1 AND state IN ('answered','declined','interrupted') ORDER BY seq;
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

  // Claim the entire incoming batch before handing anything to Pi. A crash
  // after this transaction leaves an interrupted request, not a second run.
  take(): Delivery[] {
    if (!this.db.prepare("SELECT 1 FROM chat_events WHERE owner=? LIMIT 1").get(this.owner)) return [];
    return this.write(() => {
      const pending = this.db.prepare(`SELECT id,event FROM chat_events WHERE owner=? ORDER BY seq`)
        .all(this.owner) as ChatEvent[];
      this.db.prepare("DELETE FROM chat_events WHERE owner=?").run(this.owner);
      const batch: Delivery[] = [];
      const link = this.db.prepare("SELECT parent FROM clarifications WHERE id=?");
      for (const { id, event } of pending) {
        const mail = this.get(id);
        if (event === "message") {
          if (mail.recipient !== this.owner || mail.state !== "delivered") continue;
          const progress = mail.thread && mail.kind === "tell";
          this.db.prepare("UPDATE mail SET state=?,opened=1 WHERE id=?").run(progress ? "seen" : "started", id);
          batch.push({ mail, event, target: progress ? undefined : mail, clarification: !!link.get(id) });
        } else if (mail.sender === this.owner && event !== "final" && event === mail.state) {
          const parent = link.get(id);
          if (!parent || event === "interrupted") {
            batch.push({ mail, event });
            continue;
          }
          // Only the matching clarification can reopen a waiting request.
          const target = this.db.prepare(`UPDATE mail SET state=? WHERE id=? AND recipient=?
            AND state='waiting' RETURNING *`).get(event === "answered" ? "started" : "interrupted",
              parent.parent, this.owner) as Mail | undefined;
          if (target) batch.push({ mail, event, target: event === "answered" ? target : undefined });
        }
      }
      return batch;
    });
  }

  close(reloading = false) {
    try {
      if (this.db?.isOpen) this.interrupt();
      if (this.db?.isOpen && this.sessionFile) {
        this.checkSaved();
        if (this.sessionFile) {
          if (reloading) {
            // Reserve the name, not delivery, across Pi's extension handoff.
            this.db.prepare("UPDATE transient SET reserved=? WHERE owner=?").run(Date.now() + 30000, this.owner);
          } else this.write(() => {
            this.leave();
            this.db.prepare("UPDATE transient SET file=NULL WHERE owner=?").run(this.owner);
          });
        }
      }
    } finally {
      if (this.db?.isOpen) this.db.close();
      if (this.lock.isOpen) this.lock.close();
    }
  }

  get isOpen() { return this.db.isOpen; }
  get temporary() { return !!this.sessionFile; }

  checkSaved() {
    if (this.sessionFile && savedSession(this.sessionFile, this.owner)) this.saved();
  }

  private saved() {
    this.db.prepare("DELETE FROM transient WHERE owner=?").run(this.owner);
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
        if (!abandoned(this.db, String(taken.owner), true)) throw Error("Peer name already taken.");
        this.db.prepare("DELETE FROM contacts WHERE owner=?").run(taken.owner);
      }
      this.db.prepare(`INSERT INTO contacts VALUES(?,?,?,?) ON CONFLICT(owner) DO UPDATE SET
        name=excluded.name, key=excluded.key, revision=excluded.revision`).run(this.owner, name, key, randomUUID());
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

  // One extra row tells the selector whether there is a next page.
  choices(mode: "topic" | "reply" | "decline", offset: number) {
    if (mode === "topic") {
      return this.db.prepare(`SELECT * FROM mail WHERE (sender=? OR recipient=?) AND thread IS NULL
        ORDER BY seq DESC LIMIT ? OFFSET ?`).all(this.owner, this.owner, pageSize + 1, offset) as Mail[];
    }
    return this.db.prepare(`SELECT * FROM mail WHERE recipient=? AND state IN ('delivered','started','waiting','interrupted')
      ORDER BY kind,seq DESC LIMIT ? OFFSET ?`)
      .all(this.owner, pageSize + 1, offset) as Mail[];
  }

  send(to: Contact | Thread, kind: Mail["kind"], text: string, nonce: string, clarify?: string) {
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
        this.requireEndpoint(to.owner);
        const root = this.get(to.thread);
        fromName = root.sender === this.owner ? root.fromName : root.toName;
      } else {
        if (!this.matches(to) || to.owner === this.owner) throw Error("Contact changed; check /peer list.");
        fromName = this.self()?.name ?? unnamed;
      }
      const id = randomBytes(8).toString("hex");
      this.db.prepare(`INSERT INTO mail(id,nonce,sender,recipient,fromName,toName,kind,body,sent,thread)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id, nonce, this.owner, to.owner, fromName, to.name, kind, body, Date.now(), thread);
      if (clarify) {
        const parent = this.get(clarify);
        if (kind !== "ask" || parent.recipient !== this.owner || parent.sender !== to.owner ||
          (parent.thread ?? parent.id) !== thread || parent.state !== "started" ||
          this.db.prepare("SELECT 1 FROM clarifications WHERE id=? OR parent=?").get(clarify, clarify)) {
          throw Error("Can only clarify an active request once.");
        }
        this.db.prepare("INSERT INTO clarifications VALUES(?,?)").run(id, clarify);
        this.db.prepare("UPDATE mail SET state='waiting' WHERE id=?").run(clarify);
      }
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

  private requireEndpoint(owner: string) {
    if (abandoned(this.db, owner)) throw Error("Original session unavailable. Nothing sent.");
  }

  respond(id: string, answer?: string) {
    this.write(() => {
      const row = this.db.prepare(`UPDATE mail SET state=?,answer=?,updated=1,opened=1
        WHERE recipient=? AND id=? AND state IN ('delivered','started','waiting','interrupted')
        RETURNING sender`)
        .get(answer === undefined ? "declined" : "answered", answer === undefined ? null : plain(answer, 64_000), this.owner, id);
      if (!row) throw Error("Not an open question in your inbox.");
      if (answer !== undefined) this.requireEndpoint(String(row.sender));
    });
  }

  interrupt() {
    if (!this.db.isOpen) return; // The next owner recovers unfinished work.
    return this.db.prepare(`UPDATE mail SET state='interrupted',updated=1,opened=0
      WHERE recipient=? AND state='started'`).run(this.owner).changes;
  }
}
