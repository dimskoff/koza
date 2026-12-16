// SPDX-License-Identifier: MPL-2.0
"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomBytes, randomUUID } = require("node:crypto");
const { startBox } = require("./box-fixture");
const { createRooms, validateOffer, pageOfRooms } = require("../rooms");

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const config = { maxFilesPerRoom: 12, minPasswordLength: 4 };
const files = [{ name: "notes.txt", size: 12 }, { name: "пустой.txt", size: 0 }];
const url = "box/rooms";

test("the approved manifest is exact, with a separate non-downloadable reservation", () => {
  const valid = validateOffer({ files }, config, HttpError);
  assert.deepEqual(valid.files, files);
  assert.deepEqual(validateOffer({ reserve: true }, config, HttpError).files, []);
  assert.throws(() => validateOffer({ files }, { ...config, maxFileNameLength: 3 }, HttpError), /filename/);
  assert.throws(() => validateOffer({ files, password: "example" },
    { ...config, maxRoomPasswordLength: 6 }, HttpError), /password/);
  for (const body of [{}, { files: [] }, { files, reserve: true }, { files, password: "  " }]) {
    assert.throws(() => validateOffer(body, config, HttpError), HttpError);
  }
  for (const file of [null, {}, { name: "a", size: "1" }, { name: "a", size: 0.1 },
    { name: "a", size: 2 ** 53 }, { name: "a", size: -1 }, { name: " ", size: 0 },
    { name: "a".repeat(256), size: 1 }]) {
    assert.throws(() => validateOffer({ files: [files[0], file] }, config, HttpError), /files\[1\]/);
  }
});

test("expiry is checked at the exact boundary, regardless of cleanup timing", () => {
  const room = { code: "ABC123", createdAt: 400 };
  const registry = { [room.code]: room };
  let now = 499;
  const closed = [];
  const rooms = createRooms({
    getRooms: () => registry, deleteRoom: (code) => delete registry[code],
    closeRoom: (code, reason) => closed.push([code, reason]), ttl: 100, now: () => now,
  });
  assert.equal(rooms.getLiveRoom(room.code), room);
  now++;
  assert.equal(rooms.getLiveRoom(room.code), null);
  assert.equal(rooms.getLiveRoom(room.code), null);
  assert.deepEqual(closed, [[room.code, "room-expired"]]);
});

test("admin cursor preserves old rooms and equal timestamps", () => {
  const rooms = Array.from({ length: 101 }, (_, i) => ({ code: "BOX" + (200 - i), createdAt: 1 }));
  const first = pageOfRooms(rooms, new URLSearchParams(), HttpError);
  const second = pageOfRooms(rooms, new URLSearchParams({ cursor: first.next }), HttpError);
  assert.equal(first.page.length, 100);
  assert.equal(second.page.length, 1);
  assert.equal(second.next, null);
  assert.equal(new Set([...first.page, ...second.page].map((r) => r.code)).size, 101);
});

test("the API coalesces retries and discloses a private offer only after unlock", async (t) => {
  const { call, post, admin } = await startBox(t);
  const body = { files, password: randomUUID(), idempotency_key: randomUUID(), transport: "direct-only" };
  const replies = await Promise.all([post(url, body), post(url, body)]);
  const [a, b] = await Promise.all(replies.map((r) => r.json()));
  assert.deepEqual(replies.map((r) => r.status), [201, 201]);
  assert.equal(a.room.code, b.room.code);
  assert.equal(a.sender_token, b.sender_token);
  assert.deepEqual(a.room.files, files);
  assert.equal(a.room.reserved, false);
  assert.equal(a.room.transport, "direct-only");
  const list = await (await call(url, { headers: { "x-koza-key": admin } })).json();
  assert.equal(list.total, 1);
  assert.equal(list.next_cursor, null);
  const path = url + "/" + a.room.code;
  const { room } = await (await call(path)).json();
  assert.equal(room.password, true);
  assert.ok(Date.parse(room.created_at) <= Date.parse(room.server_time));
  assert.ok(Date.parse(room.server_time) < Date.parse(room.expires_at));
  assert.equal(room.file_count, files.length);
  assert.equal(room.total_size, 12);
  assert.equal(room.fingerprint, null);
  assert.deepEqual(room.files, []);
  const unlocked = await (await post(path + "/unlock", { password: body.password })).json();
  assert.deepEqual(unlocked.room.files, files);
  assert.equal(unlocked.room.fingerprint, a.room.fingerprint);
  assert.ok(unlocked.receiver_token);
  assert.ok(unlocked.receiver_token_ttl_ms <= 120_000);
  const removed = await call(path, { method: "DELETE", headers: { "x-koza-token": a.sender_token } });
  assert.equal(removed.status, 200);
  assert.equal((await call(path)).status, 404);
});

test("opening a reservation and posting an ordinary zero-byte file differ", async (t) => {
  const { post } = await startBox(t);
  const a = await (await post(url, { reserve: true })).json();
  assert.equal(a.room.reserved, true);
  const b = await (await post(url, { files: [files[1]] })).json();
  assert.equal(b.room.reserved, false);
  assert.equal(b.room.file_count, 1);
  assert.equal(b.room.total_size, 0);
});

test("departing browser cancellation removes only its committed room even before it reads the response", async (t) => {
  const { call, post } = await startBox(t);
  const body = { files, idempotency_key: randomUUID(), cancel_key: randomBytes(16).toString("hex") };
  const open = await post(url, body);
  const other = await (await post(url, { files })).json();
  assert.equal(open.status, 201);
  const started = (await open.json()).room.code;
  for (let i = 0; i < 2; i++) {
    const response = await post(url + "/cancel-request", { cancel_key: body.cancel_key });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { cancelled: true });
  }
  assert.equal((await call(url + "/" + started)).status, 404);
  assert.equal((await call(url + "/" + other.room.code)).status, 200);
  assert.equal((await post(url, body)).status, 410, "A late retry must not reopen an abandoned room");
});

test("a keepalive cancellation arriving first leaves no room when creation follows", async (t) => {
  const { call, post, admin } = await startBox(t);
  const body = { files, idempotency_key: randomUUID(), cancel_key: randomBytes(16).toString("hex") };
  assert.equal((await post(url + "/cancel-request", { cancel_key: body.cancel_key })).status, 200);
  assert.equal((await post(url, body)).status, 410);
  const list = await (await call(url, { headers: { "x-koza-key": admin } })).json();
  assert.equal(list.total, 0);
});

test("cancellation during password work does not persist the waiting room", async () => {
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const rooms = createRooms({
    config, HttpError, allowRate: () => true,
    hashPass: async () => { entered.resolve(); return finish.promise; },
    newSalt: () => "fixture", createRoom: () => assert.fail("Cancelled create persisted"),
    origin: "http://localhost", ttl: 5000,
  });
  const http = { readJson: async (req) => req.body, sendJson: (_res, _req, status) => status };
  const key = randomBytes(16).toString("hex");
  const request = (route, body) => rooms.route({ method: "POST", headers: {}, body }, {}, null, "/api/v1/" + route, http);
  const open = assert.rejects(request(url, {
    files, password: "example", idempotency_key: randomUUID(), cancel_key: key,
  }), (error) => error.status === 410);
  await entered.promise;
  assert.equal(await request(url + "/cancel-request", { cancel_key: key }), 200);
  finish.resolve("fixture-hash");
  await open;
});
