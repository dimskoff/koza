// SPDX-License-Identifier: MPL-2.0
"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { on, once } = require("node:events");
const { WebSocket } = require("ws");
const { startBox } = require("./box-fixture");

async function connect(t, url, join) {
  const socket = new WebSocket(url);
  const closed = once(socket, "close");
  const inbox = on(socket, "message", { close: ["close"], signal: AbortSignal.timeout(6000) });
  t.after(() => socket.terminate());
  await once(socket, "open");
  const send = (payload) => socket.send(Buffer.isBuffer(payload) ? payload : JSON.stringify(payload));
  send({ type: "join", ...join });
  const next = async (type) => {
    const { done, value } = await inbox.next();
    assert.equal(done, false, "expected " + type);
    const [data, binary] = value;
    if (binary) {
      assert.equal(type, "binary");
      return data;
    }
    const message = JSON.parse(data);
    assert.equal(message.type, type);
    return message;
  };
  return { send, next, closed, close: () => socket.close() };
}

function frame(payload, sequence) {
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x4b4f5a41);
  header.writeUInt32LE(sequence, 8);
  return Buffer.concat([header, payload]);
}

for (const framed of [true, false]) {
  const format = framed ? "unversioned 2.3.1 framed xfer" : "legacy raw ctrl";
  test("loopback signaling preserves the explicit " + format + " compatibility path", async (t) => {
    const { post, signal, call } = await startBox(t);
    const chunks = framed ? [Buffer.alloc(64 * 1024, 17), Buffer.from("notes")] : [Buffer.from("notes")];
    const payload = Buffer.concat(chunks);
    const file = { name: "notes.txt", size: payload.length };
    const created = await post("box/rooms", { files: [file] });
    assert.equal(created.status, 201);
    const { room: { code }, sender_token: token } = await created.json();
    const rx = await connect(t, signal, { code, role: "receiver" });
    const { peer } = await rx.next("joined");
    const tx = await connect(t, signal, { code, role: "sender", token, peer });
    await tx.next("joined");
    await tx.next("peer-ready");
    await rx.next("peer-joined");

    const relay = async (from, to, payload) => {
      from.send(payload);
      const event = await to.next(payload.type);
      assert.equal(event.from, from === tx ? "sender" : "receiver");
      delete event.from;
      assert.deepEqual(event, payload);
    };
    await relay(tx, rx, { type: "offer", sdp: "v=0\r\ns=Loopback fixture\r\n" });
    await relay(rx, tx, { type: "answer", sdp: "v=0\r\ns=Loopback fixture\r\n" });
    await relay(rx, tx, {
      type: "ice", candidate: { candidate: "", sdpMid: "0", sdpMLineIndex: 0 },
    });
    const control = (message) => framed ? { type: "xfer", ...message } : { type: "ctrl", frame: message };
    await relay(tx, rx, control({ kind: "mode", mode: "turbo-wss" }));
    const open = {
      kind: "start", i: 0, ...file, ...(framed && {
        chunks: chunks.length, mimeType: "text/plain", transport: "turbo-wss",
      }),
    };
    await relay(tx, rx, control(open));
    const received = [];
    for (const [index, chunk] of chunks.entries()) {
      tx.send(framed ? frame(chunk, index) : chunk);
      const incoming = await rx.next("binary");
      received.push(framed ? incoming.subarray(12) : incoming);
    }
    assert.deepEqual(Buffer.concat(received), payload);
    if (framed) {
      await relay(rx, tx, control({ kind: "ack", bytes: payload.length }));
      await relay(tx, rx, control({ kind: "end", i: 0, chunks: chunks.length }));
    }
    await relay(rx, tx, control({ kind: "done", i: 0, bytes: payload.length }));
    await relay(tx, rx, control({ kind: "all-done" }));
    await relay(rx, tx, control({ kind: "all-done", bytes: payload.length }));

    const stats = async () => (await (await call("stats")).json()).transfer_stats.since_start;
    const before = await stats();
    assert.equal(before.ws_payload_bytes, payload.length);
    assert.equal(before.ws_header_bytes, framed ? chunks.length * 12 : 0);
    tx.send(control({ kind: "future-feature" }));
    assert.equal((await tx.next("error")).reason, "invalid-control");
    assert.equal((await tx.closed)[0], 1008);
    await rx.next("peer-left");
    await rx.closed;
    const after = await stats();
    assert.equal(after.ws_payload_bytes, before.ws_payload_bytes);
    assert.equal(after.receiver_reported_bytes, payload.length);
  });
}
