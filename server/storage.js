// SPDX-License-Identifier: MPL-2.0
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { validateCondition } = require("./rules");
const {
  slugPattern, maxFilesPerRoom, maxRules, maxConditions, maxText, actions, bareSchemes, blockedSchemes,
} = require("./contract.json");

const VERSION = 1;
const APP_ID = 0x4b4f5a41; // KOZA
const SLUG = new RegExp(slugPattern);
const validCount = (n) => Number.isSafeInteger(n) && n >= 0;
const validDate = (n) => validCount(n) && Number.isFinite(new Date(n).getTime());
const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const validHash = (v) => v == null || (record(v) && v.kind === "scrypt" &&
  typeof v.salt === "string" && /^[a-f0-9]{16}$/i.test(v.salt) &&
  typeof v.hash === "string" && /^[a-f0-9]{32}$/i.test(v.hash));

class StorageError extends Error {
  constructor(cause) {
    super("storage unavailable", { cause });
  }
}

// Only ENOENT is a new installation. Invalid input must not even create a
// SQLite database that might be mistaken for a completed migration.
function fileInfo(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) throw new Error(`Not a regular file: ${path.basename(file)}`);
    return stat;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function validDestination(raw) {
  // Persisted URLs are absolute. Do not repair one by prepending a scheme or
  // impose the user-input limit again after Unicode percent encoding.
  if (typeof raw !== "string" || /[\s\p{Cc}]/u.test(raw)) return false;
  const url = URL.parse(raw);
  return !!url && !url.username && !url.password && !blockedSchemes.includes(url.protocol) &&
    (bareSchemes.includes(url.protocol.slice(0, -1)) || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw));
}

function validCondition(c) {
  // 2.3.1 rounded some valid fractional percentages to 0 or 100. Preserve
  // those saved decisions, but creation now permits only 1–99.
  if (c?.field === "random" && c.op === "lt" && (c.value === "0" || c.value === "100")) return true;
  try {
    // Earlier versions saved longer country codes. They must not block startup.
    const checked = validateCondition(c?.field === "country" ? { ...c, field: "language" } : c, "stored condition");
    return checked.value === c.value && checked.key === c.key;
  } catch {
    return false;
  }
}

function validRule(r) {
  if (!Array.isArray(r?.when) || r.when.length > maxConditions || !actions.includes(r.then?.action)) return false;
  if (r.then.action === "password" && (!r.then.password || !validHash(r.then.password))) return false;
  if (r.then.action === "redirect" && !validDestination(r.then.url)) return false;
  if (r.then.action === "notice" && !r.then.text) return false;
  if (r.then.text !== undefined && (typeof r.then.text !== "string" || r.then.text.length > maxText)) return false;
  return r.when.every(validCondition);
}

function validLink(slug, l) {
  return SLUG.test(slug) && l?.slug === slug && validDestination(l.url) &&
    validDate(l.createdAt) && validHash(l.password) && validCount(l.clicks) &&
    (l.rules === undefined || (Array.isArray(l.rules) && l.rules.length <= maxRules && l.rules.every(validRule)));
}

function validRoom(code, r) {
  return /^[A-Z0-9]{4,12}$/.test(code) && r?.code === code && validDate(r.createdAt) &&
    typeof r.senderToken === "string" && r.senderToken.length > 0 && validHash(r.password) &&
    (r.transport === undefined || r.transport === "auto" || r.transport === "direct-only") &&
    Array.isArray(r.files) && r.files.length <= maxFilesPerRoom &&
    r.files.every((f) => typeof f?.name === "string" && validCount(f.size));
}

function readLegacy(file) {
  if (!fileInfo(file)) return { links: {}, rooms: {}, meta: {} };
  const raw = fs.readFileSync(file);
  const old = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  if (!record(old) || (old.version !== undefined && old.version !== 1) ||
      !record(old.links) || !record(old.rooms) || (old.meta !== undefined && !record(old.meta))) {
    throw new Error("Unrecognized koza.json format");
  }
  for (const [slug, link] of Object.entries(old.links)) {
    if (!validLink(slug, link)) throw new Error("Invalid link in koza.json");
  }
  for (const [code, room] of Object.entries(old.rooms)) {
    if (!validRoom(code, room)) throw new Error("Invalid room in koza.json");
  }
  for (const key of ["totalRoomsCreated", "totalBytesRelayed", "totalFramesRelayed"]) {
    if (old.meta?.[key] !== undefined && !validCount(old.meta[key])) {
      throw new Error("Invalid counter in koza.json");
    }
  }
  return { ...old, meta: old.meta || {} };
}

