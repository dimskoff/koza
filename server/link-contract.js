// SPDX-License-Identifier: MPL-2.0
"use strict";

// No environment, storage or Node dependencies: the rule editor and the
// API both run this contract. Network and instance policy remain server-only.
const contract = require("./contract.json");
const SLUG = new RegExp(contract.slugPattern);
const RESERVED = new Set(contract.reservedSlugs);

function slugError(slug) {
  if (!slug) return null;
  if (!SLUG.test(slug)) return "invalid slug: 3-32 letters, digits, underscores or dashes";
  if (RESERVED.has(slug)) return "this name is reserved";
  return null;
}

const MAX_URL_LENGTH = contract.maxUrlLength;

/* Any app scheme is allowed (happ://, tg://, steam://, mailto:, …) except the
 * ones a browser would execute or resolve locally. */
const BLOCKED_SCHEMES = new Set(contract.blockedSchemes);
const SCHEME_URL_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const BARE_SCHEME_RE = new RegExp(`^(${contract.bareSchemes.join("|")}):`, "i");

const isWebUrl = (u) => u.protocol === "http:" || u.protocol === "https:";

function normalizeUrl(raw, stored = false) {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  // Percent-encoding a Unicode path can expand a valid URL in the response.
  if (!value || (!stored && value.length > MAX_URL_LENGTH)) return null;
  if (/[\s\p{Cc}]/u.test(value)) return null;
  /* no scheme typed → assume a web address */
  if (!SCHEME_URL_RE.test(value) && !BARE_SCHEME_RE.test(value)) {
    if (stored) return null;
    value = `https://${value}`;
  }
  try {
    const u = new URL(value);
    if (BLOCKED_SCHEMES.has(u.protocol.toLowerCase()) || (stored && (u.username || u.password))) return null;
    if (isWebUrl(u)) {
      if (!u.hostname) return null;
      if (!u.hostname.includes(".") && !u.hostname.startsWith("[")) return null;
      return u.toString();
    }
    /* custom scheme: keep exactly what the user typed (URL() may re-encode it) */
    return value;
  } catch {
    return null;
  }
}

const {
  maxRules: MAX_RULES,
  maxConditions: MAX_CONDITIONS,
  maxText: MAX_TEXT,
  maxValue: MAX_VALUE,
  fields: FIELDS,
  actions: ACTIONS,
  minPasswordLength,
} = contract;
const PARAM_NAME = new RegExp(`^[\\w.\\-[\\]]{1,${FIELDS.param.maxKeyLength}}$`);

class RuleError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
    this.ruleIndex = 0;
  }
}

function destination(raw, invalid) {
  const url = normalizeUrl(raw);
  if (!url) throw new RuleError(invalid);
  const target = new URL(url);
  if (target.username || target.password) {
    throw new RuleError("links with embedded credentials are not allowed", 422);
  }
  return url;
}

function addressFamily(addr) {
  // Unlike URL parsing, this rejects shorthand IPv4 and zero-padded octets.
  if (!addr.includes(":")) {
    const parts = addr.split(".");
    return parts.length === 4 && parts.every((n) => /^(?:0|[1-9]\d{0,2})$/.test(n) && Number(n) <= 255) ? 4 : 0;
  }
  // Accept saved IPv6 zone identifiers. URL only parses the address part.
  const [literal, zone, extra] = addr.split("%");
  if (extra !== undefined || (zone !== undefined && !/^[\da-z.:-]+$/i.test(zone))) return 0;
  if (!/^[\da-f:.]+$/i.test(literal)) return 0;
  try {
    return new URL(`http://[${literal}]/`).hostname.startsWith("[") ? 6 : 0;
  } catch {
    return 0;
  }
}

const clean = (v, max = MAX_VALUE) =>
  String(v ?? "")
    .replace(/\p{Cc}/gu, "")
    .trim()
    .slice(0, max);

/* messages keep their line breaks (max 3 blank lines in a row) */
const cleanText = (v, max = MAX_TEXT) =>
  String(v ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\p{Cc}/gu, (ch) => ch === "\n" ? ch : "")
    .replace(/\n{4,}/g, "\n\n\n")
    .trim()
    .slice(0, max);

