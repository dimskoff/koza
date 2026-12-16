// SPDX-License-Identifier: MPL-2.0
// Labels and presets belong to the editor. Wire semantics live in the public contract.
import contract from "../../../server/contract.json";
import { validateRules, RuleError, matchSample } from "../../../server/link-contract";
import type { FieldId, ActionId, OperatorId, ValueKind, EnumValue, LinkCondition } from "./link-contract.generated";
export type { FieldId, ActionId } from "./link-contract.generated";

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

interface Presentation {
  label: string;
  hint: string;
  placeholder?: string;
  suffix?: string;
  labels?: Partial<Record<OperatorId, string>>;
}

const COPY: Record<FieldId, Presentation> = {
  device: { label: "Device", hint: "phone, tablet, computer, bot" },
  os: { label: "System", hint: "iOS, Android, Windows…" },
  country: { label: "Country", hint: "by IP", placeholder: "RU, UA, KZ" },
  vpn: { label: "VPN / proxy", hint: "visitor hides behind one", labels: { is: "is used", is_not: "is not used" } },
  datacenter: { label: "Datacenter IP", hint: "cloud / hosting / servers", labels: { is: "yes", is_not: "no" } },
  language: { label: "Language", hint: "of the browser", placeholder: "ru, uk, en" },
  param: { label: "URL parameter", hint: "e.g. ?src=tg", placeholder: "tg", labels: { is: "equals", is_not: "not equals" } },
  referrer: { label: "Came from", hint: "the page with the link", placeholder: "t.me" },
  visits: { label: "Visits", hint: "completed visits so far", placeholder: "100" },
  date: { label: "Date", hint: "time-limited links" },
  random: { label: "Random share", hint: "A/B split", placeholder: "50", suffix: "% of visitors", labels: { lt: "first" } },
  ip: { label: "IP address", hint: "or subnet", placeholder: "1.2.3.4, 10.0.0.0/8" },
  ip_burst: { label: "IP burst", hint: "same IP hammering the link", placeholder: "10", suffix: "hits / min" },
};

const OPERATOR_LABEL: Record<OperatorId, string> = {
  is: "is", is_not: "is not", contains: "contains", not_contains: "doesn't contain", exists: "is present",
  gt: "more than", lt: "less than", gte: "at least", before: "before", after: "after",
};
const OPTION_LABEL: Record<EnumValue, string> = {
  mobile: "phone", tablet: "tablet", desktop: "computer", bot: "bot / link preview",
  ios: "iOS", android: "Android", windows: "Windows", macos: "macOS", linux: "Linux",
};

export interface FieldMeta extends Presentation {
  ops: { id: string; label: string }[];
  kind: ValueKind;
  options?: { id: string; label: string }[];
  min?: number;
  max?: number;
  geo?: boolean;
}

export const FIELD_ORDER = Object.keys(COPY) as FieldId[];
export const FIELDS = Object.fromEntries(FIELD_ORDER.map((id) => {
  const spec = contract.fields[id];
  const copy = COPY[id];
  return [id, {
    ...copy,
    kind: spec.kind as ValueKind,
    ops: spec.ops.map((op) => ({
      id: op,
      label: copy.labels?.[op as OperatorId] ?? OPERATOR_LABEL[op as OperatorId],
    })),
    ...("values" in spec ? { options: spec.values.map((value) => ({ id: value, label: OPTION_LABEL[value as EnumValue] })) } : {}),
    ...("min" in spec ? { min: spec.min, max: spec.max } : {}),
    ...("geo" in spec ? { geo: spec.geo } : {}),
  } satisfies FieldMeta];
})) as Record<FieldId, FieldMeta>;

const ACTION_COPY: Record<ActionId, { label: string; placeholder: string }> = {
  redirect: { label: "Redirect to", placeholder: "https://another-link.com" },
  notice: { label: "Show a notice", placeholder: "Message shown before continuing…" },
  password: { label: "Ask for a password", placeholder: `min ${contract.minPasswordLength} characters` },
  block: { label: "Block access", placeholder: "Message (optional)" },
};
export const ACTIONS = (contract.actions as ActionId[]).map((id) => ({ id, ...ACTION_COPY[id] }));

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
    value: meta.kind === "enum" ? meta.options![0].id : meta.kind === "date" ? localIn(7) : "",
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
      if (meta.kind === "date") {
        const timestamp = Date.parse(c.value);
        out.value = Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : "";
      } else if (meta.kind !== "none" && !(c.field === "param" && c.op === "exists")) out.value = c.value.trim();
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

export function ruleIssue(rules: RuleDraft[], globalPassword: boolean) {
  try {
    validateRules(toApiRules(rules), globalPassword);
    return null;
  } catch (error) {
    if (error instanceof RuleError) return { index: error.ruleIndex, message: error.message };
    throw error;
  }
}

export const PROFILES = [
  { label: "iPhone", device: "mobile", os: "ios" },
  { label: "Android phone", device: "mobile", os: "android" },
  { label: "Windows computer", device: "desktop", os: "windows" },
];

/** Only evaluate fields the sample supplies. Never invent location, probability or burst data. */
export function previewRule(rules: RuleDraft[], profile: typeof PROFILES[number], query: string, visits: number): string {
  const sample = { ...profile, query: new URLSearchParams(query), clicks: visits };
  const canonical = validateRules(toApiRules(rules));
  for (const [index, rule] of canonical.entries()) {
    const checks = rule.when.map((c: LinkCondition) => matchSample(c, sample));
    if (checks.includes(false)) continue;
    if (checks.includes(null)) return `Rule #${index + 1} depends on live visitor data.`;
    const action = rule.then.action === "redirect"
      ? `Redirect to ${rule.then.url}`
      : ACTIONS.find((a) => a.id === rule.then.action)?.label;
    return `#${index + 1}: ${action}`;
  }
  return "Use the original destination.";
}
