// SPDX-License-Identifier: MPL-2.0
"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomBytes, randomUUID, scryptSync } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { apiFixture } = require("./api-helper.cjs");

const database = "koza.sqlite";
const legacyFile = "koza.json";
const marker = ".koza-initialized";
const blocker = "blocklist.txt";
const slug = "private-synthetic";
const code = "BOXNEW";
const url = new URL("https://example.com/старый").href;
const alternate = "https://example.org/notice";
const password = "rehearsal-only-incorrect-in-production";
const ttl = 120_000;
const web = "https://short.example.test:8443";
const box = "https://files.example.test:9443";

function sha(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function snapshot(dir, prefix = "") {
  const values = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix + entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(values, snapshot(full, relative + "/"));
    else {
      assert.ok(entry.isFile(), "fixture snapshots contain only regular files or directories");
      values[relative] = sha(fs.readFileSync(full));
    }
  }
  return values;
}

function copy(source, destination) {
  fs.cpSync(source, destination, { recursive: true, errorOnExist: true, force: false });
  assert.deepEqual(snapshot(destination), snapshot(source));
}

function fixture(t) {
  const api = apiFixture(t);
  const below = (name) => path.join(api.dir, name);
  const source = below("offline-original");
  const backup = below("pre-upgrade-backup");
  const senderToken = randomBytes(24).toString("hex");
  const salt = randomBytes(8).toString("hex");
  const hash = { kind: "scrypt", salt, hash: scryptSync(password, salt, 16).toString("hex") };
  const createdAt = Date.now();
  const files = [{ name: "отчёт.txt", size: 23 }, { name: "пустой.txt", size: 0 }];
  const expected = {
    links: {
      [slug]: {
        slug, url, createdAt, password: hash, clicks: 4, rules: [
          { when: [{ field: "param", op: "exists", key: "help" }], then: { action: "redirect", url: alternate } },
        ],
      },
    },
    rooms: { [code]: { code, createdAt, password: hash, files, senderToken, fingerprint: "OLD·ROOM" } },
    meta: { totalRoomsCreated: 15, totalBytesRelayed: 2048, totalFramesRelayed: 7 },
  };
  const offlineConfig = {
    KOZA_BASE_URL: web, KOZA_BOX_URL: box, KOZA_ROOM_TTL_MS: String(ttl),
    KOZA_TRUST_PROXY: "0", KOZA_GEO_LOOKUP: "0", KOZA_SAFE_BROWSING_KEY: "", KOZA_TURN_SECRET: "",
    KOZA_BLOCKED_DOMAINS: "env-blocked.example.test",
    KOZA_CORS_ORIGINS: web + "," + box,
  };
  fs.mkdirSync(source, { mode: 0o700 });
  fs.writeFileSync(path.join(source, legacyFile), JSON.stringify(expected, null, 2), { mode: 0o600 });
  fs.writeFileSync(path.join(source, blocker), "file-blocked.example.test\n");
  fs.writeFileSync(path.join(source, ".rehearsal-settings.json"), JSON.stringify(offlineConfig, null, 2), { mode: 0o600 });
  const original = snapshot(source);
  copy(source, backup);

  const clone = (name, from = backup) => {
    const dest = below(name);
    copy(from, dest);
    return dest;
  };
  const start = (dir, options, entry) => {
    assert.notEqual(dir, source);
    assert.notEqual(dir, backup);
    const restored = JSON.parse(fs.readFileSync(path.join(dir, ".rehearsal-settings.json"), "utf8"));
    assert.deepEqual(restored, offlineConfig);
    return api.start({ ...restored, KOZA_DATA_DIR: dir, ...options }, entry);
  };
  const unchanged = () => {
    assert.deepEqual(snapshot(source), original);
    assert.deepEqual(snapshot(backup), original);
  };
  return { below, backup, clone, start, unchanged, expected, admin: api.admin, createdAt, files, senderToken };
}

async function counts(api, { links, clicks, visits, rooms } = { links: 1, clicks: 4, visits: 4, rooms: 1 }) {
  const s = await api.request("/api/v1/stats");
  assert.equal(s.status, 200);
  assert.equal(s.body.status, "operational");
  assert.deepEqual({
    links: s.body.links_count, clicks: s.body.total_clicks, visits: s.body.redirects, rooms: s.body.rooms_count,
  }, { links, clicks, visits, rooms });
  assert.equal(s.body.transfer_stats.total_rooms_created, 15);
  assert.equal(s.body.transfer_stats.total_bytes_relayed, 2048);
  assert.equal(s.body.transfer_stats.total_frames_relayed, 7);
}

async function startBlocked(lab, dir, options = {}) {
  const process = await lab.start(dir, options);
  assert.equal((await process.request("/livez")).status, 200);
  assert.equal((await process.request("/readyz")).status, 503);
  assert.equal((await process.request("/healthz")).status, 503);
  const stats = await process.request("/api/v1/stats");
  assert.equal(stats.body.services.storage.ok, false);
  assert.equal(stats.body.links_count, null);
  assert.equal((await process.post("/shorten", { slug: "must-not-commit", url })).status, 503);
  assert.equal(await process.stop(), 1);
}

