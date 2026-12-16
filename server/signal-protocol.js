// SPDX-License-Identifier: MPL-2.0
"use strict";

const MAGIC = 0x4b4f5a41;
const HEADER = 12;
const LEGACY_CHUNK = 64 * 1024;
const CHUNK = LEGACY_CHUNK - HEADER;
const MAX_BINARY = 256 * 1024; // only the explicit v1 ctrl/raw compatibility path
const MAX_JSON = 64 * 1024;
const { maxRoomPasswordLength = 1024 } = require("./contract.json");
const MODES = new Set(["connecting", "turbo-wss", "p2p-udp", "turn", "mixed", "unverified"]);
const DIGEST = /^sha256-v1:[0-9a-f]{64}$/;
const HEX_PEER = /^[a-f0-9]{12}$/;
const record = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const str = (v, max) => typeof v === "string" && v.length <= max;
const only = (obj, keys) => Object.keys(obj).every((key) => keys.includes(key));

function validJoin(msg, laneCap) {
  if (!record(msg) || !["join", "join-lane"].includes(msg.type) ||
      !["sender", "receiver"].includes(msg.role) || !str(msg.code, 12) ||
      !/^[a-z0-9]{4,12}$/i.test(msg.code)) return false;
  const lane = msg.type === "join-lane";
  if (lane && (!Number.isInteger(msg.lane) || msg.lane < 1 || msg.lane > laneCap)) return false;
  if (!lane && msg.lane !== undefined) return false;
  if (msg.directOnly !== undefined && typeof msg.directOnly !== "boolean") return false;
  if (msg.version !== undefined && ![1, 2].includes(msg.version)) return false;
  if (msg.peer !== undefined && (!str(msg.peer, 16) || !/^[a-z0-9]{6,16}$/.test(msg.peer))) return false;
  if (lane && !msg.peer) return false;
  const keys = ["type", "code", "role", "version", "directOnly"];
  if (lane) keys.push("lane", "peer");
  if (msg.role === "sender") return only(msg, [...keys, "token", "peer"]) && str(msg.token, 128);
  if (lane) return only(msg, [...keys, "laneToken"]) && HEX_PEER.test(msg.peer) && str(msg.laneToken, 128);
  return only(msg, [...keys, "password", "receiverToken"]) &&
    (msg.password === undefined || msg.receiverToken === undefined) &&
    (msg.password === undefined || str(msg.password, maxRoomPasswordLength)) &&
    (msg.receiverToken === undefined || str(msg.receiverToken, 128));
}

function validIce(candidate) {
  return record(candidate) && str(candidate.candidate, 4096) &&
    (candidate.sdpMid == null || str(candidate.sdpMid, 256)) &&
    (candidate.sdpMLineIndex == null || (count(candidate.sdpMLineIndex) && candidate.sdpMLineIndex <= 65535)) &&
    (candidate.usernameFragment == null || str(candidate.usernameFragment, 256)) &&
    only(candidate, ["candidate", "sdpMid", "sdpMLineIndex", "usernameFragment"]);
}

function validTraffic(traffic) {
  return record(traffic) && only(traffic, ["ws", "turn", "direct", "unknown"]) &&
    [traffic.ws, traffic.turn, traffic.direct, traffic.unknown].every(count);
}

