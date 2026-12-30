import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Parentheses are outside the alias alphabet, so a contact cannot impersonate this marker.
export const unnamed = "(unnamed)";
type Contact = { owner: string; name: string; revision: string };
type ChatEvent = { seq: number; id: string; event: "message" | "answered" | "interrupted" };
export type Mail = {
  thread: string | null;
  id: string; sender: string; recipient: string; fromName: string; toName: string;
  kind: "tell" | "ask"; body: string; sent: number;
  state: "delivered" | "started" | "held" | "waiting" | "seen" | "interrupted" | "answered";
  answer: string | null; parent: string | null;
};

export const databaseBusy = (error: unknown) =>
  error instanceof Error && "errcode" in error && (error.errcode === 5 || error.errcode === 6);

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export const identity = (id: string, birth: string) => digest(JSON.stringify([id, birth]));
export type Delivery = {
  mail: Mail; event: ChatEvent["event"]; target?: Mail; clarification?: boolean; channel?: "open" | "close";
};

const nameTaken = (name: string) => `“${name}” is already taken. Choose another name.`;

export function alias(name: string) {
  const value = name.trim().normalize("NFKC");
  if (!/^[\p{L}\p{N}_-]{1,32}$/u.test(value)) throw Error("Use 1–32 letters, digits, _ or -.");
  return value;
}

