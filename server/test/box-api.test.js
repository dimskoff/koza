// SPDX-License-Identifier: MPL-2.0
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { startBox } = require("./box-fixture");
const { readConfig } = require("../config");

test("CORS varies by Origin, and the same policy covers preflights and API responses", async (t) => {
  const origin = "https://box.example.org";
  const { call } = await startBox(t, { KOZA_CORS_ORIGINS: origin });
  for (const method of ["OPTIONS", "GET"]) {
    const reply = await call("stats", { method, headers: { origin } });
    assert.equal(reply.status, method === "OPTIONS" ? 204 : 200);
    assert.equal(reply.headers.get("access-control-allow-origin"), origin);
    assert.match(reply.headers.get("access-control-allow-headers"), /idempotency-key/);
    const ordinary = await call("stats", { method });
    assert.match(ordinary.headers.get("vary"), /Origin/);
    assert.equal(ordinary.headers.get("access-control-allow-origin"), null);
  }
});

test("each TURN credential has an independent identity and signed expiry", async (t) => {
  const secret = crypto.randomUUID();
  const { call } = await startBox(t, { KOZA_TURN_SECRET: secret });
  const replies = await Promise.all([call("turn"), call("turn")]);
  const [a, b] = await Promise.all(replies.map(async (r) => (await r.json()).turn));
  assert.notEqual(a.username, b.username);
  assert.match(a.username, /^\d+:[a-f0-9]{24}$/);
  assert.equal(crypto.createHmac("sha1", secret).update(a.username).digest("base64"), a.credential);
  const { services } = await (await call("stats")).json();
  assert.equal(services.turn_ice.status, "configured");
  assert.equal(services.turn_ice.ok, null);
});

test("the API and TURN launcher reject ambiguous credential configuration", () => {
  const secret = crypto.randomBytes(24).toString("hex");
  for (const supplied of ["short", " " + secret, secret + "\nextra", "a".repeat(257)]) {
    assert.throws(() => readConfig({ KOZA_TURN_SECRET: supplied }), /KOZA_TURN_SECRET/);
  }
  for (const urls of ["https://turn.example.test", "turn:relay.example.test:0",
    "turn:[abc]", "turn:relay.example.test:70000", "turn:user@relay.example.test",
    "turn:relay.example.test?transport=invalid", ","]) {
    assert.throws(() => readConfig({ KOZA_TURN_SECRET: secret, KOZA_TURN_URLS: urls }), /KOZA_TURN_URLS/);
  }
  for (const ttl of ["10", "0", "120.5", "86401", "unlimited"]) {
    assert.throws(() => readConfig({ KOZA_TURN_SECRET: secret, KOZA_TURN_TTL_S: ttl }), /KOZA_TURN_TTL_S/);
  }
  const config = readConfig({
    KOZA_TURN_SECRET: secret, KOZA_TURN_TTL_S: "120",
    KOZA_TURN_URLS: "turn:[2001:db8::1]:3478?transport=udp,turns:relay.example.test:5349?transport=tcp",
  });
  assert.equal(config.TURN_TTL_S, 120);
  assert.equal(config.TURN_URLS.length, 2);
});

test("the API index and the room offer agree on the configured lifetime and code format", async (t) => {
  const contract = require("../contract.json");
  const { call, post } = await startBox(t, { KOZA_ROOM_TTL_MS: "123456" });
  const info = await (await call("")).json();
  assert.equal(info.room_ttl_ms, 123456);
  const { room } = await (await post("box/rooms", { files: [{ name: "sample", size: 0 }] })).json();
  assert.equal(Date.parse(room.expires_at) - Date.parse(room.created_at), info.room_ttl_ms);
  assert.equal(room.code.length, contract.roomCodeLength);
  assert.ok([...room.code].every((letter) => contract.roomCodeAlphabet.includes(letter)));
});
