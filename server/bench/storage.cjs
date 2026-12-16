// SPDX-License-Identifier: MPL-2.0
"use strict";

// Opt-in, local-only audit B01 workload. All data belongs to apiFixture's
// disposable loopback process, never an existing instance or KOZA_DATA_DIR.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { apiFixture } = require("../test/api-helper.cjs");

const samples = 45;
const chunk = Buffer.alloc(256 * 1024, 97);
const size = (samples + 2) * chunk.length;
const round = (ms) => Number(ms.toFixed(2));

function seed(dir, count) {
  const links = {};
  for (let i = 0; i < count; i++) {
    const slug = "bench" + i;
    links[slug] = { slug, url: "https://example.com/" + i, clicks: 0, createdAt: i + 1 };
  }
  fs.writeFileSync(path.join(dir, "koza.json"), JSON.stringify({ links, rooms: {} }));
}

async function pair(api, n) {
  const start = performance.now();
  const response = await api.post("/links/bench" + n + "/resolve", { visitId: randomUUID() });
  const health = await api.request("/healthz");
  const elapsed = performance.now() - start;
  assert.equal(response.body.decision?.url, "https://example.com/" + n);
  assert.equal(health.status, 200);
  return elapsed;
}

async function measure(api, count, writer) {
  const latencies = [];
  await api.startTiming();
  for (let i = 0; i < samples; i++) {
    // One upload chunk per measured pair, with the final chunk and EOF
    // held back until the entire document workload has finished.
    if (writer) await writer.write(chunk);
    latencies.push(await pair(api, (i * 7919) % count));
  }
  const loop = await api.stopTiming();
  latencies.sort((a, b) => a - b);
  return {
    count, samples, concurrentHttpBytes: writer ? size : 0,
    pairMedianMs: round(latencies[Math.floor(samples / 2)]),
    pairP95Ms: round(latencies[Math.ceil(samples * 0.95) - 1]),
    pairMaxMs: round(latencies.at(-1)), loopP95Ms: round(loop.p95), loopMaxMs: round(loop.max),
  };
}

async function whileRelaying(api, count) {
  const created = await api.post("/box/rooms", { files: [{ name: "benchmark.bin", size }] });
  assert.equal(created.status, 201);
  const { room, sender_token } = created.body;
  const url = api.url + "/api/v1/box/stream/" + room.code + "/0";
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const signal = AbortSignal.timeout(30_000);
  const received = createHash("sha256");
  let bytes = 0;
  let ready;
  const started = new Promise((resolve) => { ready = resolve; });
  const download = async () => {
    const response = await fetch(url, { signal });
    assert.equal(response.status, 200);
    for await (const part of response.body) {
      bytes += part.length;
      received.update(part);
      ready();
    }
  };
  const upload = async () => {
    const response = await fetch(url, {
      method: "POST", body: readable, duplex: "half", signal, headers: { "x-koza-token": sender_token },
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).bytes, size);
  };
  const workload = async () => {
    await writer.write(chunk);
    await started;
    const metrics = await measure(api, count, writer);
    await writer.write(chunk);
    await writer.close();
    return metrics;
  };
  const [results] = await Promise.all([workload(), upload(), download()]);
  assert.equal(bytes, size);
  const expected = createHash("sha256");
  for (let i = 0; i < samples + 2; i++) expected.update(chunk);
  assert.equal(received.digest("hex"), expected.digest("hex"));
  return results;
}

for (const count of [1000, 10000, 50000]) {
  test("resolve + health at " + count + " links", { timeout: 60_000 }, async (t) => {
    const fixture = apiFixture(t);
    seed(fixture.dir, count);
    const api = await fixture.start();
    assert.equal((await api.request("/api/v1/stats")).body.links_count, count);
    for (let i = 0; i < 5; i++) await pair(api, i);
    t.diagnostic(JSON.stringify(await measure(api, count)));
    t.diagnostic(JSON.stringify(await whileRelaying(api, count)));
    assert.equal((await api.request("/api/v1/stats")).body.redirects, 5 + samples * 2);
    assert.equal(await api.stop(), 0);
  });
}
