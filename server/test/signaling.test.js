// SPDX-License-Identifier: MPL-2.0
"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const { test } = require("node:test");
const { on, once } = require("node:events");
const { randomUUID, createHash } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { WebSocket } = require("ws");
const { apiFixture } = require("./api-helper.cjs");
const { startBox } = require("./box-fixture");
const { createSignaling, chooseLane } = require("../signaling");
const { CHUNK } = require("../signal-protocol");

async function open(t, url, join) {
  const socket = new WebSocket(url);
  const closed = once(socket, "close");
  const inbox = on(socket, "message", { close: ["close"], signal: AbortSignal.timeout(6000) });
  t.after(() => socket.terminate());
  await once(socket, "open");
  const send = (msg) => socket.send(Buffer.isBuffer(msg) ? msg : JSON.stringify(msg));
  if (join) send(join);
  async function next(type) {
    const { value, done } = await inbox.next();
    assert.equal(done, false, "socket closed while expecting " + type);
    const [data, binary] = value;
    if (binary) {
      assert.equal(type, "binary");
      return data;
    }
    const msg = JSON.parse(data.toString());
    assert.equal(msg.type, type, "expected " + type + ", received " + (msg.reason || msg.type));
    return msg;
  }
  return { send, next, closed, close: () => socket.close() };
}

test("a private offer grants independent data lanes; a new lobby does not evict an active pair", async (t) => {
  const { signal, post, call } = await startBox(t);
  const password = randomUUID();
  const file = { name: "sample.bin", size: 3 };
  const creation = await (await post("box/rooms", { files: [file], password })).json();
  const { room: { code }, sender_token: token } = creation;
  const path = "box/rooms/" + code;
  const unlock = await (await post(path + "/unlock", { password })).json();
  const lobbyJoin = { type: "join", code, role: "sender", token };
  const lobby = await open(t, signal, lobbyJoin);
  assert.equal((await lobby.next("joined")).role, "lobby");
  const receiver = await open(t, signal, {
    type: "join", role: "receiver", code, receiverToken: unlock.receiver_token,
  });
  const { peer, laneToken } = await receiver.next("joined");
  assert.ok(laneToken && laneToken !== unlock.receiver_token);
  assert.equal((await lobby.next("receiver-joined")).peer, peer);
  const sender = await open(t, signal, { ...lobbyJoin, peer });
  await sender.next("joined");
  await sender.next("peer-ready");
  await receiver.next("peer-joined");
  const rx = await open(t, signal, { type: "join-lane", role: "receiver", code, lane: 1, peer, laneToken });
  await rx.next("lane-joined");
  assert.equal((await sender.next("lane-ready")).lanes, 1);
  const tx = await open(t, signal, { type: "join-lane", role: "sender", code, lane: 1, peer, token });
  await tx.next("lane-joined");
  const replacement = await open(t, signal, lobbyJoin);
  assert.deepEqual((await replacement.next("joined")).receivers, []);
  assert.equal((await lobby.next("bye")).reason, "lobby-replaced");
  await lobby.closed;
  const view = (await (await call(path)).json()).room;
  assert.equal(view.sender_online, true);
  assert.equal(view.receivers, 1);
  assert.deepEqual(view.files, []);

  const payload = Buffer.from("box");
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x4b4f5a41);
  const frame = Buffer.concat([header, payload]);
  const digest = "sha256-v1:" + createHash("sha256").update(payload).digest("hex");
  // A data lane can win the race with a control socket.
  tx.send(frame);
  assert.deepEqual(await rx.next("binary"), frame);
  sender.send({ type: "xfer", kind: "start", version: 2, i: 0, ...file, chunks: 1, chunkSize: CHUNK });
  assert.equal((await receiver.next("xfer")).kind, "start");
  sender.send({ type: "xfer", kind: "end", i: 0, chunks: 1, digest });
  assert.equal((await receiver.next("xfer")).digest, digest);
  receiver.send({ type: "xfer", kind: "done", i: 0, bytes: 3, digest });
  assert.equal((await sender.next("xfer")).kind, "done");
  const finish = { type: "xfer", kind: "all-done", count: 1, bytes: 3 };
  sender.send(finish);
  assert.equal((await receiver.next("xfer")).from, "sender");
  receiver.send(finish);
  assert.equal((await sender.next("xfer")).from, "receiver");
  sender.send({ ...finish, kind: "complete" });
  assert.equal((await receiver.next("xfer")).kind, "complete");

  const stats = (await (await call("stats")).json());
  assert.equal(stats.active_lines, 1);
  const since = stats.transfer_stats.since_start;
  assert.equal(since.ws_header_bytes, header.length);
  assert.equal(since.ws_payload_bytes, payload.length);
  assert.equal(since.receiver_reported_bytes, payload.length);
  assert.equal(since.ws_lanes[1].bytes, frame.length);
  const removed = await call(path, { method: "DELETE", headers: { "x-koza-token": token } });
  assert.equal(removed.status, 200);
  for (const ws of [replacement, tx, rx, receiver, sender]) {
    assert.equal((await ws.next("bye")).reason, "room-deleted");
    await ws.closed;
  }
  assert.equal((await (await call("stats")).json()).active_lines, 0);
});