const list = (v) =>
  clean(v)
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

function integer(value, low, high, where) {
  const numeric = typeof value === "number" ||
    (typeof value === "string" && /^\d+$/.test(value));
  const n = numeric ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n < low || n > high) {
    throw new RuleError(`${where}: enter a whole number between ${low} and ${high}`);
  }
  return n;
}

function subnet(item, where) {
  const [addr, bits, extra] = item.split("/");
  const family = addressFamily(addr);
  if (!family || extra !== undefined) throw new RuleError(`${where}: invalid IP or subnet`);
  return {
    addr, type: family === 6 ? "ipv6" : "ipv4",
    bits: bits === undefined ? undefined : integer(bits, 0, family === 6 ? 128 : 32, where),
  };
}

function validateCondition(c, where) {
  if (!c || typeof c !== "object" || Array.isArray(c)) throw new RuleError(`${where}: bad condition`);
  const { field, op } = c;
  const spec = typeof field === "string" && Object.hasOwn(FIELDS, field) ? FIELDS[field] : null;
  if (!spec) throw new RuleError(`${where}: unknown field`);
  if (!spec.ops.includes(op)) throw new RuleError(`${where}: invalid operator for ${field}`);
  if (!["none", "int", "percent"].includes(spec.kind) && op !== "exists" &&
      (typeof c.value !== "string" || c.value.length > MAX_VALUE)) {
    throw new RuleError(`${where}: value must be text of at most ${MAX_VALUE} characters`);
  }
  const out = { field, op };

  switch (spec.kind) {
    case "none":
      break;
    case "codes": {
      const codes = list(c.value).map((s) => s.toLowerCase());
      if (!codes.length || codes.some((s) => !/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(s))) {
        throw new RuleError(`${where}: use codes like RU, US, DE`);
      }
      // Lookups return two-letter codes. "USA" would never match, and
      // "is not USA" would match everyone.
      if (field === "country" && codes.some((s) => s.length !== 2)) {
        throw new RuleError(`${where}: use two-letter country codes like RU, US, DE`);
      }
      out.value = codes.join(",");
      break;
    }
    case "cidrs": {
      const items = list(c.value);
      if (!items.length || items.length > spec.maxItems) throw new RuleError(`${where}: list 1–${spec.maxItems} IPs or subnets`);
      for (const item of items) subnet(item, where);
      out.value = items.join(",");
      break;
    }
    case "int":
    case "percent":
      out.value = String(integer(c.value, spec.min, spec.max, where));
      break;
    case "enum": {
      const v = clean(c.value).toLowerCase();
      if (!spec.values.includes(v)) throw new RuleError(`${where}: pick one of ${spec.values.join(", ")}`);
      out.value = v;
      break;
    }
    case "param": {
      const key = typeof c.key === "string" ? c.key.trim() : "";
      if (!PARAM_NAME.test(key)) throw new RuleError(`${where}: parameter name like "ref"`);
      out.key = key;
      if (op !== "exists") {
        const v = clean(c.value);
        if (!v) throw new RuleError(`${where}: parameter value is empty`);
        out.value = v;
      }
      break;
    }
    case "text": {
      const v = clean(c.value).toLowerCase();
      if (!v) throw new RuleError(`${where}: text is empty`);
      out.value = v;
      break;
    }
    case "date": {
      const t = Date.parse(clean(c.value));
      if (!Number.isFinite(t)) throw new RuleError(`${where}: pick a date`);
      out.value = new Date(t).toISOString();
      break;
    }
  }
  return out;
}

/* Validate shape first. The shortener checks all distinct destinations
 * together, then replaces each rule password with its salted hash. */
