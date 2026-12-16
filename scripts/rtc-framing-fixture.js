// SPDX-License-Identifier: MPL-2.0
// Local Playwright fixture only. Real ordered RTC and WS transfers are used;
// the synthetic restrictions are the SCTP ceilings and one interrupted send.
const assert = require("node:assert/strict");
const verifyRoute = require("./verify-route");

async function configureFraming(context, role, scenario) {
  assert.ok(["boundary", "small", "mixed", "direct-stop"].includes(scenario));
  await context.addInitScript(({ role, scenario }) => {
    const cap = scenario === "boundary" ? 65_536 : role === "sender" ? 32_768 : 16_384;
    const proto = globalThis.RTCSctpTransport.prototype;
    const browserLimit = Object.getOwnPropertyDescriptor(proto, "maxMessageSize").get;
    Object.defineProperty(proto, "maxMessageSize", {
      configurable: true,
      get() { return Math.min(browserLimit.call(this) || Infinity, cap); },
    });
    const trace = globalThis.__kozaFraming = {
      largest: 0, selection: 0, offer: 0, fragments: 0, native: 0, tail: 0, dropped: 0, oversize: 0,
    };
    const dc = globalThis.RTCDataChannel.prototype;
    const send = dc.send;
    dc.send = function (data) {
      if (typeof data === "string") {
        const msg = JSON.parse(data);
        if (msg.type === "dc-framing") {
          if (msg.size) trace.selection = msg.size;
          else trace.offer = msg.limit;
        }
      } else {
        const bytes = ArrayBuffer.isView(data) ? new DataView(data.buffer, data.byteOffset, data.byteLength)
          : new DataView(data);
        const length = bytes.byteLength;
        if (length > cap) {
          trace.oversize++;
          throw new TypeError("Synthetic RTC ceiling exceeded");
        }
        // Interrupt partway through a logical block, after more than one
        // queue's worth of data, so a completed DC prefix must already exist.
        if (["mixed", "direct-stop"].includes(scenario) && role === "sender" && trace.fragments === 242 && !trace.dropped) {
          trace.dropped++;
          throw new Error("Synthetic channel failure");
        }
        trace.largest = Math.max(length, trace.largest);
        if (bytes.getUint32(0, true) === 0x4b5a4631) trace.fragments++;
        else {
          trace.native++;
          if (length < 65_536) trace.tail = length;
        }
      }
      return send.call(this, data);
    };
  }, { role, scenario });
}

async function verifyFraming(sender, receiver, scenario, result) {
  const tx = await sender.evaluate(() => globalThis.__kozaFraming);
  const rx = await receiver.evaluate(() => globalThis.__kozaFraming);
  const expected = scenario === "boundary" ? 65_536 : 16_384;
  assert.equal(rx.offer, expected);
  assert.equal(tx.selection, expected);
  assert.equal(tx.largest, expected);
  assert.equal(tx.oversize + rx.oversize, 0);
  assert.equal(tx.fragments > 0, scenario !== "boundary");
  const { traffic, bytes, sent, received, relayed } = result;
  if (scenario === "mixed") {
    assert.equal(tx.dropped, 1);
    assert.equal(traffic.transport, "mixed");
    assert.ok(traffic.direct > 0 && traffic.ws > 0 && traffic.direct + traffic.ws >= bytes);
    assert.equal(traffic.unknown + traffic.turn, 0);
    assert.equal(sent, relayed);
    assert.equal(received, relayed);
    assert.equal(traffic.ws, relayed);
  } else {
    verifyRoute({ ...result, mode: "direct" });
    assert.equal(tx.tail, bytes % 65_524 + 12, "unchanged final short logical frame");
  }
  console.log("DC framing PASS:", scenario, "negotiated:", expected, "fragments:", tx.fragments,
    "direct:", traffic.direct, "WS:", traffic.ws);
}

module.exports = { configureFraming, verifyFraming };
