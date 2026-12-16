// SPDX-License-Identifier: MPL-2.0
/** The badge reports payload history, not whatever channel happens to be open. */
export type TransportMode = "connecting" | "p2p-udp" | "turn" | "turbo-wss" | "unverified" | "mixed";
export type TrafficStats = { direct: number; turn: number; ws: number; unknown: number };
export type Route = keyof TrafficStats;
export type RtcRoute = Exclude<Route, "ws">;

export type DiagnosticPhase =
  | "ice-config" | "ice-candidate" | "ice-stats" | "rtc-offer" | "rtc-answer"
  | "rtc-remote" | "rtc-send" | "rtc-limit" | "lane-join" | "lane-drop"
  | "signal-frame" | "signal-drop" | "signal-send" | "cancelled";

export interface TransportEvents {
  directOnly?: boolean;
  onTraffic?(stats: TrafficStats): void;
  /** No candidate, offer, peer ID, exception text or file metadata leaves this boundary. */
  onDiagnostic?(event: { phase: DiagnosticPhase; elapsedMs: number; transport: TransportMode }): void;
}

export function modeForBytes(stats: TrafficStats): TransportMode {
  const count = Number(stats.direct > 0) + Number(stats.turn > 0)
    + Number(stats.ws > 0) + Number(stats.unknown > 0);
  if (count > 1) return "mixed";
  if (stats.ws) return "turbo-wss";
  if (stats.turn) return "turn";
  if (stats.unknown) return "unverified";
  return stats.direct ? "p2p-udp" : "connecting";
}

export class TrafficMeter {
  private readonly bytes: TrafficStats = { direct: 0, turn: 0, ws: 0, unknown: 0 };
  private readonly startedAt = Date.now();
  private reportedAt = 0;
  private lastMode: TransportMode = "connecting";
  private dirty = false;

  constructor(
    private readonly events: TransportEvents,
    private readonly changed: (mode: TransportMode) => void,
  ) {}

  get mode(): TransportMode { return this.lastMode; }
  get totals(): TrafficStats { return { ...this.bytes }; }

  record(route: Route, payloadBytes: number): void {
    if (payloadBytes <= 0) return;
    this.bytes[route] += payloadBytes; // Includes duplicates and retries, excludes frame headers.
    this.dirty = true;
    const mode = modeForBytes(this.bytes);
    const changed = mode !== this.lastMode;
    if (changed) {
      this.lastMode = mode;
      this.changed(mode);
    }
    if (changed || Date.now() - this.reportedAt >= 100) this.flush();
  }

  flush(): void {
    if (!this.dirty) return;
    this.dirty = false;
    this.reportedAt = Date.now();
    this.events.onTraffic?.(this.totals);
  }

  diagnose = (phase: DiagnosticPhase): void => {
    const event = { phase, elapsedMs: Date.now() - this.startedAt, transport: this.mode };
    if (this.events.onDiagnostic) this.events.onDiagnostic(event);
    else if (phase !== "cancelled") console.debug("[koza transport]", event);
  };
}

/** A transfer has at most two writers (normal + retry). Both share one wakeup.
 * No waiter survives a timeout, a low-buffer event, progress or disposal. */
export class FlowGate {
  private pending?: Promise<void>;
  private wake?: () => void;

  wait(delayMs: number): Promise<void> {
    if (this.pending) return this.pending;
    this.pending = new Promise<void>((resolve) => {
      const timer = setTimeout(() => this.notify(), delayMs);
      this.wake = () => {
        clearTimeout(timer);
        this.pending = undefined;
        this.wake = undefined;
        resolve();
      };
    });
    return this.pending;
  }

  notify = (): void => this.wake?.();
}

/** Use smoothed round-trip and jitter, but never let a noisy sample erase
 * recovery or make an out-of-band end marker an immediate NACK. */
export class GapDelay {
  private mean = 0;
  private deviation = 0;

  sample(rttMs: number): void {
    if (!Number.isFinite(rttMs) || rttMs < 0 || rttMs > 30_000) return;
    if (!this.mean) {
      this.mean = rttMs;
      this.deviation = rttMs / 2;
    } else {
      this.deviation += (Math.abs(this.mean - rttMs) - this.deviation) / 4;
      this.mean += (rttMs - this.mean) / 8;
    }
  }

  get graceMs(): number {
    return Math.max(600, Math.min(5_000, Math.ceil(this.mean * 2 + this.deviation * 4)));
  }

  get retryMs(): number { return Math.max(1_500, this.graceMs * 2); }
}
