// SPDX-License-Identifier: MPL-2.0
"use strict";

const crypto = require("node:crypto");
const { WebSocketServer, WebSocket } = require("ws");
const { createProtocol, validJoin, MAX_JSON, MAX_BINARY } = require("./signal-protocol");

const RECEIVER_CAP = 8;
const LANE_CAP = 8;
const LANE_IDLE_MS = 120_000;
const HIGH_WATER = 8 * 1024 * 1024;
const LOW_WATER = 3 * 1024 * 1024;
const MAX_PENDING = 16 * 1024 * 1024;
const isOpen = (socket) => socket?.readyState === WebSocket.OPEN;

function send(socket, value) {
  if (!isOpen(socket)) return;
  try {
    socket.send(JSON.stringify(value));
  } catch {
    socket.terminate();
  }
}

// A tie should not always pick lane 1. Map insertion order gives round-robin
// across equally fast lanes, while a smaller queue always takes priority.
function chooseLane(lanes) {
  let best;
  for (const socket of lanes.values()) {
    if (isOpen(socket) && (!best || socket.bufferedAmount < best.bufferedAmount)) best = socket;
  }
  if (best && lanes.size > 1) {
    const id = best.profile.lane;
    lanes.delete(id);
    lanes.set(id, best);
  }
  return best;
}

function resume(socket) {
  if (!socket?.pressure) return;
  clearTimeout(socket.pressure);
  socket.pressure = null;
  if (isOpen(socket)) socket.resume();
}

function finish(socket, reason, code = 1000) {
  if (!socket) return;
  clearTimeout(socket.joinDeadline);
  resume(socket);
  if (!isOpen(socket)) return;
  socket.close(code, reason);
  // Don't let a stalled closing handshake occupy an authentication slot.
  socket.closeDeadline = setTimeout(() => socket.terminate(), 1500).unref();
}

function reject(socket, reason, code = 1008) {
  send(socket, { type: "error", reason });
  finish(socket, reason, code);
}

function detach(socket, reason) {
  if (!socket) return;
  socket.profile = null;
  if (reason) send(socket, { type: "bye", reason });
  finish(socket, reason || "peer-left");
}

