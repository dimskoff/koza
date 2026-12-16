/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * IP intelligence for link rules (country, VPN, datacenter) via public HTTPS
 * APIs — no databases are downloaded or stored.
 *
 *   1. proxycheck.io  — country + direct VPN / proxy verdict (free tier;
 *                       KOZA_PROXYCHECK_KEY raises the daily quota)
 *   2. ipwho.is       — fallback: country + network owner; "datacenter" is
 *                       inferred from the owner (cloud / hosting providers)
 *
 * Privacy: a lookup happens ONLY when a visited link has a country / VPN /
 * datacenter rule. Results live in memory for an hour, never on disk.
 * Plain-HTTP services (ip-api.com free tier) are deliberately not used.
 */

"use strict";

const { isIP } = require("node:net");
const LOOKUP_TIMEOUT_MS = 1500;
const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX = 20_000;
const PROXYCHECK_KEY = (process.env.KOZA_PROXYCHECK_KEY || "").trim();
const DISABLED = /^(0|false|off|no)$/i.test(String(process.env.KOZA_GEO_LOOKUP || ""));

/* network owners that are clouds / hosters / VPN infrastructure */
const DATACENTER_RE = new RegExp(
  [
    "amazon",
    "aws",
    "google",
    "microsoft",
    "azure",
    "digitalocean",
    "hetzner",
    "ovh",
    "linode",
    "akamai",
    "vultr",
    "choopa",
    "contabo",
    "leaseweb",
    "scaleway",
    "online s\\.a\\.s",
    "oracle",
    "alibaba",
    "tencent",
    "huawei cloud",
    "cloudflare",
    "fastly",
    "m247",
    "datacamp",
    "cdn77",
    "hostinger",
    "ionos",
    "godaddy",
    "hostwinds",
    "colocrossing",
    "psychz",
    "quadranet",
    "servers\\.com",
    "selectel",
    "timeweb",
    "beget",
    "reg\\.ru",
    "aeza",
    "ihor",
    "firstbyte",
    "kamatera",
    "upcloud",
    "netcup",
    "worldstream",
    "gcore",
    "g-core",
    "packet",
    "equinix",
    "hosting",
    "datacenter",
    "data center",
    "dedicated",
    "server",
    "vps",
    "cloud",
    "colo",
  ].join("|"),
  "i",
);

// An unavailable lookup is neither a positive nor a negative match.
const UNKNOWN = Object.freeze({ country: null, vpn: null, datacenter: null, source: "none" });
const countryOf = (v) => typeof v === "string" && /^[a-z]{2}$/i.test(v) ? v.toUpperCase() : null;

function isPublicIp(ip) {
  if (typeof ip !== "string" || !isIP(ip)) return false;
  const v4 = ip.replace(/^::ffff:/, "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(v4)) {
    const [a, b] = v4.split(".").map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  const v6 = ip.toLowerCase();
  return !(v6 === "::1" || v6 === "::" || /^f[cd]|^fe[89ab]|^ff/.test(v6));
}

async function getJson(url) {
  const r = await fetch(url, {
    headers: { accept: "application/json", "user-agent": "koza-link-rules/1" },
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`http ${r.status}`);
  return r.json();
}

async function viaProxycheck(ip, readJson) {
  const key = PROXYCHECK_KEY ? `&key=${encodeURIComponent(PROXYCHECK_KEY)}` : "";
  const data = await readJson(`https://proxycheck.io/v2/${encodeURIComponent(ip)}?vpn=1&asn=1${key}`);
  const row = data && data[ip];
  if (!row || (data.status !== "ok" && data.status !== "warning")) throw new Error("no answer");
  const org = `${row.provider || ""} ${row.organisation || ""}`.trim();
  const verdicts = [row.vpn, row.proxy];
  const vpn = verdicts.includes("yes") ? true : verdicts.includes("no") ? false : null;
  const hosting = /hosting|data\s*cent(?:er|re)/i.test(String(row.type || ""));
  return {
    country: countryOf(row.isocode),
    vpn,
    datacenter: hosting || (org ? DATACENTER_RE.test(org) : null),
    source: "proxycheck.io",
  };
}

async function viaIpwho(ip, readJson) {
  const data = await readJson(`https://ipwho.is/${encodeURIComponent(ip)}`);
  if (!data || data.success === false) throw new Error("no answer");
  const org = `${data.connection?.org || ""} ${data.connection?.isp || ""}`.trim();
  return {
    country: countryOf(data.country_code),
    vpn: null, // A hosting ASN is not a VPN verdict.
    datacenter: org ? DATACENTER_RE.test(org) : null,
    source: "ipwho.is",
  };
}

async function lookupUncached(ip, readJson) {
  for (const provider of [viaProxycheck, viaIpwho]) {
    try {
      return await provider(ip, readJson);
    } catch {
      /* try the next one */
    }
  }
  return UNKNOWN;
}

function createGeoLookup({ disabled = DISABLED, readJson = getJson, now = Date.now } = {}) {
  const cache = new Map();
  const inflight = new Map();
  let stopped = false;

  function prune() {
    const current = now();
    for (const [ip, entry] of cache) {
      if (entry.expiresAt <= current) cache.delete(ip);
    }
    return cache.size;
  }
  // Old addresses must disappear even when the same visitor never returns.
  const timer = disabled ? null : setInterval(prune, 60_000).unref();

  async function lookupIp(ip) {
    if (stopped || disabled || !isPublicIp(ip)) return UNKNOWN;
    const hit = cache.get(ip);
    if (hit && now() < hit.expiresAt) return hit.value;
    if (inflight.has(ip)) return inflight.get(ip);
    if (inflight.size >= CACHE_MAX) return UNKNOWN;
    const request = lookupUncached(ip, readJson).then((value) => {
      inflight.delete(ip);
      if (stopped) return UNKNOWN;
      cache.delete(ip);
      if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
      const ttl = value.source === "none" ? 60_000 : CACHE_TTL_MS;
      cache.set(ip, { expiresAt: now() + ttl, value });
      return value;
    });
    inflight.set(ip, request);
    return request;
  }

  function dispose() {
    stopped = true;
    clearInterval(timer);
    cache.clear();
    inflight.clear();
  }

  return { lookupIp, prune, dispose };
}

const { lookupIp } = createGeoLookup();
module.exports = { lookupIp, createGeoLookup, isPublicIp, DATACENTER_RE };
