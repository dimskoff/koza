// SPDX-License-Identifier: MPL-2.0
"use strict";

const crypto = require("node:crypto");
const { CHUNK } = require("./signal-protocol");

const ROOM_CODE = /^[A-Z0-9]{4,12}$/;
const RETRY_KEY = /^[A-Za-z0-9_-]{16,128}$/;
const GRANT_TTL_MS = 2 * 60_000;
const MAX_PENDING_GRANTS = 64;
const MAX_TIMEOUT = 2 ** 31 - 1;
const CANCEL_WINDOW_MS = 2 * 60_000;
const MAX_CANCEL_REQUESTS = 2048;
const CANCEL_KEY = /^[a-f0-9]{32}$/;

function fingerprint(code, files, createdAt) {
  // A session label, not a proof of file content. Only the endpoints can
  // compute and verify a digest of a direct transfer.
  const payload = JSON.stringify([code, createdAt, files.map(({ name, size }) => [name, size])]);
  const hex = crypto.createHash("sha256").update(payload).digest("hex").slice(0, 16).toUpperCase();
  return hex.match(/.{4}/g).join("·");
}

function validateOffer(body, {
  maxFilesPerRoom, minPasswordLength, maxFileNameLength = 255, maxRoomPasswordLength = 1024,
}, HttpError) {
  const invalid = (message) => { throw new HttpError(400, message); };
  if ("passwordHash" in body) invalid("send password instead of passwordHash");
  if ("reserve" in body && typeof body.reserve !== "boolean") invalid("reserve must be boolean");
  if ("transport" in body && !["auto", "direct-only"].includes(body.transport)) {
    invalid("transport must be auto or direct-only");
  }
  let password = "";
  if ("password" in body) {
    if (typeof body.password !== "string") invalid("password must be a string");
    password = body.password.trim();
    if (password.length < minPasswordLength || password.length > maxRoomPasswordLength) {
      invalid("password must contain " + minPasswordLength + " to " + maxRoomPasswordLength + " characters");
    }
  }
  const input = body.reserve && body.files === undefined ? [] : body.files;
  if (!Array.isArray(input) || (body.reserve ? input.length !== 0 : input.length === 0)) {
    invalid("provide a non-empty files list or reserve an empty room explicitly");
  }
  if (input.length > maxFilesPerRoom) invalid("too many files - max " + maxFilesPerRoom);
  let total = 0;
  const files = input.map((item, index) => {
    const field = "files[" + index + "]";
    if (!item || Array.isArray(item) || typeof item !== "object") invalid(field + " must be an object");
    const { name, size } = item;
    if (typeof name !== "string" || !name.trim() || name.length > maxFileNameLength || !name.isWellFormed() ||
        /[\\/\p{Cc}]/u.test(name) || name === "." || name === "..") {
      invalid(field + ".name must be a valid filename of 1–" + maxFileNameLength + " characters");
    }
    if (!Number.isSafeInteger(size) || size < 0 || Math.ceil(size / CHUNK) > 2 ** 32 ||
        !Number.isSafeInteger(total + size)) {
      invalid(field + ".size must be a non-negative safe integer within the room size limit");
    }
    total += size;
    return { name, size };
  });
  return { files, password, transport: body.transport ?? "auto" };
}

function compareRooms(a, b) {
  return b.createdAt - a.createdAt || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0);
}

function pageOfRooms(rooms, params, HttpError) {
  const limit = Number(params.get("limit") ?? 100);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new HttpError(400, "limit must be 1–100");
  }
  const cursor = params.get("cursor");
  let remaining = rooms;
  if (cursor != null) {
    const [ts, code, tail] = cursor.split(":");
    const createdAt = Number(ts);
    if (!Number.isSafeInteger(createdAt) || !ts || !code || !ROOM_CODE.test(code) || tail !== undefined) {
      throw new HttpError(400, "invalid cursor");
    }
    remaining = rooms.filter((room) => compareRooms(room, { createdAt, code }) > 0);
  }
  const page = remaining.sort(compareRooms).slice(0, limit);
  const last = page.at(-1);
  const next = last && page.length < remaining.length ? last.createdAt + ":" + last.code : null;
  return { page, next };
}