function createSignaling({
  rooms, allowRate, safeEqual, verifyPass, relayMetrics, saveDb,
  storageReady, storageAvailable = storageReady, parseRequestUrl,
  now = Date.now, joinMs = 8000,
}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BINARY, perMessageDeflate: false });
  // Indexed by room, then by a server-assigned peer. No scan across unrelated
  // rooms is needed to join, close, list the lobby or report activity.
  const groups = new Map();
  const lobbies = new Map();
  let drainPromise;
  let idle;

  function describe(code) {
    let receivers = 0;
    for (const line of groups.get(code)?.values() ?? []) {
      if (isOpen(line.receiver)) receivers++;
    }
    return { receivers, senderOnline: isOpen(lobbies.get(code)) };
  }

  function pairedCount() {
    let count = 0;
    for (const group of groups.values()) {
      for (const line of group.values()) {
        if (isOpen(line.sender) && isOpen(line.receiver)) count++;
      }
    }
    return count;
  }

  function finishDrain() {
    if (idle && !pairedCount()) {
      idle();
      idle = undefined;
    }
  }

  function clearLanes(line, role, reason) {
    const lanes = line.lanes[role];
    for (const socket of lanes.values()) detach(socket, reason);
    lanes.clear();
  }

  function removePair(line, reason) {
    const { code, peer } = line;
    const group = groups.get(code);
    if (group?.get(peer) !== line) return;
    group.delete(peer);
    if (!group.size) groups.delete(code);
    if (!reason) send(lobbies.get(code), { type: "receiver-left", peer });
    for (const role of ["sender", "receiver"]) {
      clearLanes(line, role, reason);
      const primary = line[role];
      if (!reason) send(primary, { type: "peer-left" });
      detach(primary, reason);
    }
    if (line.usedRelay) saveDb();
    finishDrain();
  }

  function closeRoom(code, reason) {
    detach(lobbies.get(code), reason);
    lobbies.delete(code);
    for (const line of groups.get(code)?.values() ?? []) removePair(line, reason);
  }

  function beginDrain() {
    if (drainPromise) return drainPromise;
    drainPromise = new Promise((resolve) => {
      idle = resolve;
      for (const socket of lobbies.values()) detach(socket, "server-draining");
      lobbies.clear();
      for (const group of groups.values()) {
        for (const line of group.values()) {
          if (!isOpen(line.sender) || !isOpen(line.receiver)) removePair(line, "server-draining");
        }
      }
      for (const socket of wss.clients) {
        if (!socket.profile && isOpen(socket)) reject(socket, "server-draining", 1012);
      }
      finishDrain();
    });
    return drainPromise;
  }

  function announceLanes(line) {
    send(line.sender, { type: "lane-ready", lanes: line.lanes.receiver.size });
  }

  function leave(socket) {
    clearTimeout(socket.joinDeadline);
    clearTimeout(socket.closeDeadline);
    resume(socket);
    const profile = socket.profile;
    socket.profile = null;
    if (!profile) return;
    const { role, code, line, lane } = profile;
    if (role === "lobby") {
      if (lobbies.get(code) === socket) lobbies.delete(code);
    } else if (lane) {
      const lanes = line.lanes[role];
      if (lanes.get(lane) === socket) {
        lanes.delete(lane);
        if (role === "receiver") announceLanes(line);
      }
    } else if (line[role] === socket) {
      line[role] = null;
      removePair(line);
    }
  }

  function accept(ws, profile, response) {
    clearTimeout(ws.joinDeadline);
    ws.profile = profile;
    send(ws, response);
  }

  function joinLobby(ws, code) {
    const old = lobbies.get(code);
    if (old) detach(old, "lobby-replaced");
    lobbies.set(code, ws);
    const receivers = [];
    for (const [peer, line] of groups.get(code) ?? []) {
      if (isOpen(line.receiver) && !isOpen(line.sender)) receivers.push(peer);
    }
    accept(ws, { code, role: "lobby" }, { type: "joined", role: "lobby", receivers });
  }

  function joinLane(ws, msg, line) {
    const { role, lane } = msg;
    if (!isOpen(line[role])) return reject(ws, "no-peer");
    if (line.directOnly) return reject(ws, "relay-disabled");
    if (role === "receiver" && (line.laneExpiry <= now() || !safeEqual(msg.laneToken, line.laneToken))) {
      return reject(ws, "invalid-lane-token");
    }
    const lanes = line.lanes[role];
    const old = lanes.get(lane);
    if (old) detach(old, "lane-replaced");
    lanes.set(lane, ws);
    accept(ws, { code: line.code, role, line, lane }, { type: "lane-joined", role, lane, lanes: lanes.size });
    if (role === "receiver") announceLanes(line);
  }

  function joinReceiver(ws, room, directOnly) {
    const code = room.code;
    const group = groups.get(code) ?? new Map();
    if (group.size >= RECEIVER_CAP) return reject(ws, "room-full");
    let peer;
    do { peer = crypto.randomBytes(6).toString("hex"); } while (group.has(peer));
    const line = {
      code, peer, room, receiver: ws, sender: null, directOnly,
      protocol: createProtocol(room.files),
      lanes: { sender: new Map(), receiver: new Map() },
      laneToken: crypto.randomBytes(24).toString("hex"),
      laneExpiry: now() + LANE_IDLE_MS,
    };
    group.set(peer, line);
    groups.set(code, group);
    accept(ws, { code, role: "receiver", line }, {
      type: "joined", role: "receiver", peer, peers: 1, laneToken: line.laneToken,
      directOnly, transport: directOnly ? "direct-only" : "auto",
    });
    send(lobbies.get(code), { type: "receiver-joined", peer });
  }

  function joinSender(ws, line, directOnly) {
    if (!isOpen(line.receiver)) return reject(ws, "no-peer");
    if (line.sender) {
      detach(line.sender, "sender-replaced");
      clearLanes(line, "sender", "sender-replaced");
      line.protocol = createProtocol(line.room.files);
    }
    line.sender = ws;
    line.directOnly ||= directOnly;
    if (line.directOnly) clearLanes(line, "receiver", "relay-disabled");
    accept(ws, { code: line.code, role: "sender", line }, {
      type: "joined", role: "sender", peer: line.peer, peers: 2,
      directOnly: line.directOnly, transport: line.directOnly ? "direct-only" : "auto",
    });
    send(line.receiver, { type: "peer-joined", role: "sender", directOnly: line.directOnly });
    send(ws, { type: "peer-ready" });
    if (line.lanes.receiver.size) announceLanes(line);
  }

  async function join(ws, msg, req) {
    if (!validJoin(msg, LANE_CAP)) return reject(ws, "bad-join");
    const category = msg.type === "join-lane" ? "ws-lane" : "ws-join";
    if (!allowRate(req, category, 200, 60_000)) return reject(ws, "rate-limited");
    const code = msg.code.toUpperCase();
    const room = rooms.getLiveRoom(code);
    if (!room || !room.files.length) return reject(ws, "no-room");
    const sender = msg.role === "sender";
    const directOnly = room.transport === "direct-only" || msg.directOnly === true;
    if (sender && !safeEqual(room.senderToken, msg.token)) return reject(ws, "wrong-token");

    if (msg.type === "join-lane" || msg.peer) {
      const line = groups.get(code)?.get(msg.peer);
      if (!line || line.room !== room) return reject(ws, "no-peer");
      if (msg.type === "join-lane") return joinLane(ws, msg, line);
      return joinSender(ws, line, directOnly);
    }
    if (sender) return joinLobby(ws, code);
    if (room.password) {
      // New clients verify once at /unlock. A password is only accepted on
      // the legacy primary join, never on a data lane.
      const granted = msg.receiverToken !== undefined ? rooms.takeGrant(room, msg.receiverToken)
        : msg.password && await verifyPass(room.password, msg.password.trim());
      if (!granted) return reject(ws, "wrong-password");
    }
    if (!isOpen(ws) || ws.profile) return;
    if (!storageReady() || rooms.getLiveRoom(code) !== room) return reject(ws, "no-room");
    joinReceiver(ws, room, directOnly);
  }

  function relayBinary(ws, data) {
    const profile = ws.profile;
    if (profile?.role !== "sender") return reject(ws, "sender-required");
    const { line, lane } = profile;
    if (line.directOnly) return reject(ws, "relay-disabled");
    const header = line.protocol.headerSize(data);
    if (header == null) return reject(ws, "invalid-file-frame");
    // A data lane never escapes into a primary socket. A temporarily missing
    // target can recover via the receiver's gap/timeout protocol.
    const dest = chooseLane(line.lanes.receiver) ?? (lane ? null : line.receiver);
    if (!isOpen(dest)) {
      announceLanes(line);
      return;
    }
    const queued = dest.bufferedAmount;
    if (queued > MAX_PENDING) return reject(ws, "relay-queue-full", 1013);
    const record = relayMetrics.wsAttempt(line.room, dest.profile.lane || 0, data.length, header, queued);
    line.usedRelay = true;
    try {
      dest.send(data, { binary: true }, (error) => {
        record(error);
        if (ws.pressure && (!isOpen(dest) || dest.bufferedAmount < LOW_WATER)) resume(ws);
      });
    } catch (error) {
      record(error);
      return reject(ws, "relay-write-failed", 1011);
    }
    if (!ws.pressure && dest.bufferedAmount > HIGH_WATER) {
      ws.pause();
      ws.pressure = setTimeout(() => {
        resume(ws);
        if (isOpen(dest) && dest.bufferedAmount > HIGH_WATER) reject(ws, "relay-stalled", 1013);
      }, 10_000).unref();
    }
  }

  function onMessage(ws, req, data, binary) {
    if (!isOpen(ws)) return;
    ws.alive = true;
    if (ws.profile) {
      const { code, line } = ws.profile;
      const room = storageAvailable() && rooms.getLiveRoom(code);
      if (!room || (line && line.room !== room)) return reject(ws, "no-room");
    }
    if (binary) return relayBinary(ws, data);
    if (data.length > MAX_JSON) return reject(ws, "control-too-large", 1009);
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return reject(ws, "invalid-json");
    }
    if (msg?.type === "ping" && (msg.ts === undefined || Number.isFinite(msg.ts)) &&
        Object.keys(msg).every((key) => key === "type" || key === "ts")) {
      send(ws, { type: "pong", ts: msg.ts });
      if (!ws.profile) return finish(ws, "probe-complete");
      if (ws.profile.role === "receiver" && !ws.profile.lane) {
        ws.profile.line.laneExpiry = now() + LANE_IDLE_MS;
      }
      return;
    }
    if (!ws.profile) {
      if (ws.joining) return reject(ws, "join-pending");
      ws.joining = true;
      void join(ws, msg, req).catch(() => reject(ws, "service-busy", 1013));
      return;
    }
    const { role, line, lane } = ws.profile;
    if (lane || !line || !line.protocol.control(role, msg)) return reject(ws, "invalid-control");
    const dest = role === "sender" ? line.receiver : line.sender;
    if (!isOpen(dest)) return reject(ws, "peer-not-ready");
    if (role === "receiver" && (msg.type === "xfer" || msg.type === "ctrl")) {
      relayMetrics.acknowledge(line, (msg.frame ?? msg).bytes);
    }
    if (dest.bufferedAmount > MAX_PENDING) return reject(ws, "control-queue-full", 1013);
    send(dest, { ...msg, from: role });
  }

  wss.on("connection", (ws, req) => {
    ws.alive = true;
    ws.joinDeadline = setTimeout(() => reject(ws, "join-timeout"), joinMs).unref();
    ws.on("pong", () => { ws.alive = true; });
    ws.on("message", (data, binary) => {
      try {
        onMessage(ws, req, data, binary);
      } catch {
        reject(ws, "service-busy", 1013);
      }
    });
    ws.on("close", () => leave(ws));
    ws.on("error", () => ws.terminate());
  });

  const heartbeats = setInterval(() => {
    for (const ws of wss.clients) {
      if (!isOpen(ws)) continue;
      if (!ws.alive) ws.terminate();
      else {
        ws.alive = false;
        ws.ping();
      }
    }
  }, 25_000).unref();

  function upgrade(req, socket, head) {
    const url = parseRequestUrl(req.url);
    socket.on("error", () => socket.destroy());
    if (url?.pathname.replace(/\/+$/, "") !== "/signal") return socket.destroy();
    if (!storageReady()) {
      return socket.end("HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    }
    if (!allowRate(req, "ws-connect", 240, 60_000)) {
      return socket.end("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    }
    socket.setNoDelay(true);
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  }

  async function stop() {
    clearInterval(heartbeats);
    for (const ws of wss.clients) finish(ws, "shutdown", 1012);
    const force = setTimeout(() => {
      for (const ws of wss.clients) ws.terminate();
    }, 1500).unref();
    try {
      await new Promise((resolve) => wss.close(resolve));
    } finally {
      clearTimeout(force);
    }
  }

  return { closeRoom, describe, pairedCount, clients: () => wss.clients.size, upgrade, beginDrain, stop };
}

module.exports = { createSignaling, chooseLane };
