// SPDX-License-Identifier: MPL-2.0
// Run with Bun: imports the same TypeScript entry points and path aliases as Next.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BoxLobby, BoxReceiver, BoxSender } from "../src/components/box/webrtc.ts";
import { CHUNK_SIZE } from "../src/components/box/transfer-integrity.ts";
import { classifyPair, IceDirectory, inspectRoute } from "../src/components/box/transport-ice.ts";
import { FlowGate, GapDelay, TrafficMeter } from "../src/components/box/transport-policy.ts";
import { PairLink } from "../src/components/box/transport-pair.ts";
import { RtcChannel } from "../src/components/box/transport-rtc.ts";
import { SocketLine } from "../src/components/box/transport-socket.ts";

const noop = () => {};
const digest = (data) => createHash("sha256").update(data).digest("hex");
const direct = { type: "host", protocol: "udp" };
const relay = { type: "relay", protocol: "udp" };

test("historical payload, not a late channel event, determines transport", () => {
  const modes = [];
  const meter = new TrafficMeter({}, (mode) => modes.push(mode));
  assert.equal(meter.mode, "connecting");
  meter.record("ws", 200);
  meter.record("direct", 0);
  assert.equal(meter.mode, "turbo-wss");
  meter.record("direct", 100);
  meter.record("turn", 10);
  meter.record("ws", 5);
  assert.deepEqual(modes, ["turbo-wss", "mixed"]);
  assert.deepEqual(meter.totals, { direct: 100, turn: 10, ws: 205, unknown: 0 });
});

test("selected pairs distinguish verified UDP, TURN and missing evidence", async () => {
  assert.equal(classifyPair(direct, { type: "srflx", protocol: "udp" }), "direct");
  assert.equal(classifyPair(direct, { type: "prflx", protocol: "udp" }), "direct");
  assert.equal(classifyPair(direct, relay), "turn");
  assert.equal(classifyPair({ type: "host" }, direct), "unknown");
  assert.equal(classifyPair(direct, { type: "host", protocol: "tcp" }), "unknown");
  assert.equal(classifyPair(), "unknown");
  const stats = new Map([
    ["a", { type: "local-candidate", candidateType: "host", protocol: "udp" }],
    ["b", { type: "remote-candidate", candidateType: "srflx", protocol: "udp" }],
    ["pair", { type: "candidate-pair", state: "succeeded", localCandidateId: "a", remoteCandidateId: "b" }],
    ["transport", { type: "transport", selectedCandidatePairId: "pair" }],
  ]);
  assert.equal(await inspectRoute({ getStats: async () => stats }), "direct");
  stats.delete("transport");
  assert.equal(await inspectRoute({ getStats: async () => stats }), "unknown");
});

test("ICE lookup is shared, expires before credentials, caches negatives and avoids external uses", async () => {
  let now = 0;
  let calls = 0;
  const site = { stunUrls: ["stun:example.invalid", "turn:invalid"], localIceOnly: false };
  const lookup = new IceDirectory(async () => {
    calls++;
    return Response.json({ turn: calls === 1 ? {
      username: "test", credential: "fixture", ttl: 30, urls: ["turn:example.invalid"],
    } : null });
  }, () => now);
  assert.deepEqual(await lookup.servers({ ...site, localIceOnly: true }, false, noop), []);
  assert.deepEqual(await lookup.servers(site, true, noop), [{ urls: ["stun:example.invalid"] }]);
  assert.equal(calls, 0);
  const responses = await Promise.all(Array.from({ length: 10 }, () => lookup.servers(site, false, noop)));
  assert.equal(calls, 1);
  assert.ok(responses.every((servers) => servers.length === 2));
  now = 26_999;
  assert.equal((await lookup.servers(site, false, noop)).length, 2);
  now++;
  assert.equal((await lookup.servers(site, false, noop)).length, 1);
  assert.equal((await lookup.servers(site, false, noop)).length, 1);
  assert.equal(calls, 2);
  now += 15_000;
  await lookup.servers(site, false, noop);
  assert.equal(calls, 3);

  let failed = false;
  const timed = new IceDirectory((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("timeout")));
  }), () => now, 10);
  await timed.servers(site, false, () => { failed = true; });
  assert.equal(failed, true);
});

test("flow wait expires or wakes once; gap delay accounts for jitter", async () => {
  const gate = new FlowGate();
  const first = gate.wait(5);
  assert.equal(gate.wait(1), first);
  await first;
  const second = gate.wait(1_000);
  assert.notEqual(first, second);
  gate.notify();
  await second;
  assert.equal(gate.pending, undefined);
  const gap = new GapDelay();
  assert.ok(gap.graceMs >= 600);
  gap.sample(800);
  assert.ok(gap.graceMs > 1_000);
  assert.ok(gap.retryMs > gap.graceMs);
  gap.sample(20_000);
  assert.ok(gap.graceMs <= 5_000);
});

