// SPDX-License-Identifier: MPL-2.0
"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createHash } = require("node:crypto");
const { createProtocol, validJoin, CHUNK, MAX_BINARY } = require("../signal-protocol");
const { validateOffer } = require("../rooms");

const files = [{ name: "notes.txt", size: 3 }, { name: "empty", size: 0 }];
const start = (i) => ({
  type: "xfer", kind: "start", version: 2, i, ...files[i],
  chunkSize: CHUNK, chunks: Math.ceil(files[i].size / CHUNK),
});
const digestOf = (data) => "sha256-v1:" + createHash("sha256").update(data).digest("hex");

test("join contracts keep primary credentials out of receiver lanes", () => {
  const primary = { type: "join", role: "receiver", code: "ABC123", receiverToken: "test" };
  const lane = {
    type: "join-lane", role: "receiver", code: primary.code,
    peer: "0123456789ab", lane: 1, laneToken: "test",
  };
  assert.ok(validJoin(primary, 8));
  assert.ok(validJoin(lane, 8));
  assert.equal(validJoin({ ...lane, password: "example" }, 8), false);
  assert.equal(validJoin({ ...lane, lane: 9 }, 8), false);
  assert.equal(validJoin({ ...primary, version: 3 }, 8), false);
  assert.equal(validJoin({ ...primary, directOnly: "yes" }, 8), false);
});

test("v2 validates role, order, manifest, digest and idempotent final receipt", () => {
  const { control } = createProtocol(files);
  const from = (role) => (msg) => control(role, { type: "xfer", ...msg });
  const tx = from("sender");
  const rx = from("receiver");
  const final = { kind: "all-done", count: files.length, bytes: 3 };
  const complete = { ...final, kind: "complete" };
  assert.equal(rx({ type: "answer", sdp: "demo-answer" }), false);
  assert.ok(tx({ type: "offer", sdp: "demo-offer" }));
  assert.ok(rx({ type: "answer", sdp: "demo-answer" }));
  assert.equal(tx({ kind: "unknown" }), false);
  assert.equal(rx(start(0)), false);
  assert.equal(tx(start(1)), false);
  assert.equal(tx({ ...start(0), size: 4 }), false);
  assert.equal(tx({ ...start(0), chunks: 2 }), false);
  assert.equal(tx(final), false);
  for (const i of [0, 1]) {
    const digest = digestOf(i ? "" : "box");
    const end = { kind: "end", i, chunks: start(i).chunks, digest };
    const done = { kind: "done", i, bytes: 3, digest };
    assert.ok(tx(start(i)));
    assert.ok(tx(start(i)));
    if (!i) {
      assert.ok(rx({ kind: "resend", i, bytes: 0, seqs: [0] }));
      assert.ok(rx({ kind: "ack", bytes: 3 }));
    }
    assert.equal(rx(done), false);
    assert.ok(tx(end));
    assert.ok(tx(end));
    assert.equal(rx({ ...done, digest: digestOf("different") }), false);
    assert.equal(rx({ ...done, bytes: 2 }), false);
    assert.ok(rx(done));
    assert.ok(rx(done));
  }
  assert.equal(rx(final), false);
  assert.equal(tx(complete), false);
  assert.ok(tx(final));
  assert.equal(tx(complete), false);
  assert.ok(rx(final));
  assert.equal(rx(complete), false);
  assert.ok(tx(complete));
  assert.ok(tx(final) && rx(final) && tx(complete));
});

test("raw compatibility is explicit and bounded by the exact size", () => {
  const { control, headerSize } = createProtocol(files);
  const raw = (frame) => ({ type: "ctrl", frame });
  const data = Buffer.from("box");
  assert.equal(headerSize(data), null);
  assert.ok(control("sender", raw({ kind: "start", i: 0, ...files[0] })));
  assert.equal(headerSize(Buffer.alloc(MAX_BINARY + 1)), null);
  assert.equal(headerSize(data), 0);
  assert.equal(headerSize(data), null);
  assert.ok(control("receiver", raw({ kind: "done", i: 0, bytes: 3 })));
});

test("the largest offer fits exactly in unsigned 32-bit sequence numbers", () => {
  const check = (size) => validateOffer({ files: [{ name: "a", size }] },
    { maxFilesPerRoom: 1, minPasswordLength: 4 }, Error);
  const limit = CHUNK * 2 ** 32;
  assert.equal(check(limit).files[0].size, limit);
  assert.throws(() => check(limit + 1));
});
