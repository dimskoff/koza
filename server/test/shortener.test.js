// SPDX-License-Identifier: MPL-2.0
"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const { apiFixture } = require("./api-helper.cjs");
const { createDestinationPolicy, PolicyUnavailable } = require("../destination-policy");

test("password intent cannot create an open link; conditional and global gates do not conflict", async (t) => {
  const api = await apiFixture(t).start();
  const url = "https://example.com/secure";
  const rules = [{ when: [], then: { action: "password", password: "example-password" } }];
  for (const password of [undefined, "", "   ", "123", null, []]) {
    const r = await api.post("/shorten", { url, requirePassword: true, password });
    assert.equal(r.status, 400);
  }
  assert.equal((await api.post("/shorten", { url, password: "sample-password", rules })).status, 400);
  assert.equal((await api.post("/shorten", { url, rules: [{ when: "always", then: { action: "block" } }] })).status, 400);
  assert.equal((await api.request("/api/v1/stats")).body.links_count, 0);
  const locked = await api.post("/shorten", { url, requirePassword: true, password: "secret" });
  assert.equal(locked.status, 201);
  assert.equal(locked.body.link.password, true);
  assert.equal((await api.request("/api/v1/links/" + locked.body.link.slug)).body.link.url, null);
  const conditional = await api.post("/shorten", { url, rules });
  assert.equal(conditional.status, 201);
  const open = await api.post("/shorten", { url, requirePassword: false });
  assert.equal(open.body.link.password, false);
  const history = await api.post("/links/status", {
    slugs: [locked.body.link.slug, conditional.body.link.slug, "missing-slug", locked.body.link.slug],
  });
  assert.equal(history.body.links.length, 2);
  assert.equal(history.body.links[0].password, true);
  assert.equal(history.body.links[1].rules, true);
  assert.equal("url" in history.body.links[0], false);
});

test("idempotent creation coalesces concurrent retries, survives restart and rejects changed intent", async (t) => {
  const fixture = apiFixture(t);
  const first = await fixture.start();
  const intent = { url: "example.com", idempotencyKey: randomUUID(), password: "sample-password" };
  const pair = await Promise.all([first.post("/shorten", intent), first.post("/shorten", intent)]);
  assert.equal(pair[0].status, 201);
  assert.deepEqual(pair[0].body.link, pair[1].body.link);
  assert.equal(await first.stop(), 0);
  const second = await fixture.start();
  assert.deepEqual((await second.post("/shorten", intent)).body.link, pair[0].body.link);
  assert.equal((await second.post("/shorten", { ...intent, url: "example.org" })).status, 409);
  assert.equal((await second.request("/api/v1/stats")).body.links_count, 1);
});

test("admin list and CLI expose all 101 links once in stable cursor order", async (t) => {
  const fixture = apiFixture(t);
  const links = {};
  for (let i = 0; i < 101; i++) {
    const slug = "sample" + i;
    links[slug] = { slug, url: "https://example.com/" + i, clicks: 0, password: null, createdAt: 12345 };
  }
  fs.writeFileSync(path.join(fixture.dir, "koza.json"), JSON.stringify({ links, rooms: {} }));
  const api = await fixture.start();
  const headers = { "x-koza-key": fixture.admin };
  const listing = (query) => api.request("/api/v1/links" + query, { headers });
  const a = (await listing("")).body;
  assert.equal(a.total, 101);
  assert.equal(a.items.length, 100);
  assert.deepEqual(a.links, a.items);
  const b = (await listing("?cursor=" + a.next_cursor)).body;
  assert.equal(b.items.length, 1);
  assert.equal(b.next_cursor, null);
  assert.deepEqual([...a.items, ...b.items].map((l) => l.slug), Object.keys(links).sort());
  assert.equal((await listing("?limit=0")).status, 400);
  assert.equal((await listing("?cursor=malformed")).status, 400);
  const cli = async (...args) => {
    const { stdout } = await promisify(execFile)(
      process.execPath, [path.join(__dirname, "../../cli/koza.mjs"), "list", ...args],
      { env: { ...process.env, KOZA_URL: api.url, KOZA_ADMIN_KEY: fixture.admin }, timeout: 15_000 },
    );
    return JSON.parse(stdout);
  };
  assert.deepEqual(await cli(), a);
  assert.deepEqual(await cli(a.next_cursor), b);
  assert.deepEqual(await cli("--all"), {
    total: 101, count: 101, items: [...a.items, ...b.items], next_cursor: null,
  });
  await assert.rejects(() => cli("--all", a.next_cursor), /no cursor/);
});

