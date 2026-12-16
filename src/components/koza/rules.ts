// SPDX-License-Identifier: MPL-2.0
/* Link rules — client-side model, labels and presets.
   Mirrors server/rules.js (the server re-validates everything). */

import contract from "../../../server/contract.json";
import { normalizeUrl } from "./lib";

export type FieldId = keyof typeof contract.fields;
export type ActionId = "redirect" | "password" | "notice" | "block";

export interface CondDraft {
  id: string;
  field: FieldId;
  op: string;
  value: string;
  key: string;
}

export interface RuleDraft {
  id: string;
  when: CondDraft[];
  action: ActionId;
  url: string;
  password: string;
  text: string;
}

type ValueKind = "none" | "text" | "number" | "percent" | "select" | "date" | "param";

export interface FieldMeta {
  label: string;
  /** shown in the field picker */
  hint: string;
  ops: { id: string; label: string }[];
  kind: ValueKind;
  placeholder?: string;
  suffix?: string;
  options?: { id: string; label: string }[];
  /** uses a third-party IP lookup (shown in the UI) */
  geo?: boolean;
}

const IS = [
  { id: "is", label: "is" },
  { id: "is_not", label: "is not" },
];

export const FIELDS: Record<FieldId, FieldMeta> = {
  country: { label: "Country", hint: "by IP", ops: IS, kind: "text", placeholder: "RU, UA, KZ", geo: true },
  vpn: {
    label: "VPN / proxy",
    hint: "visitor hides behind one",
    ops: [
      { id: "is", label: "is used" },
      { id: "is_not", label: "is not used" },
    ],
    kind: "none",
    geo: true,
  },
  datacenter: {
    label: "Datacenter IP",
    hint: "cloud / hosting / servers",
    ops: [
      { id: "is", label: "yes" },
      { id: "is_not", label: "no" },
    ],
    kind: "none",
    geo: true,
  },
  ip: { label: "IP address", hint: "or subnet", ops: IS, kind: "text", placeholder: "1.2.3.4, 10.0.0.0/8" },
  ip_burst: {
    label: "IP burst",
    hint: "same IP hammering the link",
    ops: [{ id: "gt", label: "more than" }],
    kind: "number",
    placeholder: "10",
    suffix: "hits / min",
  },
  visits: {
    label: "Visits",
    hint: "completed visits so far",
    ops: [
      { id: "gt", label: "more than" },
      { id: "lt", label: "less than" },
      { id: "gte", label: "at least" },
    ],
    kind: "number",
    placeholder: "100",
  },
  param: {
    label: "URL parameter",
    hint: "e.g. ?src=tg",
    ops: [
      { id: "is", label: "equals" },
      { id: "is_not", label: "not equals" },
      { id: "contains", label: "contains" },
      { id: "exists", label: "is present" },
    ],
    kind: "param",
    placeholder: "tg",
  },
  device: {
    label: "Device",
    hint: "phone, tablet, computer, bot",
    ops: IS,
    kind: "select",
    options: [
      { id: "mobile", label: "phone" },
      { id: "tablet", label: "tablet" },
      { id: "desktop", label: "computer" },
      { id: "bot", label: "bot / link preview" },
    ],
  },
  os: {
    label: "System",
    hint: "iOS, Android, Windows…",
    ops: IS,
    kind: "select",
    options: [
      { id: "ios", label: "iOS" },
      { id: "android", label: "Android" },
      { id: "windows", label: "Windows" },
      { id: "macos", label: "macOS" },
      { id: "linux", label: "Linux" },
    ],
  },
  language: { label: "Language", hint: "of the browser", ops: IS, kind: "text", placeholder: "ru, uk, en" },
  referrer: {
    label: "Came from",
    hint: "the page with the link",
    ops: [
      { id: "contains", label: "contains" },
      { id: "not_contains", label: "doesn't contain" },
    ],
    kind: "text",
    placeholder: "t.me",
  },
  date: {
    label: "Date",
    hint: "time-limited links",
    ops: [
      { id: "before", label: "before" },
      { id: "after", label: "after" },
    ],
    kind: "date",
  },
  random: {
    label: "Random share",
    hint: "A/B split",
    ops: [{ id: "lt", label: "first" }],
    kind: "percent",
    placeholder: "50",
    suffix: "% of visitors",
  },
};

export const FIELD_ORDER: FieldId[] = [
  "device",
  "os",
  "country",
  "vpn",
  "datacenter",
  "language",
  "param",
  "referrer",
  "visits",
  "date",
  "random",
  "ip",
  "ip_burst",
];

export const ACTIONS: { id: ActionId; label: string; placeholder: string }[] = [
  { id: "redirect", label: "Redirect to", placeholder: "https://another-link.com" },
  { id: "notice", label: "Show a notice", placeholder: "Message shown before continuing…" },
  { id: "password", label: "Ask for a password", placeholder: `min ${contract.minPasswordLength} characters` },
  { id: "block", label: "Block access", placeholder: "Message (optional)" },
];

