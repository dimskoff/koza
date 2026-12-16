// SPDX-License-Identifier: MPL-2.0
"use strict";

const { apiFixture } = require("./api-helper.cjs");

async function startBox(t, config = {}) {
  const fixture = apiFixture(t);
  const api = await fixture.start({ KOZA_TRUST_PROXY: "0", KOZA_TURN_SECRET: "", ...config });
  const base = api.url;
  const admin = fixture.admin;
  const call = (url, opts = {}) => fetch(base + "/api/v1/" + url, {
    signal: AbortSignal.timeout(6000),
    ...opts,
  });
  const post = (url, body) => call(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { base, admin, call, post, signal: base.replace(/^http:/, "ws:") + "/signal" };
}

module.exports = { startBox };
