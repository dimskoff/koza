// SPDX-License-Identifier: MPL-2.0
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createLimits, createWorkQueue } = require("../limits");

test("fixed-window capacity preserves live limits and resets on the boundary", () => {
  let time = 0;
  const { allow } = createLimits({ maxKeys: 2, now: () => time });
  assert.equal(allow("a", 1, 60_000), true);
  time = 20_000;
  assert.equal(allow("b", 1, 60_000), true);
  assert.equal(allow("c", 1, 60_000), false);
  time = 59_999;
  assert.equal(allow("a", 1, 60_000), false);
  time++;
  assert.equal(allow("c", 1, 60_000), true);
  assert.equal(allow("b", 1, 60_000), false);
});

test("rolling burst counts compact requests and expire individual seconds", () => {
  let time = 0;
  const { hit, sweep } = createLimits({ maxKeys: 2, now: () => time });
  for (let i = 1; i <= 10_000; i++) assert.equal(hit("a"), i);
  time = 15_000;
  assert.equal(hit("a"), 10_001);
  assert.equal(hit("b"), 1);
  assert.equal(hit("c"), null);
  time = 60_000;
  sweep();
  assert.equal(hit("a"), 2);
  assert.equal(hit("b"), 2);
  time = 120_000;
  assert.equal(hit("c"), 1);
});

test("password workers are bounded and release capacity even on failure", async () => {
  const run = createWorkQueue({ concurrency: 1, backlog: 1, busy: () => Error("busy") });
  let release;
  const first = run(() => new Promise((resolve) => { release = resolve; }));
  const second = run(() => { throw Error("synthetic"); });
  await assert.rejects(run(() => 3), /busy/);
  release(1);
  assert.equal(await first, 1);
  await assert.rejects(second, /synthetic/);
  assert.equal(await run(() => 4), 4);
});
