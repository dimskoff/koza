// SPDX-License-Identifier: MPL-2.0
// Starts isolated fixtures, not a user's existing dev server, secrets or database.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { randomBytes } = require("node:crypto");
const { mkdtemp, rm, realpath } = require("node:fs/promises");
const { createServer } = require("node:net");
const { tmpdir } = require("node:os");
const { basename, dirname, join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const root = resolve(__dirname, "..");
const host = "127.0.0.1";
const children = new Set();
const browser = process.argv.includes("--browser");
const env = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => !/^(?:KOZA_|E2E_|PORT$|HOSTNAME$)/i.test(name)));
env.NEXT_TELEMETRY_DISABLED = "1";

async function availablePort() {
  const listener = createServer();
  listener.listen(0, host);
  await once(listener, "listening");
  const { port } = listener.address();
  listener.close();
  await once(listener, "close");
  return port;
}

function launch(script, overrides = {}, timeout = 0) {
  const child = spawn(process.execPath, [script], {
    cwd: root, env: { ...env, ...overrides }, stdio: "inherit", timeout, windowsHide: true,
  });
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

async function run(script, overrides = {}) {
  const child = launch(script, overrides, 180_000);
  const [code, signal] = await once(child, "exit");
  assert.equal(code, 0, script + " failed: " + (signal || code));
}

async function ready(service, url) {
  const deadline = Date.now() + 30_000;
  do {
    if (service.exitCode !== null || service.signalCode) throw new Error("Local server exited before readiness");
    try {
      const result = await fetch(url, { signal: AbortSignal.timeout(1500), redirect: "manual" });
      await result.body?.cancel();
      if (result.ok) return;
    } catch (error) {
      if (error.cause?.code !== "ECONNREFUSED" && error.name !== "TimeoutError") throw error;
    }
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error("Local server readiness timed out: " + url);
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode) return;
  const exited = once(child, "exit");
  const force = setTimeout(() => child.kill("SIGKILL"), 5000);
  child.kill();
  try { await exited; } finally { clearTimeout(force); }
}

async function main() {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, "koza-fixture-"));
  const interrupt = () => {
    process.exitCode = 1;
    for (const child of children) child.kill();
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    const apiPort = await availablePort();
    let webPort;
    do { webPort = await availablePort(); } while (webPort === apiPort);
    const api = "http://" + host + ":" + apiPort;
    const site = "http://localhost:" + webPort;
    const box = "http://" + host + ":" + webPort;
    Object.assign(env, {
      KOZA_HTTP: api,
      KOZA_SIGNAL: "ws://" + host + ":" + apiPort + "/signal",
      KOZA_API_URL: api, KOZA_API_PORT: String(apiPort),
      KOZA_HOST: new URL(site).host, KOZA_BOX_HOST: new URL(box).host,
      KOZA_BASE_URL: site, KOZA_BOX_URL: box, KOZA_GEO_LOOKUP: "0",
      KOZA_LOCAL_ICE_ONLY: "1", KOZA_EXTERNAL_ASSETS: "0", KOZA_STUN_URLS: "",
      KOZA_TRUST_PROXY: "0", KOZA_BIND_HOST: host,
      KOZA_TEST_BROWSER: process.env.KOZA_TEST_BROWSER || "chromium",
    });
    const admin = randomBytes(24).toString("hex");
    const backend = launch("server/server.js", {
      PORT: String(apiPort), KOZA_DATA_DIR: directory, KOZA_ADMIN_KEY: admin,
    });
    await ready(backend, api + "/healthz");
    if (browser) {
      const web = launch(".next/standalone/server.js", { HOSTNAME: host, PORT: String(webPort) });
      await ready(web, box + "/policy");
      await run("scripts/e2e-links.js", { E2E_BASE: box, E2E_WEB_ORIGIN: site });
      await run("scripts/e2e-transfer.js", { E2E_BASE: box, E2E_WEB_ORIGIN: site, E2E_MODE: "relay" });
      await run("scripts/e2e-transfer.js", { E2E_BASE: box, E2E_WEB_ORIGIN: site, E2E_MODE: "direct" });
    } else if (process.argv.includes("--signal")) {
      await run("scripts/test-signal.js");
    } else if (process.argv.includes("--comprehensive")) {
      await run("scripts/test-comprehensive.js", { KOZA_ADMIN_KEY: admin });
    } else {
      await run("scripts/test-signal.js");
      await run("scripts/test-comprehensive.js", { KOZA_ADMIN_KEY: admin });
      await run("scripts/test-examples.mjs", { KOZA_ADMIN_KEY: admin });
    }
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    await Promise.all([...children].map(stop));
    // Never delete a configured data directory, even if an env var was supplied.
    const target = await realpath(directory);
    assert.ok(dirname(target) === parent && basename(target).startsWith("koza-fixture-"), "Unexpected temporary fixture path");
    await rm(target, { recursive: true, maxRetries: 3, retryDelay: 100 });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
