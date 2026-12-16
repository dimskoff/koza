// SPDX-License-Identifier: MPL-2.0
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { apiFixture } = require("./api-helper.cjs");

test("exactly one custom slug survives concurrent creation and abrupt restart", async (t) => {
  const fixture = apiFixture(t);
  const api = await fixture.start();
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) =>
    api.post("/shorten", { slug: "teapot", url: "https://example.com/" + i })));
  const winners = results.filter((r) => r.status === 201);
  assert.equal(winners.length, 1);
  assert.equal(results.filter((r) => r.status === 409).length, 19);
  const room = await api.post("/box/rooms", { files: [{ name: "sample.txt", size: 12 }] });
  assert.equal(room.status, 201);
  await api.stop(true);
  const restarted = await fixture.start();
  assert.equal((await restarted.request("/healthz")).status, 200);
  const dest = await restarted.request("/teapot");
  assert.equal(dest.status, 302);
  assert.equal(dest.headers.get("location"), winners[0].body.link.url);
  const roomPath = "/api/v1/box/rooms/" + room.body.room.code;
  assert.equal((await restarted.request(roomPath)).status, 200);
  assert.equal((await restarted.request(roomPath, {
    method: "DELETE", headers: { "x-koza-token": room.body.sender_token },
  })).status, 200);
  assert.equal(await restarted.stop(), 0);
  const last = await fixture.start();
  assert.equal((await last.request(roomPath)).status, 404);
  assert.equal((await last.request("/api/v1/links/teapot")).body.link.clicks, 1);
  assert.equal(await last.stop(), 0);
});

test("bad legacy data remains byte-identical across degraded startup and shutdown", async (t) => {
  const fixture = apiFixture(t);
  const file = path.join(fixture.dir, "koza.json");
  const damaged = '{"links":';
  fs.writeFileSync(file, damaged);
  const api = await fixture.start();
  assert.equal((await api.request("/livez")).status, 200);
  assert.equal((await api.request("/readyz")).status, 503);
  assert.equal((await api.request("/healthz")).status, 503);
  assert.equal((await api.request("/api/v1/stats")).body.status, "degraded");
  assert.equal((await api.post("/shorten", { url: "example.com" })).status, 503);
  await api.stop();
  assert.equal(fs.readFileSync(file, "utf8"), damaged);
  assert.equal(fs.existsSync(path.join(fixture.dir, "koza.sqlite")), false);
});

test("uncommitted data is never exposed after a failed write", async (t) => {
  const fixture = apiFixture(t);
  const api = await fixture.start();
  assert.equal((await api.post("/shorten", { slug: "first", url: "example.com" })).status, 201);
  await api.makeReadOnly();
  assert.equal((await api.post("/shorten", { slug: "second", url: "example.org" })).status, 503);
  assert.equal((await api.request("/healthz")).status, 503);
  assert.equal((await api.request("/api/v1/stats")).body.services.storage.ok, false);
  await api.stop();
  const restarted = await fixture.start();
  assert.equal((await restarted.request("/api/v1/links/first")).status, 200);
  assert.equal((await restarted.request("/api/v1/links/second")).status, 404);
  assert.equal(await restarted.stop(), 0);
});

test("graceful shutdown during concurrent creates retains every acknowledged link", async (t) => {
  const fixture = apiFixture(t);
  const api = await fixture.start();
  const pending = Array.from({ length: 8 }, (_, n) =>
    api.post("/shorten", {
      slug: "during-shutdown-" + n, url: "https://example.com/" + n, password: "example-only",
    }));
  // Requests not yet admitted may lose their connection or get 503. Begin
  // draining as soon as the first successful HTTP response actually arrives.
  const outcomes = Promise.allSettled(pending);
  const first = await Promise.race(pending);
  assert.equal(first.status, 201);
  assert.equal(await api.stop(), 0);
  const accepted = [];
  for (const result of await outcomes) {
    if (result.status === "rejected") {
      assert.match(result.reason.message, /fetch failed|socket|closed|terminated/i);
      continue;
    }
    if (result.value.status === 201) accepted.push(result.value.body.link);
    else assert.equal(result.value.status, 503);
  }
  assert.ok(accepted.length > 0);
  const restarted = await fixture.start();
  for (const { slug, url } of accepted) {
    const response = await restarted.post("/links/" + slug + "/resolve", { password: "example-only" });
    assert.deepEqual(response.body.decision, { type: "redirect", url });
  }
  assert.equal(await restarted.stop(), 0);
});