const SCHEMA = `
  PRAGMA application_id = ${APP_ID};
  PRAGMA user_version = ${VERSION};
  CREATE TABLE totals (
    id INTEGER PRIMARY KEY CHECK(id=1),
    links INTEGER NOT NULL, clicks INTEGER NOT NULL, visits INTEGER NOT NULL,
    rooms_created INTEGER NOT NULL, bytes_relayed INTEGER NOT NULL, frames_relayed INTEGER NOT NULL
  ) STRICT;
  INSERT INTO totals VALUES (1,0,0,0,0,0,0);
  CREATE TABLE links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL,
    document TEXT NOT NULL CHECK(json_valid(document)),
    clicks INTEGER NOT NULL CHECK(clicks>=0),
    visits INTEGER NOT NULL CHECK(visits>=0),
    notices INTEGER NOT NULL DEFAULT 0,
    request_key TEXT UNIQUE,
    request_hash TEXT
  ) STRICT;
  CREATE INDEX links_by_date ON links(created_at DESC, slug ASC);
  CREATE TABLE rooms (
    code TEXT PRIMARY KEY, document TEXT NOT NULL CHECK(json_valid(document))
  ) STRICT;
  CREATE TRIGGER link_added AFTER INSERT ON links BEGIN
    UPDATE totals SET links=links+1, clicks=clicks+NEW.clicks, visits=visits+NEW.visits;
  END;
  CREATE TRIGGER link_removed AFTER DELETE ON links BEGIN
    UPDATE totals SET links=links-1, clicks=clicks-OLD.clicks, visits=visits-OLD.visits;
  END;
  CREATE TRIGGER link_counted AFTER UPDATE OF clicks,visits ON links BEGIN
    UPDATE totals SET clicks=clicks+NEW.clicks-OLD.clicks, visits=visits+NEW.visits-OLD.visits;
  END;
  CREATE TRIGGER room_opened AFTER INSERT ON rooms BEGIN
    UPDATE totals SET rooms_created=rooms_created+1;
  END;
`;
const COLUMNS = "id, slug, document, created_at, clicks, visits, notices";
const INSERT = `INSERT INTO links(slug, created_at, document, clicks, visits, request_key, request_hash)
  VALUES(?,?,?,?,?,?,?) ON CONFLICT(slug) DO NOTHING`;

function linkArgs({slug, createdAt, clicks, ...document}, request = {}) {
  // 2.3.1 has no exact visits metric. Its existing clicks are the only
  // conservative baseline available for legacy limit rules.
  return [slug, createdAt, JSON.stringify(document), clicks, clicks, request.key ?? null, request.hash ?? null];
}

function decode(row) {
  if (!row) return null;
  return {
    ...JSON.parse(row.document), id: row.id, slug: row.slug, createdAt: row.created_at,
    clicks: row.clicks, visits: row.visits, notices: row.notices,
  };
}

