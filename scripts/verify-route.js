// SPDX-License-Identifier: MPL-2.0
const assert = require("node:assert/strict");

// A final channel label alone is insufficient: compare what the UI counted with
// actual binary WebSocket frames and independent API counters from an isolated run.
module.exports = function verifyRoute({ mode, traffic, bytes, sent, received, relayed }) {
  for (const n of [sent, received, relayed, ...["ws", "turn", "direct", "unknown"].map((k) => traffic[k])]) {
    assert.ok(Number.isSafeInteger(n) && n >= 0, "Invalid or missing byte counter");
  }
  assert.equal(traffic.turn, 0, "Local-only ICE must not use TURN");
  assert.equal(traffic.unknown, 0, "Transport must be verified");
  if (mode === "direct") {
    assert.equal(traffic.transport, "p2p-udp");
    assert.ok(traffic.direct >= bytes, "Incomplete direct transfer");
    assert.equal(traffic.ws, 0, "Direct-only mode reports WS payload");
    assert.equal(sent + received + relayed, 0, "Direct-only transfer used a server relay");
  } else {
    assert.equal(mode, "relay");
    assert.equal(traffic.transport, "turbo-wss");
    assert.equal(traffic.direct, 0);
    assert.ok(relayed >= bytes, "Missing server relay accounting");
    assert.equal(sent, relayed, "Sender frames and API payload count disagree");
    assert.equal(received, relayed, "Receiver frames and API payload count disagree");
    assert.equal(traffic.ws, relayed, "UI and API payload count disagree");
  }
};
