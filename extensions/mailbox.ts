import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Parentheses are outside the alias alphabet, so a contact cannot impersonate this marker.
export const unnamed = "(unnamed)";
export type Contact = { owner: string; name: string; revision: string };
export type Thread = { owner: string; name: string; thread: string };
type ChatEvent = { seq: number; id: string; event: "message" | "answered" | "interrupted" };
export type Mail = {
  thread: string | null;
  id: string; sender: string; recipient: string; fromName: string; toName: string;
  kind: "tell" | "ask"; body: string; sent: number;
  state: "delivered" | "started" | "waiting" | "seen" | "interrupted" | "answered";
  answer: string | null; parent: string | null;
};

export const databaseBusy = (error: unknown) =>
  error instanceof Error && "errcode" in error && (error.errcode === 5 || error.errcode === 6);

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export const identity = (id: string, birth: string) => digest(JSON.stringify([id, birth]));
export type Delivery = {
  mail: Mail; event: ChatEvent["event"]; target?: Mail; clarification?: boolean;
};

const nameTaken = (name: string) => `“${name}” is already taken. Choose another name.`;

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
function open(dir: string, file: string) {
  const root = lstatSync(dir);
  if (!root.isDirectory() || (process.getuid && (root.uid !== process.getuid() || root.mode & 0o077))) {
    throw Error("Expected a private pi-peer directory (0700).");
  }
  const path = join(dir, file);
  const previous = lstatSync(path, { throwIfNoEntry: false });
  if (previous && !previous.isFile()) throw Error("Invalid peer storage.");
  return new DatabaseSync(path);
}

// Probes and registrations run under the same mail.db writer lock so two
// probes cannot mistake each other for a live session. A crash releases
// the owner's SQLite lock without relying on PIDs, clocks or a daemon.
function acquire(dir: string, owner: string, exclusive = false) {
  const lock = open(dir, digest(owner) + ".lock");
  try {
    lock.exec(exclusive ? "BEGIN EXCLUSIVE" : "BEGIN IMMEDIATE");
    return lock;
  } catch (error) {
    lock.close();
    if (!databaseBusy(error)) throw error;
  }
}

// Only the same live Pi session can consume a reload handoff. Module state
// alone does not survive /reload, and a saved session ID is not proof of life.
const marker = Symbol.for("pi-peer.reload");
type Bridge = { dir: string; owner: string; release(): void };
const reloads = (process as NodeJS.Process & { [marker]?: WeakMap<object, Bridge> })[marker] ??= new WeakMap<object, Bridge>();

export class Mailbox {
  readonly owner: string;
  readonly notice?: string;
  private dir: string;
  private db: DatabaseSync;
  private lock?: DatabaseSync;

  // Omitted restores the preference. Explicit null forgets it without publishing first.
  constructor(dir: string, owner: string, launchName?: string | null, manager?: object) {
    this.owner = owner;
    this.dir = dir;
    mkdirSync(dir, { mode: 0o700, recursive: true });
    this.db = open(dir, "mail.db");
    try {
      this.db.exec("PRAGMA busy_timeout = 50");
      const bridge = manager && reloads.get(manager);
      const continuing = bridge?.dir === dir && bridge.owner === owner;
      if (bridge && !continuing) bridge.release();
      this.notice = this.write(() => {
        if (continuing || !this.held(owner, true)) this.lock = acquire(dir, owner);
        if (!this.lock) throw Error("This peer session is already open.");
        this.init();
        this.interrupt();
        if (launchName === null) {
          this.forget();
          return;
        }
        // A live reload keeps even an anonymous session anonymous. Only a
        // fresh open retries the saved name, under the normal claim lock.
        if (continuing) {
          this.db.prepare("UPDATE contacts SET revision=? WHERE owner=?").run(randomUUID(), owner);
          return;
        }
        this.unpublish(); // Discard stale registrations after a crash.
        const preferred = launchName ?? this.db.prepare("SELECT name FROM preferences WHERE owner=?").get(owner)?.name;
        if (preferred === undefined) return;
        let name: string;
        try { name = alias(String(preferred)); } catch (error) { return String(error); }
        if (!this.claim(name)) return `“${name}” is already taken; continuing unnamed.`;
      });
      if (continuing) bridge.release();
    } catch (error) {
      this.db.close();
      this.lock?.close();
      throw error;
    }
  }