class MockSocket {
  static OPEN = 1;
  static instances = [];
  readyState = 0;
  bufferedAmount = 0;
  sent = [];
  constructor() { MockSocket.instances.push(this); }
  open() { this.readyState = 1; this.onopen?.(); }
  receive(frame) {
    this.onmessage?.({ data: frame instanceof ArrayBuffer ? frame : JSON.stringify(frame) });
  }
  send(data) {
    const frame = typeof data === "string" ? JSON.parse(data) : data;
    this.sent.push(frame);
    this.forward?.(frame);
  }
  close() { this.readyState = 3; this.onclose?.(); }
}

class MockPeer {
  static active = [];
  channel = {
    readyState: "connecting", bufferedAmount: 0, sent: [],
    send(data) { this.sent.push(data); }, close() { this.readyState = "closed"; },
  };
  connectionState = "new";
  signalingState = "stable";
  local = direct;
  remote = direct;
  offers = 0;
  sctp = {
    maxMessageSize: 65_536,
    transport: { iceTransport: { getSelectedCandidatePair: () => ({ local: this.local, remote: this.remote }) } },
  };
  constructor() { MockPeer.active.push(this); }
  open() {
    this.connectionState = "connected";
    this.channel.readyState = "open";
    this.channel.onopen();
  }
  createDataChannel() { return this.channel; }
  async createOffer() { this.offers++; return { type: "offer", sdp: "test" }; }
  async setLocalDescription(offer) { this.localDescription = offer; this.signalingState = "have-local-offer"; }
  async getStats() { return new Map(); }
  close() { this.connectionState = "closed"; }
}

async function fixture(fn, rtc = true) {
  const originals = { WebSocket: globalThis.WebSocket, RTCPeerConnection: globalThis.RTCPeerConnection,
    window: globalThis.window, fetch: globalThis.fetch };
  MockSocket.instances = [];
  MockPeer.active = [];
  try {
    globalThis.WebSocket = MockSocket;
    globalThis.RTCPeerConnection = rtc ? MockPeer : undefined;
    globalThis.window = { __KOZA_SITE__: { signalUrl: "ws://localhost/signal", localIceOnly: true, stunUrls: [] } };
    await fn(MockSocket.instances);
  } finally {
    for (const ws of MockSocket.instances) ws.close();
    Object.assign(globalThis, originals);
  }
}

test("a data lane is not usable before lane-joined, error + close clean up once", () => fixture(async (sockets) => {
  let closes = 0;
  const lane = new SocketLine("ws://localhost/signal", { type: "join-lane" }, {
    onMessage: noop, diagnose: noop, onClose: () => closes++,
  });
  const socket = sockets[0];
  socket.open();
  assert.equal(lane.sendData(new Uint8Array(12)), false);
  socket.receive({ type: "lane-joined" });
  assert.equal(lane.sendData(new Uint8Array(12)), true);
  const originalClose = socket.onclose;
  socket.onerror();
  originalClose();
  assert.equal(closes, 1);
  assert.equal(lane.ready, false);
}));

test("room discovery rejoins without starting an existing peer twice", () => fixture(async (sockets) => {
  const seen = [];
  let reconnects = 0;
  const lobby = new BoxLobby({
    onReady: noop, onError: assert.fail, onReceiverLeft: noop,
    onReconnecting: () => reconnects++, onReceiverJoined: (id) => seen.push(id),
  });
  try {
    lobby.connect("ABCDEF", "test-token");
    sockets[0].open();
    sockets[0].receive({ type: "joined", receivers: ["a"] });
    sockets[0].close();
    await delay(550);
    sockets[1].open();
    sockets[1].receive({ type: "joined", receivers: ["a", "b"] });
    assert.equal(reconnects, 1);
    assert.deepEqual(seen, ["a", "b"]);
  } finally { lobby.dispose(); }
}));

