import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Parentheses are outside the alias alphabet, so a contact cannot impersonate this marker.
export const unnamed = "(unnamed)";
const MAX_FRAME_BYTES = 32 * 1024;
type Contact = { owner: string; name: string };
export type Mail = { sender: string; fromName: string; toName: string; body: string };

export const databaseBusy = (error: unknown) =>
  error instanceof Error && "errcode" in error && (error.errcode === 5 || error.errcode === 6);

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export const identity = (id: string, birth: string) => digest(JSON.stringify([id, birth]));
const nameTaken = (name: string) => `“${name}” is already taken. Choose another name.`;

export function alias(name: string) {
  const value = name.trim().normalize("NFKC");
  if (!/^[\p{L}\p{N}_-]{1,32}$/u.test(value)) throw Error("Use 1–32 letters, digits, _ or -.");
  return value;
}

// Preserve line breaks but never allow peer text to drive a terminal or reorder a prompt.
function plain(text: string) {
  const limit = 4000;
  if (text.length > limit) throw Error(`Text exceeds ${limit} UTF-16 code units, including whitespace.`);
  if (text.includes("\r")) throw Error("Carriage returns (CR, including CRLF) are not allowed. Use LF.");
  if (/\p{Bidi_Control}/u.test(text)) throw Error("Bidirectional controls are not allowed.");
  if (/\p{Cs}/u.test(text)) throw Error("Unpaired Unicode surrogates are not allowed.");
  if (/(?![\t\n])\p{Cc}/u.test(text)) throw Error("Only tab and LF are allowed as control characters.");
  if (!text.trim()) throw Error("Text cannot be empty or whitespace only.");
  return text;
}

// The directory is the privacy boundary, including SQLite's journal files.
function open(dir: string, file: string, readOnly = false) {
  const root = lstatSync(dir);
  if (!root.isDirectory() || (process.getuid && (root.uid !== process.getuid() || root.mode & 0o077))) {
    throw Error("Expected a private pi-peer directory (0700).");
  }
  const path = join(dir, file);
  const previous = lstatSync(path, { throwIfNoEntry: false });
  if (previous && !previous.isFile()) throw Error("Invalid peer storage.");
  return new DatabaseSync(path, { readOnly });
}

export function hasPreference(dir: string, owner: string) {
  const db = open(dir, "mail.db", true);
  try {
    db.exec("PRAGMA busy_timeout = 50");
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='preferences'").get();
    return Boolean(has && db.prepare("SELECT 1 FROM preferences WHERE owner=?").get(owner));
  } finally { db.close(); }
}

// Probes and registrations run under the same mail.db writer lock so two
// probes cannot mistake each other for a live session. A crash releases
// the owner's SQLite lock without relying on PIDs, clocks or a daemon.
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

// Keep socket paths well under POSIX sun_path limits while staying collision-free locally.
const socketPath = (dir: string, owner: string) => join(dir, digest(owner).slice(0, 24) + ".sock");
const unlink = (path?: string) => { if (path) try { unlinkSync(path); } catch { /* Missing or already removed. */ } };

function listen(dir: string, owner: string, onMessage: (mail: Mail) => void) {
  const path = socketPath(dir, owner);
  unlink(path);
  const server = createServer(socket => {
    let size = 0;
    const chunks: Buffer[] = [];
    socket.setTimeout(2000, () => socket.destroy());
    socket.on("error", () => {});
    socket.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_FRAME_BYTES) return socket.destroy();
      chunks.push(chunk);
    });
    socket.on("end", () => {
      try {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        if (typeof msg.sender !== "string" || typeof msg.fromName !== "string" ||
            typeof msg.toName !== "string" || typeof msg.body !== "string")
          return socket.destroy();
        const fromName = msg.fromName === unnamed ? unnamed : alias(msg.fromName);
        onMessage({ sender: msg.sender, fromName, toName: alias(msg.toName), body: plain(msg.body) });
        socket.end("ok");
      } catch {
        socket.destroy();
      }
    });
  });
  server.on("error", () => {});
  server.listen(path);
  try { chmodSync(path, 0o600); } catch { /* Directory is already 0700. */ }
  server.unref();
  return () => { server.close(); unlink(path); };
}