export const MAX_RULES = contract.maxRules;
export const MAX_CONDITIONS = contract.maxConditions;

let seq = 0;
const uid = () => `${Date.now().toString(36)}${(seq++).toString(36)}`;

/* datetime-local value for "now + days" */
function localIn(days: number): string {
  const d = new Date(Date.now() + days * 86_400_000);
  d.setSeconds(0, 0);
  const off = d.getTimezoneOffset() * 60_000;
  return new Date(d.getTime() - off).toISOString().slice(0, 16);
}

export function newCondition(field: FieldId = "device"): CondDraft {
  const meta = FIELDS[field];
  return {
    id: uid(),
    field,
    op: meta.ops[0].id,
    value: meta.kind === "select" ? meta.options![0].id : meta.kind === "date" ? localIn(7) : "",
    key: field === "param" ? "src" : "",
  };
}

export function newRule(partial: Partial<RuleDraft> = {}): RuleDraft {
  return { id: uid(), when: [], action: "redirect", url: "", password: "", text: "", ...partial };
}

/* one-click starting points — "rules that make sense" */
export const PRESETS: { id: string; label: string; desc: string; make: () => RuleDraft }[] = [
  {
    id: "ios",
    label: "iPhone → App Store",
    desc: "iPhone users go to your app's page",
    make: () =>
      newRule({
        when: [{ ...newCondition("os"), value: "ios" }],
        action: "redirect",
        url: "https://apps.apple.com/",
      }),
  },
  {
    id: "android",
    label: "Android → Google Play",
    desc: "Android users go to the Play Store",
    make: () =>
      newRule({
        when: [{ ...newCondition("os"), value: "android" }],
        action: "redirect",
        url: "https://play.google.com/store/apps/",
      }),
  },
  {
    id: "bots",
    label: "Block bots",
    desc: "Crawlers and link previews can't open it",
    make: () => newRule({ when: [{ ...newCondition("device"), value: "bot" }], action: "block" }),
  },
  {
    id: "vpn",
    label: "Block VPN",
    desc: "Visitors behind a VPN or proxy are stopped",
    make: () =>
      newRule({
        when: [newCondition("vpn")],
        action: "block",
        text: "Turn off your VPN to open this link.",
      }),
  },
  {
    id: "country",
    label: "Only one country",
    desc: "Everyone outside it is blocked",
    make: () =>
      newRule({
        when: [{ ...newCondition("country"), op: "is_not", value: "RU" }],
        action: "block",
        text: "This link isn't available in your region.",
      }),
  },
  {
    id: "limit",
    label: "First 100 visits",
    desc: "Block after 100 completed visits",
    make: () =>
      newRule({
        when: [{ ...newCondition("visits"), op: "gte", value: "100" }],
        action: "block",
        text: "This link has reached its limit.",
      }),
  },
  {
    id: "expire",
    label: "Expires in a week",
    desc: "Stops working on a date you pick",
    make: () =>
      newRule({
        when: [{ ...newCondition("date"), op: "after" }],
        action: "block",
        text: "This link has expired.",
      }),
  },
  {
    id: "ab",
    label: "A/B split 50/50",
    desc: "Half the visitors go to another page",
    make: () => newRule({ when: [{ ...newCondition("random"), value: "50" }], action: "redirect" }),
  },
  {
    id: "warn",
    label: "Warn before leaving",
    desc: "Show a message with a Continue button",
    make: () =>
      newRule({ when: [], action: "notice", text: "You are leaving for an external site. Continue?" }),
  },
  {
    id: "burst",
    label: "Stop click spam",
    desc: "Block more than 10 opens per IP per minute",
    make: () =>
      newRule({
        when: [{ ...newCondition("ip_burst"), value: "10" }],
        action: "block",
        text: "Too many visits — try again in a minute.",
      }),
  },
];

/* drafts → API payload (server validates again) */
export function toApiRules(rules: RuleDraft[]) {
  return rules.map((r) => ({
    when: r.when.map((c) => {
      const meta = FIELDS[c.field];
      const out: Record<string, string> = { field: c.field, op: c.op };
      if (meta.kind === "date") out.value = c.value ? new Date(c.value).toISOString() : "";
      else if (meta.kind !== "none" && !(c.field === "param" && c.op === "exists")) out.value = c.value.trim();
      if (c.field === "param") out.key = c.key.trim();
      return out;
    }),
    then: {
      action: r.action,
      ...(r.action === "redirect" ? { url: r.url.trim() } : {}),
      ...(r.action === "password" ? { password: r.password.trim() } : {}),
      ...(r.action === "notice" || r.action === "block" ? { text: r.text } : {}),
    },
  }));
}

