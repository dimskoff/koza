// SPDX-License-Identifier: MPL-2.0
"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { validateRules, firstMatch, deviceOf, osOf, primaryLang } = require("../rules");
const { createGeoLookup, DATACENTER_RE } = require("../geo");

const block = { action: "block" };
const validate = (when) => validateRules([{ when, then: block }], {});
const matches = async (c, ctx) => (await firstMatch(await validate([c]), ctx)) === 0;

test("only explicit empty arrays mean always; invalid shapes and unreachable rules are rejected", async () => {
  for (const bad of [undefined, null, "always", false, {}, 0]) {
    await assert.rejects(() => validate(bad), /rule 1: when/);
  }
  assert.equal((await validate([]))[0].when.length, 0);
  await assert.rejects(() => validateRules([{ when: [], then: block }, { when: [], then: block }], {}), /last/);
  await assert.rejects(() => validate([{ field: "param", op: "is", key: "a", value: 12 }]), /condition 1/);
});

test("whole number and subnet bounds do not silently round, truncate or accept empty values", async () => {
  for (const value of ["", " ", null, undefined, true, [], "1.5", 1.5, "1e2", -1, 1_000_000_001]) {
    await assert.rejects(() => validate([{ field: "visits", op: "gt", value }]), /whole number/);
  }
  for (const value of [0, "0.5", 99.8, 100]) {
    await assert.rejects(() => validate([{ field: "random", op: "lt", value }]), /1 and 99/);
  }
  for (const value of [1, 99]) {
    assert.equal((await validate([{ field: "random", op: "lt", value }]))[0].when[0].value, String(value));
  }
  for (const value of ["10.0.0.0/", "10.0.0.0/1.5", "10.0.0.0/2/0", "10.0.0.0/33", "::/129"]) {
    await assert.rejects(() => validate([{ field: "ip", op: "is", value }]), /rule 1, condition 1/);
  }
  for (const [value, ip] of [["10.0.0.0/8", "10.0.0.10"], ["2001:db8::/32", "2001:db8::f"], ["::/0", "::1"]]) {
    assert.equal(await matches({ field: "ip", op: "is", value }, { ip }), true);
  }
});

test("country rules accept only codes a lookup can return", async () => {
  for (const value of ["USA", "ru, rus", "en-us"]) {
    await assert.rejects(validate([{ field: "country", op: "is_not", value }]), /two-letter/);
  }
  assert.equal((await validate([{ field: "country", op: "is", value: "RU, us" }]))[0].when[0].value, "ru,us");
  await validate([{ field: "language", op: "is", value: "en-us" }]);
});

test("unknown geo data matches neither affirmative nor negative conditions", async (t) => {
  let requests = 0;
  const disabled = createGeoLookup({ disabled: true, readJson: () => { requests++; } });
  t.after(disabled.dispose);
  const geo = () => disabled.lookupIp("1.1.1.1");
  for (const field of ["country", "vpn", "datacenter"]) {
    for (const op of ["is", "is_not"]) {
      const c = { field, op, value: "DE" };
      assert.equal(await matches(c, { geo }), false);
      assert.equal(await matches(c, { geo: () => ({ country: "DE", vpn: true, datacenter: true }) }), op === "is");
      assert.equal(await matches(c, { geo: () => ({ country: "EE", vpn: false, datacenter: false }) }), op === "is_not");
    }
  }
  assert.equal(requests, 0);
});

