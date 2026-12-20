// SPDX-License-Identifier: MPL-2.0
"use strict";

const http = require("node:http");
const { createDestinationPolicy } = require("./destination-policy");
const { createShortener, publicLink } = require("./shortener");
const { openStore, StorageError } = require("./storage");
const path = require("node:path");
const crypto = require("node:crypto");
const util = require("node:util");
const { createSignaling } = require("./signaling");
const { createLimits, createWorkQueue } = require("./limits");
const { createRooms } = require("./rooms");
const { createStreamRelay } = require("./streams");
const { createRelayMetrics } = require("./relay-metrics");
const { createResolver } = require("./resolver");
const contract = require("./contract.json");
const { createGeoLookup } = require("./geo");

const { readConfig } = require("./config");
const { apiIndex, serviceStats } = require("./service-info");
const { HttpError, SECURITY_HEADERS, readJson, decodeParam, locationHeader, parseRequestUrl, createHttpHelpers } = require("./http-support");

const scryptAsync = util.promisify(crypto.scrypt);
const VERSION = require("./package.json").version;

// No process listeners or sockets on import. An instance owns every mutable
// service it creates. Only the executable is responsible for OS signals.
function createApp({
  env = process.env, now = Date.now, createStore = openStore, log = console,
  readGeoJson, fetchImpl = fetch,
} = {}) {
  const config = readConfig(env, now);
  const {
    PORT, BIND_HOST, DATA_DIR, ADMIN_KEY, HOST, BOX_HOST, FIXED_BASE, BOX_BASE,
    ROOM_TTL_MS, DRAIN_MS, TRUST_PROXY, BLOCKED_DOMAINS_ENV, BLOCKLIST_FILE, SAFE_BROWSING_KEY,
    TURN_SECRET, TURN_URLS, TURN_TTL_S,
  } = config;
  const { clientIp, corsHeaders, sendJson } = createHttpHelpers(config);

  /* ── runtime telemetry ──────────────────────────────────────────────── */
  const telemetry = {
    bootedAt: now(),
    totalRoomsCreated: 0,
    totalBytesRelayed: 0,
    totalFramesRelayed: 0,
    activeStreams: 0,
    lastPersistError: null,
  };
  const relayMetrics = createRelayMetrics(telemetry);

  /* ── durable registry and best-effort transfer telemetry ────────────── */
  const DATA_FILE = path.join(DATA_DIR, "koza.sqlite");
  let store;
  let shuttingDown = false;
  const db = { rooms: Object.create(null) };
  const storageAvailable = () => !!store?.ready;
  const storageReady = () => !shuttingDown && storageAvailable();

  function storageFailure(error) {
    telemetry.lastPersistError = error.cause?.message || error.message;
    log.error("[koza] storage failure:", telemetry.lastPersistError);
  }

  function loadDb() {
    try {
      store = createStore(DATA_DIR);
      db.rooms = store.rooms;
      const totals = store.totals();
      telemetry.totalRoomsCreated = totals.rooms_created;
      telemetry.totalBytesRelayed = totals.bytes_relayed;
      telemetry.totalFramesRelayed = totals.frames_relayed;
    } catch (error) {
      storageFailure(error);
    }
  }

  function createRoom(room) {
    store.createRoom(room);
    telemetry.totalRoomsCreated += 1;
  }

  function deleteRoom(code) {
    if (db.rooms[code]) store.deleteRoom(code);
  }

  // Link and room changes have already committed. Relay counters are not
  // rewritten on every frame; only a constant-size row is updated here.
  function saveDb() {
    if (!store?.ready) return;
    try {
      store.relay(telemetry.totalBytesRelayed, telemetry.totalFramesRelayed);
    } catch (error) {
      storageFailure(error);
    }
  }

  /* ── ids, hashing, validation ───────────────────────────────────────── */
  const SLUG_RE = new RegExp(contract.slugPattern);
  const RESERVED = new Set(contract.reservedSlugs);

  function randomFrom(alphabet, len) {
    const bytes = crypto.randomBytes(len);
    let out = "";
    for (let i = 0; i < len; i++) out += alphabet[bytes[i] % alphabet.length];
    return out;
  }

  const runHash = createWorkQueue({ busy: () => new HttpError(503, "password service busy - try again later") });

  async function hashPass(pw, salt) {
    const derived = await runHash(() => scryptAsync(String(pw), String(salt), 16));
    return derived.toString("hex");
  }

  function newSalt() {
    return crypto.randomBytes(8).toString("hex");
  }

  /* Constant-time comparison. Both sides are hashed first so that unequal
   * lengths do not leak through an early return. */
  function safeEqual(a, b) {
    const sa = String(a ?? "");
    const sb = String(b ?? "");
    if (!sa || !sb) return false;
    const ha = crypto.createHash("sha256").update(sa).digest();
    const hb = crypto.createHash("sha256").update(sb).digest();
    return crypto.timingSafeEqual(ha, hb) && sa.length === sb.length;
  }

  async function verifyPass(stored, pw) {
    if (!stored) return true;
    /* Only salted scrypt is accepted. Legacy client-side "demo" digests are
     * rejected outright — they were brute-forceable 32-bit hashes. */
    if (stored.kind !== "scrypt" || !stored.salt || !stored.hash) return false;
    const hashed = await hashPass(pw, stored.salt);
    return safeEqual(stored.hash, hashed);
  }

  const policy = createDestinationPolicy({
    blocklistFile: BLOCKLIST_FILE, configured: BLOCKED_DOMAINS_ENV,
    hosts: [HOST, BOX_HOST], key: SAFE_BROWSING_KEY, version: VERSION, now, fetchImpl,
  });

  /* Fixed-window per-IP limits; the burst rule uses rolling seconds. */
  const limits = createLimits({ now });

  function allowRate(req, keyPrefix, maxReqs, windowMs) {
    return limits.allow(keyPrefix + ":" + clientIp(req), maxReqs, windowMs);
  }

  function sweepLimits() {
    if (!shuttingDown && limits.sweep()) setImmediate(sweepLimits).unref();
  }
  const limitTimer = setInterval(sweepLimits, 15_000).unref();

  /* Admin operations are DENIED when no admin key is configured. */
  function authorized(req) {
    if (!ADMIN_KEY) return false;
    const key = req.headers["x-koza-key"] || req.headers["x-koza-admin-key"] || "";
    return safeEqual(String(key), ADMIN_KEY);
  }

  const shortener = createShortener({ policy, newSalt, hashPass, randomFrom, HttpError, now });

  /* ── link rules: who goes where ─────────────────────────────────────── */

  function bumpBurst(slug, ip) {
    const hits = limits.hit(slug + "|" + ip);
    if (hits == null) throw new HttpError(429, "busy - try again later");
    return hits;
  }

  const geo = createGeoLookup({
    disabled: config.GEO_DISABLED, key: config.PROXYCHECK_KEY, readJson: readGeoJson, now,
  });
  const resolver = createResolver({
    getStore: () => store, verifyPass, bumpBurst, lookupIp: geo.lookupIp, clientIp, HttpError, now,
  });
  const { resolveLink } = resolver;

  const rooms = createRooms({
    getRooms: () => db.rooms, createRoom, deleteRoom,
    closeRoom(code, reason) {
      streams.closeRoom(code, reason);
      signaling.closeRoom(code, reason);
    },
    describe(code) {
      return { ...signaling.describe(code), bytesRelayed: relayMetrics.bytesFor(db.rooms[code]) };
    },
    allowRate, config: contract, now,
    ttl: ROOM_TTL_MS, origin: BOX_BASE, hashPass, verifyPass, newSalt, safeEqual,
    newCode: () => randomFrom(contract.roomCodeAlphabet, contract.roomCodeLength), HttpError,
  });

  const streams = createStreamRelay({
    getLiveRoom: rooms.getLiveRoom, allowRate, safeEqual, verifyPass, sendJson,
    securityHeaders: SECURITY_HEADERS, corsHeaders, telemetry,
    onForward(room, size) {
      relayMetrics.http(room, size);
      saveDb();
    },
  });

  const server = http.createServer(async (req, res) => {
    const url = parseRequestUrl(req.url);
    if (!url) return sendJson(res, req, 400, { error: "bad request url" });
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    const origin = FIXED_BASE;
    let m;

    if (req.method === "OPTIONS") {
      const cors = corsHeaders(req);
      res.writeHead(204, cors["access-control-allow-origin"] ? { ...cors, "access-control-max-age": "86400" } : cors);
      return res.end();
    }

    if (pathname === "/livez" || pathname === "/healthz" || pathname === "/readyz") {
      const ok = pathname === "/livez" || storageReady();
      if (shuttingDown) res.setHeader("connection", "close");
      if (!ok && shuttingDown) res.setHeader("retry-after", "1");
      res.writeHead(ok ? 200 : 503, { "content-type": "text/plain", "cache-control": "no-store" });
      return res.end(ok ? "ok" : shuttingDown ? "draining" : "not ready");
    }
    if (!storageReady() && pathname !== "/api/v1/stats") {
      if (shuttingDown) {
        res.setHeader("connection", "close");
        res.setHeader("retry-after", "1");
      }
      return sendJson(res, req, 503, { error: shuttingDown ? "service draining" : "storage unavailable" });
    }

    try {
      /* ── direct cut-through stream endpoint ── */
      if (
        (m = pathname.match(/^\/(?:signal\/stream|api\/v1\/box\/stream)\/([A-Za-z0-9]+)\/(\d+)$/))
      ) {
        const code = m[1].toUpperCase();
        const idx = Number(m[2]);
        return await streams.handle(req, res, code, idx);
      }

      if (pathname === "/api/v1/stats" && req.method === "GET") {
        return sendJson(res, req, 200, serviceStats({
          storageReady, store, rooms, signaling, relayMetrics, policy, telemetry, now,
          turnConfigured: Boolean(TURN_SECRET), draining: shuttingDown,
        }));
      }

      if (pathname === "/api/v1" && req.method === "GET") {
        return sendJson(res, req, 200, apiIndex(origin, ROOM_TTL_MS));
      }

      /* ── shortener ── */
      if (pathname === "/api/v1/shorten" && req.method === "POST") {
        if (!allowRate(req, "shorten", 60, 60_000)) {
          return sendJson(res, req, 429, { error: "rate limit exceeded — slow down" });
        }
        const aborted = new AbortController();
        const cancel = () => aborted.abort();
        res.once("close", cancel);
        try {
          const link = await shortener.shorten(store, await readJson(req), aborted.signal);
          return sendJson(res, req, 201, { link: publicLink(link, origin, true) });
        } finally {
          res.off("close", cancel);
        }
      }

      if (pathname === "/api/v1/links/status" && req.method === "POST") {
        if (!allowRate(req, "history", 30, 60_000)) {
          return sendJson(res, req, 429, { error: "too many history refreshes" });
        }
        const { slugs } = await readJson(req);
        return sendJson(res, req, 200, shortener.status(store, slugs));
      }

      if (pathname === "/api/v1/links" && req.method === "GET") {
        if (!authorized(req)) return sendJson(res, req, 401, { error: "admin key required" });
        return sendJson(res, req, 200, shortener.list(store, url.searchParams, origin));
      }

      if ((m = pathname.match(/^\/api\/v1\/links\/([^/]+)$/))) {
        const slug = decodeParam(m[1]).toLowerCase();
        const link = store.getLink(slug);

        if (req.method === "GET") {
          if (!link) return sendJson(res, req, 404, { error: "no such link" });
          return sendJson(res, req, 200, { link: publicLink(link, origin, false) });
        }

        if (req.method === "DELETE") {
          if (!authorized(req)) return sendJson(res, req, 401, { error: "admin key required" });
          if (!link) return sendJson(res, req, 404, { error: "no such link" });
          store.removeLink(slug);
          return sendJson(res, req, 200, { deleted: true, slug });
        }
      }

      if ((m = pathname.match(/^\/api\/v1\/links\/([^/]+)\/hit$/)) && req.method === "POST") {
        if (!allowRate(req, "hit", 30, 60_000)) {
          return sendJson(res, req, 429, { error: "rate limit exceeded — slow down" });
        }
        const slug = decodeParam(m[1]).toLowerCase();
        const link = store.getLink(slug);
        if (!link) return sendJson(res, req, 404, { error: "no such link" });
        return sendJson(res, req, 200, { slug, clicks: store.hit(link.id) });
      }

      /* Open once with { visitId?, query?, referrer? }. Continue the returned
       * challenge with { token, password } or { token, confirm: true }. */
      if ((m = pathname.match(/^\/api\/v1\/links\/([^/]+)\/resolve$/)) && req.method === "POST") {
        const body = await readJson(req);
        const tryingPassword = typeof body.password === "string" && body.password.length > 0;
        if (!allowRate(req, tryingPassword ? "unlock" : "resolve", tryingPassword ? 20 : 120, 60_000)) {
          return sendJson(res, req, 429, { error: "too many attempts — try again later" });
        }
        const slug = decodeParam(m[1]).toLowerCase();
        const link = store.getLink(slug);
        if (!link) return sendJson(res, req, 404, { error: "no such link" });
        return sendJson(res, req, 200, { decision: await resolveLink(link, req, body) });
      }

      /* legacy: trade the link password for the destination */
      if ((m = pathname.match(/^\/api\/v1\/links\/([^/]+)\/unlock$/)) && req.method === "POST") {
        if (!allowRate(req, "unlock", 20, 60_000)) {
          return sendJson(res, req, 429, { error: "too many password attempts — try again later" });
        }
        const slug = decodeParam(m[1]).toLowerCase();
        const link = store.getLink(slug);
        if (!link) return sendJson(res, req, 404, { error: "no such link" });
        const body = await readJson(req);
        const d = await resolveLink(link, req, body);
        if (d.type === "redirect") return sendJson(res, req, 200, { url: d.url, unlocked: true });
        if (d.type === "password") return sendJson(res, req, 403, { error: "password required or incorrect", token: d.token });
        return sendJson(res, req, 403, {
          error: "use POST /links/{slug}/resolve", decision: d.type, token: d.token, text: d.text,
        });
      }

      /* Room mutations, lookups, reservations and one-time receiver grants. */
      if (/^\/api\/v1\/(?:box\/)?rooms(?:\/|$)/.test(pathname)) {
        return await rooms.route(req, res, url, pathname, { readJson, sendJson, authorized, decodeParam });
      }

      /* ── turn credentials (coturn use-auth-secret) ── */
      if (pathname === "/api/v1/turn" && req.method === "GET") {
        if (!allowRate(req, "turn", 30, 60_000)) {
          return sendJson(res, req, 429, { error: "rate limit exceeded — slow down" });
        }
        if (!TURN_SECRET) {
          return sendJson(res, req, 200, { turn: null, note: "no turn on this server — stun only" });
        }
        const expiry = Math.floor(now() / 1000) + TURN_TTL_S;
        const username = `${expiry}:${crypto.randomBytes(12).toString("hex")}`;
        const credential = crypto.createHmac("sha1", TURN_SECRET).update(username).digest("base64");
        return sendJson(res, req, 200, {
          turn: { urls: TURN_URLS, username, credential, ttl: TURN_TTL_S },
        });
      }

      /* ── the redirect itself ── */
      if (req.method === "GET" && !pathname.startsWith("/api/")) {
        const slug = pathname.slice(1).toLowerCase();
        const link = SLUG_RE.test(slug) && !RESERVED.has(slug) && store.getLink(slug);
        if (link) {
          const d = await resolveLink(link, req, { query: url.search.slice(1) });
          if (d.type === "redirect") {
            res.writeHead(302, { location: locationHeader(d.url), "cache-control": "no-store", ...SECURITY_HEADERS });
            return res.end();
          }
          if (d.type === "password") {
            return sendJson(res, req, 403, {
              error: "password required — POST /api/v1/links/:slug/resolve { token, password }",
              slug,
              locked: true,
              token: d.token,
            });
          }
          if (d.type === "block") return sendJson(res, req, 403, { error: d.text || "access blocked", blocked: true });
          return sendJson(res, req, 200, { notice: d.text, token: d.token });
        }
      }

      return sendJson(res, req, 404, { error: "not found" });
    } catch (err) {
      if (err instanceof StorageError) {
        if (!shuttingDown) storageFailure(err);
        return sendJson(res, req, 503, { error: err.message });
      }
      if (err instanceof HttpError) {
        return sendJson(res, req, err.status, { error: err.message });
      }
      if (err instanceof SyntaxError) {
        return sendJson(res, req, 400, { error: "body must be json" });
      }
      log.error("[koza]", err);
      if (res.headersSent) {
        /* a half-written response would otherwise hang the client */
        res.destroy();
        return;
      }
      return sendJson(res, req, 500, { error: "internal error" });
    }
  });

  const signaling = createSignaling({
    rooms, allowRate, safeEqual, verifyPass, relayMetrics, saveDb,
    storageReady, storageAvailable, parseRequestUrl, now,
  });
  server.on("upgrade", signaling.upgrade);

  let binding;
  let opening;
  let closing;

  async function start() {
    try {
      loadDb();
      if (storageReady()) rooms.start();
      binding = new Promise((resolve, reject) => {
        function failed(error) {
          server.off("listening", ready);
          reject(error);
        }
        function ready() {
          server.off("error", failed);
          resolve();
        }
        server.once("error", failed);
        server.listen(PORT, BIND_HOST, ready);
      });
      await binding;
      const address = server.address();
      log.log(`[koza v${VERSION}] listening on :${address.port}  ·  data: ${DATA_FILE}`);
      log.log(`[koza] public: ${FIXED_BASE}  ·  box: ${BOX_BASE}  ·  trust-proxy hops: ${TRUST_PROXY}`);
      if (!ADMIN_KEY) log.warn("[koza] KOZA_ADMIN_KEY empty — admin endpoints are disabled");
      return address;
    } catch (error) {
      // A failed bind must not keep the database lock or any timers.
      await close();
      throw error;
    }
  }

  function listen() {
    if (shuttingDown) return Promise.reject(new Error("This server has already been closed"));
    return opening ??= start();
  }

  async function shutdown() {
    shuttingDown = true;
    clearInterval(limitTimer);
    // Drop readiness and new admissions before waiting. Only pairs already
    // connected can finish; the store is still exclusively held by this owner.
    const active = Promise.all([streams.beginDrain(), signaling.beginDrain()]);
    if (DRAIN_MS > 0) {
      let deadline;
      try {
        await Promise.race([active, new Promise((resolve) => {
          deadline = setTimeout(resolve, DRAIN_MS).unref();
        })]);
      } finally {
        clearTimeout(deadline);
      }
    }
    rooms.stop();
    const closeSignaling = signaling.stop();
    policy.dispose();
    geo.dispose();
    resolver.dispose();
    saveDb();
    store?.drain();
    // Closing before an asynchronous DNS bind finishes can leave a newly
    // listening socket behind. Wait for that bind, not for start() itself.
    if (binding) await binding.catch(() => undefined);
    if (server.listening) {
      const force = setTimeout(() => server.closeAllConnections(), 2000).unref();
      try {
        await new Promise((resolve) => server.close(resolve));
      } finally {
        clearTimeout(force);
      }
    }
    await closeSignaling;
    try {
      store?.close();
    } catch (error) {
      storageFailure(error);
    }
    return !telemetry.lastPersistError;
  }

  function close() {
    return closing ??= shutdown();
  }

  return { listen, close, ready: () => server.listening && storageReady() };
}

module.exports = { createApp };
