// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { SpeedMeter } from "../src/components/box/transfer-metrics.ts";
import {
  CHUNK_SIZE,
  MAX_IN_FLIGHT,
  ContentDigest,
  IncomingFile,
  chunkCountOf,
  diskSink,
  freezeManifest,
} from "../src/components/box/transfer-integrity.ts";

const checksum = (data) => "sha256-v1:" + createHash("sha256").update(data).digest("hex");
const noop = () => {};

test("speed uses useful progress, drops to zero after idle and excludes preflight time", () => {
  const meter = new SpeedMeter();
  assert.equal(meter.duration, 0);
  assert.equal(meter.push(0, 0), 0);
  assert.equal(meter.push(1000, 10_000), 0);
  assert.equal(meter.duration, 0);
  assert.equal(meter.push(5000, 11_000), 4000);
  assert.equal(meter.push(5000, 14_000), 0);
  assert.equal(meter.rate(22_000), 0);
  assert.equal(meter.duration, 1000);
  assert.equal(meter.push(8000, 23_000), 0);
  assert.equal(meter.push(10000, 24_000), 2000);
});

function fixture(size, sink) {
  const name = "sample.bin";
  const meta = { name, size };
  const bytes = Uint8Array.from({ length: size }, (_, i) => (i * 13 + 19) & 255);
  const chunks = chunkCountOf(size);
  const get = (seq) => bytes.slice(seq * CHUNK_SIZE, (seq + 1) * CHUNK_SIZE).buffer;
  return {
    entry: new IncomingFile(meta, sink), bytes, get,
    start: { ...meta, chunks, version: 2, chunkSize: CHUNK_SIZE },
    end: { chunks, digest: checksum(bytes) },
  };
}

test("a manifest is detached, ordered and immutable, including metadata", () => {
  const source = [{ name: "one", size: 12 }];
  const manifest = freezeManifest(source);
  source[0].name = "two";
  source.push({ name: "three", size: 0 });
  assert.deepEqual(manifest, [{ name: "one", size: 12 }]);
  assert.throws(() => { manifest[0].size = 120; }, TypeError);
  for (const files of [[], [{ name: "", size: 0 }], [{ name: "a", size: 1.5 }],
    Array.from({ length: 13 }, () => ({ name: "file", size: 2 }))]) {
    assert.throws(() => freezeManifest(files));
  }
});

for (const length of [0, 1, CHUNK_SIZE - 1, CHUNK_SIZE, CHUNK_SIZE + 1, 2 * CHUNK_SIZE + 3]) {
  test("out-of-order, duplicate and early data verified once, length " + length, async () => {
    const { entry, start, end, get, bytes } = fixture(length);
    let received = 0;
    const onProgress = (delta) => { received += delta; };
    for (let seq = start.chunks - 1; seq >= 0; --seq) {
      entry.enqueue(seq, get(seq));
      entry.enqueue(seq, get(seq));
    }
    assert.equal(await entry.drain(onProgress), undefined);
    assert.equal(received, 0);
    entry.start(start);
    assert.equal(await entry.drain(onProgress), undefined);
    entry.end(end);
    const result = await entry.drain(onProgress);
    assert.equal(result.size, length);
    assert.equal(received, length);
    assert.equal(result.digest, end.digest);
    assert.deepEqual(new Uint8Array(await result.blob.arrayBuffer()), bytes);
    assert.equal(await entry.drain(onProgress), undefined);
  });
}

test("metadata, final chunk length and SHA-256 must all match", async () => {
  const { entry, start, end, get } = fixture(CHUNK_SIZE + 1);
  assert.throws(() => entry.start({ ...start, name: "other.bin" }));
  assert.throws(() => entry.start({ ...start, size: start.size + 1 }));
  assert.throws(() => entry.start({ ...start, chunkSize: 64 * 1024 }));
  entry.start(start);
  assert.throws(() => entry.enqueue(0, new ArrayBuffer(4)));
  assert.throws(() => entry.enqueue(1, new ArrayBuffer(2)));
  assert.throws(() => entry.enqueue(2, new ArrayBuffer(1)));
  assert.throws(() => entry.end({ ...end, chunks: 1 }));
  entry.enqueue(0, get(0));
  entry.end(end);
  assert.equal(await entry.drain(noop), undefined);
  const last = get(1);
  new Uint8Array(last)[0] ^= 1;
  entry.enqueue(1, last);
  await assert.rejects(entry.drain(noop), /verification failed/);
});

