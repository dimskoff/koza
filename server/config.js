// SPDX-License-Identifier: MPL-2.0
"use strict";

const path = require("node:path");
const { publicOrigins } = require("./public-origins");

// Parse a snapshot per instance. Importing the module must not read secrets
// or start timers; callers can supply a private environment for each server.
function readConfig(environment, now = Date.now) {
  const env = (name, fallback = "") => String(environment[name] ?? "").trim() || fallback;
  const list = (raw) =>
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

  /* Numeric env with a fallback: a typo like KOZA_ROOM_TTL_MS=1h must not turn
   * into NaN (rooms that never expire / a server that listens on a random port). */
  const numEnv = (name, fallback) => {
    const n = Number(env(name, String(fallback)));
    return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
  };

  const PORT = numEnv("PORT", 8787);
  const DATA_DIR = env("KOZA_DATA_DIR", path.join(__dirname, "data"));
  const ADMIN_KEY = env("KOZA_ADMIN_KEY");
  const { base, box } = publicOrigins({
    host: env("KOZA_HOST"), baseUrl: env("KOZA_BASE_URL"),
    boxHost: env("KOZA_BOX_HOST"), boxUrl: env("KOZA_BOX_URL"),
  });
  const { host: HOST, origin: FIXED_BASE } = base;
  const { host: BOX_HOST, origin: BOX_BASE } = box;
  const DEFAULT_TTL = 60 * 60 * 1000;
  const configuredTTL = numEnv("KOZA_ROOM_TTL_MS", DEFAULT_TTL);
  const ROOM_TTL_MS = Number.isSafeInteger(configuredTTL) && configuredTTL > 0 &&
    Number.isFinite(new Date(now() + configuredTTL).getTime()) ? configuredTTL : DEFAULT_TTL;
  // Keep the entire stop sequence below Compose's 35-second stop grace.
  const DRAIN_MS = Math.min(30_000, numEnv("KOZA_DRAIN_MS", 5000));

  /* How many reverse proxies sit in front of this process and append to
   * X-Forwarded-For (Traefik/Caddy = 1). 0 = ignore the header entirely. */
  const TRUST_PROXY = numEnv("KOZA_TRUST_PROXY", 0);

  /* Browser origins allowed to call the API cross-origin. Same-origin calls
   * through the Next.js proxy never need CORS. */
  const CORS_ORIGINS = new Set(
    list(env("KOZA_CORS_ORIGINS", `${FIXED_BASE},${BOX_BASE}`)).map((o) => o.replace(/\/+$/, "")),
  );

  /* Domains that may not be shortened (comma list) + optional file, one per line. */
  const BLOCKED_DOMAINS_ENV = list(env("KOZA_BLOCKED_DOMAINS")).map((d) => d.toLowerCase());
  const BLOCKLIST_FILE = env("KOZA_BLOCKLIST_FILE", path.join(DATA_DIR, "blocklist.txt"));
  const SAFE_BROWSING_KEY = env("KOZA_SAFE_BROWSING_KEY");

  const TURN_SECRET = env("KOZA_TURN_SECRET");
  const TURN_HOST = base.hostname;
  const TURN_URLS = list(
    env("KOZA_TURN_URLS", `turn:${TURN_HOST}:3478?transport=udp,turn:${TURN_HOST}:3478?transport=tcp`),
  );
  const TURN_TTL_S = numEnv("KOZA_TURN_TTL_S", 3600) || 3600;

  return {
    PORT, BIND_HOST: env("KOZA_BIND_HOST") || undefined, DATA_DIR, ADMIN_KEY,
    HOST, BOX_HOST, FIXED_BASE, BOX_BASE, ROOM_TTL_MS, DRAIN_MS, TRUST_PROXY, CORS_ORIGINS,
    BLOCKED_DOMAINS_ENV, BLOCKLIST_FILE, SAFE_BROWSING_KEY,
    TURN_SECRET, TURN_URLS, TURN_TTL_S,
    GEO_DISABLED: !/^(1|true|on|yes)$/i.test(env("KOZA_GEO_LOOKUP")),
    PROXYCHECK_KEY: env("KOZA_PROXYCHECK_KEY"),
  };
}

module.exports = { readConfig };
