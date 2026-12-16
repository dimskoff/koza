/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/* Single source of truth for the public domains of this instance.
 *
 * Server: read from env at runtime (KOZA_HOST / KOZA_BOX_HOST / KOZA_BASE_URL),
 *         so one Docker image works for any domain without rebuilding.
 * Client: the root layout injects the same values into window.__KOZA_SITE__
 *         before hydration, so server and client render identical markup. */

export interface SiteConfig {
  /** main host, e.g. "koza.click" */
  host: string;
  /** file-transfer host, e.g. "box.koza.click" */
  boxHost: string;
  /** canonical origin, e.g. "https://koza.click" */
  baseUrl: string;
  /** box origin, e.g. "https://box.koza.click" */
  boxUrl: string;
  /** source repository link shown in the footer */
  repoUrl: string;
  /** explicit signaling WebSocket URL; empty = same host + /signal */
  signalUrl: string;
  apiPort: number;
  stunUrls: string[];
  localIceOnly: boolean;
  externalAssets: boolean;
}

declare global {
  interface Window {
    __KOZA_SITE__?: SiteConfig;
  }
}

const localHost = (name: string) =>
  name === "localhost" || name.endsWith(".localhost") || name === "[::1]" || /^127\.(?:\d+\.){2}\d+$/.test(name);

function origin(host: string, override?: string): URL {
  const configured = override?.trim();
  const name = new URL(`http://${host.trim()}`).hostname;
  const url = new URL(configured || `${localHost(name) ? "http" : "https"}://${host.trim()}`);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
    url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Koza public URLs must be HTTP(S) origins without a path, query or credentials");
  }
  return url;
}

const DEFAULT_STUN = [
  "stun:stun.cloudflare.com:3478",
  "stun:stun.l.google.com:19302",
  "stun:stun1.l.google.com:19302",
];

function fromEnv(): SiteConfig {
  const base = origin(process.env.KOZA_HOST || "localhost:3000", process.env.KOZA_BASE_URL);
  const fallbackBox = localHost(base.hostname) ? `box.localhost${base.port ? ":" + base.port : ""}` : `box.${base.host}`;
  const box = origin(process.env.KOZA_BOX_HOST || fallbackBox, process.env.KOZA_BOX_URL);
  const apiPort = Number(process.env.KOZA_API_PORT || 8787);
  if (!Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65535) throw new Error("Invalid KOZA_API_PORT");
  const localIceOnly = process.env.KOZA_LOCAL_ICE_ONLY === "1";
  const stunUrls = process.env.KOZA_STUN_URLS === undefined
    ? DEFAULT_STUN
    : process.env.KOZA_STUN_URLS.split(",").map((s) => s.trim()).filter(Boolean);
  return {
    host: base.host,
    boxHost: box.host,
    baseUrl: base.origin,
    boxUrl: box.origin,
    repoUrl: (process.env.KOZA_REPO_URL || "https://github.com/dimskoff/koza").trim().replace(/\/+$/, ""),
    signalUrl: (process.env.KOZA_SIGNAL_URL || "").trim(),
    apiPort,
    stunUrls: localIceOnly ? [] : stunUrls,
    localIceOnly,
    externalAssets: process.env.KOZA_EXTERNAL_ASSETS === "1",
  };
}

export function getSite(): SiteConfig {
  if (typeof window !== "undefined" && window.__KOZA_SITE__) return window.__KOZA_SITE__;
  return fromEnv();
}

/** true when the request/page is served on the box host */
export function isBoxHost(hostHeader: string | null | undefined): boolean {
  const h = hostHeader?.split(",")[0].trim().toLowerCase();
  return Boolean(h && h === getSite().boxHost);
}

/** Match the transfer endpoint even on the shortener's status page. */
export function signalUrl(): string {
  const site = getSite();
  if (site.signalUrl) return site.signalUrl;
  const url = new URL("/signal", site.boxUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (localHost(url.hostname)) url.port = String(site.apiPort);
  return url.href;
}

export const shortUrlOf = (slug: string) => `${getSite().baseUrl}/${slug}`;
export const roomUrlOf = (code: string) => `${getSite().boxUrl}/r/${code}`;