test("a direct-only room reports its policy and never admits relay lanes", async (t) => {
  const { signal, post } = await startBox(t);
  const { room: { code } } = await (await post("box/rooms",
    { files: [{ name: "notes", size: 5 }], transport: "direct-only" })).json();
  const receiver = await open(t, signal, { type: "join", role: "receiver", code });
  const { peer, laneToken, directOnly } = await receiver.next("joined");
  assert.equal(directOnly, true);
  const lane = await open(t, signal, { type: "join-lane", role: "receiver", code, lane: 1, peer, laneToken });
  assert.equal((await lane.next("error")).reason, "relay-disabled");
  assert.equal((await lane.closed)[0], 1008);
  receiver.close();
  await receiver.closed;
});

async function localSignal(t, overrides = {}) {
  const signaling = createSignaling({
    storageReady: () => true, allowRate: () => true, joinMs: 200,
    parseRequestUrl: (raw) => new URL(raw, "http://localhost"),
    ...overrides,
  });
  const server = http.createServer().on("upgrade", signaling.upgrade);
  server.listen(0, "127.0.0.1");
  t.after(() => { signaling.stop(); server.close(); });
  await once(server, "listening");
  const url = "ws://127.0.0.1:" + server.address().port + "/signal";
  return { url, signaling };
}

test("an idle handshake has a deadline, while a health probe returns its time and closes", async (t) => {
  const { url, signaling } = await localSignal(t);
  const probe = await open(t, url, { type: "ping", ts: 12 });
  assert.equal((await probe.next("pong")).ts, 12);
  assert.equal((await probe.closed)[0], 1000);
  const idle = await open(t, url);
  assert.equal((await idle.next("error")).reason, "join-timeout");
  assert.equal((await idle.closed)[0], 1008);
  assert.equal(signaling.clients(), 0);
});

test("a room expiring during password verification cannot admit the pending join", async (t) => {
  let room = { code: "BOX123", password: {}, files: [{ name: "notes", size: 2 }] };
  const { url, signaling } = await localSignal(t, {
    rooms: { getLiveRoom: () => room },
    async verifyPass() {
      room = null;
      return true;
    },
  });
  const receiver = await open(t, url, { type: "join", role: "receiver", code: room.code, password: "example" });
  assert.equal((await receiver.next("error")).reason, "no-room");
  assert.equal((await receiver.closed)[0], 1008);
  assert.deepEqual(signaling.describe("BOX123"), { receivers: 0, senderOnline: false });
});

test("relay totals survive restart, while live lines and per-boot metrics reset", async (t) => {
  const fixture = apiFixture(t);
  const api = await fixture.start();
  const files = [{ name: "notes", size: 2 }];
  const { room: { code }, sender_token: token } = (await api.post("/box/rooms", { files })).body;
  const url = api.url.replace(/^http:/, "ws:") + "/signal";
  const rx = await open(t, url, { type: "join", role: "receiver", code });
  const { peer } = await rx.next("joined");
  const tx = await open(t, url, { type: "join", role: "sender", code, peer, token });
  await tx.next("joined");
  await tx.next("peer-ready");
  await rx.next("peer-joined");
  tx.send({ type: "ctrl", frame: { kind: "start", i: 0, ...files[0] } });
  await rx.next("ctrl");
  tx.send(Buffer.from("ok"));
  assert.equal((await rx.next("binary")).toString(), "ok");
  rx.close();
  await tx.next("peer-left");
  await Promise.all([rx.closed, tx.closed]);
  const view = (server) => server.request("/api/v1/box/rooms/" + code).then((r) => r.body.room);
  assert.equal((await view(api)).bytes_relayed, 2);
  assert.equal(await api.stop(), 0);
  const restarted = await fixture.start();
  const { active_lines, transfer_stats } = (await restarted.request("/api/v1/stats")).body;
  assert.equal(active_lines, 0);
  assert.equal(transfer_stats.total_bytes_relayed, 2);
  assert.equal(transfer_stats.total_frames_relayed, 1);
  assert.equal(transfer_stats.since_start.ws_payload_bytes, 0);
  assert.equal((await view(restarted)).bytes_relayed, 0);
});

