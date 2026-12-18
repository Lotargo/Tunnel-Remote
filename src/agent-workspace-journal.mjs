import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export class WorkspaceJournal {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, workspace TEXT NOT NULL,
        provider TEXT NOT NULL, model TEXT NOT NULL, effort TEXT, title TEXT NOT NULL,
        native_id TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, chat TEXT NOT NULL REFERENCES chats(id),
        role TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chats_owner ON chats(owner, workspace, updated);
      CREATE INDEX IF NOT EXISTS messages_chat ON messages(chat, seq);
      CREATE TABLE IF NOT EXISTS turns (
        chat TEXT NOT NULL REFERENCES chats(id), request TEXT NOT NULL,
        status TEXT NOT NULL, created INTEGER NOT NULL,
        PRIMARY KEY(chat, request)
      );
    `);
    if (!this.db.prepare("PRAGMA table_info(chats)").all().some(column => column.name === "effort"))
      this.db.exec("ALTER TABLE chats ADD COLUMN effort TEXT");
  }

  list(owner, workspace) {
    return this.db.prepare(`SELECT id, provider, model, effort, title, created, updated FROM chats
      WHERE owner=? AND workspace=? ORDER BY updated DESC LIMIT 100`).all(owner, workspace);
  }

  get(owner, workspace, id) {
    const row = this.db.prepare("SELECT * FROM chats WHERE owner=? AND workspace=? AND id=?")
      .get(owner, workspace, id);
    if (!row) throw new Error("CHAT_UNAVAILABLE");
    return row;
  }

  create(owner, workspace, provider, model, effort = null) {
    const id = randomUUID(), now = Date.now();
    this.db.prepare(`INSERT INTO chats(id,owner,workspace,provider,model,effort,title,created,updated)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(id, owner, workspace, provider, model, effort, "Новый чат", now, now);
    return this.db.prepare("SELECT id, provider, model, effort, title, created, updated FROM chats WHERE id=?").get(id);
  }

  setNative(owner, workspace, id, nativeId) {
    this.get(owner, workspace, id);
    this.db.prepare("UPDATE chats SET native_id=? WHERE id=?").run(nativeId, id);
  }

  history(owner, workspace, id, before = Number.MAX_SAFE_INTEGER) {
    this.get(owner, workspace, id);
    return this.db.prepare(`SELECT seq, role, body, created FROM messages
      WHERE chat=? AND seq<? ORDER BY seq DESC LIMIT 6`).all(id, before).reverse();
  }

  append(owner, workspace, id, role, body) {
    const chat = this.get(owner, workspace, id);
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const { lastInsertRowid } = this.db.prepare("INSERT INTO messages(chat,role,body,created) VALUES(?,?,?,?)")
        .run(id, role, body, now);
      const title = role === "user" && chat.title === "Новый чат"
        ? body.replace(/\s+/g, " ").trim().slice(0, 76) || chat.title : chat.title;
      this.db.prepare("UPDATE chats SET updated=?,title=? WHERE id=?").run(now, title, id);
      this.db.exec("COMMIT");
      return { seq: Number(lastInsertRowid), role, body, created: now };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  claim(owner, workspace, id, request) {
    this.get(owner, workspace, id);
    this.db.prepare("INSERT OR IGNORE INTO turns(chat,request,status,created) VALUES(?,?,?,?)")
      .run(id, request, "running", Date.now());
    const changed = this.db.prepare("SELECT changes() AS number").get().number;
    return changed ? null : this.db.prepare("SELECT status FROM turns WHERE chat=? AND request=?").get(id, request).status;
  }

  finish(owner, workspace, id, request, status) {
    this.get(owner, workspace, id);
    this.db.prepare("UPDATE turns SET status=? WHERE chat=? AND request=?").run(status, id, request);
  }

  close() { this.db.close(); }
}