test("blocklist updates keep a verified snapshot until removal and never read files per destination", async (t) => {
  let state = "example.com\n";
  let reads = 0;
  const policy = createDestinationPolicy({
    readFile: async () => {
      reads++;
      if (state instanceof Error) throw state;
      return Buffer.from(state);
    },
  });
  t.after(policy.dispose);
  const check = () => policy.check(["https://example.com", "https://sub.example.com"], AbortSignal.timeout(1000));
  assert.match(await check(), /blocked/);
  assert.match(await check(), /blocked/);
  assert.equal(reads, 1);
  state = Object.assign(new Error("unavailable"), { code: "EACCES" });
  await policy.refresh();
  assert.equal(policy.status().using_previous, true);
  assert.match(await check(), /blocked/);
  state = "not a domain";
  await policy.refresh();
  assert.match(await check(), /blocked/);
  state = Object.assign(new Error("removed"), { code: "ENOENT" });
  await policy.refresh();
  assert.equal(await check(), null);
  assert.equal(policy.status().ok, true);
});

test("configured domains are normalized like the blocklist file", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const policy = createDestinationPolicy({
    configured: ["пример.рф", "dotted.example.", "https://typo.example/"], readFile: async () => Buffer.from(""),
  });
  t.after(policy.dispose);
  for (const host of ["пример.рф", "sub.пример.рф", "dotted.example", "www.dotted.example."]) {
    assert.match(await policy.check(["https://" + host + "/"], AbortSignal.timeout(1000)), /blocked/);
  }
  assert.equal(await policy.check(["https://typo.example/"], AbortSignal.timeout(1000)), null);
  assert.equal(warn.mock.callCount(), 1);
});

test("one deduplicated destination batch uses a deadline and an explicit provider error", async (t) => {
  let calls = 0;
  let mode = "ok";
  const policy = createDestinationPolicy({
    key: "mock", readFile: async () => Buffer.from(""), lookupMs: 100,
    fetchImpl: async (_url, init) => {
      calls++;
      assert.deepEqual(JSON.parse(init.body).threatInfo.threatEntries, [
        { url: "https://example.com/" }, { url: "https://example.org/" },
      ]);
      if (mode === "slow") await delay(5000, undefined, { signal: init.signal });
      return Response.json(mode === "blocked" ? { matches: [{}] } : {});
    },
  });
  t.after(policy.dispose);
  const check = () => policy.check([
    "https://example.com/", "https://example.com/", "mailto:test@example.com", "https://example.org/",
  ], AbortSignal.timeout(1000));
  assert.equal(await check(), null);
  assert.equal(calls, 1);
  mode = "blocked";
  assert.match(await check(), /unsafe/);
  mode = "slow";
  await assert.rejects(check, PolicyUnavailable);
  assert.equal(calls, 3);
});

test("local and special-use literal destinations are never sent to the optional provider", async (t) => {
  let requests = 0;
  const policy = createDestinationPolicy({
    key: "mock", readFile: async () => Buffer.from(""),
    fetchImpl: async () => { requests++; return Response.json({}); },
  });
  t.after(policy.dispose);
  for (const host of ["127.0.0.1", "192.0.2.42", "[::1]", "[fe90::2]", "[2001:db8::1]"]) {
    const outcome = await policy.check(["https://" + host + "/"], AbortSignal.timeout(1000));
    assert.match(outcome, /private or local/);
  }
  assert.equal(requests, 0);
});