  private init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS preferences(owner TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS contacts(owner TEXT PRIMARY KEY, name TEXT NOT NULL, key TEXT NOT NULL UNIQUE, revision TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mail(
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, nonce TEXT NOT NULL,
        sender TEXT NOT NULL, recipient TEXT NOT NULL, fromName TEXT NOT NULL, toName TEXT NOT NULL,
        kind TEXT NOT NULL, body TEXT NOT NULL, sent INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'delivered',
        answer TEXT, thread TEXT, parent TEXT, UNIQUE(sender, nonce)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS clarification ON mail(parent) WHERE parent IS NOT NULL;
      CREATE INDEX IF NOT EXISTS inbox ON mail(recipient, seq);
      CREATE TABLE IF NOT EXISTS chat_events(
        seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, id TEXT NOT NULL, event TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS pending_chat ON chat_events(owner,seq);
      CREATE TRIGGER IF NOT EXISTS chat_message AFTER INSERT ON mail BEGIN
        INSERT INTO chat_events(owner,id,event) VALUES(NEW.recipient,NEW.id,'message');
      END;
      CREATE TRIGGER IF NOT EXISTS chat_result AFTER UPDATE OF state ON mail
      WHEN NEW.state IN ('answered','interrupted') AND NEW.state<>OLD.state BEGIN
        INSERT INTO chat_events(owner,id,event) VALUES(NEW.sender,NEW.id,NEW.state);
      END;
    `);
  }

  // Claim one FIFO batch before handing anything to Pi. A crash after
  // this transaction leaves an interrupted request, not a second run.
  take(): Delivery[] {
    if (!this.db.prepare("SELECT 1 FROM chat_events WHERE owner=? LIMIT 1").get(this.owner)) return [];
    return this.write(() => {
      const pending = this.db.prepare("SELECT seq,id,event FROM chat_events WHERE owner=? ORDER BY seq")
        .iterate(this.owner);
      const batch: Delivery[] = [];
      let incoming: boolean | undefined;
      let lastSeq: number | undefined;
      for (const row of pending) {
        const { seq, id, event } = row as ChatEvent;
        const mail = this.get(id);
        const progress = event === "message" && mail.thread && mail.kind === "tell";
        // A public reply must never include a private result. Progress has no reply route.
        if (!progress) {
          const reply = event === "message" || (event === "answered" && !!mail.parent);
          incoming ??= reply;
          if (incoming !== reply) break;
        }
        // A stale interruption still advances the prefix, even if it yields no delivery.
        lastSeq = seq;
        if (event === "message") {
          if (mail.recipient !== this.owner || mail.state !== "delivered") continue;
          this.db.prepare("UPDATE mail SET state=? WHERE id=?").run(progress ? "seen" : "started", id);
          batch.push({ mail, event, target: progress ? undefined : mail, clarification: !!mail.parent });
        } else if (mail.sender === this.owner && event === mail.state) {
          if (event === "answered" && mail.parent) {
            // Only the matching clarification can reopen a waiting request.
            const target = this.db.prepare(`UPDATE mail SET state='started' WHERE id=? AND recipient=?
              AND state='waiting' RETURNING *`).get(mail.parent, this.owner) as Mail | undefined;
            if (target) batch.push({ mail, event, target });
          } else if (event === "answered" || event === "interrupted") {
            batch.push({ mail, event });
          }
        }
      }
      if (lastSeq !== undefined) {
        this.db.prepare("DELETE FROM chat_events WHERE owner=? AND seq<=?").run(this.owner, lastSeq);
      }
      return batch;
    });
  }

  static cancelReload(manager: object) {
    reloads.get(manager)?.release();
  }

  close(reload?: object) {
    if (!this.db.isOpen) return;
    try {
      if (reload) {
        // Bridge the reload with a shared read lock. It blocks a rival's
        // EXCLUSIVE claim, not the owner's IMMEDIATE reopen or online probes.
        // Independent of mail.db contention; a crash drops it immediately.
        const bridge = open(this.dir, digest(this.owner) + ".lock");
        bridge.exec("BEGIN; SELECT 1 FROM sqlite_schema");
        // Bound the handoff if the extension was removed instead of reloaded.
        const release = () => {
          clearTimeout(timer);
          reloads.delete(reload);
          bridge.close();
        };
        const timer = setTimeout(release, 30_000).unref();
        reloads.set(reload, { dir: this.dir, owner: this.owner, release });
      } else this.write(() => {
        this.interrupt();
        this.unpublish();
      });
    } catch (error) {
      // A busy close is equivalent to a crash. The owner lock still drops.
      if (!databaseBusy(error)) throw error;
    } finally {
      this.lock?.close();
      this.db.close();
    }
  }

  private write<T>(action: () => T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private held(owner: string, includeReload = false) {
    if (this.lock && owner === this.owner) return true;
    const probe = acquire(this.dir, owner, includeReload);
    if (!probe) return true;
    probe.close();
    return false;
  }

  self() {
    return this.db.prepare("SELECT * FROM contacts WHERE owner=?").get(this.owner) as Contact | undefined;
  }

  contacts() {
    return this.write(() => (this.db.prepare("SELECT * FROM contacts ORDER BY key")
      .all() as Contact[]).filter(c => this.held(c.owner)));
  }

  lookup(name: string) {
    return this.write(() => {
      const row = this.db.prepare("SELECT * FROM contacts WHERE key=?").get(alias(name).toLowerCase()) as Contact | undefined;
      if (!row || !this.held(row.owner)) throw Error("Unknown or offline peer.");
      if (row.owner === this.owner) throw Error("Choose another peer.");
      return row;
    });
  }

  private claim(name: string) {
    const key = name.toLowerCase();
    const taken = this.db.prepare("SELECT owner FROM contacts WHERE key=? AND owner<>?").get(key, this.owner);
    if (taken && this.held(String(taken.owner), true)) return false;
    this.db.prepare("INSERT OR REPLACE INTO contacts(owner,name,key,revision) VALUES(?,?,?,?)")
      .run(this.owner, name, key, randomUUID());
    this.db.prepare("INSERT OR REPLACE INTO preferences(owner,name) VALUES(?,?)").run(this.owner, name);
    return true;
  }

  name(input: string) {
    const name = alias(input);
    if (!this.write(() => this.claim(name))) throw Error(nameTaken(name));
  }

  private unpublish() {
    this.db.prepare("DELETE FROM contacts WHERE owner=?").run(this.owner);
  }

  private forget() {
    this.unpublish();
    this.db.prepare("DELETE FROM preferences WHERE owner=?").run(this.owner);
  }

  leave() {
    this.write(() => this.forget());
  }

  // A thread routes to the original participant, never to the current holder of an alias.
  thread(id: string): Thread {
    const root = this.get(id);
    if (root.thread) throw Error("Expected the original thread ID.");
    return root.sender === this.owner
      ? { thread: id, owner: root.recipient, name: root.toName }
      : { thread: id, owner: root.sender, name: root.fromName };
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
        if (!this.held(to.owner)) throw Error("Original session offline. Nothing sent.");
        const root = this.get(to.thread);
        fromName = root.sender === this.owner ? root.fromName : root.toName;
      } else {
        if (to.owner === this.owner || !this.db.prepare("SELECT 1 FROM contacts WHERE owner=? AND revision=?")
          .get(to.owner, to.revision) || !this.held(to.owner)) throw Error("Contact changed; check /peer.");
        fromName = this.self()?.name ?? unnamed;
      }
      if (clarify) {
        const parent = this.get(clarify);
        if (kind !== "ask" || parent.recipient !== this.owner || parent.sender !== to.owner ||
          (parent.thread ?? parent.id) !== thread || parent.state !== "started" || parent.parent ||
          this.db.prepare("SELECT 1 FROM mail WHERE parent=?").get(clarify)) {
          throw Error("Can only clarify an active request once.");
        }
        this.db.prepare("UPDATE mail SET state='waiting' WHERE id=?").run(clarify);
      }
      const id = randomBytes(8).toString("hex");
      this.db.prepare(`INSERT INTO mail(id,nonce,sender,recipient,fromName,toName,kind,body,sent,thread,parent)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id, nonce, this.owner, to.owner, fromName, to.name, kind, body, Date.now(), thread, clarify ?? null);
      return { id, created: true };
    });
  }

  get(id: string) {
    const mail = this.db.prepare("SELECT * FROM mail WHERE id=? AND (recipient=? OR sender=?)")
      .get(id, this.owner, this.owner) as Mail | undefined;
    if (!mail) throw Error("Unknown peer message.");
    return mail;
  }

  // An answer belongs to an accepted request, even if the sender has since
  // disconnected. Never resolve the original alias again.
  respond(id: string, answer: string) {
    const result = this.db.prepare(`UPDATE mail SET state='answered',answer=?
      WHERE recipient=? AND id=? AND state IN ('started','interrupted')`)
      .run(plain(answer, 64_000), this.owner, id);
    if (!result.changes) throw Error("Not an open request.");
  }

  interrupt() {
    if (!this.db.isOpen) return;
    return this.db.prepare(`UPDATE mail SET state='interrupted'
      WHERE recipient=? AND state='started'`).run(this.owner).changes;
  }
}
