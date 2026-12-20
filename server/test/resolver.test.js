// SPDX-License-Identifier: MPL-2.0
"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID, scryptSync } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { apiFixture } = require("./api-helper.cjs");
const { startBox } = require("./box-fixture");
const { createResolver } = require("../resolver");

const url = "https://example.com/destination";
const block = { action: "block", text: "Closed" };
const notice = { action: "notice", text: "Continue?" };
const counters = async (api, slug) => {
  const { clicks, visits, notices } = (await api.request("/api/v1/links/" + slug)).body.link;
  return { clicks, visits, notices };
};
function seed(fixture, slug, link) {
  fs.writeFileSync(path.join(fixture.dir, "koza.json"), JSON.stringify({
    rooms: {}, links: { [slug]: { slug, url, createdAt: 12345, clicks: 0, ...link } },
  }));
}

test("last exact visit is granted once, independently of /hit and across restarts", async (t) => {
  const fixture = apiFixture(t);
  seed(fixture, "limited", {
    clicks: 99, rules: [{ when: [{ field: "visits", op: "gte", value: "100" }], then: block }],
  });
  const api = await fixture.start();
  assert.equal((await api.post("/links/limited/hit")).body.clicks, 100);
  const open = (visitId) => api.post("/links/limited/resolve", { visitId });
  const keys = Array.from({ length: 10 }, () => randomUUID());
  const results = await Promise.all(keys.map(open));
  const types = results.map((r) => r.body.decision.type);
  assert.equal(types.filter((type) => type === "redirect").length, 1);
  assert.equal(types.filter((type) => type === "block").length, 9);
  const winner = keys[types.indexOf("redirect")];
  assert.equal((await open(winner)).body.decision.url, url);
  assert.equal((await api.request("/limited")).status, 403);
  assert.deepEqual(await counters(api, "limited"), { clicks: 101, visits: 100, notices: 0 });
  assert.equal(await api.stop(), 0);
  const next = await fixture.start();
  assert.equal((await next.request("/limited")).status, 403);
  assert.deepEqual(await counters(next, "limited"), { clicks: 101, visits: 100, notices: 0 });
});

test("opening retries deduplicate, but distinct visits sharing one IP exceed the analytics quota", async (t) => {
  const api = await apiFixture(t).start();
  assert.equal((await api.post("/shorten", { slug: "plain", url })).status, 201);
  const visitId = randomUUID();
  const open = (data) => api.post("/links/plain/resolve", data);
  const double = await Promise.all([open({ visitId }), open({ visitId })]);
  assert.deepEqual(double[0].body.decision, { type: "redirect", url });
  assert.deepEqual(double[0].body, double[1].body);
  assert.equal((await open({ visitId, query: "changed" })).status, 409);
  assert.equal((await open({ visitId: "short" })).status, 400);
  for (let i = 0; i < 34; i++) {
    assert.equal((await open({ visitId: randomUUID() })).body.decision.type, "redirect");
  }
  assert.deepEqual(await counters(api, "plain"), { clicks: 35, visits: 35, notices: 0 });
});

test("notices withhold the URL, count a display once and require explicit, idempotent continuation", async (t) => {
  const fixture = apiFixture(t);
  const api = await fixture.start();
  const body = { slug: "terms-test", url, rules: [{ when: [], then: notice }] };
  assert.equal((await api.post("/shorten", body)).status, 201);
  const open = (input, headers) => api.post("/links/terms-test/resolve", input, headers);
  const visitId = randomUUID();
  const first = (await open({ visitId })).body.decision;
  assert.equal(first.type, "notice");
  assert.ok(first.token);
  assert.equal("url" in first, false);
  assert.deepEqual((await open({ visitId })).body.decision, first);
  const { token } = first;
  assert.equal((await open({ token, confirm: false })).status, 400);
  assert.equal((await open({ token, confirm: true }, { "user-agent": "OtherClient" })).status, 410);
  assert.deepEqual(await counters(api, body.slug), { clicks: 0, visits: 0, notices: 1 });
  const continued = await Promise.all([open({ token, confirm: true }), open({ token, confirm: true })]);
  for (const result of continued) assert.deepEqual(result.body.decision, { type: "redirect", url });
  assert.deepEqual(await counters(api, body.slug), { clicks: 1, visits: 1, notices: 1 });
  const direct = (await api.request("/terms-test")).body;
  assert.equal("url" in direct, false);
  assert.equal(direct.notice, notice.text);
  assert.ok(direct.token);
  assert.equal((await api.request("/api/v1/links/terms-test", {
    method: "DELETE", headers: { "x-koza-key": fixture.admin },
  })).status, 200);
  assert.equal((await api.post("/shorten", body)).status, 201);
  assert.equal((await open({ token: direct.token, confirm: true })).status, 410);
  assert.deepEqual(await counters(api, body.slug), { clicks: 0, visits: 0, notices: 0 });
});

