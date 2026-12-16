// SPDX-License-Identifier: MPL-2.0
// Labels belong to the editor. Wire semantics live in the public contract.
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
export const draftId = () => Date.now().toString(36) + (seq++).toString(36);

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