// Preserve line breaks but never allow peer text to drive a terminal or reorder a prompt.
export function plain(text: string, limit = 4000) {
  if (text.length > limit) throw Error(`Text exceeds ${limit} UTF-16 code units, including whitespace.`);
  if (text.includes("\r")) throw Error("Carriage returns (CR, including CRLF) are not allowed. Use LF.");
  if (/\p{Bidi_Control}/u.test(text)) throw Error("Bidirectional controls are not allowed.");
  if (/\p{Cs}/u.test(text)) throw Error("Unpaired Unicode surrogates are not allowed.");
  if (/(?![\t\n])\p{Cc}/u.test(text)) throw Error("Only tab and LF are allowed as control characters.");
  if (!text.trim()) throw Error("Text cannot be empty or whitespace only.");
  return text;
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
        if (continuing) return;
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
      -- Replace the old one-question-per-request constraint without losing pending rounds.
      DROP INDEX IF EXISTS clarification;
      CREATE INDEX IF NOT EXISTS clarification_rounds ON mail(parent, seq DESC) WHERE parent IS NOT NULL;
      CREATE INDEX IF NOT EXISTS inbox ON mail(recipient, seq);
      CREATE TABLE IF NOT EXISTS managed_returns(id TEXT PRIMARY KEY, status TEXT NOT NULL);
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
  take(isolate?: (id: string) => boolean, tasks?: ReadonlyMap<string, object | string>, messagesOnly = false): Delivery[] {
    // Steering must not claim a reply (or reopen its parent) in an unrelated turn.
    const filter = messagesOnly ? "owner=? AND event='message'" : "owner=?";
    if (!this.db.prepare(`SELECT 1 FROM chat_events WHERE ${filter} LIMIT 1`).get(this.owner)) return [];
    return this.write(() => {
      const pending = this.db.prepare(`SELECT seq,id,event FROM chat_events WHERE ${filter} ORDER BY seq`)
        .iterate(this.owner);
      const batch: Delivery[] = [];
      let incoming: boolean | undefined;
      let scope: object | string | undefined;
      let outstanding: number | undefined;
      let lastSeq: number | undefined;
      let opening: string | undefined;
      for (const row of pending) {
        const { seq, id, event: kind } = row as Omit<ChatEvent, "event"> & { event: ChatEvent["event"] | "open" | "close" };
        // Leave the marker queued if the answer cannot join this batch.
        if (kind === "open") { opening = id; continue; }
        if (kind === "close") {
          if (batch.length) break;
          lastSeq = seq;
          batch.push({ mail: this.get(id), event: "answered", channel: kind });
          break;
        }
        const event = kind;
        // A synthesized answer has a single private destination.
        const separate = event !== "message" && isolate?.(id);
        if (separate && batch.length) break;
        const mail = this.get(id);
        // Results for the same live return address can share one input.
        const task = event !== "message" ? tasks?.get(id) : undefined;
        if (batch.length && task !== scope) break;
        scope = task;
        const progress = event === "message" && mail.thread && mail.kind === "tell";
        // An independent report is private data, not steering for the next task.
        const report = progress && !!mail.parent;
        if (report && (messagesOnly || batch.length)) break;
        // A public reply must never include a private result. Progress has no reply route.
        if (!progress) {
          const reply = event === "message" || typeof task === "string" || (event === "answered" && !!mail.parent);
          incoming ??= reply;
          if (incoming !== reply) break;
        }
        // A stale interruption still advances the prefix, even if it yields no delivery.
        lastSeq = seq;
        if (event === "message") {
          if (mail.recipient !== this.owner || mail.state !== "delivered") continue;
          this.db.prepare("UPDATE mail SET state=? WHERE id=?").run(progress ? "seen" : "started", id);
          batch.push({ mail, event, target: progress ? undefined : mail, clarification: !progress && !!mail.parent });
          if (report) break;
        } else if (mail.sender === this.owner && event === mail.state) {
          // Either an onward result or a clarification can arrive first.
          // Keep automatic replies on hold until the last one is consumed.
          if (typeof task === "string" && tasks) {
            outstanding ??= [...tasks.values()].filter(parent => parent === task).length;
            if (event === "answered") outstanding--;
          }
          const next = outstanding ? "held" : "started";
          if (event === "interrupted" && typeof task === "string") {
            // An interrupted child may still answer. Offer the held return
            // explicitly without auto-closing it or retrying the child.
            const parent = this.get(task);
            batch.push({ mail, event, target: parent.state === "held" ? parent : undefined });
          } else if (event === "answered" && mail.parent) {
            // A delayed result from an earlier round must not reopen the current wait.
            const target = this.db.prepare(`UPDATE mail SET state=? WHERE id=? AND recipient=?
              AND state='waiting' AND ?=(SELECT id FROM mail WHERE parent=? ORDER BY seq DESC LIMIT 1)
              RETURNING *`).get(next, mail.parent, this.owner, id, mail.parent) as Mail | undefined;
            if (target) batch.push({ mail, event, target });
          } else if (typeof task === "string") {
            // Only a held request can be resumed. A late result is still
            // available as data after an explicit answer closed that request.
            const target = this.db.prepare(`UPDATE mail SET state=? WHERE id=? AND recipient=? AND state='held'
              RETURNING *`).get(next, task, this.owner) as Mail | undefined;
            batch.push({ mail, event, target });
          } else if (event === "answered" || event === "interrupted") {
            batch.push({ mail, event, channel: opening === id ? "open" : undefined });
            if (separate) break;
          }
        }
      }
      if (lastSeq !== undefined) {
        this.db.prepare(`DELETE FROM chat_events WHERE ${filter} AND seq<=?`).run(this.owner, lastSeq);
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

  // A report references the precise request, not just a conversation
  // (several chat senders can use the same thread). Never reopen its answer.
  report(parent: Mail, text: string, nonce: string) {
    return this.send({ thread: parent.thread ?? parent.id }, "tell", text, nonce, parent.id);
  }

  // Resolve a name at delivery, not when the model last listed contacts.
  // A thread instead addresses the participants of its original message.
  send(to: { name: string } | { thread: string }, kind: Mail["kind"], text: string, nonce: string, parentId?: string, managed = false, hold?: string) {
    const body = plain(text);
    const thread = "thread" in to ? to.thread : null;
    const key = "name" in to ? alias(to.name).toLowerCase() : null;
    return this.write(() => {
      const existing = this.db.prepare("SELECT * FROM mail WHERE sender=? AND nonce=?").get(this.owner, nonce) as Mail | undefined;
      if (existing) {
        if (existing.body !== body || existing.kind !== kind || existing.thread !== thread ||
            existing.parent !== (parentId ?? null) ||
            (key !== null && existing.toName.toLowerCase() !== key)) throw Error("Conflicting peer request ID.");
        return { id: existing.id, created: false };
      }
      let recipient: string, fromName: string, toName: string;
      if (thread !== null) {
        const root = this.get(thread);
        if (root.thread) throw Error("Expected the original thread ID.");
        const outgoing = root.sender === this.owner;
        recipient = outgoing ? root.recipient : root.sender;
        fromName = outgoing ? root.fromName : root.toName;
        toName = outgoing ? root.toName : root.fromName;
        if (!this.held(recipient)) throw Error("Original session offline. Nothing sent.");
      } else {
        const contact = this.db.prepare("SELECT * FROM contacts WHERE key=?").get(key) as Contact | undefined;
        if (!contact || !this.held(contact.owner)) throw Error("Unknown or offline peer.");
        if (contact.owner === this.owner) throw Error("Choose another peer.");
        recipient = contact.owner;
        toName = contact.name;
        fromName = this.self()?.name ?? unnamed;
      }
      if (hold !== undefined) this.hold(hold);
      if (parentId !== undefined) {
        const parent = this.get(parentId);
        const related = parent.recipient === this.owner && parent.sender === recipient &&
          (parent.thread ?? parent.id) === thread && !parent.parent;
        if (kind === "tell") {
          if (!related || parent.state !== "answered") throw Error("Not an answered incoming request.");
          managed = !!this.returnStatus(parentId);
        } else {
          // Commit the transition to waiting and the new question together.
          if (!related || !["started", "held"].includes(parent.state))
            throw Error("Only clarify an active request, one question at a time. Do not nest clarifications.");
          this.db.prepare("UPDATE mail SET state='waiting' WHERE id=?").run(parentId);
        }
      }
      const id = randomBytes(8).toString("hex");
      this.db.prepare(`INSERT INTO mail(id,nonce,sender,recipient,fromName,toName,kind,body,sent,thread,parent)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id, nonce, this.owner, recipient, fromName, toName, kind, body, Date.now(), thread, parentId ?? null);
      // The external send and SQLite cannot commit atomically. Until an
      // acknowledgement is recorded, even an answered request is unconfirmed.
      if (managed) this.db.prepare("INSERT INTO managed_returns VALUES(?, 'unconfirmed')").run(id);
      return { id, created: true };
    });
  }

  returnStatus(id: string) {
    return this.db.prepare("SELECT status FROM managed_returns WHERE id=?").get(id)?.status as string | undefined;
  }

  returned(rows: Pick<Delivery, "mail">[], status: "confirmed" | "review delivered" | "interrupted" | "continued" | "cancelled" | "silent" | "not forwarded", next?: string) {
    // One acknowledgement applies to the whole synthesis, never a prefix.
    const update = this.db.prepare("UPDATE managed_returns SET status=? WHERE id=?");
    this.write(() => {
      for (const { mail } of rows) update.run(next ? status + " " + next : status, mail.id);
    });
  }

  result(id: string) {
    const mail = this.get(id);
    if (mail.sender !== this.owner) throw Error("Use an outgoing request ID from this session.");
    const reports = this.db.prepare(`SELECT m.id,m.body AS text,m.state,coalesce(r.status,'unknown') AS chatDelivery
      FROM mail m LEFT JOIN managed_returns r ON r.id=m.id
      WHERE m.parent=? AND m.kind='tell' AND m.recipient=? ORDER BY m.seq`).all(id, this.owner);
    return { id, thread: mail.thread ?? id, to: mail.toName, state: mail.state,
      chatDelivery: this.returnStatus(id) ?? "unknown", answer: mail.answer, ...reports.length && { reports } };
  }

  get(id: string) {
    const mail = this.db.prepare("SELECT * FROM mail WHERE id=? AND (recipient=? OR sender=?)")
      .get(id, this.owner, this.owner) as Mail | undefined;
    if (!mail) throw Error("Unknown peer message.");
    return mail;
  }

  // A deliberate hold is not an interruption. It survives settlement but
  // supplies no authority to an unrelated turn.
  hold(id: string) {
    const result = this.db.prepare(`UPDATE mail SET state='held'
      WHERE recipient=? AND id=? AND state IN ('started','held')`).run(this.owner, id);
    if (!result.changes) throw Error("Request is no longer active.");
  }

  // An answer belongs to an accepted request, even if the sender has since
  // disconnected. Never resolve the original alias again.
  respond(id: string, answer: string, open = false) {
    this.write(() => {
      // Optional channel metadata never changes the ordinary answer event.
      // The insert and answer trigger are adjacent or both rolled back.
      if (open) this.db.prepare(`INSERT INTO chat_events(owner,id,event)
        SELECT sender,id,'open' FROM mail WHERE id=? AND recipient=?`).run(id, this.owner);
      const result = this.db.prepare(`UPDATE mail SET state='answered',answer=?
        WHERE recipient=? AND id=? AND state IN ('started','held','interrupted')`)
        .run(plain(answer, 64_000), this.owner, id);
      if (!result.changes) throw Error("Not an open request.");
    });
  }

  endReports(id: string) {
    this.db.prepare(`INSERT INTO chat_events(owner,id,event)
      SELECT sender,id,'close' FROM mail WHERE id=? AND recipient=?`).run(id, this.owner);
  }

  interrupt(id?: string) {
    if (!this.db.isOpen) return;
    return this.db.prepare(`UPDATE mail SET state='interrupted'
      WHERE recipient=? AND state='started' AND (? IS NULL OR id=?)`).run(this.owner, id ?? null, id ?? null).changes;
  }
}
