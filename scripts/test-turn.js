// SPDX-License-Identifier: MPL-2.0
// Starts a throwaway API and an offline coturn fixture. Never points at a live TURN service.
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { randomBytes } = require("node:crypto");
const { mkdtemp, readFile, realpath, rm } = require("node:fs/promises");
const { basename, dirname, join, resolve } = require("node:path");
const { tmpdir } = require("node:os");
const { parse } = require("yaml");
const { createApp } = require("../server/app");

async function main() {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, "koza-turn-check-"));
  const secret = randomBytes(32).toString("hex");
  const name = "koza-turn-check-" + randomBytes(12).toString("hex");
  let app;
  let docker;
  try {
    app = createApp({ env: {
      KOZA_DATA_DIR: directory, KOZA_GEO_LOOKUP: "0", KOZA_BIND_HOST: "127.0.0.1",
      KOZA_HOST: "localhost", PORT: "0", KOZA_TURN_SECRET: secret,
      KOZA_TURN_URLS: "turn:198.51.100.10:3478?transport=udp,turn:198.51.100.10:3478?transport=tcp",
    } });
    const { port } = await app.listen();
    const base = "http://127.0.0.1:" + port + "/api/v1/";
    async function read(route) {
      const result = await fetch(base + route, { signal: AbortSignal.timeout(3000), redirect: "error" });
      assert.equal(result.status, 200);
      return result.json();
    }
    const [{ turn: first }, { turn: second }, { services }] = await Promise.all([
      read("turn"), read("turn"), read("stats"),
    ]);
    assert.notEqual(first.username, second.username);
    assert.equal(services.turn_ice.ok, null, "startup config alone is not a TURN probe");
    const root = resolve(__dirname, "..");
    const { services: deployment } = parse(await readFile(join(root, "docker-compose.yml"), "utf8"));
    const image = deployment.coturn.image;
    assert.match(image, /^coturn\/coturn:[\w.-]+@sha256:[a-f0-9]{64}$/);
    const container = ["run", "--rm", "-i", "--name", name, "--network", "none",
      "--cap-drop", "ALL", "--cap-add", "NET_ADMIN", "--mount",
      "type=bind,source=" + join(root, "infra", "coturn") + ",target=/fixture,readonly",
      "--entrypoint", "sh", image, "/fixture/check-loopback.sh"];
    docker = spawn("docker", container, {
      stdio: ["pipe", "inherit", "inherit"], windowsHide: true, timeout: 120_000,
    });
    const done = once(docker, "exit");
    docker.stdin.on("error", () => {}); // Failure is reported by the child exit or spawn error.
    docker.stdin.end([secret, first.username, first.credential, second.username, second.credential, ""].join("\n"));
    const [exit, signal] = await done;
    assert.equal(exit, 0, "offline coturn fixture failed: " + (signal || exit));
  } finally {
    if (docker && docker.exitCode !== 0) {
      // Only a test-specific, randomly named container created by this command.
      spawnSync("docker", ["rm", "-f", name], { stdio: "ignore", windowsHide: true, timeout: 5000 });
    }
    await app?.close();
    const target = await realpath(directory);
    assert.equal(dirname(target), parent);
    assert.equal(basename(target), basename(directory));
    await rm(target, { recursive: true, maxRetries: 3, retryDelay: 100 });
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