test("duplicate peer-ready, route changes and signal loss preserve one direct-only session", () => fixture(async (sockets) => {
  const traffic = new TrafficMeter({ onDiagnostic: noop }, noop);
  let resumes = 0;
  const link = new PairLink("sender", true, traffic, {
    joined: noop, disconnected: assert.fail, error: assert.fail, control: noop, resume: () => resumes++,
  });
  try {
    link.connect("ABCDEF", { token: "sender-token", peer: "test-peer" });
    const main = sockets[0];
    main.open();
    main.receive({ type: "joined", peers: 2 });
    await delay(0);
    main.receive({ type: "peer-ready" });
    assert.equal(MockPeer.active.length, 1);
    const pc = MockPeer.active[0];
    assert.equal(pc.offers, 1);
    assert.equal(sockets.length, 1);
    pc.open();
    await delay(0);
    assert.equal(link.trySend(new Uint8Array(CHUNK_SIZE + 12), CHUNK_SIZE), true);
    assert.equal(traffic.mode, "p2p-udp");
    assert.equal(traffic.totals.direct, CHUNK_SIZE);
    pc.connectionState = "disconnected";
    pc.onconnectionstatechange();
    assert.equal(link.trySend(new Uint8Array(13), 1), false);
    pc.connectionState = "connected";
    pc.onconnectionstatechange();
    await delay(0);
    assert.equal(link.trySend(new Uint8Array(13), 1), true);
    assert.throws(() => link.trySend(new Uint8Array(65_537), 65_525), /cannot fit/);
    main.close();
    assert.equal(resumes, 1);
    assert.equal(link.sendControl({ kind: "ack", bytes: 42 }), true);
    assert.equal(JSON.parse(pc.channel.sent.at(-1)).kind, "ack");
    assert.equal(traffic.totals.ws, 0);
    assert.ok(main.sent.every((m) => !(m instanceof Uint8Array)));
  } finally { link.dispose(); }
}));

test("automatic mode keeps TURN and waits on the chosen DC rather than spilling to WS", () => fixture(async (sockets) => {
  const meter = new TrafficMeter({ onDiagnostic: noop }, noop);
  const link = new PairLink("sender", false, meter, {
    joined: noop, disconnected: assert.fail, error: assert.fail, control: noop, resume: noop,
  });
  globalThis.window.__KOZA_SITE__.localIceOnly = false;
  globalThis.fetch = async () => Response.json({ turn: null });
  try {
    link.connect("ABCDEF", { token: "sender-token", peer: "test-peer" });
    const main = sockets[0];
    main.open();
    main.receive({ type: "joined", peers: 2 });
    const lane = sockets[1];
    lane.open();
    lane.receive({ type: "lane-joined" });
    main.receive({ type: "lane-ready", lanes: 1 });
    await delay(400);
    assert.ok(link.trySend(new Uint8Array(13), 1));
    const pc = MockPeer.active[0];
    pc.remote = relay;
    pc.open();
    await delay(0);
    pc.channel.bufferedAmount = 2 * 1024 * 1024;
    assert.equal(link.trySend(new Uint8Array(13), 1), false);
    pc.channel.bufferedAmount = 0;
    assert.ok(link.trySend(new Uint8Array(15), 3));
    pc.remote = direct;
    pc.sctp.transport.iceTransport.onselectedcandidatepairchange();
    await delay(0);
    assert.ok(link.trySend(new Uint8Array(14), 2));
    assert.deepEqual(meter.totals, { direct: 2, turn: 3, unknown: 0, ws: 1 });
    assert.equal(meter.mode, "mixed");
    assert.equal(lane.sent.filter((f) => f instanceof Uint8Array).length, 1);
  } finally { link.dispose(); }
}));

test("SDP failures, cancellation and credential fetches cannot resurrect stale peers", () => fixture(async () => {
  const phases = [];
  const events = { signal: noop, control: noop, changed: noop, diagnose: (phase) => phases.push(phase) };
  const first = new RtcChannel("receiver", true, events);
  await first.receive({ type: "offer", sdp: "test-offer" }); // fixture intentionally has no setRemoteDescription
  assert.deepEqual(phases, ["rtc-remote"]);
  first.dispose();
  const second = new RtcChannel("sender", true, events);
  const negotiation = second.start();
  second.dispose();
  await negotiation;
  assert.equal(MockPeer.active.length, 1);
  assert.equal(MockPeer.active[0].connectionState, "closed");
}));

test("receiver session errors dispose the watchdog and socket exactly once", () => fixture(async (sockets) => {
  const errors = [];
  const receiver = new BoxReceiver({
    manifest: [{ name: "test", size: 2 }], onError: (reason) => errors.push(reason), onDiagnostic: noop,
  });
  await receiver.connect("ABCDEF", "test-token");
  sockets[0].open();
  sockets[0].receive({ type: "error", reason: "wrong-password" });
  assert.equal(sockets[0].readyState, 3);
  assert.equal(receiver.disposed, true);
  assert.deepEqual(errors, ["wrong-password"]);
  receiver.dispose();
}));

