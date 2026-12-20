/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Link rules: "IF <conditions> THEN <action>", checked top to bottom, the
 * first matching rule wins; no match → the link's normal destination.
 *
 *   rule      = { when: Condition[], then: Action }      (when = [] → always)
 *   Condition = { field, op, value?, key? }               (all must match)
 *   Action    = { action: "redirect", url }
 *             | { action: "password", password }          (stored as scrypt)
 *             | { action: "notice", text }                 (interstitial + Continue)
 *             | { action: "block", text? }
 */

"use strict";

const net = require("node:net");

const { fields: FIELDS, actions: ACTIONS, maxRules: MAX_RULES, maxConditions: MAX_CONDITIONS } = require("./contract.json");
const { RuleError, validateCondition, validateRules: parseRules, subnet, matchSample } = require("./link-contract");

// Keep the existing asynchronous server API for callers. No application
// policy is injectable here: both surfaces must use the same schema.
async function validateRules(input) {
  return parseRules(input);
}

/* ── visitor context ─────────────────────────────────────────────────── */

function deviceOf(ua) {
  const s = String(ua || "");
  if (!s) return "";
  // In-app browsers (Telegram-Android, Slack, Discord) name their app too, but
  // carry real visitors. The preview fetchers of those apps all contain "bot".
  if (
    /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp|curl|wget|python|httpclient|okhttp|go-http|headless/i.test(
      s,
    )
  ) {
    return "bot";
  }
  if (/ipad|tablet|kindle|silk|playbook|^(?=.*android)(?!.*mobile)/i.test(s)) return "tablet";
  if (/mobi|iphone|ipod|android.*mobile|windows phone|blackberry|opera mini/i.test(s)) return "mobile";
  return /windows|macintosh|linux|x11|cros/i.test(s) ? "desktop" : "";
}

function osOf(ua) {
  const s = String(ua || "");
  if (/iphone|ipad|ipod/i.test(s)) return "ios";
  if (/android/i.test(s)) return "android";
  if (/windows/i.test(s)) return "windows";
  if (/mac os x|macintosh/i.test(s)) return "macos";
  if (/linux|cros/i.test(s)) return "linux";
  return "";
}

// Highest nonzero quality wins; preserve header order when weights tie.
function primaryLang(accept) {
  let language = "";
  let best = 0;
  for (const item of String(accept || "").toLowerCase().split(",")) {
    const m = item.trim().match(/^([a-z]{2,3}(?:-[a-z0-9]{1,8})*)(?:\s*;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/);
    if (!m) continue;
    const weight = m[2] === undefined ? 1 : Number(m[2]);
    if (weight > best) {
      best = weight;
      language = m[1];
    }
  }
  return language;
}

function ipInList(ip, value) {
  const fam = net.isIP(ip.replace(/^::ffff:/, "")) || 0;
  if (!fam) return null;
  const bare = ip.replace(/^::ffff:/, "");
  const bl = new net.BlockList();
  for (const it of value.split(",")) {
    const {addr, type, bits} = subnet(it, "stored IP condition");
    if (bits === undefined) bl.addAddress(addr, type);
    else bl.addSubnet(addr, bits, type);
  }
  return bl.check(bare, fam === 6 ? "ipv6" : "ipv4");
}

/* ctx: { ip, ua, lang, referrer, query: URLSearchParams, now, clicks, burst,
 *        geo: () => Promise<{country, vpn, datacenter}> } */
async function conditionMatches(c, ctx) {
  const pos = (yes) => yes != null && (c.op === "is_not" || c.op === "not_contains" ? !yes : yes);
  switch (c.field) {
    case "country": {
      const g = await ctx.geo();
      return !!g.country && pos(c.value.split(",").includes(g.country.toLowerCase()));
    }
    case "vpn":
      return pos((await ctx.geo()).vpn);
    case "datacenter":
      return pos((await ctx.geo()).datacenter);
    case "ip":
      return pos(ipInList(ctx.ip, c.value));
    case "ip_burst":
      return ctx.burst > Number(c.value);
    case "visits":
    case "param":
      return matchSample(c, ctx);
    case "device":
      return matchSample(c, { device: deviceOf(ctx.ua) });
    case "os":
      return matchSample(c, { os: osOf(ctx.ua) });
    case "language": {
      const lang = primaryLang(ctx.lang);
      return !!lang && pos(c.value.split(",").some((code) => lang === code || lang.startsWith(`${code}-`)));
    }
    case "referrer":
      return pos(String(ctx.referrer || "").toLowerCase().includes(c.value));
    case "date": {
      const t = Date.parse(c.value);
      return c.op === "before" ? ctx.now < t : ctx.now >= t;
    }
    case "random":
      return (ctx.random ? ctx.random(c) : Math.random()) * 100 < Number(c.value);
    default:
      return false;
  }
}

/* index of the first matching rule, or -1 */
async function firstMatch(rules, ctx) {
  for (let i = 0; i < rules.length; i++) {
    let all = true;
    for (const c of rules[i].when) {
      if (!(await conditionMatches(c, ctx))) {
        all = false;
        break;
      }
    }
    if (all) return i;
  }
  return -1;
}

const needsGeo = (rules) => rules.some((r) => r.when.some((c) => FIELDS[c.field]?.geo));

/* what the public API may reveal about a rule (no targets, no hashes) */
function publicRule(r) {
  return {
    when: r.when,
    then: { action: r.then.action, ...(r.then.action === "notice" || r.then.action === "block" ? { text: r.then.text || "" } : {}) },
  };
}

module.exports = {
  FIELDS,
  ACTIONS,
  MAX_RULES,
  MAX_CONDITIONS,
  RuleError,
  validateCondition,
  validateRules,
  firstMatch,
  needsGeo,
  deviceOf,
  osOf,
  primaryLang,
  publicRule,
};
