// SPDX-License-Identifier: MPL-2.0
"use strict";

const crypto = require("node:crypto");
const { firstMatch } = require("./rules");

const MAX_QUERY_BYTES = 8192;
const ATTEMPT_MS = 5 * 60_000;
const CACHE_LIMIT = 10_000;

// A visit is one opening, not one HTTP call. Keep short-lived opaque gates
// in memory only. Replaying a request is idempotent; knowing a visitId does
// not authorize a password or acknowledge a notice.
function createResolver({
  getStore, verifyPass, bumpBurst, lookupIp, clientIp, HttpError,
  now = Date.now, random = Math.random,
}) {
  const openings = new Map();
  const tokens = new Map();
  let stopped = false;
  const secret = crypto.randomBytes(32);
  const digest = (values) => crypto.createHmac("sha256", secret).update(JSON.stringify(values)).digest("hex");
  const expired = () => new HttpError(410, "visit expired; reopen this link");

  function prune() {
    const time = now();
    for (const map of [tokens, openings]) {
      for (const [key, state] of map) if (state.expires <= time) map.delete(key);
    }
  }
  const timer = setInterval(prune, 30_000).unref();

  function available(map) {
    // Refuse new gated work rather than silently evicting an in-flight
    // decision or counting the same retry twice under memory pressure.
    if (map.size >= CACHE_LIMIT) throw new HttpError(503, "too many active visits; retry shortly");
  }

  function currentCount(visit) {
    if (stopped || visit.expires <= now()) throw expired();
    // The immutable, never-reused row id ties a gate to this creation,
    // not to a slug that may have been deleted and assigned a new target.
    const count = getStore().visitCount(visit.link.id);
    if (count === undefined) throw expired();
    return count;
  }

  function challenge(visit, index, type, wrong, hash, text) {
    currentCount(visit);
    available(tokens);
    const token = crypto.randomBytes(24).toString("base64url");
    if (type === "notice" && !getStore().notice(visit.link.id)) throw expired();
    tokens.set(token, { visit, index, hash, type, expires: visit.expires, result: null });
    if (type === "notice") return { type, text, token };
    return { type, token, ...(wrong ? { wrong: true } : {}) };
  }

  async function decide(visit, password) {
    const { link, ctx, passed } = visit;
    const rules = link.rules || [];
    const exact = rules.some((r) => r.when.some((c) => c.field === "visits"));
    if (link.password && !passed.has(-1)) {
      if (!password || !(await verifyPass(link.password, password))) {
        return challenge(visit, -1, "password", !!password, link.password);
      }
      passed.add(-1);
      password = ""; // a legacy link may have two independent gates
    }
    if (ctx.burst === undefined && rules.some((r) => r.when.some((c) => c.field === "ip_burst"))) {
      ctx.burst = bumpBurst(link.id, ctx.ip);
    }

    // All non-count inputs are frozen for this opening. Re-evaluate only
    // when an asynchronous check raced an authorized, count-sensitive visit.
    for (;;) {
      ctx.clicks = currentCount(visit);
      const index = rules.length ? await firstMatch(rules, ctx) : -1;
      const live = rules.length ? currentCount(visit) : ctx.clicks;
      if (exact && live !== ctx.clicks) continue;
      const action = rules[index]?.then;
      if (action?.action === "block") return { type: "block", text: action.text || "" };
      if (action?.action === "notice" && !passed.has(index)) {
        return challenge(visit, index, "notice", false, null, action.text);
      }
      if (action?.action === "password" && !passed.has(index)) {
        if (!password || !(await verifyPass(action.password, password))) {
          return challenge(visit, index, "password", !!password, action.password);
        }
        passed.add(index);
        password = "";
        continue;
      }
      // Never use the rate-limited analytics endpoint to reserve a visit.
      // No await separates the final snapshot from the compare-and-increment.
      if (!getStore().visit(link.id, live)) continue;
      return { type: "redirect", url: action?.action === "redirect" ? action.url : link.url };
    }
  }

  function begin(link, scope, profile, query, referrer) {
    const samples = new Map();
    const time = now();
    let geo;
    const ctx = {
      ...profile,
      query: new URLSearchParams(query), referrer, now: time,
      geo: () => (geo ??= lookupIp(profile.ip)),
      random: (condition) => {
        if (!samples.has(condition)) samples.set(condition, random());
        return samples.get(condition);
      },
    };
    return { link, scope, ctx, expires: time + ATTEMPT_MS, passed: new Set() };
  }

  async function resume(link, scope, token, password, confirm) {
    const gate = tokens.get(token);
    if (!gate || gate.expires <= now() || gate.visit.link.id !== link.id || gate.visit.scope !== scope) {
      throw expired();
    }
    if (gate.type === "password") {
      // Even successful retries require the credential, not just the token.
      const accepted = password && await verifyPass(gate.hash, password);
      currentCount(gate.visit);
      if (!accepted) {
        return { type: "password", token, wrong: true };
      }
    } else {
      if (confirm !== true) throw new HttpError(400, "confirm this notice to continue");
      currentCount(gate.visit);
    }
    if (!gate.result) {
      gate.visit.passed.add(gate.index);
      gate.result = decide(gate.visit, "").catch((error) => {
        gate.result = null;
        throw error;
      });
    }
    return gate.result;
  }

  async function resolveLink(link, req, extra = {}) {
    if (stopped) throw expired();
    const profile = {
      ip: clientIp(req), ua: req.headers["user-agent"] || "", lang: req.headers["accept-language"] || "",
    };
    const scope = digest([link.id, profile.ip, profile.ua]);
    const password = typeof extra.password === "string" ? extra.password.trim() : "";
    if (extra.token !== undefined) return resume(link, scope, extra.token, password, extra.confirm);
    if (extra.confirm !== undefined) throw expired();

    if (extra.query !== undefined && typeof extra.query !== "string") throw new HttpError(400, "invalid query");
    const query = extra.query || "";
    if (Buffer.byteLength(query) > MAX_QUERY_BYTES) throw new HttpError(414, "query too long");
    if (extra.referrer !== undefined && typeof extra.referrer !== "string") throw new HttpError(400, "invalid referrer");
    const referrer = extra.referrer ?? req.headers.referer ?? "";
    if (Buffer.byteLength(referrer) > MAX_QUERY_BYTES) throw new HttpError(400, "referrer too long");
    if (extra.visitId === undefined) return decide(begin(link, scope, profile, query, referrer), password);
    if (typeof extra.visitId !== "string" || !/^[a-zA-Z0-9_-]{16,128}$/.test(extra.visitId)) {
      throw new HttpError(400, "visitId must be a random identifier of 16-128 characters");
    }

    const key = digest([scope, extra.visitId]);
    const fingerprint = digest([query, referrer, password]);
    const previous = openings.get(key);
    if (previous && previous.expires > now()) {
      if (previous.fingerprint !== fingerprint) throw new HttpError(409, "visitId conflicts with another request");
      return previous.result;
    }
    available(openings);
    const visit = begin(link, scope, profile, query, referrer);
    const result = decide(visit, password).catch((error) => {
      if (openings.get(key)?.result === result) openings.delete(key);
      throw error;
    });
    openings.set(key, { result, fingerprint, expires: visit.expires });
    return result;
  }

  function dispose() {
    stopped = true;
    clearInterval(timer);
    openings.clear();
    tokens.clear();
  }

  return { resolveLink, dispose };
}

module.exports = { createResolver };
