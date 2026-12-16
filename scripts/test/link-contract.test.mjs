// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { apiFixture } = require("../../server/test/api-helper.cjs");
const { normalizeUrl, validateLink, RuleError, matchSample } = require("../../server/link-contract.js");
const contract = require("../../server/contract.json");
const examples = require("../fixtures/link-examples.json");

test("generated rule types, examples and reference match the public schema", () => {
  execFileSync(process.execPath, [fileURLToPath(new URL("../generate-link-contract.mjs", import.meta.url)), "--check"]);
});

test("shared editor schema and loopback HTTP API agree on every input and reason", async (t) => {
  const api = await apiFixture(t).start();
  const extended = [
    { name: "unencoded Unicode input", input: { url: "example.com/" + "ы".repeat(400) }, status: 201 },
    { name: "URL past limit", input: { url: "x".repeat(contract.maxUrlLength) + ".com" }, status: 400, reason: "invalid url" },
    { name: "condition limit", input: { url: "example.com", rules: [
      { when: Array(contract.maxConditions + 1).fill({ field: "vpn", op: "is" }), then: { action: "block" } },
    ] }, status: 400, reason: "conditions" },
    { name: "rule limit", input: { url: "example.com", rules: Array(contract.maxRules + 1).fill(
      { when: [], then: { action: "block" } },
    ) }, status: 400, reason: "rules" },
  ];
  for (const { name, input, status, reason } of [...examples, ...extended]) {
    const { status: actual, body } = await api.post("/shorten", input);
    assert.equal(actual, status, name + ": " + JSON.stringify(body));
    if (reason) {
      assert.ok(body.error.includes(reason), name);
      assert.throws(() => validateLink(input), (error) =>
        error instanceof RuleError && error.status === actual && error.message === body.error, name);
    } else {
      const parsed = validateLink(input);
      assert.equal(body.link.url, parsed.url, name);
      assert.equal(normalizeUrl(body.link.url, true), parsed.url, name);
      if (parsed.slug) assert.equal(body.link.slug, parsed.slug, name);
      assert.equal(body.link.rules, parsed.rules.length, name);
    }
  }
});

test("editor sample and live API pick identical first matches, including empty and absent parameters", async (t) => {
  const api = await apiFixture(t).start();
  const rules = examples.slice(0, 4).map(({ input }, i) => ({
    when: input.rules[0].when, then: { action: "redirect", url: "https://example.org/rule-" + i },
  }));
  const input = { url: "https://example.com/default", rules };
  const expected = validateLink(input);
  const created = await api.post("/shorten", input);
  assert.equal(created.status, 201);
  for (const [raw, index] of [["src=tg", 0], ["src=привет", 1], ["src=001", 2], ["src=1", 3],
    ["src=001&src=tg", 2], ["src=", 3], ["src", 3], ["another=tg", -1]]) {
    const sample = { query: new URLSearchParams(raw) };
    const first = expected.rules.findIndex((r) => r.when.every((c) => matchSample(c, sample)));
    assert.equal(first, index, raw);
    const resolved = await api.post("/links/" + created.body.link.slug + "/resolve", { query: raw });
    assert.equal(resolved.status, 200);
    assert.equal(resolved.body.decision.url, expected.rules[index]?.then.url ?? input.url, raw);
  }
  assert.equal(matchSample({ field: "country", op: "is", value: "ee" }, {}), null);
});