test("non-public addresses stay local and disposing a pending geo lookup suppresses fallback", async (t) => {
  let requests = 0;
  const service = createGeoLookup({
    disabled: false,
    readJson: (_url, signal) => {
      requests++;
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });
  t.after(service.dispose);
  for (const address of [
    "localhost", "127.0.0.1", "100.64.1.1", "192.0.2.1", "192.168.10.10", "224.1.2.3",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "0:0:0:0:0:0:0:1", "fe80::a%2", "fd00::f", "2001:db8::1",
  ]) assert.equal((await service.lookupIp(address)).source, "none");
  assert.equal(requests, 0);
  const pending = service.lookupIp("2606:4700:4700::1111");
  assert.equal(requests, 1);
  service.dispose();
  assert.equal((await pending).source, "none");
  assert.equal((await service.lookupIp("1.1.1.1")).source, "none");
  assert.equal(requests, 1);
  assert.equal(service.prune(), 0);
});

test("fallback hosting does not imply VPN; coalesced cache expires without another request", async (t) => {
  let now = 100;
  let calls = 0;
  const service = createGeoLookup({
    disabled: false,
    now: () => now,
    readJson: async (url) => {
      calls++;
      if (url.includes("proxycheck.io")) throw new Error("offline fixture");
      return { country_code: "ee", connection: { org: "Example Cloud" } };
    },
  });
  t.after(service.dispose);
  const [a, b] = await Promise.all([service.lookupIp("1.1.1.1"), service.lookupIp("::ffff:1.1.1.1")]);
  assert.equal(calls, 2);
  assert.deepEqual(a, b);
  assert.deepEqual(a, { source: "ipwho.is", country: "EE", datacenter: true, vpn: null });
  assert.equal(service.prune(), 1);
  now += 60 * 60 * 1000;
  assert.equal(service.prune(), 0);
});

test("language weights and approximate device profiles are consistent", () => {
  assert.equal(primaryLang("fr;q=0.1, de-DE;q=0.9, en;q=0.2"), "de-de");
  assert.equal(primaryLang("en-US;q=0, *;q=1"), "");
  assert.equal(primaryLang("fr, de"), "fr");
  assert.equal(deviceOf("Mozilla/5.0 (Android 13; Mobile)"), "mobile");
  assert.equal(deviceOf("Mozilla/5.0 (iPad; CPU OS 16_1)"), "tablet");
  assert.equal(deviceOf("Mozilla/5.0 (Windows NT 10.0)"), "desktop");
  assert.equal(deviceOf("TelegramBot"), "bot");
  for (const ua of ["Mozilla/5.0 (compatible; Discordbot/2.0)", "Slack-ImgProxy (+https://api.slack.com/robots)", "WhatsApp/2.23"]) {
    assert.equal(deviceOf(ua), "bot");
  }
  assert.equal(deviceOf("Mozilla/5.0 (Linux; Android 14; SM-S911B) Chrome/130.0 Mobile Safari/537.36 Telegram-Android/11.3.3 (Samsung)"), "mobile");
  assert.equal(osOf("Mozilla/5.0 (iPhone; CPU iPhone OS)"), "ios");
  assert.equal(deviceOf(""), "");
});

test("network owners that merely resemble a hosting name are not datacenters", () => {
  for (const org of ["COLOMBIA TELECOMUNICACIONES S.A. ESP", "University of Colorado", "Amazonas Telecom", "Lawson Net"]) {
    assert.equal(DATACENTER_RE.test(org), false, org);
  }
  for (const org of ["Amazon.com, Inc.", "AMAZON-02", "AWS EC2", "Colocation America", "ColoCrossing", "Example Colo"]) {
    assert.equal(DATACENTER_RE.test(org), true, org);
  }
});

test("visit boundaries, Unicode, leading zeros and empty parameters are literal", async () => {
  const limit = { field: "visits", op: "gte", value: "100" };
  assert.equal(await matches(limit, { clicks: 99 }), false);
  assert.equal(await matches(limit, { clicks: 100 }), true);
  const check = (op, value, input) => matches({ field: "param", op, key: "src", value }, { query: new URLSearchParams(input) });
  assert.equal(await check("exists", undefined, "src"), true);
  assert.equal(await check("exists", undefined, "src="), true);
  assert.equal(await check("exists", undefined, "other=src"), false);
  assert.equal(await check("is", "001", "src=001&src=1"), true);
  assert.equal(await check("is", "привет", "src=привет"), true);
});
