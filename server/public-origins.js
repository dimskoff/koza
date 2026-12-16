// SPDX-License-Identifier: MPL-2.0
"use strict";

// Shared by Next (including the browser bundle) and the API. No environment
// access here; only public settings passed by the caller may enter this module.
/** @param {string} name */
const localHost = (name) =>
  name === "localhost" || name.endsWith(".localhost") || name === "[::1]" || /^127\.(?:\d+\.){2}\d+$/.test(name);

/** @param {string} host @param {string | undefined} override */
function origin(host, override) {
  const name = new URL("http://" + host).hostname;
  const url = new URL(override?.trim() || (localHost(name) ? "http://" : "https://") + host);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
    url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Koza public URLs must be HTTP(S) origins without a path, query or credentials");
  }
  return url;
}

/** @param {{host?:string, baseUrl?:string, boxHost?:string, boxUrl?:string}} settings */
function publicOrigins({ host, baseUrl, boxHost, boxUrl }) {
  const base = origin(host?.trim() || "localhost:3000", baseUrl);
  const fallbackBox = localHost(base.hostname)
    ? "box.localhost" + (base.port ? ":" + base.port : "")
    : "box." + base.host;
  const box = origin(boxHost?.trim() || fallbackBox, boxUrl);
  return { base, box };
}

module.exports = { publicOrigins, localHost };