test("incremental digest matches an independent SHA-256 with split and empty updates", () => {
  const data = Uint8Array.from({ length: 160_001 }, (_, i) => i & 255);
  const digest = new ContentDigest();
  for (let offset = 0; offset < data.length; offset += 4073) {
    digest.update(data.slice(offset, offset + 4073).buffer);
    digest.update(new ArrayBuffer(0));
  }
  assert.equal(digest.finish(), checksum(data));
});

test("an early gap cannot acknowledge unconsumed bytes or grow the receive window", async () => {
  const limit = Math.ceil(MAX_IN_FLIGHT / CHUNK_SIZE);
  const entry = new IncomingFile({ name: "sample.bin", size: (limit + 10) * CHUNK_SIZE });
  entry.start({ name: entry.name, size: entry.size, version: 2, chunks: entry.expected, chunkSize: CHUNK_SIZE });
  const part = new ArrayBuffer(CHUNK_SIZE);
  for (let i = 1; i < entry.expected; i++) entry.enqueue(i, part);
  await entry.drain(() => assert.fail("gap must stop ACKs"));
  assert.equal(entry.chunksMap.size, limit - 1);
  assert.equal(entry.received, 0);
  entry.enqueue(0, part);
  await entry.drain(noop);
  assert.equal(entry.received, CHUNK_SIZE * limit);
  assert.equal(entry.chunksMap.size, 0);
});

test("disk output commits once after verification and reports the actual saved file", async () => {
  const writes = [];
  let commits = 0;
  const sink = await diskSink({
    async createWritable() {
      return {
        async write(part) { writes.push(part); },
        async close() { commits++; },
        async abort() { assert.fail("verified file should commit"); },
      };
    },
    async getFile() { return new Blob(writes); },
  });
  const { entry, start, end, get, bytes } = fixture(CHUNK_SIZE + 2, sink);
  entry.start(start);
  entry.enqueue(1, get(1));
  assert.equal(await entry.drain(noop), undefined);
  assert.equal(writes.length, 0);
  entry.enqueue(0, get(0));
  await entry.drain(noop);
  assert.equal(commits, 0);
  entry.end(end);
  const result = await entry.drain(noop);
  assert.equal(result.saved, true);
  assert.equal(commits, 1);
  assert.deepEqual(new Uint8Array(await result.blob.arrayBuffer()), bytes);
});

test("a slow output applies backpressure, deduplicates writes and aborts once", async () => {
  let resume;
  let aborts = 0;
  let writes = 0;
  const sink = {
    write() { writes++; return new Promise((resolve) => { resume = resolve; }); },
    async commit() { assert.fail("cancelled stream must not commit"); },
    async abort() { aborts++; },
  };
  const { entry, start, end, get } = fixture(1, sink);
  entry.start(start);
  entry.enqueue(0, get(0));
  const pending = entry.drain(() => assert.fail("no ACK before write"));
  entry.enqueue(0, get(0));
  entry.end(end);
  await entry.drain(noop);
  assert.equal(entry.received, 0);
  entry.abort();
  entry.abort();
  resume();
  assert.equal(await pending, undefined);
  assert.equal(writes, 1);
  assert.equal(aborts, 1);
});

test("failed output or checksum does not commit", async () => {
  for (const full of [true, false]) {
    let commits = 0;
    const sink = {
      async write() { if (full) throw new Error("storage full"); },
      async commit() { commits++; },
      async abort() {},
    };
    const { entry, start, end, get } = fixture(1, sink);
    entry.start(start);
    entry.end({ ...end, digest: checksum(new Uint8Array(0)) });
    entry.enqueue(0, get(0));
    await assert.rejects(entry.drain(noop), full ? /storage full/ : /verification failed/);
    entry.abort();
    assert.equal(commits, 0);
  }
});
