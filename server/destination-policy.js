// SPDX-License-Identifier: MPL-2.0
"use strict";

const fs = require("node:fs/promises");
const { domainToASCII } = require("node:url");
const { isIP } = require("node:net");
const { publicIp } = require("./public-ip");
const { normalizeUrl } = require("./link-contract");

const isWebUrl = (u) => u.protocol === "http:" || u.protocol === "https:";

function domainMatches(hostname, domain) {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

function isPrivateHost(hostname) {
  const h = hostname.replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) {
    return true;
  }
  return isIP(h) !== 0 && !publicIp(h);
}

class PolicyUnavailable extends Error {}

function parseDomains(text) {
  const values = text.split(/\r?\n/).map((line) => line.replace(/#.*/, "").trim().toLowerCase()).filter(Boolean);
  return [...new Set(values.map((value) => {
    if (/[/@:#?\\\s]/.test(value)) throw new Error("Invalid blocklist entry");
    const ascii = domainToASCII(value.replace(/\.$/, ""));
    if (!ascii || ascii.length > 253 || ascii.split(".").some((x) => !/^[a-z0-9_-]{1,63}$/.test(x))) {
      throw new Error("Invalid blocklist entry");
    }
    return ascii;
  }))];
}

// The environment list gets the same normalization as the file. A typo there
// must not stop the service or disable the remaining entries.
function configuredDomains(entries) {
  return entries.flatMap((entry) => {
    try {
      return parseDomains(entry);
    } catch {
      console.warn("[koza] ignoring invalid KOZA_BLOCKED_DOMAINS entry:", entry);
      return [];
    }
  });
}

function createDestinationPolicy({
  blocklistFile, configured: entries = [], hosts = [], key, version,
  readFile = fs.readFile, fetchImpl = fetch, refreshMs = 30_000, lookupMs = 3000, now = Date.now,
}) {
  const own = hosts.map((h) => new URL("http://" + h).hostname.replace(/\.$/, ""));
  const configured = configuredDomains(entries);
  let domains = null;
  let updatedAt = null;
  let stale = false;
  let refreshing;

  async function load() {
    try {
      const bytes = await readFile(blocklistFile);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      domains = [...configured, ...parseDomains(text)];
    } catch (error) {
      // A deliberately absent file is an empty override. Any other error,
      // including a partial/invalid edit, keeps the last known good policy.
      if (error.code !== "ENOENT") {
        stale = true;
        return;
      }
      domains = [...configured];
    }
    stale = false;
    updatedAt = new Date(now()).toISOString();
  }

  function refresh() {
    refreshing ??= load().finally(() => { refreshing = null; });
    return refreshing;
  }

  const initial = refresh();
  const timer = setInterval(refresh, refreshMs).unref();

  async function check(targets, signal) {
    await initial;
    signal.throwIfAborted();
    if (!domains) throw new PolicyUnavailable("destination policy is unavailable");
    const web = [];
    for (const target of new Set(targets)) {
      const u = new URL(target);
      const hostname = u.hostname.toLowerCase().replace(/\.$/, "");
      if (u.username || u.password) return "links with embedded credentials are not allowed";
      if (hostname && domains.some((d) => domainMatches(hostname, d))) return "this destination is blocked";
      if (!isWebUrl(u)) continue;
      if (isPrivateHost(hostname)) return "private or local addresses cannot be shortened";
      if (own.some((d) => domainMatches(hostname, d))) return "links to this service cannot be shortened";
      web.push(target);
    }

    // One bounded batch for the main URL and all unique HTTP(S) rule
    // destinations. Never send local, blocked, or custom-scheme targets.
    if (!key || !web.length) return null;
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(lookupMs)]);
    try {
      const response = await fetchImpl(
        `https://safebrowsing.googleapis.com/v4/threatMatches:find?key=${encodeURIComponent(key)}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client: { clientId: "koza", clientVersion: version },
            threatInfo: {
              threatTypes: ["MALWARE", "SOCIAL_ENGINEERING", "UNWANTED_SOFTWARE", "POTENTIALLY_HARMFUL_APPLICATION"],
              platformTypes: ["ANY_PLATFORM"],
              threatEntryTypes: ["URL"],
              threatEntries: web.map((url) => ({ url })),
            },
          }),
          signal: timeout,
        },
      );
      if (!response.ok) throw new PolicyUnavailable();
      const data = await response.json();
      timeout.throwIfAborted();
      if (!data || typeof data !== "object" || Array.isArray(data) ||
          (data.matches !== undefined && !Array.isArray(data.matches))) throw new PolicyUnavailable();
      return data.matches?.length ? "a destination is flagged as unsafe" : null;
    } catch {
      throw new PolicyUnavailable("destination check unavailable; please retry");
    }
  }

  return {
    check, refresh,
    status: () => ({ ok: !stale && !!domains, updated_at: updatedAt, using_previous: stale && !!domains }),
    dispose: () => clearInterval(timer),
  };
}

module.exports = { createDestinationPolicy, normalizeUrl, PolicyUnavailable };
