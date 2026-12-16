// SPDX-License-Identifier: MPL-2.0
"use strict";

const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

async function startBox(t, config = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "koza-test-box-"));
  const admin = crypto.randomUUID();
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    PORT: "0",
    KOZA_DATA_DIR: dir,
    KOZA_BIND_HOST: "127.0.0.1",
    KOZA_ADMIN_KEY: admin,
    KOZA_TRUST_PROXY: "0",
    KOZA_GEO: "off",
    ...config,
  };
  const child = spawn(process.execPath, [path.resolve(__dirname, "../server.js")], {
    windowsHide: true, env, stdio: ["ignore", "pipe", "pipe"],
  });
  const errors = [];
  child.stderr.on("data", (chunk) => errors.push(chunk.toString()));
  const stopped = once(child, "exit");
  t.after(async () => {
    if (child.exitCode == null && child.signalCode == null) child.kill();
    await stopped;
    if (path.dirname(dir) === path.resolve(os.tmpdir()) && path.basename(dir).startsWith("koza-test-box-")) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  const port = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("server not ready: " + errors.join(""))), 8000);
    stopped.then(() => {
      clearTimeout(timeout);
      reject(new Error("server stopped: " + errors.join("")));
    }, reject);
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
      const m = output.match(/listening on :(\d+)/);
      if (m) {
        clearTimeout(timeout);
        resolve(Number(m[1]));
      }
    });
  });
  const base = "http://127.0.0.1:" + port;
  const call = (url, opts = {}) => fetch(base + "/api/v1/" + url, {
    signal: AbortSignal.timeout(6000),
    ...opts,
  });
  const post = (url, body) => call(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { base, admin, call, post, signal: "ws://127.0.0.1:" + port + "/signal" };
}

module.exports = { startBox };
