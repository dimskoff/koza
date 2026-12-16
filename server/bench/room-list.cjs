// SPDX-License-Identifier: MPL-2.0
"use strict";

// B08 loopback workload: every room has an independent active WebSocket pair.
// Timing is diagnostic; correctness and complete pagination are assertions.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { once } = require("node:events");
const { WebSocket } = require("ws");
const { apiFixture } = require("../test/api-helper.cjs");

const samples = 45;
const round = (n) => Number(n.toFixed(2));

test("admin list at 20 and 40 rooms backed by independent online pairs", { timeout: 60_000 }, async (t) => {
  const fixture = apiFixture(t);
  const api = await fixture.start();
  const url = api.url.replace(/^http:/, "ws:") + "/signal";
  const headers = { "x-koza-key": fixture.admin };
  const clients = new Set();
  t.after(() => { for (const ws of clients) ws.terminate(); });
  const targets = new Set();

  async function join(payload) {
    const ws = new WebSocket(url);
    clients.add(ws);
    ws.on("close", () => clients.delete(ws));
    await once(ws, "open", { signal: AbortSignal.timeout(6000) });
    const first = once(ws, "message", { signal: AbortSignal.timeout(6000) });
    ws.send(JSON.stringify({ type: "join", ...payload }));
    const [frame] = await first;
    const message = JSON.parse(frame);
    assert.equal(message.type, "joined");
    return message;
  }

  async function add() {
    const response = await api.post("/box/rooms", { files: [{ name: "notes.txt", size: 12 }] });
    assert.equal(response.status, 201);
    const { room: { code }, sender_token: token } = response.body;
    assert.equal((await join({ code, role: "sender", token })).role, "lobby");
    const { peer } = await join({ code, role: "receiver" });
    assert.ok(peer);
    assert.equal((await join({ code, role: "sender", peer, token })).peer, peer);
    targets.add(code);
  }

  async function listPage(query = "") {
    const result = await api.request("/api/v1/box/rooms" + query, { headers });
    assert.equal(result.status, 200);
    for (const item of result.body.items) {
      assert.equal(item.receivers, 1);
      assert.equal(item.sender_online, true);
      assert.equal("sender_token" in item, false);
    }
    assert.equal(result.body.total, targets.size);
    return result.body;
  }

  async function measure() {
    const count = targets.size;
    const stats = (await api.request("/api/v1/stats")).body;
    assert.equal(stats.active_lines, count);
    assert.equal(stats.ws_clients, count * 3);
    for (let i = 0; i < 8; i++) await listPage();
    const latencies = [];
    for (let i = 0; i < samples; i++) {
      const start = performance.now();
      const page = await listPage();
      latencies.push(performance.now() - start);
      assert.equal(page.items.length, count);
      assert.equal(page.next_cursor, null);
    }
    latencies.sort((a, b) => a - b);
    const observed = [];
    let cursor = null;
    do {
      const tail = cursor ? "&cursor=" + encodeURIComponent(cursor) : "";
      const page = await listPage("?limit=7" + tail);
      observed.push(...page.items.map((row) => row.code));
      cursor = page.next_cursor;
    } while (cursor);
    assert.equal(observed.length, count);
    assert.deepEqual(new Set(observed), targets);

    const median = latencies[Math.floor(samples / 2)];
    const p95 = latencies[Math.ceil(samples * 0.95) - 1];
    return { rooms: count, wsClients: count * 3, samples, median, p95 };
  }

  for (let i = 0; i < 20; i++) await add();
  const small = await measure();
  for (let i = 0; i < 20; i++) await add();
  const large = await measure();
  for (const result of [small, large]) {
    const { median, p95, ...population } = result;
    t.diagnostic(JSON.stringify({ ...population, medianMs: round(median), p95Ms: round(p95) }));
  }
  t.diagnostic("doubling room count: median ratio " + round(large.median / small.median) + "x");
  assert.equal(await api.stop(), 0);
});