test("legacy links with two distinct password stages can be completed without recounting", async (t) => {
  const fixture = apiFixture(t);
  const hash = (password) => {
    const salt = "0123456789abcdef";
    return { kind: "scrypt", salt, hash: scryptSync(password, salt, 16).toString("hex") };
  };
  seed(fixture, "legacy", {
    password: hash("first-demo"),
    rules: [{ when: [], then: { action: "password", password: hash("second-demo") } }],
  });
  const api = await fixture.start();
  const open = async (data) => (await api.post("/links/legacy/resolve", data)).body.decision;
  const first = await api.request("/legacy");
  assert.equal(first.status, 403);
  const second = await open({ token: first.body.token, password: "first-demo" });
  assert.equal(second.type, "password");
  assert.notEqual(first.body.token, second.token);
  assert.deepEqual(await counters(api, "legacy"), { clicks: 0, visits: 0, notices: 0 });
  const resume = { token: second.token, password: "second-demo" };
  assert.deepEqual(await open(resume), { type: "redirect", url });
  assert.deepEqual(await open(resume), { type: "redirect", url });
  assert.equal((await open({ token: second.token })).type, "password");
  assert.deepEqual(await counters(api, "legacy"), { clicks: 1, visits: 1, notices: 0 });
});

test("direct GET and resolve see empty, repeated and Unicode query parameters without truncation", async (t) => {
  const api = await apiFixture(t).start();
  const rules = [
    { when: [{ field: "param", op: "exists", key: "sale" }], then: block },
    { when: [{ field: "param", op: "is", key: "tag", value: "привет" }], then: block },
  ];
  assert.equal((await api.post("/shorten", { slug: "query-test", url, rules })).status, 201);
  const compare = async (query, expected) => {
    const result = await api.post("/links/query-test/resolve", { query });
    const direct = await api.request("/query-test?" + query);
    assert.equal(result.body.decision.type, expected);
    assert.equal(direct.status, expected === "block" ? 403 : 302);
  };
  for (const query of ["sale", "sale=", "sale=1&sale=", "long=" + "a".repeat(2500) + "&sale",
    new URLSearchParams([["tag", "привет"], ["tag", "later"]]).toString()]) {
    await compare(query, "block");
  }
  await compare("tag=first&tag=second", "redirect");
  await compare("other=sale", "redirect");
  const long = "a".repeat(8193);
  assert.equal((await api.post("/links/query-test/resolve", { query: long })).status, 414);
  assert.equal((await api.request("/query-test?" + long)).status, 414);
  assert.equal((await api.post("/links/query-test/resolve", { query: {} })).status, 400);
});

test("direct redirects escape Unicode app links instead of failing after counting the visit", async (t) => {
  const { post, base } = await startBox(t);
  const { link } = await (await post("shorten", { url: "tg://resolve?text=привет%20мир" })).json();
  const response = await fetch(base + "/" + link.slug, { redirect: "manual" });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "tg://resolve?text=" + encodeURIComponent("привет") + "%20" + encodeURIComponent("мир"));
});

test("one opening freezes random, geographic and burst inputs; retries expire and do not spend a second slot", async (t) => {
  let time = 0, samples = 0, bursts = 0, lookups = 0, visits = 0;
  const link = {
    id: 1, url, slug: "sample", rules: [
      { when: [{ field: "ip_burst", op: "gt", value: "1" }], then: block },
      { when: [{ field: "country", op: "is", value: "ee" }, { field: "random", op: "lt", value: "50" }],
        then: { action: "password", password: "fixture" } },
      { when: [], then: block },
    ],
  };
  const store = {
    visitCount: () => visits,
    visit: (_id, previous) => {
      assert.equal(previous, visits);
      visits++;
      return true;
    },
  };
  const resolver = createResolver({
    getStore: () => store, verifyPass: (a, b) => a === b,
    clientIp: () => "127.0.0.1", bumpBurst: () => ++bursts,
    lookupIp: async () => { lookups++; return { country: "EE" }; },
    now: () => time, random: () => ++samples === 1 ? 0.1 : 0.9,
    HttpError: class extends Error {
      constructor(status, message) { super(message); this.status = status; }
    },
  });
  t.after(resolver.dispose);
  const open = (body) => resolver.resolveLink(link, { headers: {} }, body);
  const intent = { visitId: randomUUID() };
  const [first, retry] = await Promise.all([open(intent), open(intent)]);
  assert.deepEqual(first, retry);
  assert.equal(first.type, "password");
  const { token } = first;
  const wrong = await open({ token, password: "not-it" });
  assert.deepEqual(wrong, { type: "password", token, wrong: true });
  const attempt = { token, password: "fixture" };
  const [a, b] = await Promise.all([open(attempt), open(attempt)]);
  assert.deepEqual(a, { type: "redirect", url });
  assert.deepEqual(a, b);
  assert.deepEqual({ samples, bursts, lookups, visits }, { samples: 1, bursts: 1, lookups: 1, visits: 1 });
  time += 5 * 60_000;
  await assert.rejects(() => open(attempt), { status: 410 });
  assert.equal(visits, 1);
});