function validateRules(input, globalPassword = false) {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw new RuleError("rules must be a list");
  if (input.length > MAX_RULES) throw new RuleError(`at most ${MAX_RULES} rules`);

  const out = [];
  for (let i = 0; i < input.length; i++) {
    try {
      const r = input[i];
      const where = `rule ${i + 1}`;
      if (!r || typeof r !== "object" || Array.isArray(r)) throw new RuleError(`${where}: bad rule`);
      if (!Array.isArray(r.when)) throw new RuleError(`${where}: when must be a list (use [] for always)`);
      const when = r.when;
      if (!when.length && i + 1 < input.length) throw new RuleError(`${where}: always must be the last rule`);
      if (when.length > MAX_CONDITIONS) throw new RuleError(`${where}: at most ${MAX_CONDITIONS} conditions`);
      const conditions = when.map((c, k) => validateCondition(c, `${where}, condition ${k + 1}`));

      // A previous conjunction always wins if it is a subset of this one.
      // Compare canonical values, never conflate 001 and 1 for URL parameters.
      const keys = new Set(conditions.map((c) => JSON.stringify(c)));
      const shadow = out.findIndex((previous) =>
        previous.when.every((c) => c.field !== "random" && keys.has(JSON.stringify(c))));
      if (shadow !== -1) throw new RuleError(`${where}: rule #${shadow + 1} matches first. Move or change this rule.`);

      const t = r.then || {};
      const action = t.action;
      if (!ACTIONS.includes(action)) throw new RuleError(`${where}: choose what happens`);
      /** @type {{ action: string, url?: string, password?: string, text?: string }} */
      const then = { action };
      if ((action === "notice" || action === "block") && t.text !== undefined &&
          (typeof t.text !== "string" || t.text.length > MAX_TEXT)) {
        throw new RuleError(`${where}: text must be at most ${MAX_TEXT} characters`);
      }
      if (action === "redirect") {
        then.url = destination(t.url, `${where}: redirect target is not a valid link`);
      } else if (action === "password") {
        if (globalPassword) throw new RuleError(`${where}: choose either a link password or a password rule, not both`);
        const pw = typeof t.password === "string" ? t.password.trim() : "";
        if (pw.length < minPasswordLength) throw new RuleError(`${where}: password needs at least ${minPasswordLength} characters`);
        then.password = pw;
      } else if (action === "notice") {
        const text = cleanText(t.text);
        if (!text) throw new RuleError(`${where}: write the message to show`);
        then.text = text;
      } else if (action === "block") {
        const text = cleanText(t.text);
        if (text) then.text = text;
      }
      out.push({ when: conditions, then });
    } catch (error) {
      if (error instanceof RuleError) error.ruleIndex = i;
      throw error;
    }
  }
  return out;
}

function validateLink(body) {
  const url = destination(body.url, "invalid url: try https://example.com");
  if (body.slug !== undefined && typeof body.slug !== "string") throw new RuleError("invalid slug");
  const slug = (body.slug || "").trim().toLowerCase();
  const error = slugError(slug);
  if (error) throw new RuleError(error, SLUG.test(slug) && RESERVED.has(slug) ? 409 : 400);
  if (body.requirePassword !== undefined && typeof body.requirePassword !== "boolean") {
    throw new RuleError("requirePassword must be boolean");
  }
  const password = typeof body.password === "string" ? body.password.trim() : "";
  if ((body.requirePassword || body.password !== undefined) && password.length < contract.minPasswordLength) {
    throw new RuleError(`password must be at least ${contract.minPasswordLength} characters`);
  }
  if (body.passwordHash !== undefined || (body.requirePassword === false && password)) {
    throw new RuleError("use one explicit password setting");
  }
  const rules = validateRules(body.rules, Boolean(password));
  return { url, slug, password, rules };
}

// Only fields both the simulator and the server know are evaluated here.
// Null means the visitor sample is missing a signal, not a match.
function matchSample(c, { query, clicks, device, os }) {
  const pos = (matches) => c.op === "is_not" ? !matches : matches;
  switch (c.field) {
    case "visits":
      if (c.op === "gte") return clicks >= Number(c.value);
      return c.op === "gt" ? clicks > Number(c.value) : clicks < Number(c.value);
    case "param": {
      const actual = query.get(c.key);
      if (c.op === "exists") return actual !== null;
      if (c.op === "contains") return actual !== null && actual.toLowerCase().includes(c.value.toLowerCase());
      return pos(actual === c.value);
    }
    case "device":
    case "os": {
      const observed = c.field === "device" ? device : os;
      return !!observed && pos(observed === c.value);
    }
    default:
      return null;
  }
}

module.exports = {
  normalizeUrl, slugError, validateLink, validateRules, validateCondition, RuleError, subnet, matchSample,
};
