// SPDX-License-Identifier: MPL-2.0
"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { startBox } = require("./box-fixture");
const { exactLength, createStreamRelay } = require("../streams");

test("the length gate releases the last chunk only on an exact EOF", async () => {
  async function check(expected, pieces) {
    const buffers = [];
    await pipeline(Readable.from(pieces.map((part) => Buffer.from(part))), exactLength(expected),
      async (source) => { for await (const part of source) buffers.push(part); });
    return Buffer.concat(buffers).toString();
  }
  assert.equal(await check(0, []), "");
  assert.equal(await check(4, ["ab", "cd"]), "abcd");
  await assert.rejects(check(4, ["ab"]), { code: "SIZE_MISMATCH" });
  await assert.rejects(check(4, ["abcd", "e"]), { code: "SIZE_MISMATCH" });
});

test("one parked receiver retains its slot; closing the room frees all waiters", async () => {
  const room = { files: [{ name: "notes.txt", size: 2 }] };
  const closed = [];
  const relay = createStreamRelay({
    getLiveRoom: () => room,
    allowRate: () => true,
    sendJson: (_res, req, status) => closed.push([req.id, status]),
  });
  const receiver = (id) => Object.assign(new EventEmitter(), {
    method: "GET", headers: {}, id, complete: true, socket: { setNoDelay() {} },
  });
  const code = "BOXONE";
  await relay.handle(receiver(1), new EventEmitter(), code, 0);
  await relay.handle(receiver(2), new EventEmitter(), code, 0);
  assert.deepEqual(closed, [[2, 409]]);
  relay.closeRoom(code, "room-deleted");
  await relay.handle(receiver(3), new EventEmitter(), code, 0);
  relay.closeRoom(code, "room-expired");
  assert.deepEqual(closed, [[2, 409], [1, 410], [3, 410]]);
});

test("HTTP forwards exact binary and empty payloads and distinguishes forwarding from saving", async (t) => {
  const { call, post } = await startBox(t);
  const bytes = Buffer.alloc(128 * 1024, 97);
  const files = [{ name: "проект (1).bin", size: bytes.length }, { name: "empty", size: 0 }];
  const { room, sender_token } = await (await post("box/rooms", { files })).json();
  for (const [index, body] of [bytes, Buffer.alloc(0)].entries()) {
    const path = "box/stream/" + room.code + "/" + index;
    const [download, upload] = await Promise.all([
      call(path),
      call(path, { method: "POST", headers: { "x-koza-token": sender_token }, body }),
    ]);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get("content-length"), String(body.length));
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), body);
    assert.deepEqual(await upload.json(), { ok: true, bytes: body.length, result: "forwarded" });
  }
  const { transfer_stats: stats } = await (await call("stats")).json();
  assert.equal(stats.active_streams, 0);
  assert.equal(stats.since_start.http_bytes, bytes.length);
  const info = await (await call("box/rooms/" + room.code)).json();
  assert.equal(info.room.bytes_relayed, bytes.length);
});

test("a locked HTTP download accepts a non-ASCII password in UTF-8 or Latin-1", async (t) => {
  const { call, post } = await startBox(t);
  for (const [password, encoding] of [["пароль", "utf8"], ["café", "utf8"], ["café", "latin1"]]) {
    const { room, sender_token } = await (await post("box/rooms", { files: [{ name: "a", size: 2 }], password })).json();
    const path = "box/stream/" + room.code + "/0";
    const header = (text) => ({ "x-koza-password": Buffer.from(text, encoding).toString("latin1") });
    assert.equal((await call(path, { headers: header("naïve") })).status, 403);
    const [download] = await Promise.all([
      call(path, { headers: header(password) }),
      call(path, { method: "PUT", headers: { "x-koza-token": sender_token }, body: "hi" }),
    ]);
    assert.equal(download.status, 200);
    assert.equal(await download.text(), "hi");
  }
});

test("owner cancellation ends an in-progress HTTP relay and releases its active slot", async (t) => {
  const { call, post } = await startBox(t);
  const files = [{ name: "text", size: 8 }];
  const { room, sender_token } = await (await post("box/rooms", { files })).json();
  const url = "box/stream/" + room.code + "/0";
  const headers = { "x-koza-token": sender_token };
  let input;
  const body = new ReadableStream({
    start(controller) {
      input = controller;
      controller.enqueue(Buffer.from("abcd"));
    },
  });
  const down = call(url);
  const up = call(url, { method: "POST", duplex: "half", headers, body }).catch(() => null);
  const reader = (await down).body.getReader();
  assert.equal((await reader.read()).value.length, 4);
  const stats = async () => (await (await call("stats")).json()).transfer_stats;
  assert.equal((await stats()).active_streams, 1);
  const closed = await call("box/rooms/" + room.code, { method: "DELETE", headers });
  assert.equal(closed.status, 200);
  assert.equal((await stats()).active_streams, 0);
  await assert.rejects(reader.read());
  if (input.desiredSize !== null && input.desiredSize > 0) input.close();
  assert.notEqual((await up)?.ok, true);
});
