// SPDX-License-Identifier: MPL-2.0
"use strict";

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readBody(req, limit = 128 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const chunks = [];
    req.on("data", (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) {
        done = true;
        /* stop buffering, but keep the socket so the 413 can be delivered */
        req.removeAllListeners("data");
        req.resume();
        reject(new HttpError(413, "body too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

/* Always resolves to a plain object: `null`, arrays and primitives are
 * rejected up front instead of crashing later on `body.url`. */
async function readJson(req) {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "body must be a json object");
  }
  return parsed;
}

/* decodeURIComponent throws on malformed escapes like "%zz" */
function decodeParam(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "malformed url escape");
  }
}

/* App links are stored exactly as typed, so they may hold characters that
 * writeHead() rejects. Escape only those; existing escapes stay untouched. */
function locationHeader(url) {
  return url.toWellFormed().replace(/[^\x21-\x7e]+/g, encodeURIComponent);
}

/* new URL() throws on request targets like "//" or "//:1". Outside a try that
 * was an unhandled rejection — a single `GET //` took the whole process down. */
function parseRequestUrl(raw) {
  try {
    return new URL(raw || "/", "http://localhost");
  } catch {
    return null;
  }
}

function createHttpHelpers({ CORS_ORIGINS, TRUST_PROXY }) {
  /* The client IP. Proxies APPEND to X-Forwarded-For, so the trustworthy entry
   * is counted from the right: with TRUST_PROXY=1 it's the last one (written by
   * Traefik/Caddy). Anything to the left is client-controlled and ignored. */
  function clientIp(req) {
    const socketIp = req.socket?.remoteAddress || "unknown";
    if (TRUST_PROXY === 0) return socketIp;
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff !== "string" || !xff) return socketIp;
    const hops = xff
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return hops[Math.max(0, hops.length - TRUST_PROXY)] || socketIp;
  }

  /* CORS: reflect only allow-listed origins; everyone else gets no CORS headers
   * (curl & server-to-server callers don't need them). */
  function corsHeaders(req) {
    const origin = String(req.headers.origin || "").replace(/\/+$/, "");
    if (!origin || !CORS_ORIGINS.has(origin)) return { vary: "Origin" };
    return {
      "access-control-allow-origin": origin,
      "access-control-allow-headers": "content-type, x-koza-key, x-koza-token, x-koza-password, idempotency-key",
      "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
      vary: "Origin",
    };
  }

  function sendJson(res, req, status, obj) {
    if (res.headersSent) return;
    const body = JSON.stringify(obj);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(body),
      "cache-control": "no-store",
      ...SECURITY_HEADERS,
      ...corsHeaders(req),
    });
    res.end(body);
  }

  return { clientIp, corsHeaders, sendJson };
}

module.exports = { HttpError, SECURITY_HEADERS, readJson, decodeParam, locationHeader, parseRequestUrl, createHttpHelpers };
