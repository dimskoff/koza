// SPDX-License-Identifier: MPL-2.0
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const { openStore, StorageError } = require("../storage");

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "koza-storage-test-"));
  const opened = new Set();
  t.after(() => {
    for (const store of opened) store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir, file: path.join(dir, "koza.json"),
    open(driver) {
      const store = openStore(dir, driver);
      opened.add(store);
      return store;
    },
  };
}

function link(slug = "teapot", n = 0) {
  return { slug, url: "https://example.com/tea", password: null, createdAt: 12345, clicks: n };
}
const room = { code: "ABC123", createdAt: 45678, password: null, senderToken: "test-token", files: [] };

test("startup refuses malformed, wrongly shaped, unsupported or unreadable legacy data", (t) => {
  const s = sandbox(t);
  for (const input of ["", "{", "{}", '{"links":[],"rooms":{}}',
    '{"version":99,"links":{},"rooms":{}}', '{"links":{"foo":{}},"rooms":{}}',
    '{"links":{},"rooms":{"ABC123":null}}','{"links":{},"rooms":{},"meta":{"totalRoomsCreated":"1"}}']) {
    fs.writeFileSync(s.file, input);
    assert.throws(() => s.open());
    assert.equal(fs.readFileSync(s.file, "utf8"), input);
    assert.deepEqual(fs.readdirSync(s.dir), ["koza.json"]);
  }
  fs.unlinkSync(s.file);
  fs.mkdirSync(s.file);
  assert.throws(() => s.open(), /regular file/);
});

test("one-shot upgrade preserves legacy payload and counters and cannot silently roll back", (t) => {
  const s = sandbox(t);
  const old = {
    links: { teapot: { ...link("teapot", 4), rules: [
      { when: [{ field: "param", op: "exists", key: "tea" }], then: { action: "block", text: "break" } },
    ] } },
    rooms: { [room.code]: room },
    meta: { totalRoomsCreated: 14, totalBytesRelayed: 25 },
  };
  const raw = JSON.stringify(old, null, 2);
  fs.writeFileSync(s.file, raw);
  const a = s.open();
  assert.equal(a.getLink("teapot").visits, 4);
  assert.deepEqual(a.getLink("teapot").rules, old.links.teapot.rules);
  assert.equal(a.totals().rooms_created, 14);
  assert.equal(a.totals().bytes_relayed, 25);
  assert.deepEqual(a.rooms[room.code], room);
  a.deleteRoom(room.code);
  a.removeLink("teapot");
  a.createLink(link("other"));
  a.close();
  const b = s.open();
  assert.equal(b.getLink("teapot"), null);
  assert.equal(b.getLink("other").url, link("other").url);
  assert.equal(Object.keys(b.rooms).length, 0);
  assert.equal(b.totals().links, 1);
  assert.equal(b.totals().clicks, 0);
  b.close();
  assert.equal(fs.readFileSync(s.file, "utf8"), raw);
  fs.unlinkSync(path.join(s.dir, "koza.sqlite"));
  assert.throws(() => s.open(), /Missing koza.sqlite/);
});

test("legacy rule and destination damage never creates a partial database", (t) => {
  const s = sandbox(t);
  const rule = { when: [], then: { action: "block" } };
  for (const change of [
    { url: "not-an-absolute-destination" },
    { password: { kind: "scrypt", salt: ["0123456789abcdef"], hash: "0".repeat(32) } },
    { rules: [{ ...rule, when: [{ field: "param", op: "exists" }] }] },
    { rules: [{ ...rule, when: [{ field: "visits", op: "gt", value: "invalid" }] }] },
    { rules: [{ ...rule, then: { action: "notice" } }] },
    { rules: [{ ...rule, then: { action: "redirect", url: "incomplete" } }] },
  ]) {
    const raw = JSON.stringify({ links: { teapot: { ...link(), ...change } }, rooms: {} });
    fs.writeFileSync(s.file, raw);
    assert.throws(() => s.open(), /Invalid link/);
    assert.equal(fs.readFileSync(s.file, "utf8"), raw);
    assert.deepEqual(fs.readdirSync(s.dir), ["koza.json"]);
  }
  const compatible = {
    ...link(), url: "https://example.com/" + encodeURIComponent("чай".repeat(300)),
    rules: [{ ...rule, when: [{ field: "random", op: "lt", value: "100" }, { field: "country", op: "is", value: "usa" }] }],
  };
  fs.writeFileSync(s.file, JSON.stringify({ links: { teapot: compatible }, rooms: {} }));
  const imported = s.open().getLink("teapot");
  assert.equal(imported.url, compatible.url);
  assert.deepEqual(imported.rules, compatible.rules);
});