test("offline backup, clone migration, live-process ownership, WAL recovery, and independent rollback restore", {
  timeout: 45_000,
}, async (t) => {
  const lab = fixture(t);
  const upgrade = lab.clone("upgrade");
  const owner = await lab.start(upgrade);
  assert.equal((await owner.request("/readyz")).status, 200);
  const endpoint = "/api/v1/links/" + slug;
  const roomPath = "/api/v1/box/rooms/" + code;
  const literalVersion = (await owner.request("/api/v1")).body;
  assert.equal(literalVersion.base_url, web + "/api/v1");
  assert.equal(literalVersion.room_ttl_ms, ttl);
  const cors = await owner.request(endpoint, { method: "OPTIONS", headers: { origin: web } });
  assert.equal(cors.headers.get("access-control-allow-origin"), web);
  for (const host of ["env-blocked.example.test", "file-blocked.example.test"]) {
    assert.equal((await owner.post("/shorten", { url: "https://" + host + "/" })).status, 422);
  }
  assert.equal((await owner.request("/api/v1/links")).status, 401);
  assert.equal((await owner.request("/api/v1/links", { headers: { "x-koza-key": lab.admin } })).status, 200);
  await counts(owner);

  const listed = (await owner.request(endpoint)).body.link;
  assert.equal(listed.url, null);
  assert.equal(listed.short_url, web + "/" + slug);
  assert.equal(listed.clicks, 4);
  const open = async (api, body) => (await api.post("/links/" + slug + "/resolve", body)).body.decision;
  const tryOpen = async (api, query, target) => {
    const gate = await open(api, { query, visitId: randomUUID() });
    assert.equal(gate.type, "password");
    assert.equal("url" in gate, false);
    assert.deepEqual(await open(api, { token: gate.token, password }), { type: "redirect", url: target });
  };
  const lockedRoom = (await owner.request(roomPath)).body.room;
  assert.equal(lockedRoom.url, box + "/r/" + code);
  assert.ok(lockedRoom.password);
  assert.deepEqual(lockedRoom.files, []);
  assert.equal(Date.parse(lockedRoom.expires_at), lab.createdAt + ttl);
  const unlocked = await owner.post("/box/rooms/" + code + "/unlock", { password });
  assert.equal(unlocked.status, 200);
  assert.deepEqual(unlocked.body.room.files, lab.files);
  assert.ok(unlocked.body.receiver_token);
  const denied = await owner.request(roomPath, { method: "DELETE", headers: { "x-koza-token": "not-the-owner" } });
  assert.equal(denied.status, 401);

  // The competing process is alive but cannot serve stale rooms or mutate.
  await startBlocked(lab, upgrade);
  assert.equal((await owner.request("/readyz")).status, 200);
  assert.equal((await owner.request("/api/v1/links/must-not-commit")).status, 404);
  await tryOpen(owner, "", url);
  await tryOpen(owner, "help=", alternate);
  await counts(owner, { links: 1, clicks: 6, visits: 6, rooms: 1 });
  assert.equal((await owner.post("/shorten", { slug: "post-upgrade", url: "https://example.net/" })).status, 201);
  await owner.stop(true);

  // The writer is now stopped. Copy the full directory, including the marker
  // and any SQLite sidecars that survived termination, before opening it.
  const recoveredDir = lab.clone("recover-from-abrupt-exit", upgrade);
  assert.ok(fs.existsSync(path.join(recoveredDir, marker)));
  assert.ok(fs.existsSync(path.join(recoveredDir, database + "-wal")));
  const recovered = await lab.start(recoveredDir);
  await counts(recovered, { links: 2, clicks: 6, visits: 6, rooms: 1 });
  assert.equal((await recovered.request("/api/v1/links/post-upgrade")).body.link.url, "https://example.net/");
  assert.equal((await recovered.request(roomPath)).body.room.sender_online, false);
  const replacement = await lab.start(upgrade);
  await counts(replacement, { links: 2, clicks: 6, visits: 6, rooms: 1 });
  assert.equal(await replacement.stop(), 0);

  // Reading stored JSON while holding a separate SQLite handle is prohibited
  // during service use. Inspect a detached copy after graceful shutdown.
  assert.equal(await recovered.stop(), 0);
  const inspectedDir = lab.clone("inspect-offline", recoveredDir);
  const sql = new DatabaseSync(path.join(inspectedDir, database), { readOnly: true });
  try {
    assert.equal(sql.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    const { document } = sql.prepare("SELECT document FROM links WHERE slug=?").get(slug);
    assert.deepEqual(JSON.parse(document).password, lab.expected.links[slug].password);
    const persistedRoom = sql.prepare("SELECT document FROM rooms WHERE code=?").get(code);
    assert.equal(JSON.parse(persistedRoom.document).senderToken, lab.senderToken);
  } finally {
    sql.close();
  }

  // Roll back to a clean pre-upgrade snapshot, never to the stale koza.json
  // sitting next to a live SQLite writer. Restarting the release against the
  // staged rollback copy is a separate verified import, not a legacy runtime test.
  const rollback = lab.clone("pre-upgrade-rollback");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(rollback, legacyFile), "utf8")), lab.expected);
  assert.equal(fs.existsSync(path.join(rollback, database)), false);
  assert.equal(fs.existsSync(path.join(rollback, marker)), false);
  const trial = await lab.start(rollback);
  await counts(trial);
  assert.equal((await trial.request("/api/v1/links/post-upgrade")).status, 404);
  await tryOpen(trial, "help=", alternate);
  assert.equal((await trial.request(roomPath, {
    method: "DELETE", headers: { "x-koza-token": lab.senderToken },
  })).status, 200);
  assert.equal(await trial.stop(), 0);
  lab.unchanged();
});