function deliver(path: string, mail: Mail) {
  return new Promise<void>((resolve, reject) => {
    const socket = createConnection(path);
    let settled = false;
    let reply = "";
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(error);
    };
    socket.setTimeout(2000, () => fail(Error("Peer did not accept the message in time.")));
    socket.on("error", () => fail(Error("Unknown or offline peer.")));
    socket.on("connect", () => socket.end(JSON.stringify(mail)));
    socket.on("data", chunk => {
      reply += chunk.toString("utf8");
      if (reply.length > 64) fail(Error("Invalid peer response."));
    });
    socket.on("end", () => {
      if (settled) return;
      if (reply !== "ok") return fail(Error("Peer rejected the message."));
      settled = true;
      resolve();
    });
    socket.on("close", () => { if (!settled) fail(Error("Unknown or offline peer.")); });
  });
}

export class Mailbox {
  readonly owner: string;
  readonly notice?: string;
  private dir: string;
  private db: DatabaseSync;
  private lock?: DatabaseSync;
  private onMessage?: (mail: Mail) => void;
  private unlisten?: () => void;

  // Omitted restores the preference. Explicit null forgets it without publishing first.
  constructor(dir: string, owner: string, launchName?: string | null, onMessage?: (mail: Mail) => void) {
    this.owner = owner;
    this.dir = dir;
    this.onMessage = onMessage;
    mkdirSync(dir, { mode: 0o700, recursive: true });
    this.db = open(dir, "mail.db");
    try {
      this.db.exec("PRAGMA busy_timeout = 50");
      this.notice = this.write(() => {
        this.lock = acquire(dir, owner);
        if (!this.lock) throw Error("This peer session is already open.");
        this.init();
        if (launchName === null) {
          this.forget();
          return;
        }
        this.unpublish(); // Discard stale registrations after a crash.
        const preferred = launchName ?? this.db.prepare("SELECT name FROM preferences WHERE owner=?").get(owner)?.name;
        if (preferred === undefined) return;
        let name: string;
        try { name = alias(String(preferred)); } catch (error) { return String(error); }
        if (!this.claim(name)) return `“${name}” is already taken; continuing unnamed.`;
      });
      if (this.self() && this.onMessage) this.unlisten = listen(this.dir, this.owner, this.onMessage);
    } catch (error) {
      this.stopListening();
      this.db.close();
      this.lock?.close();
      throw error;
    }
  }

  private stopListening() {
    this.unlisten?.();
    this.unlisten = undefined;
  }

  private init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS preferences(owner TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS contacts(owner TEXT PRIMARY KEY, name TEXT NOT NULL, key TEXT NOT NULL UNIQUE);
    `);
    if (this.db.prepare("PRAGMA table_info(contacts)").all().some(c => c.name === "revision"))
      this.db.exec("ALTER TABLE contacts DROP COLUMN revision");
  }

  close() {
    if (!this.db.isOpen) return;
    try {
      this.write(() => this.unpublish());
    } catch (error) {
      // A busy close is equivalent to a crash. The owner lock still drops.
      if (!databaseBusy(error)) throw error;
    } finally {
      this.stopListening();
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

  private held(owner: string) {
    if (this.lock && owner === this.owner) return true;
    const probe = acquire(this.dir, owner);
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
    if (taken && this.held(String(taken.owner))) return false;
    this.db.prepare("INSERT OR REPLACE INTO contacts(owner,name,key) VALUES(?,?,?)")
      .run(this.owner, name, key);
    this.db.prepare("INSERT OR REPLACE INTO preferences(owner,name) VALUES(?,?)").run(this.owner, name);
    return true;
  }

  name(input: string) {
    const name = alias(input);
    if (!this.write(() => this.claim(name))) throw Error(nameTaken(name));
    if (this.onMessage && !this.unlisten) this.unlisten = listen(this.dir, this.owner, this.onMessage);
    return name;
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
    this.stopListening();
  }

  async send(name: string, text: string) {
    const key = alias(name).toLowerCase();
    const body = plain(text);
    const to = this.db.prepare("SELECT * FROM contacts WHERE key=?").get(key) as Contact | undefined;
    if (!to) throw Error("Unknown or offline peer.");
    if (to.owner === this.owner) throw Error("Choose another peer.");
    // Freeze both display names at lookup. Only the resolved owner routes the message.
    const mail = { sender: this.owner, fromName: this.self()?.name ?? unnamed, toName: to.name, body };
    await deliver(socketPath(this.dir, to.owner), mail);
    return mail;
  }
}