test("an incomplete SQLite schema or invalid counters fail startup verification", (t) => {
  for (const statement of [
    "DROP TRIGGER link_counted",
    "UPDATE links SET notices=-1",
    "UPDATE links SET visits=2",
    "UPDATE totals SET bytes_relayed=-1",
  ]) {
    const s = sandbox(t);
    const a = s.open();
    a.createLink(link());
    a.close();
    const db = new DatabaseSync(path.join(s.dir, "koza.sqlite"));
    db.exec(statement);
    db.close();
    assert.throws(() => s.open(), /Missing counter trigger|Invalid stored link|Inconsistent storage totals/);
  }
});

test("single writer, primary keys, counters, draining and reopening", (t) => {
  const s = sandbox(t);
  const a = s.open();
  assert.throws(() => s.open(), /locked|busy/i);
  assert.equal(a.createLink(link()), true);
  assert.equal(a.createLink({ ...link(), url: "https://example.org/" }), false);
  assert.equal(a.getLink("teapot").url, link().url);
  const l = a.getLink("teapot");
  assert.equal(a.visit(l.id, l.visits), true);
  assert.equal(a.visit(l.id, l.visits), false);
  assert.equal(a.hit(l.id), 2);
  assert.equal(a.notice(l.id), true);
  a.createRoom(room);
  a.relay(60, 2);
  a.drain();
  assert.equal(a.ready, false);
  assert.throws(() => a.removeLink("teapot"), StorageError);
  a.close();
  const b = s.open();
  assert.deepEqual({ ...b.totals() }, {
    id: 1, links: 1, clicks: 2, visits: 1, rooms_created: 1, bytes_relayed: 60, frames_relayed: 2,
  });
  assert.equal(b.getLink("teapot").notices, 1);
  assert.deepEqual(b.rooms[room.code], room);
  assert.throws(() => s.open(), /locked|busy/i);
  b.removeLink("teapot");
  b.createLink(link());
  assert.equal(b.visit(l.id, 0), false);
});

test("write failure never publishes a link or room, readiness stays down", (t) => {
  const s = sandbox(t);
  let database;
  class FaultableDatabase extends DatabaseSync {
    constructor(file) {
      super(file);
      database = this;
    }
  }
  const a = s.open(FaultableDatabase);
  a.createLink(link());
  database.exec("PRAGMA query_only=ON");
  assert.throws(() => a.createLink(link("other")), StorageError);
  assert.equal(a.ready, false);
  assert.throws(() => a.createRoom(room), StorageError);
  assert.equal(a.rooms[room.code], undefined);
  a.close();
  const b = s.open();
  assert.equal(b.getLink("other"), null);
  assert.equal(b.getLink("teapot").url, link().url);
  assert.equal(b.totals().rooms_created, 0);
});

test("cursor order is stable when timestamps are equal", (t) => {
  const a = sandbox(t).open();
  for (let i = 100; i >= 0; i--) a.createLink(link("test" + String(i).padStart(3, "0")));
  const first = a.listLinks(100);
  const next = a.listLinks(100, first.at(-1));
  assert.equal(first.length, 100);
  assert.deepEqual(next.map((l) => l.slug), ["test100"]);
  assert.equal(a.totals().links, 101);
});

test("cursor pages span tied dates and older dates without repetition", (t) => {
  const a = sandbox(t).open();
  for (const [slug, createdAt] of [["from-new", 3], ["tied-1", 2], ["tied-2", 2], ["from-old", 1]]) {
    assert.equal(a.createLink({ ...link(slug), createdAt }), true);
  }
  const first = a.listLinks(2);
  const next = a.listLinks(2, first.at(-1));
  assert.deepEqual(first.map((row) => row.slug), ["from-new", "tied-1"]);
  assert.deepEqual(next.map((row) => row.slug), ["tied-2", "from-old"]);
  assert.deepEqual(a.listLinks(2, next.at(-1)), []);
});

test("a non-Koza database or damaged SQLite file is never initialized as empty", (t) => {
  const s = sandbox(t);
  const file = path.join(s.dir, "koza.sqlite");
  fs.writeFileSync(file, "broken");
  assert.throws(() => s.open());
  assert.equal(fs.readFileSync(file, "utf8"), "broken");
  fs.unlinkSync(file);
  const other = new DatabaseSync(file);
  other.exec("CREATE TABLE unrelated(a INTEGER)");
  other.close();
  const original = fs.readFileSync(file);
  assert.throws(() => s.open(), /Unsupported/);
  assert.deepEqual(fs.readFileSync(file), original);
});