// Only transient state lives here. Storage owns creation/deletion, and closing
// a room simultaneously invalidates grants, WS peers, waiting and active pipes.
function createRooms({
  getRooms, createRoom, deleteRoom, closeRoom, describe, allowRate, config, ttl,
  origin, hashPass, verifyPass, newSalt, safeEqual, newCode, HttpError, now = Date.now,
}) {
  const timers = new Map();
  const grants = new WeakMap();
  const retries = new Map();
  const retryByRoom = new WeakMap();
  const cancellable = new Map();
  const cancellationByRoom = new WeakMap();
  const secret = crypto.randomBytes(32);
  const opaqueKey = (data) => crypto.createHmac("sha256", secret).update(data).digest("hex");
  const expiry = (room) => room.createdAt + ttl;
  const raw = (code) => ROOM_CODE.test(code) && Object.hasOwn(getRooms(), code) ? getRooms()[code] : null;

  function forget(room, reason) {
    clearTimeout(timers.get(room.code));
    timers.delete(room.code);
    grants.delete(room);
    const key = retryByRoom.get(room);
    if (key) retries.delete(key);
    const request = cancellationByRoom.get(room);
    if (request) request.code = null;
    cancellationByRoom.delete(room);
    closeRoom(room.code, reason);
  }

  function expire(room) {
    try {
      deleteRoom(room.code);
    } finally {
      // Admission and active transfers must stop at TTL even if storage fails.
      forget(room, "room-expired");
    }
  }

  function getLiveRoom(code) {
    const room = raw(code);
    if (room && now() >= expiry(room)) {
      expire(room);
      return null;
    }
    return room;
  }

  function schedule(room) {
    clearTimeout(timers.get(room.code));
    const delay = Math.min(MAX_TIMEOUT, Math.max(0, expiry(room) - now()));
    const timer = setTimeout(() => {
      try {
        if (getLiveRoom(room.code) === room) schedule(room);
      } catch {
        // The store exposes the underlying failure through readiness.
        console.error("[koza] could not persist room expiry");
      }
    }, delay).unref();
    timers.set(room.code, timer);
  }

  function start() {
    for (const room of Object.values(getRooms())) schedule(room);
  }

  function stop() {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    retries.clear();
    cancellable.clear();
    for (const room of Object.values(getRooms())) forget(room, "shutdown");
  }

  function prune() {
    const time = now();
    pruneCancellations(time);
    for (const room of Object.values(getRooms())) {
      if (time >= expiry(room)) expire(room);
    }
  }

  function view(room, unlocked = false) {
    const visible = unlocked || !room.password;
    const files = room.files;
    const state = describe(room.code);
    return {
      code: room.code,
      url: origin + "/r/" + room.code,
      transport: room.transport || "auto",
      reserved: !files.length,
      password: Boolean(room.password),
      fingerprint: visible ? room.fingerprint || fingerprint(room.code, files, room.createdAt) : null,
      fingerprint_version: visible ? room.fingerprintVersion || 1 : null,
      files: visible ? files : [],
      file_count: files.length,
      total_size: files.reduce((total, file) => total + file.size, 0),
      sender_online: state.senderOnline,
      receiver_online: state.receivers > 0,
      receivers: state.receivers,
      bytes_relayed: state.bytesRelayed,
      server_time: new Date(now()).toISOString(),
      created_at: new Date(room.createdAt).toISOString(),
      expires_at: new Date(expiry(room)).toISOString(),
    };
  }

  function pruneCancellations(time) {
    for (const [id, request] of cancellable) {
      if (request.until <= time) cancellable.delete(id);
    }
  }

  function cancellationFor(key) {
    if (typeof key !== "string" || !CANCEL_KEY.test(key)) throw new HttpError(400, "invalid cancellation key");
    const id = opaqueKey("room-cancel:" + key);
    const time = now();
    const previous = cancellable.get(id);
    if (previous && previous.until > time) return previous;
    if (previous) cancellable.delete(id);
    if (cancellable.size >= MAX_CANCEL_REQUESTS) pruneCancellations(time);
    if (cancellable.size >= MAX_CANCEL_REQUESTS) throw new HttpError(429, "too many outstanding room requests");
    const request = { until: time + CANCEL_WINDOW_MS, cancelled: false, creation: null, code: null };
    cancellable.set(id, request);
    return request;
  }

  function cancel(key) {
    const request = cancellationFor(key);
    // Keep an independent short tombstone for a create arriving after the
    // departing browser's keepalive. Never cancel an unrelated room.
    request.cancelled = true;
    const room = request.code && raw(request.code);
    if (room && cancellationByRoom.get(room) === request) {
      deleteRoom(room.code);
      forget(room, "room-deleted");
    }
    request.code = null;
  }

  async function persist({ files, password: plain, transport }, request) {
    let password = null;
    if (plain) {
      const salt = newSalt();
      password = { kind: "scrypt", salt, hash: await hashPass(plain, salt) };
    }
    if (request && (request.cancelled || request.until <= now())) {
      throw new HttpError(410, "room creation no longer active");
    }
    let code;
    do { code = newCode(); } while (raw(code));
    const createdAt = now();
    const room = {
      code, password, files, transport, createdAt,
      fingerprint: fingerprint(code, files, createdAt),
      fingerprintVersion: 2,
      senderToken: crypto.randomBytes(24).toString("hex"),
    };
    createRoom(room);
    if (request) {
      request.code = room.code;
      cancellationByRoom.set(room, request);
    }
    schedule(room);
    return room;
  }

  async function open(body, headerKey) {
    const offer = validateOffer(body, config, HttpError);
    const key = headerKey ?? body.idempotency_key;
    const cancelKey = body.cancel_key;
    if (cancelKey !== undefined && (typeof cancelKey !== "string" || !CANCEL_KEY.test(cancelKey))) {
      throw new HttpError(400, "invalid cancellation key");
    }
    if (key === undefined && cancelKey === undefined) return persist(offer);
    if (typeof key !== "string" || !RETRY_KEY.test(key) ||
        (body.idempotency_key !== undefined && key !== body.idempotency_key)) {
      throw new HttpError(400, "invalid idempotency key");
    }
    // A retry token is a bearer secret. Retain only keyed digests, including
    // for the password-bearing request; coalesce in-flight hashing as well.
    const id = opaqueKey(key);
    const intent = opaqueKey(JSON.stringify([offer, cancelKey ?? null]));
    const saved = retries.get(id);
    if (saved) {
      if (saved.intent !== intent) throw new HttpError(409, "idempotency key has a different request");
      const room = await saved.result;
      if (saved.request?.cancelled) throw new HttpError(410, "room creation cancelled");
      if (getLiveRoom(room.code) !== room) throw new HttpError(410, "room no longer active");
      return room;
    }
    const request = cancelKey === undefined ? null : cancellationFor(cancelKey);
    if (request?.cancelled) throw new HttpError(410, "room creation cancelled");
    if (request) {
      if (request.creation && request.creation !== id) {
        throw new HttpError(409, "cancellation key already belongs to a room request");
      }
      request.creation = id;
    }
    const result = persist(offer, request);
    retries.set(id, { intent, result, request });
    try {
      const room = await result;
      if (request?.cancelled) throw new HttpError(410, "room creation cancelled");
      retryByRoom.set(room, id);
      return room;
    } catch (error) {
      retries.delete(id);
      throw error;
    }
  }

  async function unlock(room, password) {
    if (typeof password !== "string" || !password.trim() ||
        password.trim().length > (config.maxRoomPasswordLength ?? 1024) || !room.password ||
        !(await verifyPass(room.password, password.trim()))) {
      throw new HttpError(403, "wrong password");
    }
    if (getLiveRoom(room.code) !== room) throw new HttpError(404, "no such room");
    const time = now();
    const expires = Math.min(time + GRANT_TTL_MS, expiry(room));
    const tokens = grants.get(room) ?? new Map();
    for (const [key, until] of tokens) if (until <= time) tokens.delete(key);
    if (tokens.size >= MAX_PENDING_GRANTS) throw new HttpError(429, "too many pending joins");
    const token = crypto.randomBytes(24).toString("hex");
    tokens.set(opaqueKey(token), expires);
    grants.set(room, tokens);
    return { room: view(room, true), receiver_token: token, receiver_token_ttl_ms: expires - time };
  }

  function takeGrant(room, token) {
    if (typeof token !== "string" || token.length !== 48) return false;
    const id = opaqueKey(token);
    const tokens = grants.get(room);
    const until = tokens?.get(id);
    tokens?.delete(id);
    return until !== undefined && until > now();
  }

  async function route(req, res, url, path, { readJson, sendJson, authorized, decodeParam }) {
    const reply = (status, data) => sendJson(res, req, status, data);
    const rate = (name, count) => {
      if (!allowRate(req, name, count, 60_000)) throw new HttpError(429, "rate limit exceeded - slow down");
    };
    if (path === "/api/v1/box/rooms" && req.method === "POST") {
      rate("rooms", 40);
      const room = await open(await readJson(req), req.headers["idempotency-key"]);
      return reply(201, { room: view(room, true), sender_token: room.senderToken });
    }
    if (path === "/api/v1/box/rooms/cancel-request" && req.method === "POST") {
      rate("room-cancellations", 40);
      cancel((await readJson(req)).cancel_key);
      return reply(200, { cancelled: true });
    }
    if (path === "/api/v1/box/rooms" && req.method === "GET") {
      if (!authorized(req)) throw new HttpError(401, "admin key required");
      prune();
      const rooms = Object.values(getRooms());
      const { page, next } = pageOfRooms(rooms, url.searchParams, HttpError);
      const items = page.map((room) => view(room));
      return reply(200, { count: items.length, total: rooms.length, items, rooms: items, next_cursor: next });
    }
    const match = path.match(/^\/api\/v1\/(?:box\/)?rooms\/([^/]+)(\/unlock)?$/);
    if (!match) throw new HttpError(404, "not found");
    const code = decodeParam(match[1]).toUpperCase();
    if (req.method === "GET") rate("room-lookup", 60);
    if (match[2]) rate("room-unlock", 20);
    const room = getLiveRoom(code);
    if (!room) throw new HttpError(404, "no such room (or it expired)");
    if (match[2]) {
      if (req.method !== "POST") throw new HttpError(405, "method not allowed");
      return reply(200, await unlock(room, (await readJson(req)).password));
    }
    if (req.method === "GET") return reply(200, { room: view(room) });
    if (req.method === "DELETE") {
      if (!authorized(req) && !safeEqual(room.senderToken, req.headers["x-koza-token"])) {
        throw new HttpError(401, "admin key or sender token required");
      }
      deleteRoom(code);
      forget(room, "room-deleted");
      return reply(200, { deleted: true, code });
    }
    throw new HttpError(405, "method not allowed");
  }

  return { start, stop, getLiveRoom, prune, takeGrant, route };
}

module.exports = { createRooms, validateOffer, pageOfRooms };
