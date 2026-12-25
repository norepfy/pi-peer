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
  state: "delivered" | "started" | "interrupted" | "answered" | "declined";
  answer: string | null; model: string | null;
};

export const databaseBusy = (error: unknown) =>
  error instanceof Error && "errcode" in error && (error.errcode === 5 || error.errcode === 6);

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export const identity = (id: string, birth: string) => digest(JSON.stringify([id, birth]));
export const pageSize = 20;
export const canAnswer = (m: Mail) => m.state === "delivered" || m.state === "interrupted";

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
        CREATE TEMP TABLE handled(id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS final_answers(id TEXT PRIMARY KEY, text TEXT NOT NULL);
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

  // Only the asking session renders its synthesis. The Pi transcript stores
  // an opaque reference, not the incoming answer or a return capability.
  final(id: string, text?: string) {
    const item = this.get(id);
    if (item.sender !== this.owner || item.state !== "answered") throw Error("Not an answered request.");
    if (text !== undefined) this.write(() => {
      this.db.prepare("INSERT INTO final_answers VALUES(?,?)").run(id, text);
      this.db.prepare("INSERT INTO chat_events(owner,id,event) VALUES(?,?,'final')").run(this.owner, id);
    });
    return this.db.prepare("SELECT text FROM final_answers WHERE id=?").get(id)?.text as string | undefined;
  }

  pending() {
    return this.db.prepare("SELECT seq,id,event FROM chat_events WHERE owner=? ORDER BY seq")
      .all(this.owner) as (ChatEvent & { seq: number })[];
  }

  displayed(seq: number) {
    this.db.prepare("DELETE FROM chat_events WHERE owner=? AND seq<=?").run(this.owner, seq);
  }

  close(reloading = false) {
    try {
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
  choices(mode: "topic" | "reply" | "handle" | "wait" | "decline", offset: number) {
    if (mode === "topic") {
      return this.db.prepare(`SELECT * FROM mail WHERE (sender=? OR recipient=?) AND thread IS NULL
        ORDER BY seq DESC LIMIT ? OFFSET ?`).all(this.owner, this.owner, pageSize + 1, offset) as Mail[];
    }
    const side = mode === "wait" ? "sender" : "recipient";
    const states = mode === "wait" ? "'delivered','interrupted','started'" : "'delivered','interrupted'";
    return this.db.prepare(`SELECT * FROM mail WHERE ${side}=? AND state IN (${states})
      ${mode === "reply" ? "" : "AND kind='ask'"} ORDER BY kind,seq DESC LIMIT ? OFFSET ?`)
      .all(this.owner, pageSize + 1, offset) as Mail[];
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

  // Pi may consume queued input before the next UI flush. An unseen
  // question must never become the target of an earlier reply.
  unseenIncoming() {
    return !!this.db.prepare(`SELECT 1 FROM chat_events e JOIN mail m ON m.id=e.id
      WHERE e.owner=? AND ((e.event='message' AND m.recipient=e.owner)
        OR (e.event IN ('answered','declined','interrupted') AND m.sender=e.owner)) LIMIT 1`).get(this.owner);
  }

  // A name can resolve one open question per actual sender. Never use a
  // historical alias alone or the first page of a multi-page inbox.
  replyRoutes() {
    const open = this.db.prepare(`SELECT m.id,m.sender,c.name,count(*) AS n FROM mail m
      LEFT JOIN contacts c ON c.owner=m.sender AND c.name=m.fromName
      WHERE m.recipient=? AND m.kind='ask' AND m.state IN ('delivered','interrupted')
      GROUP BY m.sender`).all(this.owner) as { id: string; sender: string; name: string | null; n: number }[];
    const unique = open.length === 1 && open[0].n === 1 ? open[0] : undefined;
    const routes = new Map<string, string>();
    if (!this.unseenIncoming()) {
      for (const row of open) if (row.n === 1 && row.name) routes.set(row.name, row.id);
      if (unique && this.list("inbox", 1)[0]?.sender === unique.sender) routes.set("", unique.id);
    }
    return { unique, routes };
  }

  respond(id: string, answer?: string, route?: string) {
    this.write(() => {
      if (route !== undefined && this.replyRoutes().routes.get(route) !== id) throw Error("Reply destination changed.");
      const row = this.db.prepare(`UPDATE mail SET state=?,answer=?,model=NULL,updated=1,opened=1
        WHERE recipient=? AND id=? AND state IN ('delivered','interrupted') AND (kind='ask' OR ? IS NOT NULL)
        RETURNING sender`)
        .get(answer === undefined ? "declined" : "answered", answer === undefined ? null : plain(answer), this.owner, id, answer ?? null);
      if (!row) throw Error("Not an open question in your inbox.");
      if (answer !== undefined) this.requireEndpoint(String(row.sender));
    });
  }

  // A manual handoff lasts for this connection. A later grant never covers old questions.
  takeOver(id: string) {
    this.db.prepare("INSERT OR IGNORE INTO handled VALUES(?)").run(id);
  }

  nextQuestion(sender: Contact, since: number, brief = false) {
    // A one-shot wake belongs to the first ask, even if already declined or answered.
    // Route by the verified owner, not a thread's historical display name.
    const eligible = brief ? "AND state='delivered' AND id NOT IN (SELECT id FROM handled)" : "";
    return this.db.prepare(`SELECT * FROM mail WHERE recipient=? AND sender=?
      AND seq>? AND kind='ask' ${eligible} ORDER BY seq LIMIT 1`)
      .get(this.owner, sender.owner, since) as Mail | undefined;
  }

  // Snapshot the high-water mark at approval. A new grant never drains old mail.
  watermark() {
    return Number(this.db.prepare("SELECT coalesce(max(seq),0) AS n FROM mail").get()!.n);
  }

  start(sender: Contact, since: number, permit: string, briefHash: string, model: string) {
    return this.write(() => {
      if (!this.matches(sender)) return;
      const item = this.nextQuestion(sender, since, true);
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