function initialize(db, legacy) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(SCHEMA);
    const insertLink = db.prepare(INSERT);
    const insertRoom = db.prepare("INSERT INTO rooms VALUES(?, ?)");
    for (const l of Object.values(legacy.links)) insertLink.run(...linkArgs(l));
    for (const r of Object.values(legacy.rooms)) insertRoom.run(r.code, JSON.stringify(r));
    const { totalRoomsCreated, totalBytesRelayed = 0, totalFramesRelayed = 0 } = legacy.meta;
    db.prepare("UPDATE totals SET rooms_created=?, bytes_relayed=?, frames_relayed=?")
      .run(totalRoomsCreated ?? Object.keys(legacy.rooms).length, totalBytesRelayed, totalFramesRelayed);
    // Compare every payload before committing, including destinations,
    // rule order, salts, hashes, room manifests and sender tokens.
    const readLink = db.prepare(`SELECT ${COLUMNS} FROM links WHERE slug=?`);
    const readRoom = db.prepare("SELECT document FROM rooms WHERE code=?");
    for (const l of Object.values(legacy.links)) {
      const row = readLink.get(l.slug);
      if (row.document !== linkArgs(l)[2] || row.clicks !== l.clicks ||
          row.visits !== l.clicks || row.created_at !== l.createdAt) {
        throw new Error("Imported link did not match koza.json");
      }
    }
    for (const r of Object.values(legacy.rooms)) {
      if (readRoom.get(r.code).document !== JSON.stringify(r)) throw new Error("Imported room did not match koza.json");
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function verify(db) {
  if (db.prepare("PRAGMA application_id").get().application_id !== APP_ID ||
      db.prepare("PRAGMA user_version").get().user_version !== VERSION ||
      db.prepare("PRAGMA quick_check(1)").get().quick_check !== "ok") {
    throw new Error("Unsupported or damaged koza.sqlite");
  }
  const totals = db.prepare("SELECT * FROM totals WHERE id=1").get();
  const actual = db.prepare("SELECT count(*) n, coalesce(sum(clicks),0) c, coalesce(sum(visits),0) v FROM links").get();
  if (!totals || !Object.values(totals).every(validCount) ||
      totals.links !== actual.n || totals.clicks !== actual.c || totals.visits !== actual.v) {
    throw new Error("Inconsistent storage totals");
  }
  const triggers = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger'").all().map((r) => r.name));
  for (const name of ["link_added", "link_removed", "link_counted", "room_opened"]) {
    if (!triggers.has(name)) throw new Error("Missing counter trigger in koza.sqlite");
  }
  for (const row of db.prepare(`SELECT ${COLUMNS} FROM links`).iterate()) {
    if (!validCount(row.visits) || row.visits > row.clicks || !validCount(row.notices) ||
        !validLink(row.slug, decode(row))) throw new Error("Invalid stored link");
  }
  // Validate all persisted rooms before issuing a write probe, too.
  const rooms = Object.create(null);
  for (const {code, document} of db.prepare("SELECT code, document FROM rooms").iterate()) {
    const room = JSON.parse(document);
    if (!validRoom(code, room)) throw new Error("Invalid stored room");
    rooms[code] = room;
  }
  return rooms;
}

/**
 * A process owns this directory for its entire lifetime, including room
 * sockets. SQLite's exclusive WAL lock is released by the OS on a crash.
 * All business writes are a single statement (including aggregate triggers).
 * No application-level "success" callback runs until SQLite has committed.
 */
function openStore(directory, Database = DatabaseSync) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, "koza.sqlite");
  const marker = path.join(directory, ".koza-initialized");
  const existing = fileInfo(file);
  const initialized = fileInfo(marker);
  let legacy;
  if (!existing) {
    if (initialized || fileInfo(file + "-wal") || fileInfo(file + "-shm")) {
      throw new Error("Missing koza.sqlite; restore the data directory");
    }
    legacy = readLegacy(path.join(directory, "koza.json"));
    fs.closeSync(fs.openSync(file, "wx", 0o600));
  } else if (!existing.size) {
    throw new Error("Empty koza.sqlite; restore the data directory");
  }

  const db = new Database(file);
  try {
    if (db.prepare("PRAGMA locking_mode=EXCLUSIVE").get().locking_mode !== "exclusive") {
      throw new Error("Cannot secure single-instance storage lock");
    }
    let rooms = existing ? verify(db) : null;
    if (db.prepare("PRAGMA journal_mode=WAL").get().journal_mode !== "wal") {
      throw new Error("SQLite WAL mode unavailable");
    }
    db.exec("PRAGMA synchronous=FULL");
    if (legacy) {
      initialize(db, legacy);
      rooms = verify(db);
    }

    // Exercise a real write before reporting ready, even on an existing DB.
    // The marker prevents a missing SQLite file from silently rolling back
    // to the old, intentionally frozen koza.json after a previous upgrade.
    db.exec("BEGIN IMMEDIATE; UPDATE totals SET links=links WHERE id=1; COMMIT");
    if (!initialized) fs.writeFileSync(marker, "koza.sqlite\n", { flag: "wx", mode: 0o600, flush: true });

    const sql = {
      insert: db.prepare(INSERT),
      link: db.prepare(`SELECT ${COLUMNS} FROM links WHERE slug=?`),
      request: db.prepare(`SELECT ${COLUMNS}, request_hash FROM links WHERE request_key=?`),
      remove: db.prepare("DELETE FROM links WHERE slug=?"),
      first: db.prepare(`SELECT ${COLUMNS} FROM links ORDER BY created_at DESC, slug ASC LIMIT ?`),
      sameDate: db.prepare(`SELECT ${COLUMNS} FROM links WHERE created_at = ? AND slug > ? ORDER BY slug ASC LIMIT ?`),
      older: db.prepare(`SELECT ${COLUMNS} FROM links WHERE created_at < ? ORDER BY created_at DESC, slug ASC LIMIT ?`),
      hit: db.prepare("UPDATE links SET clicks=clicks+1 WHERE id=? RETURNING clicks"),
      visitCount: db.prepare("SELECT visits FROM links WHERE id=?"),
      notice: db.prepare("UPDATE links SET notices=notices+1 WHERE id=?"),
      visit: db.prepare("UPDATE links SET clicks=clicks+1, visits=visits+1 WHERE id=? AND visits=?"),
      addRoom: db.prepare("INSERT INTO rooms VALUES(?,?)"),
      removeRoom: db.prepare("DELETE FROM rooms WHERE code=?"),
      totals: db.prepare("SELECT * FROM totals WHERE id=1"),
      relay: db.prepare("UPDATE totals SET bytes_relayed=?, frames_relayed=? WHERE id=1"),
    };
    let failed = false;
    let closed = false;
    let draining = false;

    function execute(op, writing = false) {
      if (failed || closed || (writing && draining)) throw new StorageError();
      try {
        return op();
      } catch (error) {
        failed = true;
        throw new StorageError(error);
      }
    }

    return {
      rooms,
      get ready() { return !failed && !closed && !draining; },
      totals: () => execute(() => sql.totals.get()),
      getLink: (slug) => execute(() => decode(sql.link.get(slug))),
      request: (key) => execute(() => {
        const row = sql.request.get(key);
        return row && { hash: row.request_hash, link: decode(row) };
      }),
      listLinks: (limit, cursor) => execute(() => {
        if (!cursor) return sql.first.all(limit).map(decode);
        // Two indexed seeks instead of an OR-filter over earlier pages.
        // Preserve the descending date and ascending slug tie-break order.
        const rows = sql.sameDate.all(cursor.createdAt, cursor.slug, limit);
        if (rows.length < limit) rows.push(...sql.older.all(cursor.createdAt, limit - rows.length));
        return rows.map(decode);
      }),
      createLink: (link, request) => execute(() => sql.insert.run(...linkArgs(link, request)).changes === 1, true),
      removeLink: (slug) => execute(() => sql.remove.run(slug).changes === 1, true),
      hit: (id) => execute(() => sql.hit.get(id)?.clicks, true),
      visitCount: (id) => execute(() => sql.visitCount.get(id)?.visits),
      notice: (id) => execute(() => sql.notice.run(id).changes === 1, true),
      // A stale visitor must re-evaluate the exact usage rules, never claim
      // the same last slot as another visitor who finished during an await.
      visit: (id, previous) => execute(() => sql.visit.run(id, previous).changes === 1, true),
      createRoom: (room) => execute(() => {
        sql.addRoom.run(room.code, JSON.stringify(room));
        rooms[room.code] = room;
      }, true),
      deleteRoom: (code) => execute(() => {
        sql.removeRoom.run(code);
        delete rooms[code];
      }, true),
      relay: (bytes, frames) => execute(() => sql.relay.run(bytes, frames), true),
      drain() { draining = true; },
      close() {
        if (closed) return;
        closed = true;
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

module.exports = { openStore, StorageError };
