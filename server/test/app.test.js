// SPDX-License-Identifier: MPL-2.0
"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readConfig } = require("../config");

function fixture(t) {
  const parent = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(parent, "koza-app-"));
  const apps = [];
  t.after(async () => {
    await Promise.all(apps.map((app) => app.close()));
    assert.equal(fs.realpathSync(directory), directory);
    assert.equal(path.dirname(directory), parent);
    assert.ok(path.basename(directory).startsWith("koza-app-"));
    fs.rmSync(directory, { recursive: true, maxRetries: 3 });
  });
  return function instance(name, now, options = {}) {
    const { createApp } = require("../server");
    const app = createApp({
      env: {
        KOZA_DATA_DIR: path.join(directory, name),
        KOZA_HOST: name + ".example.org",
        KOZA_ROOM_TTL_MS: "10000",
        KOZA_BIND_HOST: "127.0.0.1",
        PORT: "0",
        ...options,
      },
      now,
      log: { log() {}, warn() {}, error() {} },
    });
    apps.push(app);
    return app;
  };
}

async function request(app, route, body) {
  const { port } = await app.listen();
  const response = await fetch("http://127.0.0.1:" + port + "/api/v1/" + route, {
    redirect: "error", signal: AbortSignal.timeout(5000),
    ...(body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  return { status: response.status, data: await response.json() };
}

test("import is inert; two app instances have separate stores, clocks, room expiry and shutdown", async (t) => {
  const signals = ["SIGINT", "SIGTERM", "unhandledRejection"];
  const listeners = () => signals.map((name) => process.listenerCount(name));
  const before = listeners();
  const instance = fixture(t);
  let timeA = Date.parse("2025-03-01T10:00:00Z");
  const timeB = Date.parse("2026-03-01T10:00:00Z");
  const a = instance("alpha", () => timeA);
  const b = instance("beta", () => timeB);
  assert.deepEqual(listeners(), before);
  assert.equal(a.ready(), false);
  assert.equal(b.ready(), false);
  const [addrA, addrB] = await Promise.all([a.listen(), b.listen()]);
  assert.notEqual(addrA.port, addrB.port);
  for (const [app, name, clock] of [[a, "alpha", timeA], [b, "beta", timeB]]) {
    assert.equal(app.ready(), true);
    const result = await request(app, "shorten", { slug: "hello", url: "https://example.com/" + name });
    assert.equal(result.status, 201);
    assert.equal(result.data.link.short_url, "https://" + name + ".example.org/hello");
    assert.equal(Date.parse(result.data.link.created_at), clock);
    const { data: { room } } = await request(app, "box/rooms", { files: [{ name: "test", size: 12 }] });
    assert.equal(Date.parse(room.expires_at), clock + 10_000);
    assert.equal(Date.parse(room.server_time), clock);
    assert.equal((await request(app, "stats")).data.rooms_count, 1);
  }
  timeA += 10_000;
  const statsA = (await request(a, "stats")).data;
  assert.equal(statsA.rooms_count, 0);
  assert.equal(statsA.uptime_seconds, 10);
  assert.equal(statsA.server_time, new Date(timeA).toISOString());
  assert.equal(a.close(), a.close());
  assert.equal(await a.close(), true);
  assert.equal(a.ready(), false);
  await assert.rejects(a.listen(), /closed/);
  const statsB = (await request(b, "stats")).data;
  assert.equal(statsB.rooms_count, 1);
  assert.equal(statsB.uptime_seconds, 0);
  assert.equal((await request(b, "links/hello")).data.link.url, "https://example.com/beta");
  const reopened = instance("alpha", () => timeA);
  assert.equal((await request(reopened, "links/hello")).data.link.url, "https://example.com/alpha");
  assert.deepEqual(listeners(), before);
});

test("failed or interrupted listen releases resources for the next owner", async (t) => {
  const instance = fixture(t);
  const a = instance("primary");
  const { port } = await a.listen();
  const conflict = instance("secondary", Date.now, { PORT: String(port) });
  await assert.rejects(conflict.listen(), { code: "EADDRINUSE" });
  assert.equal(conflict.ready(), false);
  const retry = instance("secondary");
  await retry.listen();
  assert.equal(retry.ready(), true);
  const pending = instance("closing");
  await Promise.all([pending.listen(), pending.close()]);
  assert.equal(pending.ready(), false);
  const unused = instance("unused");
  assert.equal(await unused.close(), true);
  await assert.rejects(unused.listen(), /closed/);
});

test("network lookup is opt-in and invalid TTL values cannot disable expiry", () => {
  assert.equal(readConfig({}).GEO_DISABLED, true);
  assert.equal(readConfig({ KOZA_GEO_LOOKUP: "1" }).GEO_DISABLED, false);
  for (const ttl of ["1h", "0", "-1", "3.5", "9007199254740991"]) {
    assert.equal(readConfig({ KOZA_ROOM_TTL_MS: ttl }).ROOM_TTL_MS, 3_600_000);
  }
});

test("public origin overrides also configure Box, TURN, CORS and destination policy", async (t) => {
  const config = readConfig({ KOZA_BASE_URL: "https://GO.example.test/" });
  assert.equal(config.HOST, "go.example.test");
  assert.equal(config.BOX_HOST, "box.go.example.test");
  assert.deepEqual([...config.CORS_ORIGINS], ["https://go.example.test", "https://box.go.example.test"]);
  assert.equal(config.TURN_URLS[0], "turn:go.example.test:3478?transport=udp");
  assert.equal(readConfig({ KOZA_BOX_HOST: "files.example.test" }).BOX_BASE, "https://files.example.test");
  assert.equal(readConfig({ KOZA_HOST: "[::1]:4000" }).BOX_BASE, "http://box.localhost:4000");
  assert.throws(() => readConfig({ KOZA_BOX_URL: "https://files.example.test/path" }), /origins/);
  const app = fixture(t)("overridden", Date.now, {
    KOZA_BASE_URL: "https://go.example.test", KOZA_BOX_URL: "https://files.example.test:8443",
  });
  for (const url of ["https://go.example.test/foo", "https://files.example.test:8443/bar"]) {
    const result = await request(app, "shorten", { url });
    assert.equal(result.status, 422);
    assert.match(result.data.error, /this service/);
  }
});
