// SPDX-License-Identifier: MPL-2.0
"use strict";

const { Transform, pipeline } = require("node:stream");

const STREAM_WAIT_MS = 30_000;

function disposition(name) {
  // RFC 5987 ext-value excludes the extra punctuation left by encodeURIComponent.
  const safe = encodeURIComponent(name.toWellFormed()).replace(
    /['()*]/g, (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase(),
  );
  return "attachment; filename*=UTF-8''" + safe;
}

// Node exposes header bytes as Latin-1, while curl sends a typed password as
// UTF-8. Browsers can only send Latin-1, so keep that reading as a fallback.
function headerText(value) {
  const bytes = Buffer.from(value, "latin1");
  const text = bytes.toString("utf8");
  return Buffer.from(text).equals(bytes) ? text : value;
}

// Delay just the final chunk until EOF. Even if the upload is chunked, a
// receiver cannot see a complete Content-Length before the size check passes.
function exactLength(expected) {
  let finalChunk;
  let bytes = 0;
  const mismatch = () => Object.assign(new Error("file size mismatch"), { code: "SIZE_MISMATCH" });
  return new Transform({
    transform(chunk, _encoding, done) {
      bytes += chunk.length;
      if (bytes > expected) return done(mismatch());
      if (bytes === expected) {
        finalChunk = chunk;
        return done();
      }
      done(null, chunk);
    },
    flush(done) {
      if (bytes !== expected) return done(mismatch());
      done(null, finalChunk);
    },
  });
}

// HTTP is an explicit single-receiver protocol, separate from room WS peers.
// A slot is owned by the first pair for (room,file), including while waiting.
function createStreamRelay({
  getLiveRoom, allowRate, safeEqual, verifyPass, sendJson, securityHeaders, corsHeaders,
  telemetry, onForward, waitMs = STREAM_WAIT_MS,
}) {
  const byRoom = new Map();
  let drainPromise;
  let idle;

  function finishDrain() {
    if (idle && !telemetry.activeStreams) {
      idle();
      idle = undefined;
    }
  }

  function release(slot) {
    if (slot.closed) return false;
    slot.closed = true;
    clearTimeout(slot.timer);
    if (slot.bridge) telemetry.activeStreams--;
    const slots = byRoom.get(slot.code);
    if (slots?.get(slot.index) === slot) {
      slots.delete(slot.index);
      if (!slots.size) byRoom.delete(slot.code);
    }
    finishDrain();
    return true;
  }

  function cancel(slot, status, error) {
    if (!release(slot)) return;
    if (slot.bridge) {
      slot.sender.req.unpipe(slot.bridge);
      slot.bridge.destroy();
    }
    for (const endpoint of [slot.sender, slot.receiver]) {
      if (!endpoint || endpoint.res.destroyed || endpoint.res.writableEnded) continue;
      const { req, res } = endpoint;
      if (res.headersSent) res.destroy();
      else {
        // Do not wait for a cancelled upload before finishing its response.
        if (!req.complete) res.setHeader("connection", "close");
        sendJson(res, req, status, { error });
      }
    }
  }

  function closeRoom(code, reason) {
    const slots = byRoom.get(code);
    if (slots) for (const slot of slots.values()) cancel(slot, 410, reason);
  }

  function beginDrain() {
    if (drainPromise) return drainPromise;
    drainPromise = new Promise((resolve) => {
      idle = resolve;
      for (const slots of byRoom.values()) {
        for (const slot of slots.values()) {
          if (!slot.bridge) cancel(slot, 503, "service draining");
        }
      }
      finishDrain();
    });
    return drainPromise;
  }

  function bridge(slot, room, meta) {
    const { sender, receiver } = slot;
    const upload = sender.req;
    const download = receiver.res;
    clearTimeout(slot.timer);
    const counter = exactLength(meta.size);
    slot.bridge = counter;
    telemetry.activeStreams++;
    download.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-disposition": disposition(meta.name),
      "content-length": String(meta.size),
      "cache-control": "no-store",
      ...securityHeaders,
      ...corsHeaders(receiver.req),
    });

    // Keep the uploader outside pipeline() so a validation error can still
    // receive a non-success status rather than losing its response socket.
    pipeline(counter, download, (error) => {
      if (slot.closed) return;
      if (error || !download.writableFinished || !upload.complete) {
        const mismatch = error?.code === "SIZE_MISMATCH";
        cancel(slot, mismatch ? 422 : 502, mismatch ? "file size mismatch" : "stream interrupted");
        return;
      }
      if (!release(slot)) return;
      onForward(room, meta.size);
      if (!sender.res.destroyed) {
        // A flushed server response is not a receipt from the remote disk.
        sendJson(sender.res, upload, 200, { ok: true, bytes: meta.size, result: "forwarded" });
      }
    });
    upload.pipe(counter);
  }

  async function handle(req, res, code, index) {
    const error = (status, message) => sendJson(res, req, status, { error: message });
    if (drainPromise) return error(503, "service draining");
    const room = getLiveRoom(code);
    if (!room) return error(404, "no such room");
    if (room.transport === "direct-only") return error(409, "relay disabled for this room");
    if (!Number.isSafeInteger(index) || index < 0 || !room.files[index]) {
      return error(404, "no such file in this room");
    }
    const meta = room.files[index];
    let side;
    if (req.method === "PUT" || req.method === "POST") {
      if (!safeEqual(room.senderToken, req.headers["x-koza-token"])) {
        return error(401, "invalid sender token");
      }
      side = "sender";
    } else if (req.method === "GET") {
      if (!allowRate(req, "stream", 60, 60_000)) return error(429, "rate limit exceeded");
      const password = headerText(req.headers["x-koza-password"] ?? "").trim();
      if (room.password && (!password || !(await verifyPass(room.password, password)))) {
        return error(403, "wrong password");
      }
      side = "receiver";
    } else return error(405, "method not allowed");

    if (res.destroyed || req.socket?.destroyed) return;
    if (drainPromise) return error(503, "service draining");
    if (getLiveRoom(code) !== room) return error(404, "room no longer active");

    const slots = byRoom.get(code) || new Map();
    const waiting = slots.get(index);
    if (waiting?.[side]) return error(409, "this file already has a " + side);
    const length = req.headers["content-length"];
    if (side === "sender" && length !== undefined && Number(length) !== meta.size) {
      if (waiting) cancel(waiting, 422, "file size mismatch");
      return error(422, "file size mismatch");
    }

    const slot = waiting || { code, index };
    slot[side] = { req, res };
    req.socket.setNoDelay(true);
    req.on("error", () => cancel(slot, 502, "stream interrupted"));
    res.on("error", () => cancel(slot, 502, "stream interrupted"));
    res.on("close", () => {
      // The response side of a successful pipeline closes before its callback.
      if (res.writableFinished || slot.closed) return;
      if (side === "receiver" && slot.bridge?.errored?.code === "SIZE_MISMATCH") {
        cancel(slot, 422, "file size mismatch");
      } else cancel(slot, 502, "peer disconnected");
    });
    if (waiting) return bridge(slot, room, meta);
    slots.set(index, slot);
    byRoom.set(code, slots);
    slot.timer = setTimeout(() => cancel(slot, 408, "stream pairing timeout"), waitMs).unref();
  }

  return { handle, closeRoom, beginDrain };
}

module.exports = { createStreamRelay, exactLength };
