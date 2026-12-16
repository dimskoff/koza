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
  const sqlite = require("node:sqlite");
  let active;
  let histogram;
  sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
    constructor(file) {
      super(file);
      active = this;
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "koza-api-test-"));
  const admin = randomUUID();
  const children = new Set();

  t.after(async () => {
    for (const child of children) await child.stop(true);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  async function start(options = {}) {
    const child = fork(path.resolve(__dirname, "../server.js"), [], {
      execArgv: ["--require", __filename],
      silent: true,
      windowsHide: true,
      env: {
        ...process.env,
        PORT: "0",
        KOZA_BIND_HOST: "127.0.0.1",
        KOZA_TEST_CONTROL: "1",
        KOZA_HOST: "localhost",
        KOZA_ADMIN_KEY: admin,
        KOZA_SAFE_BROWSING_KEY: "",
        KOZA_GEO_LOOKUP: "0",
        KOZA_BLOCKED_DOMAINS: "",
        KOZA_BLOCKLIST_FILE: path.join(dir, "blocklist.txt"),
        KOZA_DATA_DIR: dir,
        ...options,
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
      child.on("exit", () => { clearTimeout(timer); reject(new Error("Startup failed: " + logs)); });
      child.stdout.on("data", (chunk) => {
        logs += chunk;
        const match = logs.match(/listening on :(\d+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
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

module.exports = { apiFixture };
