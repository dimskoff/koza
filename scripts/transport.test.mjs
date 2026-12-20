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
import { DcFraming, messageLimit } from "../src/components/box/transport-framing.ts";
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
  open(peerLimit = 65_536) {
    this.connectionState = "connected";
    this.channel.readyState = "open";
    this.channel.onopen();
    if (peerLimit) this.channel.onmessage({ data: JSON.stringify({ type: "dc-framing", v: 1, limit: peerLimit }) });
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

test("SCTP limits keep the full 12-byte logical header, short tails and retries byte-exact", () => {
  for (const raw of [0, Infinity, undefined, 256 * 1024]) assert.equal(messageLimit(raw), 65_536);
  for (const [local, remote] of [[65_536, 65_536], [65_536, 16_384], [8192, 32_768], [128, 128]]) {
    const tx = new DcFraming("sender", local);
    const rx = new DcFraming("receiver", remote);
    const cap = Math.min(local, remote);
    assert.equal(tx.wireBytes(65_536, local), 0);
    const answer = tx.negotiate(rx.offer);
    assert.equal(answer.size, cap);
    rx.negotiate(answer);
    assert.equal(tx.waiting, false);
    assert.equal(tx.wireBytes(65_537, local), 0);
    assert.equal(tx.negotiate({ ...rx.offer, limit: 50_000 }), undefined);
    for (const length of [65_536, 65_536, 13, cap, 17_423]) {
      const block = new Uint8Array(length);
      block.set(randomBytes(length));
      new DataView(block.buffer).setUint32(0, 0x4b4f5a41, true);
      const packets = [];
      tx.write(block, (bytes) => packets.push(bytes));
      assert.ok(packets.every((packet) => packet.byteLength <= cap));
      assert.equal(packets.length > 1, length > cap);
      assert.equal(packets.reduce((n, packet) => n + packet.length, 0), tx.wireBytes(length, local));
      const reconstructed = packets.map((p) => rx.read(p.buffer));
      assert.ok(reconstructed.slice(0, -1).every((part) => part === undefined));
      assert.deepEqual(new Uint8Array(reconstructed.at(-1)), block);
    }
  }
});

test("incomplete DC envelope cannot contaminate the native WS retry or the next DC block", () => {
  const tx = new DcFraming("sender", 4096);
  const rx = new DcFraming("receiver", 65_536);
  rx.negotiate(tx.negotiate(rx.offer));
  const data = new Uint8Array(65_536);
  const parts = [];
  tx.write(data, (packet) => parts.push(packet));
  assert.equal(rx.read(parts[0].buffer), undefined);
  assert.throws(() => rx.read(parts[2].buffer), /fragment/);
  assert.throws(() => rx.read(data.buffer), /native/);
  const legacy = new DcFraming("receiver", 65_536);
  assert.throws(() => legacy.read(parts[0].buffer), /fragment/);
  assert.equal(legacy.read(data.buffer), data.buffer);
  // A fresh peer accepts an intact logical retry; not a new fragment offset.
  assert.equal(new DcFraming("receiver", 65_536).read(data.buffer), data.buffer);
});

test("bounded negotiation supports legacy native DC and refuses a too-small unnegotiated path", () => fixture(async () => {
  const event = { signal: noop, control: noop, changed: noop, diagnose: noop };
  const full = new RtcChannel("sender", true, event);
  const small = new RtcChannel("sender", true, event);
  try {
    await full.start();
    await small.start();
    const [normal, limited] = MockPeer.active;
    limited.sctp.maxMessageSize = 4096;
    normal.open(0);
    limited.open(0);
    await delay(0);
    assert.equal(full.negotiating, true);
    assert.equal(full.send(new Uint8Array(65_536)), undefined);
    await delay(900);
    assert.equal(full.negotiating, false);
    assert.equal(full.send(new Uint8Array(65_536)), "direct");
    assert.equal(small.send(new Uint8Array(65_536)), undefined);
    assert.equal(limited.channel.sent.length, 0);
  } finally { full.dispose(); small.dispose(); }
}));

test("both caps and all envelope bytes count toward backpressure before a mixed-route retry", () => fixture(async (sockets) => {
  const meter = new TrafficMeter({ onDiagnostic: noop }, noop);
  const link = new PairLink("sender", false, meter, {
    joined: noop, disconnected: assert.fail, error: assert.fail, control: noop, resume: noop,
  });
  try {
    link.connect("ABCDEF", { token: "fixture", peer: "fixture-peer" });
    const main = sockets[0];
    main.open();
    main.receive({ type: "joined", peers: 2 });
    const lane = sockets[1];
    lane.open();
    lane.receive({ type: "lane-joined" });
    main.receive({ type: "lane-ready", lanes: 1 });
    await delay(0);
    const pc = MockPeer.active[0];
    pc.sctp.maxMessageSize = 32_768;
    pc.open(16_384);
    await delay(0);
    const input = new Uint8Array(65_536);
    new DataView(input.buffer).setUint32(0, 0x4b4f5a41, true);
    pc.channel.bufferedAmount = 2 * 1024 * 1024 - input.length;
    assert.equal(link.trySend(input, CHUNK_SIZE), false, "reserve the extra wire headers too");
    pc.channel.bufferedAmount = 0;
    assert.equal(link.trySend(input, CHUNK_SIZE), true);
    const [selection, ...fragments] = pc.channel.sent;
    assert.equal(JSON.parse(selection).size, 16_384);
    assert.equal(fragments.length, 5);
    assert.ok(fragments.every((part) => part.length <= 16_384));
    pc.channel.onerror();
    assert.equal(link.trySend(input, CHUNK_SIZE), true);
    assert.deepEqual(lane.sent.at(-1), input, "fallback retransmits the original v2 block");
    assert.deepEqual(meter.totals, { direct: CHUNK_SIZE, ws: CHUNK_SIZE, turn: 0, unknown: 0 });
  } finally { link.dispose(); }
}));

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

test("a lobby reconnect does not abandon a receiver that is already pairing", () => fixture(async (sockets) => {
  const seen = [];
  const left = [];
  const lobby = new BoxLobby({
    onReady: noop, onError: assert.fail, onReceiverLeft: (id) => left.push(id), onReceiverJoined: (id) => seen.push(id),
  });
  try {
    lobby.connect("ABCDEF", "test-token");
    sockets[0].open();
    sockets[0].receive({ type: "joined", receivers: ["pairing", "waiting"] });
    sockets[0].close();
    await delay(550);
    sockets[1].open();
    sockets[1].receive({ type: "joined", receivers: ["waiting"] });
    assert.deepEqual(left, []);
    sockets[1].receive({ type: "receiver-left", peer: "waiting" });
    assert.deepEqual(left, ["waiting"]);
    assert.deepEqual(seen, ["pairing", "waiting"]);
  } finally { lobby.dispose(); }
}));

test("planned lobby drain pauses discovery without reporting a closed room", () => fixture(async (sockets) => {
  const errors = [];
  const lobby = new BoxLobby({
    onReady: noop, onError: (reason) => errors.push(reason), onReceiverLeft: assert.fail, onReceiverJoined: noop,
  });
  try {
    lobby.connect("ABCDEF", "test-token");
    sockets[0].open();
    sockets[0].receive({ type: "joined", receivers: ["active"] });
    sockets[0].receive({ type: "bye", reason: "server-draining" });
    assert.deepEqual(errors, ["Service restarting. New connections are paused."]);
    assert.equal(sockets[0].readyState, 3);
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
async function passThroughRelay(dropFirst, interrupted = false) {
  await fixture(async (sockets) => {
    const input = randomBytes((interrupted ? 21 : 6) * 1024 * 1024 + 17);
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
      let released = interrupted;
      let endSeenAt;
      let lostAt;
      let offers = 0;
      let confirmations = 0;
      recv.forward = (frame) => {
        if (frame.kind === "resend") retries.push({ ...frame, delay: Date.now() - (lostAt ?? endSeenAt) });
        queueMicrotask(() => send.receive(frame));
      };
      send.forward = (frame) => {
        if (interrupted && frame.kind === "all-done" && ++offers === 1) return;
        if (interrupted && frame.kind === "complete" && ++confirmations === 1) return;
        queueMicrotask(() => recv.receive(frame));
        if (!interrupted && frame.kind === "end" && !endSeenAt) {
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
        if (interrupted && !lostAt) { lostAt = Date.now(); return; }
        if (!released) frames.push(bytes.buffer);
        else queueMicrotask(() => incoming.receive(bytes.buffer));
      };
      outgoing.receive({ type: "lane-joined" });
      assert.ok(sendTask);
      await sendTask;
      if (interrupted) {
        const deadline = Date.now() + 2000;
        while (completions < 2 && Date.now() < deadline) await delay(20);
        assert.equal(offers, 2);
        assert.equal(confirmations, 2);
      }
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
test("a gap beyond the send window and lost final receipts recover without duplicate files",
  () => passThroughRelay(true, true));
