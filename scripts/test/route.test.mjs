// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import verifyRoute from "../verify-route.js";

const direct = {
  mode: "direct", bytes: 42, sent: 0, received: 0, relayed: 0,
  traffic: { transport: "p2p-udp", direct: 42, turn: 0, ws: 0, unknown: 0 },
};

test("a late direct channel cannot conceal a relayed payload", () => {
  verifyRoute(direct);
  for (const field of ["sent", "received", "relayed"]) {
    assert.throws(() => verifyRoute({ ...direct, [field]: 1 }), /server relay/);
  }
  assert.throws(() => verifyRoute({ ...direct, traffic: { ...direct.traffic, unknown: 42 } }));
});

test("UI must agree with the server and both browser observations, including retries", () => {
  const relay = {
    mode: "relay", bytes: 42, sent: 84, received: 84, relayed: 84,
    traffic: { transport: "turbo-wss", direct: 0, turn: 0, ws: 84, unknown: 0 },
  };
  verifyRoute(relay);
  assert.throws(() => verifyRoute({ ...relay, sent: 42 }));
  assert.throws(() => verifyRoute({ ...relay, traffic: { ...relay.traffic, ws: 42 } }));
});
