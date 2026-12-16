// SPDX-License-Identifier: MPL-2.0
"use strict";

const os = require("node:os");
const VERSION = require("./package.json").version;

function apiIndex(origin, roomTtlMs) {
  return {
    name: "koza api",
    version: VERSION,
    room_ttl_ms: roomTtlMs,
    base_url: `${origin}/api/v1`,
    description: "Short links and browser transfers. Metadata persists; file contents are not stored by the API.",
    docs: `${origin}/docs`,
    endpoints: {
      shortener: {
        "POST /shorten": "create a short link: { url, slug?, requirePassword?, password?, rules?, idempotencyKey? }",
        "POST /links/status": "refresh history metadata: { slugs } (1-50)",
        "GET /links": "list links (admin: x-koza-key) with optional limit and cursor",
        "GET /links/{slug}": "look up one link, clicks included",
        "POST /links/{slug}/hit": "count a click",
        "POST /links/{slug}/resolve":
          "open { visitId?, query?, referrer? }, then { token, password } or { token, confirm: true }",
        "POST /links/{slug}/unlock": "trade a password for the destination url (legacy)",
        "DELETE /links/{slug}": "delete a link (admin: x-koza-key)",
      },
      box: {
        "POST /box/rooms":
          "open a room: { files, password?, transport?, idempotency_key? } or { reserve: true }",
        "GET /box/rooms": "list live rooms: limit, cursor (admin: x-koza-key)",
        "GET /box/rooms/{code}": "inspect room; locked rooms omit file names and fingerprint",
        "POST /box/rooms/{code}/unlock": "verify { password } for full offer and one-use receiver_token",
        "DELETE /box/rooms/{code}": "close the line early (x-koza-token or admin key)",
        "GET /turn": "short-lived turn credentials for the webrtc handshake",
        "WS /signal": "WebRTC signaling + WebSocket relay fallback",
        "POST|GET /box/stream/{code}/{i}":
          "single receiver HTTP stream; x-koza-token for upload, x-koza-password for download",
      },
    },
  };
}

function serviceStats({
  storageReady, store, rooms, signaling, relayMetrics, policy, telemetry, now, turnConfigured, draining = false,
}) {
  if (storageReady()) rooms.prune();
  const totals = storageReady() ? store.totals() : null;
  const activeRoomsCount = Object.keys(store?.rooms ?? {}).length;
  const mem = process.memoryUsage();

  const storageOk = !!store?.ready;
  const accepting = storageReady();
  return {
    status: draining ? "draining" : accepting ? "operational" : "degraded",
    version: VERSION,
    server_time: new Date(now()).toISOString(),
    node_version: process.version,
    platform: `${process.platform}/${process.arch}`,
    links_count: totals?.links ?? null,
    redirects: totals?.visits ?? null,
    total_clicks: totals?.clicks ?? null,
    rooms_count: activeRoomsCount,
    rooms: activeRoomsCount,
    active_lines: signaling.pairedCount(),
    uptime_seconds: Math.max(0, Math.floor((now() - telemetry.bootedAt) / 1000)),
    memory_mb: Math.round(mem.rss / 1024 / 1024),
    memory: {
      rss_mb: Math.round(mem.rss / 1024 / 1024),
      heap_used_mb: Math.round(mem.heapUsed / 1024 / 1024),
      heap_total_mb: Math.round(mem.heapTotal / 1024 / 1024),
    },
    cpu_cores: os.cpus()?.length || 1,
    load_avg: os.loadavg().map((n) => Number(n.toFixed(2))),
    turn_enabled: turnConfigured,
    destination_policy: policy.status(),
    ws_clients: signaling.clients(),
    transfer_stats: relayMetrics.snapshot(),
    /* Only facts this process can actually observe. If it answers, the
     * HTTP API and the WebSocket server (same process) are up. */
    services: {
      http_api: { ok: true, status: "operational", label: "Redirects & room registry" },
      ws_signaling: {
        ok: accepting,
        status: draining ? "draining" : accepting ? "operational" : "down",
        label: "WebRTC signaling & WebSocket relay",
      },
      turn_ice: {
        ok: null,
        status: turnConfigured ? "configured" : "stun-only",
        label: turnConfigured ? "TURN credentials issued (coturn not probed)" : "STUN only",
      },
      storage: {
        ok: storageOk,
        status: storageOk ? "operational" : "unavailable",
        label: "SQLite link and room store",
      },
    },
  };
}

module.exports = { apiIndex, serviceStats };
