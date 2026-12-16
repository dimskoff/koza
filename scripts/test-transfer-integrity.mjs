// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { buildZip, uniqueNames } from "../src/components/box/zip.ts";
import test from "node:test";
import { SpeedMeter } from "../src/components/box/transfer-metrics.ts";
import { atRoomExpiry, lifetimeLabel, roomDeadline } from "../src/components/box/room-lifetime.ts";
import contract from "../server/contract.json" with { type: "json" };
import rooms from "../server/rooms.js";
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

test("the Box client and the room API agree on file names and offer limits", () => {
  const file = (name) => ({ name, size: 0 });
  const allowed = Array.from({ length: contract.maxFilesPerRoom }, (_, i) => file("№" + i + " 📂"));
  allowed[0] = file("x".repeat(contract.maxFileNameLength));
  const api = (files) => rooms.validateOffer({ files }, contract, Error).files;
  assert.deepEqual(freezeManifest(allowed), api(allowed));
  for (const files of [[], [...allowed, file("extra")], ...[
    ".", "..", "  ", "x".repeat(contract.maxFileNameLength + 1), "line\nbreak", "a\u0085b", "\ud800",
  ].map((name) => [file(name)])]) {
    assert.throws(() => api(files));
    assert.throws(() => freezeManifest(files));
  }
});

test("configured lifetimes and shared expiry stay accurate on skewed device clocks", () => {
  assert.equal(lifetimeLabel(600_000), "10 minutes");
  assert.equal(lifetimeLabel(7_200_000), "2 hours");
  assert.equal(lifetimeLabel(3_601_500), "1 hour 1 second 500 milliseconds");
  for (const value of [undefined, null, "600000", 0, -1, NaN, 0.5]) assert.throws(() => lifetimeLabel(value));
  const then = "2026-12-16T08:00:00.000Z";
  const end = "2026-12-16T08:10:00.000Z";
  for (const local of [1_000, 10_000_000]) {
    assert.deepEqual(roomDeadline(end, then, local), { expiresAt: Date.parse(end), deadline: local + 600_000 });
    assert.equal(roomDeadline(end, end, local).deadline, local);
  }
  assert.equal(roomDeadline(end, undefined, 0).deadline, Date.parse(end));
  assert.throws(() => roomDeadline(undefined, then));
  assert.throws(() => roomDeadline(end, "invalid"));
});

test("closing or replacing a room cancels its expiry callback", async () => {
  let expired = 0;
  const cancel = atRoomExpiry(Date.now() - 1, () => { expired++; });
  cancel();
  cancel();
  await new Promise((resolve) => atRoomExpiry(Date.now() - 1, () => { expired++; resolve(); }));
  assert.equal(expired, 1);
});

test("ZIP entries have disjoint portable names, correct offsets, contents and CRC", async () => {
  const names = ["a.txt", "a.txt", "a (1).txt", "A.TXT", "ä.txt", "a\u0308.txt", "con.txt", "../", "x".repeat(255), "x".repeat(255)];
  const entries = names.map((name, i) => ({ name, blob: new Blob(["payload " + i]) }));
  const expected = uniqueNames(names);
  assert.equal(new Set(expected.map((s) => s.normalize("NFC").toLowerCase())).size, names.length);
  assert.equal(expected[0], "a.txt");
  assert.equal(expected[1], "a (1).txt");
  const bytes = Buffer.from(await (await buildZip(entries)).arrayBuffer());
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50);
  assert.equal(bytes.readUInt16LE(end + 10), names.length);
  let at = bytes.readUInt32LE(end + 16);
  for (let i = 0; i < names.length; i++) {
    assert.equal(bytes.readUInt32LE(at), 0x02014b50);
    const length = bytes.readUInt16LE(at + 28);
    assert.ok(length <= 255);
    assert.equal(bytes.toString("utf8", at + 46, at + 46 + length), expected[i]);
    const local = bytes.readUInt32LE(at + 42);
    assert.equal(bytes.readUInt32LE(local), 0x04034b50);
    const start = local + 30 + length;
    const data = bytes.subarray(start, start + bytes.readUInt32LE(at + 24));
    assert.equal(data.toString(), "payload " + i);
    assert.equal(crc32(data), bytes.readUInt32LE(at + 16));
    at += 46 + length;
  }
  assert.equal(at, end);
});

test("ZIP cancellation interrupts a partial read and returns no download", async () => {
  const abort = new AbortController();
  await assert.rejects(buildZip([{ name: "test.bin", blob: new Blob([new Uint8Array(2 ** 20)]) }], {
    signal: abort.signal, onProgress: () => abort.abort(),
  }), { name: "AbortError" });
});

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

test("storage exhaustion at open, write or close gives an actionable error, not success", async () => {
  for (const stage of ["open", "write", "close"]) {
    const maybeFull = async (when) => {
      if (stage === when) throw new DOMException("Browser quota", "QuotaExceededError");
    };
    const handle = {
      async createWritable() {
        await maybeFull("open");
        return { write: () => maybeFull("write"), close: () => maybeFull("close"), async abort() {} };
      },
      async getFile() { assert.fail("a failed write must never publish a result"); },
    };
    await assert.rejects(async () => {
      const sink = await diskSink(handle);
      try { await sink.write(new ArrayBuffer(1)); await sink.commit(); }
      finally { await sink.abort(); }
    }, /Not enough storage.*another destination/);
  }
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