function createProtocol(files) {
  const transfers = new Map();
  let total = 0;
  const offsets = files.map((file) => (total += file.size));
  let outstandingOffer = false;
  let finalOffered = false;
  let finalReceived = false;
  let framing;
  let raw;

  function transfer(role, frame, legacy) {
    if (!record(frame)) return false;
    const { kind, i, bytes } = frame;
    const allowed = (...fields) => only(frame, ["type", "kind", "from", ...fields]);
    const sender = role === "sender";
    if (bytes !== undefined && (!count(bytes) || bytes > total)) return false;

    if (kind === "mode") {
      return sender && allowed("mode", "traffic") && MODES.has(frame.mode) &&
        (frame.traffic === undefined || validTraffic(frame.traffic));
    }
    if (kind === "ack") return !sender && allowed("bytes") && count(bytes);
    if (kind === "all-done" || kind === "complete") {
      if (!allowed("count", "bytes") || transfers.size !== files.length ||
          (frame.count !== undefined && frame.count !== files.length) ||
          (bytes !== undefined && bytes !== total)) return false;
      for (const state of transfers.values()) {
        if (state.legacy !== legacy || !state.done ||
            (state.v2 && (frame.count !== files.length || bytes !== total))) return false;
      }
      // Repeated final frames are legal, but neither side may skip a phase.
      if (kind === "complete") return sender && finalReceived;
      if (sender) finalOffered = true;
      else if (finalOffered) finalReceived = true;
      else return false;
      return true;
    }
    if (!count(i) || i >= files.length) return false;
    const file = files[i];
    const current = transfers.get(i);
    if (kind === "start") {
      if (!sender || !allowed("version", "i", "name", "size", "chunks", "chunkSize", "mimeType",
        "fileType", "transport") || frame.name !== file.name || frame.size !== file.size ||
          (frame.transport !== undefined && !MODES.has(frame.transport)) ||
          (frame.mimeType !== undefined && !str(frame.mimeType, 256)) ||
          (frame.fileType !== undefined && !str(frame.fileType, 256))) return false;
      if (frame.version !== undefined && ![1, 2].includes(frame.version)) return false;
      const v2 = frame.version === 2;
      const version = legacy ? "raw" : v2 ? "framed-v2" : "framed-v1";
      if (framing && framing !== version) return false;
      const chunkSize = v2 ? CHUNK : LEGACY_CHUNK;
      const chunks = Math.ceil(file.size / chunkSize);
      if ((v2 && (legacy || frame.chunkSize !== CHUNK || frame.chunks !== chunks)) ||
          (frame.chunks !== undefined && frame.chunks !== chunks) ||
          (frame.chunkSize !== undefined && frame.chunkSize !== chunkSize)) return false;
      if (current) return current.v2 === v2 && current.legacy === legacy;
      if (i > 0 && !transfers.get(i - 1)?.done) return false;
      framing = version;
      if (legacy) raw = { remaining: file.size };
      transfers.set(i, { v2, chunks, chunkSize, legacy });
      return true;
    }
    if (!current || current.legacy !== legacy) return false;
    if (kind === "resend") {
      return !sender && allowed("i", "seqs", "bytes") && Array.isArray(frame.seqs) &&
        frame.seqs.length > 0 && frame.seqs.length <= 256 &&
        frame.seqs.every((seq) => count(seq) && seq < current.chunks);
    }
    if (frame.digest !== undefined && (!str(frame.digest, 74) || !DIGEST.test(frame.digest))) return false;
    if (current.v2 && !frame.digest) return false;
    if (kind === "end") {
      if (!sender || !allowed("i", "chunks", "digest") || frame.chunks !== current.chunks ||
          (current.digest && frame.digest !== current.digest)) return false;
      current.digest = frame.digest;
      return true;
    }
    if (kind === "done") {
      if (sender || !allowed("i", "bytes", "digest") || !count(bytes) ||
          (legacy && raw.remaining !== 0) ||
          (current.v2 && bytes !== offsets[i]) ||
          (current.v2 && (!current.digest || frame.digest !== current.digest))) return false;
      current.done = true;
      return true;
    }
    return false;
  }

  function control(role, msg) {
    if (!record(msg) || !["sender", "receiver"].includes(role)) return false;
    switch (msg.type) {
      case "offer":
      case "answer": {
        const offer = msg.type === "offer";
        if (!only(msg, ["type", "sdp", "from", "directOnly"]) ||
            (msg.directOnly !== undefined && typeof msg.directOnly !== "boolean") ||
            !str(msg.sdp, 60 * 1024) || !msg.sdp || offer !== (role === "sender") ||
            (!offer && !outstandingOffer)) return false;
        outstandingOffer = offer;
        return true;
      }
      case "ice":
        return only(msg, ["type", "candidate", "from"]) && validIce(msg.candidate);
      case "xfer":
        return transfer(role, msg, false);
      case "ctrl":
        return only(msg, ["type", "frame", "from"]) && transfer(role, msg.frame, true);
      default:
        return false;
    }
  }

  function headerSize(data) {
    if (!data.length || data.length > MAX_BINARY) return null;
    if (raw) {
      if (data.length > raw.remaining) return null;
      raw.remaining -= data.length;
      return 0;
    }
    if (data.length <= HEADER || data.length > LEGACY_CHUNK + HEADER || data.readUInt32LE(0) !== MAGIC) {
      return null;
    }
    const index = data.readUInt32LE(4);
    const seq = data.readUInt32LE(8);
    const file = files[index];
    if (!file) return null;
    const state = transfers.get(index);
    const fits = (size) => data.length - HEADER === Math.min(size, file.size - seq * size);
    // Control and data travel on different sockets. A header may arrive first;
    // validate against the immutable offer in either supported framing version.
    const valid = state ? fits(state.chunkSize) : fits(CHUNK) || fits(LEGACY_CHUNK);
    return valid ? HEADER : null;
  }

  return { control, headerSize };
}

module.exports = { createProtocol, validJoin, MAX_BINARY, MAX_JSON, CHUNK };
