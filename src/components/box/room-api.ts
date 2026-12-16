// SPDX-License-Identifier: MPL-2.0
import { freezeManifest, MAX_FILES, type FileMeta } from "./transfer-integrity";
import { lifetimeLabel, roomDeadline } from "./room-lifetime";
import contract from "../../../server/contract.json";

export interface RoomOffer {
  code: string;
  files: readonly FileMeta[];
  fileCount: number;
  totalBytes: number;
  locked: boolean;
  protected: boolean;
  fingerprint: string;
  online: boolean;
  reserved: boolean;
  directOnly: boolean;
  expiresAt: number;
  deadline: number;
}

export interface RoomAccess {
  room: RoomOffer;
  receiverToken?: string;
  tokenExpiresAt?: number;
}

export type LiveRoom = {
  room: RoomOffer;
  token: string;
  files: readonly File[];
};

export class RoomError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const ROOMS = "/api/v1/box/rooms";
const roomPath = (code: string) => ROOMS + "/" + encodeURIComponent(code.toUpperCase());
const REQUEST_TIMEOUT_MS = 15_000;

export const passwordHint = `Use ${contract.minPasswordLength} to ${contract.maxRoomPasswordLength} characters.`;

export function validRoomPassword(value: string): boolean {
  const length = value.trim().length;
  return length >= contract.minPasswordLength && length <= contract.maxRoomPasswordLength;
}

export async function inspectLifetime(signal: AbortSignal): Promise<string> {
  const config = await request("/api/v1", { signal });
  return lifetimeLabel(config.room_ttl_ms);
}

export function requestKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
}

export function failureMessage(cause: unknown): string {
  if (cause instanceof DOMException && cause.name === "TimeoutError") return "The request timed out. Try again.";
  if (cause instanceof TypeError) return "Could not reach the service. Check your connection and try again.";
  return cause instanceof Error ? cause.message : "Something went wrong. Please try again.";
}

async function request(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await fetch(path, {
    ...init,
    cache: "no-store",
    signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const message = response.status === 429 ? "Too many attempts. Wait a minute and try again."
      : response.status >= 500 ? "The service is temporarily unavailable. Try again in a moment."
      : typeof result?.error === "string" ? result.error : "The request could not be completed.";
    throw new RoomError(response.status, message);
  }
  if (!result || typeof result !== "object") throw new Error("The service returned an incomplete response.");
  return result;
}

function readRoom(value: unknown, unlocked = false): RoomOffer {
  if (!value || typeof value !== "object") throw new Error("The room details are unavailable.");
  const r = value as Record<string, unknown>;
  if (typeof r.code !== "string" || !r.code || typeof r.password !== "boolean" ||
      !Array.isArray(r.files) || typeof r.sender_online !== "boolean" ||
      (r.transport !== "auto" && r.transport !== "direct-only")) {
    throw new Error("The room details could not be verified.");
  }
  const locked = !unlocked && r.password;
  const reserved = r.reserved === true;
  const files = locked || reserved ? [] : freezeManifest(r.files);
  const count = r.file_count;
  const total = r.total_size;
  const { expiresAt, deadline } = roomDeadline(r.expires_at, r.server_time);
  if (deadline <= Date.now()) throw new RoomError(410, "The room has expired.");
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count > MAX_FILES ||
      count < 0 || (count === 0) !== reserved ||
      typeof total !== "number" || !Number.isSafeInteger(total) || total < 0 ||
      (!locked && (files.length !== count || total !== files.reduce((n, file) => n + file.size, 0)))) {
    throw new Error("The advertised file list could not be verified.");
  }
  return Object.freeze({
    code: r.code, files, fileCount: count, totalBytes: total, locked,
    protected: r.password, online: r.sender_online, reserved,
    directOnly: r.transport === "direct-only", expiresAt, deadline,
    fingerprint: !locked && typeof r.fingerprint === "string" ? r.fingerprint : "",
  });
}

export async function inspectRoom(code: string, signal: AbortSignal, password?: string): Promise<RoomAccess> {
  const unlocking = password !== undefined;
  const result = await request(roomPath(code) + (unlocking ? "/unlock" : ""), {
    signal,
    ...(unlocking ? {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password }),
    } : {}),
  });
  const room = readRoom(result.room, unlocking);
  if (room.code !== code.toUpperCase()) throw new Error("The response belongs to a different room.");
  if (!unlocking) return { room };
  const token = result.receiver_token;
  const ttl = result.receiver_token_ttl_ms;
  if (typeof token !== "string" || !token || typeof ttl !== "number" || !Number.isFinite(ttl) || ttl <= 0) {
    throw new Error("Please unlock the room again.");
  }
  return { room, receiverToken: token, tokenExpiresAt: Date.now() + ttl };
}

export async function closeRoom(code: string, token: string): Promise<void> {
  try {
    const result = await request(roomPath(code), {
      method: "DELETE", headers: { "x-koza-token": token }, keepalive: true,
    });
    if (result.deleted !== true || result.code !== code) throw new Error("Closure was not confirmed.");
  } catch (error) {
    if (!(error instanceof RoomError && (error.status === 404 || error.status === 410))) throw error;
  }
}

export async function cancelRoomRequest(key: string): Promise<void> {
  await request(ROOMS + "/cancel-request", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cancel_key: key }),
    keepalive: true,
  });
}

export async function openRoom(files: readonly File[], password: string | null, directOnly: boolean,
  key: string, cancelKey: string): Promise<LiveRoom> {
  // Detached before the first await: the API and every sender share one immutable selection.
  const snapshot = Object.freeze([...files]);
  const manifest = freezeManifest(snapshot);
  if (password !== null && !validRoomPassword(password)) throw new Error(passwordHint);
  const result = await request(ROOMS, {
    method: "POST",
    headers: { "content-type": "application/json" },
    keepalive: true,
    body: JSON.stringify({
      files: manifest,
      ...(password !== null ? { password: password.trim() } : {}),
      idempotency_key: key,
      cancel_key: cancelKey,
      transport: directOnly ? "direct-only" : "auto",
    }),
  });
  const token = result.sender_token;
  const raw = result.room as Record<string, unknown> | undefined;
  if (typeof token !== "string" || !token || typeof raw?.code !== "string") {
    throw new Error("Creation was not confirmed. Retry without changing the selection.");
  }
  try {
    const room = readRoom(raw, true);
    if (room.protected !== (password !== null) || room.directOnly !== directOnly ||
        room.files.length !== manifest.length || room.files.some((f, index) =>
          f.name !== manifest[index].name || f.size !== manifest[index].size)) {
      throw new Error("The server returned a different file list or privacy setting. Nothing will be sent.");
    }
    return Object.freeze({ room, token, files: snapshot });
  } catch (error) {
    await closeRoom(raw.code, token).catch(() => { /* no sender starts; room expires */ });
    throw error;
  }
}