test("simultaneous cold starts claim the legacy directory exactly once", { timeout: 30_000 }, async (t) => {
  const lab = fixture(t);
  const destination = lab.clone("two-initializing-processes");
  const both = await Promise.all([lab.start(destination), lab.start(destination)]);
  const health = await Promise.all(both.map((api) => api.request("/readyz")));
  const statuses = health.map((response) => response.status);
  assert.deepEqual([...statuses].sort(), [200, 503]);
  const owner = both[statuses.indexOf(200)];
  const loser = both[statuses.indexOf(503)];
  await counts(owner);
  assert.equal((await loser.post("/shorten", { slug: "cannot-write", url })).status, 503);
  assert.equal(await loser.stop(), 1);
  assert.equal(await owner.stop(), 0);
  const replacement = await lab.start(destination);
  await counts(replacement);
  assert.equal((await replacement.request("/api/v1/links/cannot-write")).status, 404);
  assert.equal(await replacement.stop(), 0);
  lab.unchanged();
});

test("interrupted import and missing upgraded DB fail closed, detached backup remains recoverable", {
  timeout: 30_000,
}, async (t) => {
  const lab = fixture(t);
  const interrupted = lab.clone("interrupted-transaction");
  await assert.rejects(() => lab.start(interrupted, { KOZA_TEST_INTERRUPT_IMPORT: "1" }), /Startup failed \(75\)/);
  assert.equal(fs.existsSync(path.join(interrupted, marker)), false);
  assert.ok(fs.existsSync(path.join(interrupted, database)));
  await startBlocked(lab, interrupted);

  const retry = lab.clone("retry-in-clean-directory");
  const good = await lab.start(retry);
  await counts(good);
  assert.equal(await good.stop(), 0);

  const damaged = lab.clone("upgraded-copy-without-database", retry);
  fs.renameSync(path.join(damaged, database), path.join(damaged, "detached-for-test.sqlite"));
  assert.ok(fs.existsSync(path.join(damaged, marker)));
  await startBlocked(lab, damaged);
  assert.equal(fs.existsSync(path.join(damaged, database)), false);
  lab.unchanged();
});

test("exact audited predecessor reopens the pre-upgrade backup without post-upgrade writes", {
  skip: process.env.KOZA_REHEARSE_LEGACY_ROLLBACK !== "1" && "opt in with KOZA_REHEARSE_LEGACY_ROLLBACK=1 and local Git history",
  timeout: 35_000,
}, async (t) => {
  const lab = fixture(t);
  const currentDir = lab.clone("before-rollback");
  const current = await lab.start(currentDir);
  assert.equal((await current.post("/shorten", { slug: "after-cutover", url: "https://example.net/" })).status, 201);
  assert.equal(await current.stop(), 0);

  // Use only the exact old tracked source from Git, never the older app's
  // worktree directory or a configured service. This path is optional in
  // CI because shallow checkouts may not contain the audited predecessor.
  const runtime = lab.below("legacy-runtime");
  fs.mkdirSync(runtime);
  for (const file of ["server.js", "rules.js", "geo.js", "package.json"]) {
    fs.writeFileSync(path.join(runtime, file), execFileSync("git", [
      "show", "addfaafb86eae85de1e0b7f74db0c4dc8d1f6a67:server/" + file,
    ], { cwd: path.join(__dirname, "../.."), windowsHide: true }));
  }
  const rollback = lab.clone("legacy-process-rollback");
  const previous = await lab.start(rollback, {}, { legacyFile: path.join(runtime, "server.js") });
  assert.equal((await previous.request("/healthz")).status, 200);
  const metadata = (await previous.request("/api/v1/links/" + slug)).body.link;
  assert.equal(metadata.url, null);
  assert.equal(metadata.clicks, 4);
  const result = await previous.post("/links/" + slug + "/resolve", { password, query: "help=" });
  assert.deepEqual(result.body.decision, { type: "redirect", url: alternate });
  assert.equal((await previous.request("/api/v1/links/after-cutover")).status, 404);
  assert.equal((await previous.request("/api/v1/box/rooms/" + code)).status, 200);
  assert.equal(await previous.stop(), 0);
  assert.equal(fs.existsSync(path.join(rollback, database)), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(rollback, legacyFile), "utf8")).links[slug].clicks, 5);
  lab.unchanged();
});
