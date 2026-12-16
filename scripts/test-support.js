// SPDX-License-Identifier: MPL-2.0
// Local fixtures only. Never default a test or a password to a public service.
const { createRequire } = require("node:module");
const { resolve } = require("node:path");
const WS = createRequire(resolve(__dirname, "../server/package.json"))("ws");

function loopback(value, protocols = ["http:", "https:"]) {
  const url = new URL(value);
  if (!["localhost", "127.0.0.1", "[::1]", "box.localhost"].includes(url.hostname)
    || !protocols.includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Tests require an explicit loopback service without credentials");
  }
  return url;
}

function testOrigin(value) {
  const url = loopback(value);
  if (url.pathname !== "/") throw new Error("Expected an origin without a path");
  return url.origin;
}

const HTTP = testOrigin(process.env.KOZA_HTTP || "http://127.0.0.1:8787");
const SIGNAL = loopback(process.env.KOZA_SIGNAL || HTTP.replace(/^http/, "ws") + "/signal", ["ws:", "wss:"]).href;
const sockets = new Set();
const rooms = new Map();

async function request(path, init = {}) {
  const response = await fetch(HTTP + path, { ...init, signal: AbortSignal.timeout(20_000), redirect: "manual" });
  if (init.method === "POST" && path === "/api/v1/box/rooms" && response.status === 201) {
    const { room, sender_token: token } = await response.clone().json();
    rooms.set(room.code, token);
  }
  if (init.method === "DELETE" && response.ok) rooms.delete(path.split("/").pop());
  return response;
}

function post(path, body, headers = {}) {
  return request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function wsOpen(url = SIGNAL, onBinary) {
  return new Promise((resolve, reject) => {
    const ws = new WS(loopback(url, ["ws:", "wss:"]), { handshakeTimeout: 5000 });
    sockets.add(ws);
    const inbox = [];
    const waiters = new Set();
    let failure;
    function fail(error) {
      failure ??= error;
      reject(failure);
      for (const waiter of waiters) waiter.finish(failure);
    }
    function recv(match, ms = 5000) {
      const index = inbox.findIndex(match);
      if (index >= 0) return Promise.resolve(inbox.splice(index, 1)[0]);
      if (failure) return Promise.reject(failure);
      return new Promise((res, rej) => {
        const waiter = {
          match,
          finish(error, message) {
            clearTimeout(timer);
            waiters.delete(waiter);
            if (error) rej(error);
            else res(message);
          },
        };
        const timer = setTimeout(() => {
          const seen = inbox.map((m) => m.type).slice(-8).join(", ");
          waiter.finish(new Error("Signal timeout: " + match + " (queued: " + seen + ")"));
        }, ms);
        waiters.add(waiter);
      });
    }
    ws.on("error", fail);
    ws.on("close", () => {
      sockets.delete(ws);
      fail(new Error("Signal socket closed"));
    });
    ws.on("message", (data, binary) => {
      try {
        if (binary) {
          if (!onBinary) throw new Error("Unexpected binary frame");
          onBinary(data);
          return;
        }
        const msg = JSON.parse(data.toString());
        for (const waiter of waiters) {
          if (waiter.match(msg)) return waiter.finish(null, msg);
        }
        inbox.push(msg);
      } catch (error) {
        fail(error);
        ws.terminate();
      }
    });
    ws.once("open", () => resolve({
      ws, recv,
      send: (msg) => ws.send(JSON.stringify(msg)),
      sendBinary: (buffer) => ws.send(buffer),
      close: () => ws.close(),
    }));
  });
}

async function run(suite) {
  try {
    if (!process.env.KOZA_HTTP) throw new Error("Specify a loopback KOZA_HTTP for a disposable API, or run npm test");
    await suite();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    for (const ws of sockets) ws.terminate();
    const results = await Promise.allSettled([...rooms].map(async ([code, token]) => {
      const response = await request("/api/v1/box/rooms/" + code, { method: "DELETE", headers: { "x-koza-token": token } });
      await response.body?.cancel();
      if (![200, 404].includes(response.status)) throw new Error("Fixture cleanup failed: " + response.status);
    }));
    for (const result of results) {
      if (result.status === "rejected") {
        console.error(result.reason);
        process.exitCode = 1;
      }
    }
  }
}

module.exports = { HTTP, SIGNAL, testOrigin, wsOpen, request, post, run };