async function paired(t, api, size) {
  const file = { name: "pending.txt", size };
  const {
    room: { code }, sender_token: token,
  } = (await api.post("/box/rooms", { files: [file, { name: "stream.txt", size: 2 }] })).body;
  const url = api.url.replace(/^http:/, "ws:") + "/signal";
  const receiver = await open(t, url, { type: "join", role: "receiver", code });
  const { peer } = await receiver.next("joined");
  const sender = await open(t, url, { type: "join", role: "sender", code, peer, token });
  await sender.next("joined");
  await sender.next("peer-ready");
  await receiver.next("peer-joined");
  sender.send({ type: "ctrl", frame: { kind: "start", i: 0, ...file } });
  await receiver.next("ctrl");
  return { code, receiver, sender, token, url };
}

test("shutdown drains both relays without making a second owner ready or admitting new transfers", async (t) => {
  const fixture = apiFixture(t);
  const api = await fixture.start({ KOZA_DRAIN_MS: "5000" });
  const { code, receiver, sender, token, url } = await paired(t, api, 2);
  sender.send(Buffer.from("a"));
  assert.equal((await receiver.next("binary")).toString(), "a");

  const path = "/api/v1/box/stream/" + code + "/1";
  const incoming = fetch(api.url + path, { signal: AbortSignal.timeout(6000) });
  let input;
  const body = new ReadableStream({
    start(controller) { input = controller; input.enqueue(Buffer.from("a")); },
  });
  const outgoing = fetch(api.url + path, {
    method: "POST", headers: { "x-koza-token": token }, body, duplex: "half",
    signal: AbortSignal.timeout(6000),
  });
  const download = (await incoming).body.getReader();
  assert.equal(Buffer.from((await download.read()).value).toString(), "a");

  const closing = api.stop();
  let ready;
  for (let tries = 0; tries < 60; tries++) {
    ready = await api.request("/readyz");
    if (ready.status === 503) break;
    await delay(20);
  }
  assert.equal(ready.status, 503);
  assert.equal(ready.body, "draining");
  assert.equal(ready.headers.get("retry-after"), "1");
  const { body: stats } = await api.request("/api/v1/stats");
  assert.equal(stats.status, "draining");
  assert.equal(stats.services.storage.ok, true);
  assert.equal(stats.active_lines, 1);
  assert.equal(stats.transfer_stats.active_streams, 1);
  assert.equal((await api.post("/box/rooms", { reserve: true })).status, 503);

  const denied = new WebSocket(url);
  const [, upgrade] = await once(denied, "unexpected-response", { signal: AbortSignal.timeout(2000) });
  denied.on("error", () => {});
  denied.terminate();
  assert.equal(upgrade.statusCode, 503);
  assert.equal(upgrade.headers["retry-after"], "1");
  const contender = await fixture.start();
  assert.equal((await contender.request("/readyz")).status, 503);

  sender.send(Buffer.from("b"));
  assert.equal((await receiver.next("binary")).toString(), "b");
  receiver.send({ type: "ctrl", frame: { kind: "done", i: 0, bytes: 2 } });
  assert.equal((await sender.next("ctrl")).frame.kind, "done");
  receiver.close();
  await sender.next("peer-left");
  input.enqueue(Buffer.from("b"));
  input.close();
  assert.equal(Buffer.from((await download.read()).value).toString(), "b");
  assert.equal((await download.read()).done, true);
  assert.deepEqual(await (await outgoing).json(), { ok: true, bytes: 2, result: "forwarded" });
  assert.equal(await closing, 0);

  const recovered = await fixture.start();
  assert.equal((await recovered.request("/readyz")).status, 200);
  assert.equal((await recovered.request("/api/v1/box/rooms/" + code)).body.room.code, code);
  const service = (await recovered.request("/api/v1/stats")).body;
  assert.equal(service.active_lines, 0);
  assert.equal(service.transfer_stats.active_streams, 0);
  assert.equal(service.transfer_stats.total_bytes_relayed, 4);
});

test("the bounded drain tells unfinished peers to reconnect at shutdown", async (t) => {
  const fixture = apiFixture(t);
  const api = await fixture.start({ KOZA_DRAIN_MS: "150" });
  const { receiver, sender } = await paired(t, api, 1024);
  const closing = api.stop();
  assert.equal((await receiver.next("bye")).reason, "shutdown");
  assert.equal((await sender.next("bye")).reason, "shutdown");
  assert.equal(await closing, 0);
});

test("lane selection rotates equal queues and avoids a slower lane", () => {
  const lanes = new Map([1, 2, 3].map((lane) =>
    [lane, { profile: { lane }, readyState: WebSocket.OPEN, bufferedAmount: 0 }]));
  const choose = () => chooseLane(lanes).profile.lane;
  assert.deepEqual([choose(), choose(), choose(), choose()], [1, 2, 3, 1]);
  lanes.get(2).bufferedAmount = 4096;
  assert.deepEqual([choose(), choose(), choose()], [3, 1, 3]);
});
