// SPDX-License-Identifier: MPL-2.0
"use strict";

const { fork } = require("node:child_process");
const { once } = require("node:events");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");

// Only the child under test preloads this file. Tests send an IPC message
// rather than SIGTERM because Windows force-terminates on child.kill().
if (process.env.KOZA_TEST_CONTROL === "1" && process.send) {
  if (process.env.KOZA_TEST_LEGACY_LOOPBACK === "1") {
    // The audited predecessor has no bind-host setting. Isolate that test
    // process without editing its source or changing app behavior otherwise.
    const { Server } = require("node:http");
    const listen = Server.prototype.listen;
    Server.prototype.listen = function loopback(port, callback) {
      if (port !== 0 || typeof callback !== "function") throw new Error("unsafe legacy fixture bind");
      this.once("listening", () => process.send({ port: this.address().port }));
      return listen.call(this, { host: "127.0.0.1", port }, callback);
    };
  }
  const sqlite = require("node:sqlite");
  let active;
  let histogram;
  sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
    constructor(file) {
      super(file);
      active = this;
    }
    exec(sql) {
      // Interrupt an uncommitted synthetic import, without breaking the
      // production migration path or waiting on nondeterministic timing.
      if (process.env.KOZA_TEST_INTERRUPT_IMPORT === "1" && sql === "COMMIT") process.exit(75);
      return super.exec(sql);
    }
  };
  process.on("message", (action) => {
    if (action === "shutdown") process.emit("SIGTERM");
    if (action === "read-only") {
      active.exec("PRAGMA query_only=ON");
      process.send("read-only");
    }
    if (action === "measure-start") {
      histogram ??= require("node:perf_hooks").monitorEventLoopDelay({ resolution: 1 });
      histogram.enable();
      histogram.reset();
      process.send("measuring");
    }
    if (action === "measure-stop" && histogram) {
      histogram.disable();
      process.send({ p95: histogram.percentile(95) / 1e6, max: histogram.max / 1e6 });
    }
  });
  process.channel.unref();
}

function apiFixture(t) {
  const tmp = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(tmp, "koza-api-test-"));
  const admin = randomUUID();
  const children = new Set();
  const inherited = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(?:KOZA_|E2E_|PORT$|HOSTNAME$|NODE_OPTIONS$)/i.test(name)));

  t.after(async () => {
    for (const child of children) await child.stop(true);
    assertChildPath(dir, tmp);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  function fixturePath(name) {
    const absolute = fs.realpathSync(name);
    const relative = path.relative(dir, absolute);
    if (path.isAbsolute(relative) || relative.split(path.sep)[0] === "..") {
      throw new Error("test path must stay in the fixture");
    }
    return absolute;
  }

  async function start(options = {}, { legacyFile } = {}) {
    const data = fixturePath(options.KOZA_DATA_DIR ?? dir);
    const entry = legacyFile ? fixturePath(legacyFile) : path.resolve(__dirname, "../server.js");
    const child = fork(entry, [], {
      execArgv: ["--require", __filename],
      silent: true,
      windowsHide: true,
      env: {
        ...inherited,
        KOZA_HOST: "localhost",
        KOZA_ADMIN_KEY: admin,
        KOZA_SAFE_BROWSING_KEY: "",
        KOZA_GEO_LOOKUP: "0",
        KOZA_BLOCKED_DOMAINS: "",
        ...options,
        PORT: "0",
        KOZA_BIND_HOST: "127.0.0.1",
        KOZA_BLOCKLIST_FILE: path.join(data, "blocklist.txt"),
        KOZA_TEST_CONTROL: "1",
        KOZA_TEST_LEGACY_LOOPBACK: legacyFile ? "1" : "0",
        KOZA_DATA_DIR: data,
        ...(legacyFile && { NODE_PATH: path.dirname(path.dirname(require.resolve("ws/package.json"))) }),
      },
    });
    let logs = "";
    child.stderr.on("data", (chunk) => { logs += chunk; });
    const exited = once(child, "exit");
    async function control(action) {
      const reply = once(child, "message", { signal: AbortSignal.timeout(5000) });
      child.send(action);
      return (await reply)[0];
    }
    const api = {
      async stop(abrupt = false) {
        if (child.exitCode === null && child.signalCode === null) {
          if (abrupt) child.kill("SIGKILL");
          else child.send("shutdown");
        }
        const guard = setTimeout(() => child.kill("SIGKILL"), 8000);
        const [code] = await exited;
        clearTimeout(guard);
        children.delete(api);
        return code;
      },
      makeReadOnly: () => control("read-only"),
      startTiming: () => control("measure-start"),
      stopTiming: () => control("measure-stop"),
    };
    children.add(api);
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Startup timeout: " + logs)), 15000);
      child.on("exit", (code, signal) => {
        clearTimeout(timer);
        reject(new Error("Startup failed (" + (code ?? signal) + "): " + logs));
      });
      child.stdout.on("data", (chunk) => {
        logs += chunk;
        const match = logs.match(/listening on :(\d+)/);
        if (match && !legacyFile) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      if (legacyFile) child.once("message", ({ port: bound }) => {
        clearTimeout(timer);
        resolve(bound);
      });
    });
    api.url = "http://127.0.0.1:" + port;
    api.request = async (url, opts = {}) => {
      const response = await fetch(api.url + url, {
        signal: AbortSignal.timeout(15000), redirect: "manual", ...opts,
      });
      const json = response.headers.get("content-type")?.includes("application/json");
      return {
        status: response.status, headers: response.headers,
        body: json ? await response.json() : await response.text(),
      };
    };
    api.post = (url, body = {}, headers = {}) => api.request("/api/v1" + url, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", ...headers },
    });
    return api;
  }

  return { dir, admin, start };
}

function assertChildPath(directory, parent) {
  if (fs.realpathSync(directory) !== directory || path.dirname(directory) !== parent ||
      !path.basename(directory).startsWith("koza-api-test-")) {
    throw new Error("refusing to remove a non-fixture directory");
  }
}

module.exports = { apiFixture };
