// SPDX-License-Identifier: MPL-2.0
// Starts isolated fixtures, not a user's existing dev server, secrets or database.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { randomBytes } = require("node:crypto");
const { mkdtemp, rm, realpath, readFile, writeFile } = require("node:fs/promises");
const { createServer } = require("node:net");
const { get: httpsGet } = require("node:https");
const { tmpdir } = require("node:os");
const { basename, dirname, join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const root = resolve(__dirname, "..");
const host = "127.0.0.1";
const children = new Set();
const browser = process.argv.includes("--browser");
const tls = process.argv.includes("--tls");
const framing = process.argv.includes("--framing");
const disk = process.argv.includes("--disk");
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

function spawnFixture(executable, args, overrides = {}, timeout = 0) {
  const child = spawn(executable, args, {
    cwd: root, env: { ...env, ...overrides }, stdio: "inherit", timeout, windowsHide: true,
  });
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

const launch = (script, overrides, timeout) => spawnFixture(process.execPath, [script], overrides, timeout);

async function run(script, overrides = {}) {
  const child = launch(script, overrides, 200_000);
  const [code, signal] = await once(child, "exit");
  assert.equal(code, 0, script + " failed: " + (signal || code));
}

function httpsProbe(url, ca) {
  return new Promise((resolve, reject) => {
    httpsGet(url, { ca, family: 4, signal: AbortSignal.timeout(2000) }, (res) => {
      res.once("error", reject);
      const probe = { statusCode: res.statusCode, headers: res.headers, authorized: res.socket.authorized };
      res.once("end", () => resolve(probe));
      res.resume();
    }).once("error", reject);
  });
}

async function startCaddy(directory, apiPort, webPort, site, box) {
  if (!process.env.KOZA_TEST_CADDY) throw new Error("Provide an official Caddy binary via KOZA_TEST_CADDY");
  const executable = await realpath(process.env.KOZA_TEST_CADDY);
  const storage = join(directory, "caddy-state").replaceAll("\\", "/");
  const production = await readFile(join(root, "infra", "Caddyfile"), "utf8");
  const configuration = production
    .replace("{$KOZA_HOST}, {$KOZA_BOX_HOST} {", site + ", " + box + " {\n\ttls internal")
    .replace("reverse_proxy api:8787", "reverse_proxy " + host + ":" + apiPort)
    .replace("reverse_proxy web:3000", "reverse_proxy " + host + ":" + webPort);
  assert.notEqual(configuration, production);
  assert.ok(!configuration.includes("{$KOZA_HOST}"), "Production Caddy routing layout changed");
  const conf = join(directory, "Caddyfile");
  await writeFile(conf, "{\n\tadmin off\n\tskip_install_trust\n\tauto_https disable_redirects\n" +
    "\tdefault_bind 127.0.0.1\n\tservers {\n\t\tprotocols h1 h2\n\t}\n" +
    "\tstorage file_system {\n\t\troot " + JSON.stringify(storage) + "\n\t}\n}\n" + configuration);
  const caddy = spawnFixture(executable, ["run", "--config", conf, "--adapter", "caddyfile"]);
  const caFile = join(storage, "pki", "authorities", "local", "root.crt");
  await ready(caddy, site + "/policy", caFile);
  await ready(caddy, box + "/policy", caFile);
  const ca = await readFile(caFile);
  const policy = await httpsProbe(site + "/policy", ca);
  assert.ok(policy.authorized, "Fixture needs a valid TLS chain");
  assert.equal(policy.headers["strict-transport-security"], "max-age=31536000; includeSubDomains");
  assert.equal(policy.headers["referrer-policy"], "no-referrer");
  const boxRedirect = await httpsProbe(site + "/box", ca);
  assert.equal(boxRedirect.statusCode, 308);
  assert.equal(boxRedirect.headers.location, box + "/");
  console.log("TLS PASS: trusted Caddy fixture, HSTS, Referrer-Policy and Box redirect");
  return caFile;
}

async function ready(service, url, caFile) {
  const deadline = Date.now() + 30_000;
  do {
    if (service.exitCode !== null || service.signalCode) throw new Error("Local server exited before readiness");
    try {
      if (caFile) {
        const result = await httpsProbe(url, await readFile(caFile));
        if (result.statusCode === 200) return;
      } else {
        const result = await fetch(url, { signal: AbortSignal.timeout(1500), redirect: "manual" });
        await result.body?.cancel();
        if (result.ok) return;
      }
    } catch (error) {
      const code = error.cause?.code || error.code;
      if (!["ECONNREFUSED", "ENOENT", "ABORT_ERR"].includes(code) && error.name !== "TimeoutError") throw error;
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
  if ((tls || framing || disk) && !browser) throw new Error("Specify --browser with --tls, --framing or --disk");
  if (tls && disk) throw new Error("Use the plain loopback origin for the disk fixture");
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
    let publicPort = webPort;
    if (tls) {
      do { publicPort = await availablePort(); } while (publicPort === apiPort || publicPort === webPort);
    }
    const protocol = tls ? "https://" : "http://";
    const site = protocol + "localhost:" + publicPort;
    const box = protocol + host + ":" + publicPort;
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
      await ready(web, "http://" + host + ":" + webPort + "/policy");
      const browserEnv = { E2E_BASE: box, E2E_WEB_ORIGIN: site };
      if (tls) {
        const caFile = await startCaddy(directory, apiPort, webPort, site, box);
        Object.assign(browserEnv, { E2E_TLS_LOCAL: "1", NODE_EXTRA_CA_CERTS: caFile });
        await run("scripts/test-comprehensive.js", {
          KOZA_HTTP: box, KOZA_SIGNAL: box.replace(/^https:/, "wss:") + "/signal",
          KOZA_ADMIN_KEY: admin, NODE_EXTRA_CA_CERTS: caFile, KOZA_TEST_FRONTEND: "1",
        });
      }
      await run("scripts/e2e-shell.js", browserEnv);
      await run("scripts/e2e-links.js", browserEnv);
      await run("scripts/e2e-rules.js", browserEnv);
      await run("scripts/e2e-link-state.js", browserEnv);
      await run("scripts/e2e-resilience.js", browserEnv);
      if (!tls) await run("scripts/e2e-box-ui.js", browserEnv);
      await run("scripts/e2e-transfer.js", { ...browserEnv, E2E_MODE: "relay" });
      await run("scripts/e2e-transfer.js", { ...browserEnv, E2E_MODE: "direct" });
      if (framing) {
        for (const [scenario, mode] of [
          ["boundary", "direct"], ["small", "direct"], ["mixed", "relay"], ["direct-stop", "direct"],
        ]) {
          await run("scripts/e2e-transfer.js", {
            ...browserEnv, KOZA_TEST_BROWSER: "chromium", E2E_MODE: mode, E2E_FRAMING: scenario,
          });
        }
      }
      if (disk) await run("scripts/e2e-disk.js", { ...browserEnv, KOZA_TEST_BROWSER: "chromium" });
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
