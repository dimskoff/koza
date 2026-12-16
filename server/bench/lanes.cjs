// SPDX-License-Identifier: MPL-2.0
"use strict";

// Opt-in N02/N18 measurement, always using a fresh local API and DB. Endpoint
// delays model application RTT, not a physical NAT, TCP loss or bandwidth.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { once, on, EventEmitter } = require("node:events");
const { createHash, randomBytes } = require("node:crypto");
const { WebSocket } = require("ws");
const { apiFixture } = require("../test/api-helper.cjs");
const { CHUNK } = require("../signal-protocol");

const round = (n) => Math.round(n * 100) / 100;
const sha = (bytes) => "sha256-v1:" + createHash("sha256").update(bytes).digest("hex");
const many = (n, fn) => Promise.all(Array.from({ length: n }, (_, i) => fn(i)));
const stats = async (api) => (await api.request("/api/v1/stats")).body;

// A sender -> relay -> receiver -> relay -> sender round trip crosses
// four endpoint boundaries. Delay each FIFO without serializing packets.
async function open(t, api, join, rtt, data) {
  const url = new URL("/signal", api.url);
  assert.equal(url.hostname, "127.0.0.1");
  url.protocol = "ws:";
  const ws = new WebSocket(url, { perMessageDeflate: false, handshakeTimeout: 5000 });
  const control = new EventEmitter();
  const hold = (fn) => rtt ? setTimeout(fn, rtt / 4) : fn();
  const inbox = on(control, "frame", { close: ["closed"], signal: AbortSignal.timeout(15_000) });
  t.after(() => ws.terminate());
  ws.on("close", () => control.emit("closed"));
  ws.on("error", () => control.emit("closed"));
  ws.on("message", (frame, binary) => hold(() => {
    if (binary) data(frame);
    else control.emit("frame", JSON.parse(frame.toString()));
  }));
  function send(value) {
    hold(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(Buffer.isBuffer(value) ? value : JSON.stringify(value));
    });
  }
  async function next(type) {
    const { done, value } = await inbox.next();
    assert.equal(done, false, "Socket closed while waiting for " + type);
    const msg = value[0];
    assert.equal(msg.type, type, "Expected " + type + ", received " + (msg.reason || msg.type));
    return msg;
  }
  await once(ws, "open");
  send(join);
  const joined = await next(join.type === "join-lane" ? "lane-joined" : "joined");
  return { joined, send, next };
}

async function room(t, api, size, rtt = 0) {
  const file = { name: "test.bin", size };
  const creation = await api.post("/box/rooms", { files: [file] });
  assert.equal(creation.status, 201);
  const { room: { code }, sender_token: token } = creation.body;
  const lobby = await open(t, api, { type: "join", role: "sender", code, token }, rtt);
  async function stop() {
    const closed = await api.request("/api/v1/box/rooms/" + code,
      { method: "DELETE", headers: { "x-koza-token": token } });
    assert.equal(closed.status, 200);
  }
  return { file, code, token, lobby, stop, rtt };
}

