// SPDX-License-Identifier: MPL-2.0
// Exercise the JSON samples shipped in /docs and CLI entry points on a disposable API.
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import support from "./test-support.js";

const { HTTP, post, request, run } = support;
const samples = JSON.parse(readFileSync(new URL("../src/lib/api-samples.json", import.meta.url), "utf8"));

function cli(args, { status = 0, env = {}, bash = false } = {}) {
  const sh = process.platform === "win32" ? join(process.env.ProgramFiles || "C:/Program Files", "Git", "bin", "bash.exe") : "/bin/bash";
  const script = bash ? "cli/koza.sh" : "cli/koza.mjs";
  const result = spawnSync(bash ? sh : process.execPath, [script, ...args], {
    env: { ...process.env, ...env, KOZA_URL: HTTP },
    encoding: "utf8", timeout: 20_000, windowsHide: true,
  });
  assert.equal(result.status, status, result.error?.message || result.stderr);
  return status ? result.stderr.trim() : result.stdout.trim();
}

await run(async () => {
  for (const sample of [samples.shorten, samples.rules]) {
    const response = await post("/api/v1/shorten", sample);
    assert.equal(response.status, 201);
    assert.equal((await response.json()).link.slug, sample.slug);
  }
  const linkPath = "/api/v1/links/" + samples.shorten.slug;
  const inspect = await (await request(linkPath)).json();
  assert.equal(inspect.link.url, null);
  const unlock = await (await post(linkPath + "/unlock", { password: samples.shorten.password })).json();
  assert.equal(unlock.url, samples.shorten.url);
  const resolution = await post("/api/v1/links/" + samples.rules.slug + "/resolve", samples.resolve);
  assert.equal((await resolution.json()).decision.url, samples.rules.rules[0].then.url);
  const created = await post("/api/v1/box/rooms", samples.room);
  assert.equal(created.status, 201);
  const { room, sender_token: token } = await created.json();
  const path = "/api/v1/box/rooms/" + room.code;
  const publicView = await (await request(path)).json();
  assert.deepEqual(publicView.room.files, []);
  const unlocked = await (await post(path + "/unlock", { password: samples.room.password })).json();
  assert.deepEqual(unlocked.room.files, samples.room.files);
  assert.ok(unlocked.receiver_token);
  const deletion = await request(path, { method: "DELETE", headers: { "x-koza-token": token } });
  assert.equal((await deletion.json()).deleted, true);

  const target = "https://news.ycombinator.com/";
  const link = JSON.parse(cli(["shorten", target, "hnews"]));
  assert.equal(link.link.slug, "hnews");
  assert.equal(JSON.parse(cli(["info", "hnews"])).link.url, target);
  assert.equal(cli(["open", "hnews"]), target);
  assert.match(cli(["shorten", target, "hi"], { status: 1 }), /HTTP 400/);
  assert.match(cli(["info", "missing-docs-example"], { status: 1 }), /HTTP 404/);
  if (process.env.KOZA_ADMIN_KEY) {
    assert.ok(JSON.parse(cli(["list"])).links.some((item) => item.slug === "hnews"));
    assert.equal(JSON.parse(cli(["burn", "hnews"])).deleted, true);
  }
  const reservation = JSON.parse(cli(["room"]));
  assert.ok(reservation.room.reserved);
  const close = cli(["close", reservation.room.code], { env: { KOZA_SENDER_TOKEN: reservation.sender_token } });
  assert.equal(JSON.parse(close).deleted, true);
  if (process.platform !== "win32" || existsSync(join(process.env.ProgramFiles || "C:/Program Files", "Git", "bin", "bash.exe"))) {
    assert.equal(JSON.parse(cli(["stats"], { bash: true })).status, "operational");
  }
  console.log("Examples PASS: /docs payloads, private offers, CLI, shell wrapper and 4xx exit codes");
});
