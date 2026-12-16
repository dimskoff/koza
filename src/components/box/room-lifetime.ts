// SPDX-License-Identifier: MPL-2.0
/** Describe the configured interval without rounding short lifetimes up.
 * The room response, not this preview, supplies the actual expiry. */
export function lifetimeLabel(ms: unknown): string {
  if (typeof ms !== "number" || !Number.isSafeInteger(ms) || ms <= 0) {
    throw new Error("The service did not report a valid room lifetime.");
  }
  const units = [[3_600_000, "hour"], [60_000, "minute"], [1000, "second"], [1, "millisecond"]] as const;
  const parts: string[] = [];
  let rest = ms;
  for (const [size, unit] of units) {
    const n = Math.floor(rest / size);
    if (n) parts.push(`${n} ${unit}${n === 1 ? "" : "s"}`);
    rest %= size;
  }
  return parts.join(" ");
}

/** Keep an absolute timestamp for display and a local deadline for timers.
 * Two devices may disagree on wall time; the service owns the clock. */
export function roomDeadline(expires: unknown, serverTime: unknown, localNow = Date.now()) {
  const expiresAt = typeof expires === "string" ? Date.parse(expires) : NaN;
  const serverNow = serverTime === undefined ? localNow : Date.parse(String(serverTime));
  if (!Number.isFinite(expiresAt) || !Number.isFinite(serverNow)) {
    throw new Error("The room expiry could not be verified.");
  }
  return { expiresAt, deadline: localNow + (expiresAt - serverNow) };
}

/** The room lifetime also bounds a direct connection after signaling loss.
 * Break up long timeouts to avoid the browser's signed 32-bit timer limit. */
export function atRoomExpiry(deadline: number, expire: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const schedule = () => {
    const remaining = deadline - Date.now();
    timer = setTimeout(() => {
      if (Date.now() >= deadline) expire();
      else schedule();
    }, Math.min(2 ** 31 - 1, Math.max(0, remaining)));
  };
  schedule();
  return () => clearTimeout(timer);
}
