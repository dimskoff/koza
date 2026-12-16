// SPDX-License-Identifier: MPL-2.0
"use strict";

const crypto = require("node:crypto");
const contract = require("./contract.json");
const { normalizeUrl, PolicyUnavailable } = require("./destination-policy");
const { validateRules, RuleError } = require("./rules");

const SLUG = new RegExp(contract.slugPattern);
const RESERVED = new Set(contract.reservedSlugs);
const PAGE_SIZE = 100;
const CREATE_BUDGET_MS = 8000;

function publicLink(l, origin, forCreator = false) {
  const locked = Boolean(l.password);
  const rules = l.rules?.length || 0;
  return {
    slug: l.slug,
    url: !forCreator && (locked || rules) ? null : l.url,
    short_url: `${origin}/${l.slug}`,
    password: locked,
    rules,
    clicks: l.clicks,
    visits: l.visits ?? 0,
    notices: l.notices ?? 0,
    created_at: new Date(l.createdAt).toISOString(),
  };
}

function encodeCursor(link) {
  return Buffer.from(`${link.createdAt}:${link.slug}`).toString("base64url");
}

function decodeCursor(raw) {
  if (!raw || raw.length > 100 || !/^[\w-]+$/.test(raw)) return null;
  const [stamp, slug, extra] = Buffer.from(raw, "base64url").toString("utf8").split(":");
  const createdAt = Number(stamp);
  if (!Number.isSafeInteger(createdAt) || createdAt < 0 || !slug || !SLUG.test(slug) || extra !== undefined) return null;
  const cursor = { createdAt, slug };
  return encodeCursor(cursor) === raw ? cursor : null;
}

function requestIdentity(key, normalized, HttpError) {
  if (key === undefined) return null;
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{16,128}$/.test(key)) {
    throw new HttpError(400, "idempotencyKey must be a random identifier of 16-128 characters");
  }
  // Neither the key nor a fast unkeyed digest of the supplied passwords
  // belongs in storage. Callers generate a fresh UUID for each intent.
  return {
    key: crypto.createHash("sha256").update(key).digest("hex"),
    hash: crypto.createHmac("sha256", key).update(JSON.stringify(normalized)).digest("hex"),
  };
}

function createShortener({ policy, newSalt, hashPass, randomFrom, HttpError, now = Date.now }) {
  async function passwordHash(password) {
    const salt = newSalt();
    return { kind: "scrypt", salt, hash: await hashPass(password, salt) };
  }

  async function create(store, body, signal) {
    const url = normalizeUrl(body.url);
    if (!url) throw new HttpError(400, "invalid url: try https://example.com");
    if (body.slug !== undefined && typeof body.slug !== "string") throw new HttpError(400, "invalid slug");
    const slug = (body.slug || "").trim().toLowerCase();
    if (slug && !SLUG.test(slug)) throw new HttpError(400, "invalid slug: 3-32 letters, digits, underscores or dashes");
    if (RESERVED.has(slug)) throw new HttpError(409, "this name is reserved");
    if (body.requirePassword !== undefined && typeof body.requirePassword !== "boolean") {
      throw new HttpError(400, "requirePassword must be boolean");
    }
    const password = typeof body.password === "string" ? body.password.trim() : "";
    if ((body.requirePassword || body.password !== undefined) && password.length < contract.minPasswordLength) {
      throw new HttpError(400, `password must be at least ${contract.minPasswordLength} characters`);
    }
    if (body.passwordHash !== undefined || (body.requirePassword === false && password)) {
      throw new HttpError(400, "use one explicit password setting");
    }
    let rules;
    try {
      rules = await validateRules(body.rules, { normalizeUrl });
    } catch (error) {
      if (error instanceof RuleError) throw new HttpError(400, error.message);
      throw error;
    }
    if (password && rules.some((r) => r.then.action === "password")) {
      throw new HttpError(400, "choose either a link password or a password rule, not both");
    }

    const request = requestIdentity(body.idempotencyKey, { url, slug, password, rules }, HttpError);
    const replay = () => {
      if (!request) return null;
      const previous = store.request(request.key);
      if (previous && previous.hash !== request.hash) {
        throw new HttpError(409, "idempotencyKey already used for a different link");
      }
      return previous?.link;
    };
    const previous = replay();
    if (previous) return previous;

    const destinations = [url];
    for (const r of rules) if (r.then.action === "redirect") destinations.push(r.then.url);
    const invalid = await policy.check(destinations, signal);
    if (invalid) throw new HttpError(422, invalid);

    for (const rule of rules) {
      if (rule.then.action !== "password") continue;
      signal.throwIfAborted();
      rule.then.password = await passwordHash(rule.then.password);
    }
    const stored = password ? await passwordHash(password) : null;
    signal.throwIfAborted();

    // Do not reserve a name before any asynchronous check. These final
    // statements have no await between them and the store has a single owner.
    const concurrent = replay();
    if (concurrent) return concurrent;
    const link = { slug, url, password: stored, ...(rules.length ? { rules } : {}), createdAt: now(), clicks: 0 };
    if (slug) {
      if (!store.createLink(link, request ?? undefined)) throw new HttpError(409, "slug already taken");
    } else {
      do {
        link.slug = randomFrom(contract.slugAlphabet, 6);
      } while (RESERVED.has(link.slug) || !store.createLink(link, request ?? undefined));
    }
    return link;
  }

  async function shorten(store, body, clientSignal) {
    const signal = AbortSignal.any([clientSignal, AbortSignal.timeout(CREATE_BUDGET_MS)]);
    try {
      return await create(store, body, signal);
    } catch (error) {
      if (signal.aborted) throw new HttpError(503, "creation interrupted; retry with the same idempotencyKey");
      if (error instanceof PolicyUnavailable) throw new HttpError(503, error.message);
      throw error;
    }
  }

  function list(store, params, origin) {
    const limit = params.get("limit") ?? String(PAGE_SIZE);
    if (!/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > PAGE_SIZE) throw new HttpError(400, "invalid limit");
    const cursor = decodeCursor(params.get("cursor"));
    if (params.has("cursor") && !cursor) throw new HttpError(400, "invalid cursor");
    const rows = store.listLinks(Number(limit) + 1, cursor);
    const more = rows.length > Number(limit);
    if (more) rows.pop();
    const items = rows.map((l) => publicLink(l, origin));
    return {
      total: store.totals().links, items, next_cursor: more ? encodeCursor(rows.at(-1)) : null,
      // Preserve 2.3.1 list consumers while exposing the complete cursor API.
      links: items, count: items.length,
    };
  }

  function status(store, slugs) {
    if (!Array.isArray(slugs) || !slugs.length || slugs.length > 50 ||
        slugs.some((s) => typeof s !== "string" || !SLUG.test(s))) {
      throw new HttpError(400, "supply 1-50 valid slugs");
    }
    const links = [];
    for (const slug of new Set(slugs)) {
      const l = store.getLink(slug);
      if (l) links.push({
        slug, created_at: new Date(l.createdAt).toISOString(), clicks: l.clicks,
        password: !!l.password, rules: !!l.rules?.length,
      });
    }
    return { links };
  }

  return { shorten, list, status };
}

module.exports = { createShortener, publicLink };
