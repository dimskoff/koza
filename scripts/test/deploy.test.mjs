// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

const contents = (name) => readFileSync(new URL("../../" + name, import.meta.url), "utf8");
const services = (file) => parse(contents(file), { merge: true }).services;

test("production stacks do not expose internal ports and have matching external options", () => {
  const local = services("docker-compose.yml");
  const remote = services("infra/dokploy-compose.yml");
  for (const stack of [local, remote]) {
    assert.equal(stack.api.ports, undefined);
    assert.equal(stack.web.ports, undefined);
    assert.ok(stack.api.environment.KOZA_CORS_ORIGINS);
    assert.equal(stack.api.environment.KOZA_BOX_HOST, stack.web.environment.KOZA_BOX_HOST);
    assert.deepEqual(stack.coturn.profiles, ["turn"]);
    assert.deepEqual(stack.coturn.entrypoint, ["sh", "/etc/coturn/start-koza.sh"]);
    assert.equal(stack.web.environment.KOZA_TURN_SECRET, undefined);
  }
  for (const key of ["KOZA_API_PORT", "KOZA_SIGNAL_URL", "KOZA_STUN_URLS", "KOZA_EXTERNAL_ASSETS", "KOZA_LOCAL_ICE_ONLY"]) {
    assert.ok(local.web.environment[key]?.includes(key), key);
    assert.equal(local.web.environment[key], remote.web.environment[key], key);
  }
  assert.ok(local.web.environment.KOZA_BOX_HOST.includes("KOZA_HOST"));
  assert.ok(local.web.environment.KOZA_HOST.includes("KOZA_WEB_PORT"));
  for (const service of Object.values(services("docker-compose.override.yml"))) {
    assert.ok(service.ports.every((port) => port.startsWith("127.0.0.1:")));
  }
});

test("TURN stays below the port ceiling and rejects missing or short secrets before startup", (t) => {
  const config = contents("infra/coturn/turnserver.conf");
  const setting = (key) => Number(new RegExp("^" + key + "=(\\d+)$", "m").exec(config)[1]);
  assert.ok(setting("total-quota") < setting("max-port") - setting("min-port") + 1);
  assert.ok(setting("user-quota") <= setting("total-quota"));
  const sh = process.platform === "win32" ? join(process.env.ProgramFiles || "C:/Program Files", "Git", "bin", "bash.exe") : "/bin/sh";
  if (!existsSync(sh)) return t.skip("POSIX shell not installed");
  const script = "infra/coturn/start.sh";
  assert.equal(spawnSync(sh, ["-n", script]).status, 0);
  for (const secret of ["", "short"]) {
    const result = spawnSync(sh, [script], {
      env: { ...process.env, KOZA_TURN_SECRET: secret, KOZA_TURN_REALM: "example.test" },
      encoding: "utf8", timeout: 5000,
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /TURN_SECRET|random TURN secret/);
  }
});

test("the web build imports the public contract and copies standalone assets just once", () => {
  const docker = contents("Dockerfile");
  const version = JSON.parse(contents("package.json")).packageManager.split("@")[1];
  assert.ok(docker.includes("oven/bun:" + version + "-alpine"));
  assert.match(docker, /bun install --frozen-lockfile/);
  assert.match(contents(".dockerignore"), /^!server\/contract\.json$/m);
  assert.match(contents(".dockerignore"), /^!scripts\/prepare-standalone\.mjs$/m);
  assert.match(contents("server/Dockerfile"), /COPY \*\.js contract\.json/);
  assert.match(contents("server/Dockerfile"), /\/healthz/);
});
