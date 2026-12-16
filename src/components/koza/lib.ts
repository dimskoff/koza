// SPDX-License-Identifier: MPL-2.0
/* shortener — client-side link store & validation */
import contract from "../../../server/contract.json";
export { shortUrlOf } from "@/lib/site";

export interface KozaLink {
  id: string;
  slug: string;
  url: string;
  locked: boolean;
  rules: boolean;
  clicks: number;
  createdAt: number;
}

const RESERVED_SLUGS = new Set(contract.reservedSlugs);
const SLUG = new RegExp(contract.slugPattern);
const BLOCKED_SCHEMES = new Set(contract.blockedSchemes);
const BARE_SCHEME_RE = new RegExp(`^(${contract.bareSchemes.join("|")}):`, "i");
const SCHEME_URL_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

export function slugError(slug: string): string | null {
  if (!slug) return null;
  if (!SLUG.test(slug))
    return "3–32 characters: a–z, 0–9, underscores and dashes";
  if (RESERVED_SLUGS.has(slug)) return "This name is reserved";
  return null;
}

export function isWebUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

export function normalizeUrl(raw: string): string | null {
  let value = raw.trim();
  if (!value || value.length > contract.maxUrlLength || /[\s\u0000-\u001f\u007f]/.test(value)) return null;
  if (!SCHEME_URL_RE.test(value) && !BARE_SCHEME_RE.test(value)) value = `https://${value}`;
  try {
    const parsed = new URL(value);
    if (BLOCKED_SCHEMES.has(parsed.protocol.toLowerCase())) return null;
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      if (!parsed.hostname.includes(".") && !parsed.hostname.startsWith("[")) return null;
      return parsed.toString();
    }
    return value;
  } catch {
    return null;
  }
}

/* "https://www.github.com/x" → "github.com"; "happ://add/abc" → "happ://add" */
export function hostOf(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol === "http:" || u.protocol === "https:") return u.hostname.replace(/^www\./, "");
    return `${u.protocol}//${u.hostname}`.replace(/\/\/$/, "");
  } catch {
    return url;
  }
}

const STORE_KEY = "koza_links_v2";
const LEGACY_KEY = "koza_links_v1";
const MAX_LINKS = 50;
const EMPTY_LINKS: KozaLink[] = [];
let cachedJson: string | null | undefined;
let cachedLinks: KozaLink[] = EMPTY_LINKS;
let temporary = false;
let invalidRows = false;

function parseLinks(raw: string | null, legacy: boolean): KozaLink[] {
  invalidRows = false;
  if (!raw) return EMPTY_LINKS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    invalidRows = true;
    return EMPTY_LINKS;
  }
  if (!Array.isArray(parsed)) {
    invalidRows = true;
    return EMPTY_LINKS;
  }
  const seen = new Set<string>();
  const links: KozaLink[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || typeof item.slug !== "string" ||
      !item.slug || slugError(item.slug) || typeof item.url !== "string" ||
      (item.url && !normalizeUrl(item.url)) ||
      !Number.isSafeInteger(item.clicks) || item.clicks < 0 ||
      !Number.isSafeInteger(item.createdAt) || item.createdAt <= 0 ||
      !Number.isFinite(new Date(item.createdAt).getTime()) ||
      (item.locked !== undefined && typeof item.locked !== "boolean") ||
      (!legacy && (typeof item.rules !== "boolean" || typeof item.locked !== "boolean"))) {
      invalidRows = true;
      continue;
    }
    if (seen.has(item.slug)) continue;
    seen.add(item.slug);
    links.push({
      id: `${item.slug}:${item.createdAt}`,
      slug: item.slug,
      // Old records didn't indicate conditional protection. Do not retain destinations
      // whose visibility is unknown, or preserve extra unvalidated fields.
      url: legacy ? "" : item.url,
      locked: item.locked === true,
      rules: item.rules === true,
      clicks: item.clicks,
      createdAt: item.createdAt,
    });
    if (links.length === MAX_LINKS) break;
  }
  return links;
}

export function getLinksSnapshot(): KozaLink[] {
  if (typeof window === "undefined") return EMPTY_LINKS;
  if (temporary) return cachedLinks;
  try {
    const raw = window.localStorage.getItem(STORE_KEY);
    if (raw !== cachedJson) {
      cachedJson = raw;
      cachedLinks = parseLinks(raw ?? window.localStorage.getItem(LEGACY_KEY), raw === null);
    }
  } catch {
    temporary = true;
  }
  return cachedLinks;
}

export function historyWarning(): string {
  getLinksSnapshot();
  if (temporary) return "Storage unavailable. Changes to your history are temporary in this tab.";
  if (invalidRows) return "Some saved links could not be read and are hidden.";
  return "";
}

export function getServerLinks(): KozaLink[] {
  return EMPTY_LINKS;
}

export function subscribeLinks(onChange: () => void): () => void {
  window.addEventListener("koza:links-updated", onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener("koza:links-updated", onChange);
    window.removeEventListener("storage", onChange);
  };
}

function persist(links: KozaLink[]): boolean {
  const serialized = JSON.stringify(links);
  if (!temporary) {
    try {
      window.localStorage.setItem(STORE_KEY, serialized);
      window.localStorage.removeItem(LEGACY_KEY);
      cachedJson = serialized;
    } catch {
      temporary = true;
    }
  }
  cachedLinks = links;
  invalidRows = false;
  window.dispatchEvent(new CustomEvent("koza:links-updated"));
  return !temporary;
}

export function migrateHistory(): void {
  const links = getLinksSnapshot();
  if (!temporary && !invalidRows && cachedJson === null && links.length) persist(links);
}

export function saveLink(link: KozaLink, rememberProtected = false): boolean {
  const existing = getLinksSnapshot().filter((l) => l.slug !== link.slug);
  const saved = (link.locked || link.rules) && !rememberProtected ? { ...link, url: "" } : link;
  return persist([saved, ...existing].slice(0, MAX_LINKS));
}

export function removeLink(id: string): boolean {
  return persist(getLinksSnapshot().filter((l) => l.id !== id));
}

export function timeAgo(ts: number): string {
  const diff = Math.max(0, Date.now() - ts);
  const m = Math.floor(diff / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}