function validNetwork(value: string) {
  const [addr, bits, ...extra] = value.split("/");
  if (!addr || extra.length) return false;
  const v6 = addr.includes(":");
  if (bits !== undefined && (!/^\d+$/.test(bits) || Number(bits) > (v6 ? 128 : 32))) return false;
  if (!v6) {
    const parts = addr.split(".");
    return parts.length === 4 && parts.every((n) => /^(?:0|[1-9]\d{0,2})$/.test(n) && Number(n) <= 255);
  }
  if (!/^[\da-f:.]+$/i.test(addr)) return false;
  try {
    new URL(`http://[${addr}]/`);
    return true;
  } catch {
    return false;
  }
}

export function conditionError(c: CondDraft): string | null {
  const spec = contract.fields[c.field];
  const value = c.value.trim();
  if (!spec.ops.includes(c.op)) return "Choose a valid operator.";
  if (spec.kind === "none") return null;
  if (c.field === "param") {
    if (!/^[\w.\-[\]]{1,64}$/.test(c.key.trim())) return "Enter a parameter name, such as src.";
    if (c.op === "exists") return null;
  }
  if (!value) return "Enter a value.";
  if (value.length > contract.maxValue) return `Use at most ${contract.maxValue} characters.`;
  if (spec.kind === "int" || spec.kind === "percent") {
    const [min, max] = spec.kind === "percent" ? [1, 99] : [0, 1_000_000_000];
    if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
      return `Enter a whole number from ${min} to ${max}.`;
    }
  }
  const items = value.split(/[\s,;]+/).filter(Boolean);
  if (spec.kind === "codes" && (!items.length || items.some((item) => !/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i.test(item)))) {
    return "Enter country or language codes separated by commas.";
  }
  if (spec.kind === "cidrs" && (!items.length || items.length > 50 || !items.every(validNetwork))) {
    return "Enter valid IP addresses or subnets (up to 50).";
  }
  if (spec.kind === "date" && !Number.isFinite(Date.parse(value))) return "Choose a date and time.";
  if ("values" in spec && !spec.values.includes(value)) return "Choose a listed value.";
  return null;
}

function conditionKey(c: CondDraft): string {
  return JSON.stringify([c.field, c.op, c.key.trim(), c.op === "exists" ? "" : c.value.trim()]);
}

export function ruleError(r: RuleDraft, earlier: RuleDraft[], globalPassword: boolean): string | null {
  const matches = new Set(r.when.map(conditionKey));
  const shadow = earlier.findIndex((previous) =>
    previous.when.every((c) => c.field !== "random" && matches.has(conditionKey(c))));
  if (shadow !== -1) return `Rule #${shadow + 1} matches first. Move or change this rule.`;
  if (!contract.actions.includes(r.action)) return "Select an action.";
  if (r.when.length > MAX_CONDITIONS) return `Use at most ${MAX_CONDITIONS} conditions.`;
  for (const [i, c] of r.when.entries()) {
    const message = conditionError(c);
    if (message) return `Condition ${i + 1}: ${message}`;
  }
  if (r.action === "password") {
    if (globalPassword) return "A link password is already enabled. Remove it before adding a password rule.";
    if (r.password.trim().length < contract.minPasswordLength) return `Use at least ${contract.minPasswordLength} password characters.`;
  }
  if (r.action === "redirect" && !normalizeUrl(r.url)) return "Enter a valid redirect URL.";
  if (r.action === "notice" && !r.text.trim()) return "Write a message for visitors.";
  if ((r.action === "notice" || r.action === "block") && r.text.length > contract.maxText) {
    return `Use at most ${contract.maxText} characters.`;
  }
  return null;
}

export const PROFILES = [
  { label: "iPhone", device: "mobile", os: "ios" },
  { label: "Android phone", device: "mobile", os: "android" },
  { label: "Windows computer", device: "desktop", os: "windows" },
];

/** Only evaluate fields the sample supplies. Never invent location, probability or burst data. */
export function previewRule(rules: RuleDraft[], profile: typeof PROFILES[number], query: string, visits: number): string {
  const params = new URLSearchParams(query);
  for (const [index, rule] of rules.entries()) {
    const checks = rule.when.map((c): boolean | null => {
      const positive = (match: boolean) => c.op === "is_not" ? !match : match;
      const value = c.value.trim();
      switch (c.field) {
        case "os":
        case "device": return positive(profile[c.field] === value);
        case "visits": return c.op === "gte" ? visits >= Number(value) : c.op === "gt" ? visits > Number(value) : visits < Number(value);
        case "param": {
          const key = c.key.trim();
          if (c.op === "exists") return params.has(key);
          const actual = params.get(key);
          if (c.op === "contains") return actual !== null && actual.toLowerCase().includes(value.toLowerCase());
          return positive(actual === value);
        }
        default: return null;
      }
    });
    if (checks.includes(false)) continue;
    if (checks.includes(null)) return `Rule #${index + 1} depends on live visitor data.`;
    const action = rule.action === "redirect" ? `Redirect to ${rule.url.trim()}` : ACTIONS.find((a) => a.id === rule.action)?.label;
    return `#${index + 1}: ${action}`;
  }
  return "Use the original destination.";
}