test("a heartbeat is not progress, including before the first block arrives", () => fixture(async (sockets) => {
  const errors = [];
  const receiver = new BoxReceiver({
    manifest: [{ name: "test", size: 2 }], onError: (reason) => errors.push(reason),
    onDiagnostic: noop, onJoined: noop,
  });
  try {
    await receiver.connect("ABCDEF");
    sockets[0].open();
    sockets[0].receive({ type: "joined", peer: "test", directOnly: true });
    receiver.lastProgressAt = Date.now() - 31_000;
    receiver.tick();
    assert.match(errors[0], /sender has not started/);
    const sender = new BoxSender({ onDiagnostic: noop });
    sender.lastProgressAt = Date.now() - 31_000;
    sender.handleReceiverAck({ kind: "ack", bytes: 0 });
    assert.throws(() => sender.assertProgress(), /No new file data/);
    sender.dispose();
  } finally { receiver.dispose(); }
}));

/** Simulate independently ordered control/data channels. Only frame delivery
 * is mocked; all sender, receiver, digest and final-receipt code is real. */
async function passThroughRelay(dropFirst) {
  await fixture(async (sockets) => {
    const input = randomBytes(6 * 1024 * 1024 + 17);
    const file = new File([input], "fixture.bin");
    const delivered = [];
    const retries = [];
    const failures = [];
    const diagnostics = { onDiagnostic: noop, onError: (reason) => failures.push(reason) };
    let sendTask;
    let completions = 0;
    let tx;
    let rx;
    const receiver = new BoxReceiver({
      ...diagnostics, manifest: [file], onJoined: noop, onPeerLeft: noop, onChannelOpen: noop,
      onFileStart: noop, onProgress: noop, onTraffic: (stats) => { rx = stats; },
      onFileDone: (_i, { blob }) => delivered.push(blob), onAllDone: () => completions++,
    });
    const sender = new BoxSender({
      ...diagnostics, onJoined: noop, onPeerJoined: noop, onPeerLeft: noop,
      onChannelOpen: () => { sendTask = sender.sendFiles([file]); },
      onProgress: noop, onFileQueued: noop, onFileDone: noop, onTraffic: (stats) => { tx = stats; },
      onAllDone: () => completions++,
    });
    try {
      await receiver.connect("ABCDEF", "receiver-token");
      const recv = sockets[0];
      recv.open();
      recv.receive({ type: "joined", peer: "peer", laneToken: "lane-token" });
      const incoming = sockets[1];
      incoming.open();
      assert.equal(incoming.sent[0].laneToken, "lane-token");
      assert.ok(!("password" in incoming.sent[0]));
      assert.ok(!("receiverToken" in incoming.sent[0]));
      incoming.receive({ type: "lane-joined" });
      await sender.connect("ABCDEF", "sender-token", "peer");
      const send = sockets[2];
      send.open();
      send.receive({ type: "joined", peers: 2 });
      const outgoing = sockets[3];
      outgoing.open();
      send.receive({ type: "lane-ready", lanes: 1 });
      assert.equal(sockets.length, 4);
      assert.equal(sendTask, undefined, "an OPEN but unjoined WS must not start a relay transfer");
      const frames = [];
      let released = false;
      let endSeenAt;
      recv.forward = (frame) => {
        if (frame.kind === "resend") retries.push({ ...frame, delay: Date.now() - endSeenAt });
        queueMicrotask(() => send.receive(frame));
      };
      send.forward = (frame) => {
        queueMicrotask(() => recv.receive(frame));
        if (frame.kind === "end" && !endSeenAt) {
          endSeenAt = Date.now();
          setTimeout(() => {
            released = true;
            if (dropFirst) frames.shift();
            for (const data of frames.reverse()) incoming.receive(data);
          }, 60);
        }
      };
      outgoing.forward = (bytes) => {
        assert.ok(bytes.byteLength <= 65_536);
        if (!released) frames.push(bytes.buffer);
        else queueMicrotask(() => incoming.receive(bytes.buffer));
      };
      outgoing.receive({ type: "lane-joined" });
      assert.ok(sendTask);
      await sendTask;
      await delay(0);
      assert.deepEqual(failures, []);
      assert.equal(completions, 2);
      assert.equal(delivered.length, 1);
      assert.equal(digest(new Uint8Array(await delivered[0].arrayBuffer())), digest(input));
      assert.equal(retries.length, dropFirst ? 1 : 0);
      if (dropFirst) {
        assert.deepEqual(retries[0].seqs, [0]);
        assert.ok(retries[0].delay >= 600);
      }
      assert.equal(tx.ws, input.length + (dropFirst ? CHUNK_SIZE : 0));
      assert.equal(rx.ws, input.length);
      assert.equal(tx.direct + tx.unknown + tx.turn, 0);
      assert.equal(sender.transportMode, "turbo-wss");
      assert.equal(receiver.transportMode, "turbo-wss");
    } finally { sender.dispose(); receiver.dispose(); }
  }, false);
}

test("end overtaking all 6 MiB of reordered relay data causes zero repeats", () => passThroughRelay(false));
test("a missing first block is retried once, after grace, with independent SHA-256", () => passThroughRelay(true));