async function pair(t, api, session, lanes) {
  const { code, token, file, rtt } = session;
  const started = performance.now();
  const receiver = await open(t, api, { type: "join", code, role: "receiver" }, rtt);
  const { peer, laneToken } = receiver.joined;
  const sender = await open(t, api, { type: "join", code, role: "sender", token, peer }, rtt);
  await Promise.all([sender.next("peer-ready"), receiver.next("peer-joined")]);
  const primaryReady = performance.now();
  const chunks = Math.ceil(file.size / CHUNK);
  const byLane = Array(lanes).fill(0);
  const blocks = new Map();
  let firstByte;
  let duplicateBytes = 0;
  let receivedAt;
  const complete = new EventEmitter();
  const tx = await many(lanes, async (i) => {
    const base = { type: "join-lane", code, peer, lane: i + 1 };
    const [, output] = await Promise.all([
      open(t, api, { ...base, role: "receiver", laneToken }, rtt, (frame) => {
        firstByte ??= performance.now();
        const seq = frame.readUInt32LE(8);
        byLane[i] += frame.length;
        if (blocks.has(seq)) duplicateBytes += frame.length - 12;
        else blocks.set(seq, frame.subarray(12));
        if (blocks.size === chunks && !receivedAt) {
          receivedAt = performance.now();
          complete.emit("all");
        }
      }),
      open(t, api, { ...base, role: "sender", token }, rtt),
    ]);
    return output;
  });
  for (let n = 1; n <= lanes; n++) assert.equal((await sender.next("lane-ready")).lanes, n);
  const lanesReady = performance.now();
  return {
    peer,
    async transfer() {
      const payload = randomBytes(file.size);
      const digest = sha(payload);
      const start = { type: "xfer", kind: "start", version: 2, i: 0, ...file, chunks, chunkSize: CHUNK };
      const ping = performance.now();
      sender.send(start);
      assert.equal((await receiver.next("xfer")).kind, "start");
      receiver.send({ type: "xfer", kind: "ack", bytes: 0 });
      assert.equal((await sender.next("xfer")).kind, "ack");
      const measuredRtt = performance.now() - ping;

      const done = once(complete, "all", { signal: AbortSignal.timeout(10_000) });
      const began = performance.now();
      for (let seq = 0; seq < chunks; seq++) {
        const header = Buffer.alloc(12);
        header.writeUInt32LE(0x4b4f5a41);
        header.writeUInt32LE(seq, 8);
        tx[seq % lanes].send(Buffer.concat([header, payload.subarray(seq * CHUNK, (seq + 1) * CHUNK)]));
      }
      sender.send({ type: "xfer", kind: "end", i: 0, chunks, digest });
      assert.equal((await receiver.next("xfer")).digest, digest);
      await done;
      const verified = sha(Buffer.concat(Array.from({ length: chunks }, (_, n) => blocks.get(n))));
      assert.equal(verified, digest);
      receiver.send({ type: "xfer", kind: "done", i: 0, bytes: file.size, digest: verified });
      assert.equal((await sender.next("xfer")).digest, digest);
      const elapsed = performance.now() - began;
      assert.equal(duplicateBytes, 0);
      assert.equal(byLane.reduce((sum, n) => sum + n, 0), file.size + 12 * chunks);
      return {
        lanes, syntheticRttMs: rtt, measuredControlRttMs: round(measuredRtt),
        primaryJoinMs: round(primaryReady - started), laneJoinMs: round(lanesReady - primaryReady),
        firstPayloadMs: round(firstByte - began), fromJoinToPayloadMs: round(firstByte - started),
        receiveMs: round(receivedAt - began),
        verifiedMiBps: round(file.size * 1000 / elapsed / 2 ** 20), duplicateBytes, byLane,
      };
    },
  };
}

test("three simultaneous rooms from one loopback address, eight single-lane pairs each", { timeout: 30_000 }, async (t) => {
  const api = await apiFixture(t).start({ KOZA_TRUST_PROXY: "0" });
  const rooms = await many(3, () => room(t, api, 2 * CHUNK + 13));
  const groups = await Promise.all(rooms.map(async (session) => {
    const peers = await many(8, () => pair(t, api, session, 1));
    const announced = await many(8, () => session.lobby.next("receiver-joined"));
    assert.deepEqual(new Set(announced.map((m) => m.peer)), new Set(peers.map((p) => p.peer)));
    return peers;
  }));
  const clients = await stats(api);
  assert.equal(clients.active_lines, 24);
  assert.equal(clients.ws_clients, 3 + 24 * 4);
  const measurements = await Promise.all(groups.flat().map((p) => p.transfer()));
  const max = (name) => Math.max(...measurements.map((m) => m[name]));
  t.diagnostic(JSON.stringify({ rooms: rooms.length, successfulPairs: measurements.length,
    sockets: clients.ws_clients, maxPrimaryJoinMs: max("primaryJoinMs"), maxLaneJoinMs: max("laneJoinMs"),
    maxFirstPayloadMs: max("firstPayloadMs"), maxFromJoinMs: max("fromJoinToPayloadMs") }));
  await Promise.all(rooms.map((session) => session.stop()));
  assert.equal((await stats(api)).active_lines, 0);
});

for (const rtt of [0, 40, 120]) {
  for (const lanes of [1, 2, 4, 6]) {
    test(lanes + " lane(s), synthetic peer RTT " + rtt + " ms", { timeout: 30_000 }, async (t) => {
      const api = await apiFixture(t).start({ KOZA_TRUST_PROXY: "0" });
      const session = await room(t, api, 32 * CHUNK + 13, rtt);
      const peer = await pair(t, api, session, lanes);
      assert.equal((await session.lobby.next("receiver-joined")).peer, peer.peer);
      const before = await stats(api);
      assert.equal(before.ws_clients, 3 + 2 * lanes);
      const sample = await peer.transfer();
      const counters = (await stats(api)).transfer_stats.since_start;
      const laneStats = Array.from({ length: lanes }, (_, i) =>
        counters.ws_lanes[i + 1] ?? { bytes: 0, peak_buffer: 0 });
      assert.deepEqual(laneStats.map((lane) => lane.bytes), sample.byLane);
      assert.equal(counters.ws_failed_frames, 0);
      assert.equal(counters.ws_payload_bytes, session.file.size);
      assert.equal(counters.receiver_reported_bytes, session.file.size);
      t.diagnostic(JSON.stringify({ ...sample, sockets: before.ws_clients,
        peakQueueBytesByLane: laneStats.map((lane) => lane.peak_buffer) }));
      await session.stop();
    });
  }
}
