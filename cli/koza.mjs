#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
import { parseArgs } from "node:util";

const usage = `Koza CLI (Node 22.13+)
  shorten <url> [slug] [password]  create a link
  info <slug>                     inspect link metadata
  open <slug>                     resolve a visit; print a destination, never open it
  list [cursor]                   one admin page, including its next_cursor
  list --all                      collect all admin pages in stable order
  burn <slug>                     delete a link (admin)
  room [password]                 reserve an empty code (not a file upload)
  close <code>                    close a room (sender or admin)
  stats                           service statistics

KOZA_URL defaults to http://127.0.0.1:8787; use HTTPS for a remote instance.
Set KOZA_PASSWORD rather than putting secrets on the command line.
Use KOZA_ADMIN_KEY for admin actions or KOZA_SENDER_TOKEN to close your room.`;

function id(value) {
  if (!value || !/^[a-z0-9_-]+$/i.test(value)) throw new Error("Missing or invalid slug / room code");
  return value;
}

function secret(arg) {
  const value = arg ?? process.env.KOZA_PASSWORD;
  if (value !== undefined && !value.trim()) throw new Error("Empty password; unset KOZA_PASSWORD to disable protection");
  return value;
}

function apiOrigin() {
  const origin = new URL(process.env.KOZA_URL || "http://127.0.0.1:8787");
  if (origin.username || origin.password || origin.search || origin.hash || origin.pathname !== "/") {
    throw new Error("KOZA_URL must be an origin, without paths or credentials");
  }
  const local = ["127.0.0.1", "localhost", "[::1]", "box.localhost"].includes(origin.hostname);
  if (origin.protocol !== "https:" && !(local && origin.protocol === "http:")) {
    throw new Error("KOZA_URL must use HTTPS except on loopback");
  }
  return origin.origin + "/api/v1";
}

async function call(path, { method = "GET", body, admin = false, token } = {}) {
  const headers = { accept: "application/json" };
  if (admin) {
    if (!process.env.KOZA_ADMIN_KEY) throw new Error("Set KOZA_ADMIN_KEY first");
    headers["x-koza-key"] = process.env.KOZA_ADMIN_KEY;
  }
  if (token) headers["x-koza-token"] = token;
  if (body) headers["content-type"] = "application/json";
  const response = await fetch(apiOrigin() + path, {
    method, headers, body: body && JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error("HTTP " + response.status + ": " + (result?.error || response.statusText));
  if (!result || typeof result !== "object") throw new Error("Expected a JSON response");
  return result;
}

async function listAll() {
  const items = [];
  const seen = new Set();
  let cursor = null;
  let total;
  do {
    const tail = cursor ? "?cursor=" + encodeURIComponent(cursor) : "";
    const page = await call("/links" + tail, { admin: true });
    if (!Array.isArray(page.items) || !Number.isSafeInteger(page.total) || page.total < 0 ||
        (page.next_cursor !== null && (typeof page.next_cursor !== "string" || !page.next_cursor))) {
      throw new Error("Expected an API with cursor pagination");
    }
    total ??= page.total;
    for (const item of page.items) items.push(item);
    cursor = page.next_cursor;
    if (cursor !== null) {
      if (seen.has(cursor)) throw new Error("The API returned a repeated cursor");
      seen.add(cursor);
    }
  } while (cursor !== null);
  return { total, count: items.length, items, next_cursor: null };
}

async function main() {
  const { positionals, values } = parseArgs({
    options: { help: { type: "boolean", short: "h" }, all: { type: "boolean" } },
    allowPositionals: true, strict: true,
  });
  const [command, first, second, third] = positionals;
  if (!command || command === "help" || values.help) return usage;
  const max = { shorten: 3, info: 1, open: 1, burn: 1, list: 1, stats: 0, room: 1, close: 1 };
  if (!Object.hasOwn(max, command) || positionals.length - 1 > max[command]) throw new Error(usage);
  if (values.all && (command !== "list" || first !== undefined)) throw new Error("Usage: list --all (no cursor)");
  switch (command) {
    case "shorten": {
      if (!first) throw new Error("Usage: shorten <url> [slug]");
      const password = secret(third);
      return call("/shorten", {
        method: "POST",
        body: { url: first, slug: second || undefined, password, requirePassword: !!password },
      });
    }
    case "list":
      if (values.all) return listAll();
      return call("/links" + (first ? "?cursor=" + encodeURIComponent(first) : ""), { admin: true });
    case "info":
      return call("/links/" + id(first));
    case "burn":
      return call("/links/" + id(first), { method: "DELETE", admin: true });
    case "stats":
      return call("/stats");
    case "open": {
      const path = "/links/" + id(first) + "/resolve";
      let { decision } = await call(path, { method: "POST", body: {} });
      if (decision?.type === "password" && secret()) {
        ({ decision } = await call(path, { method: "POST", body: { token: decision.token, password: secret() } }));
      }
      if (decision?.type !== "redirect" || typeof decision.url !== "string") {
        throw new Error("No redirect: " + (decision?.type || "unknown resolution") + ". Open the short link in a browser to continue.");
      }
      return decision.url;
    }
    case "room":
      return call("/box/rooms", { method: "POST", body: { reserve: true, password: secret(first) } });
    case "close": {
      const token = process.env.KOZA_SENDER_TOKEN;
      return call("/box/rooms/" + id(first), { method: "DELETE", token, admin: !token });
    }
  }
}

main().then((result) => console.log(typeof result === "string" ? result : JSON.stringify(result)))
  .catch((error) => { console.error("koza:", error.message); process.exitCode = 1; });
