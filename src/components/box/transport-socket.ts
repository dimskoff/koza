// SPDX-License-Identifier: MPL-2.0
import type { DiagnosticPhase } from "./transport-policy";

export type Frame = Record<string, unknown>;
type SocketState = "connecting" | "authenticated" | "draining" | "closed";
type LineEvents = {
  onMessage(message: Frame): void;
  onClose(): void;
  onData?(data: ArrayBuffer): void;
  onRtt?(ms: number): void;
  diagnose(phase: DiagnosticPhase): void;
};

const JOIN_TIMEOUT_MS = 10_000;
const PING_INTERVAL_MS = 10_000;

/** OPEN is just TCP readiness. A lane is writable only after lane-joined.
 * The primary line has no binary escape hatch, even during reconnection. */
export class SocketLine {
  private readonly ws: WebSocket;
  private readonly dataLane: boolean;
  private state: SocketState = "connecting";
  private deadline?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private lastPing = 0;

  constructor(url: string, join: Frame, private readonly events: LineEvents) {
    this.dataLane = join.type === "join-lane";
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.binaryType = "arraybuffer";
    this.deadline = setTimeout(() => this.close(true), JOIN_TIMEOUT_MS);
    ws.onopen = () => {
      if (this.state !== "connecting") return;
      try {
        ws.send(JSON.stringify(join));
      } catch {
        this.close(true);
      }
    };
    ws.onmessage = ({ data }) => {
      if (this.state === "closed" || this.state === "draining") return;
      if (data instanceof ArrayBuffer) {
        if (this.dataLane && this.ready) this.events.onData?.(data);
        else this.events.diagnose("signal-frame");
        return;
      }
      let message: Frame;
      try {
        message = JSON.parse(data);
        if (!message || typeof message !== "object" || typeof message.type !== "string") {
          throw new Error("Invalid control frame");
        }
      } catch {
        this.events.diagnose("signal-frame");
        return;
      }
      if (message.type === "error") {
        this.events.onMessage(message);
        this.close(false);
        return;
      }
      if (this.state === "connecting") {
        if (message.type !== (this.dataLane ? "lane-joined" : "joined")) return;
        this.state = "authenticated";
        clearTimeout(this.deadline);
        if (!this.dataLane) {
          this.heartbeat = setInterval(this.ping, PING_INTERVAL_MS);
          this.ping();
        }
      }
      if (message.type === "pong") {
        if (message.ts === this.lastPing) this.events.onRtt?.(Date.now() - this.lastPing);
        return;
      }
      this.events.onMessage(message);
    };
    ws.onerror = ws.onclose = () => this.close(true);
  }

  private ping = (): void => {
    this.lastPing = Date.now();
    this.send({ type: "ping", ts: this.lastPing });
  };

  get ready(): boolean {
    return this.state === "authenticated" && this.ws.readyState === WebSocket.OPEN;
  }

  get bufferedAmount(): number { return this.ws.bufferedAmount; }

  send(message: Frame): boolean {
    if (!this.ready || this.dataLane) return false;
    try {
      this.ws.send(JSON.stringify(message));
      return true;
    } catch {
      this.events.diagnose("signal-send");
      this.close(true);
      return false;
    }
  }

  sendData(data: Uint8Array<ArrayBuffer>): boolean {
    if (!this.ready || !this.dataLane) return false;
    try {
      this.ws.send(data);
      return true;
    } catch {
      this.close(true);
      return false;
    }
  }

  private close(unexpected: boolean): void {
    if (this.state === "closed" || this.state === "draining") return;
    this.state = "draining";
    clearTimeout(this.deadline);
    clearInterval(this.heartbeat);
    // Drop callbacks before closing: browsers can fire both error and close.
    this.ws.onopen = this.ws.onmessage = this.ws.onerror = this.ws.onclose = null;
    this.ws.close();
    this.state = "closed";
    if (unexpected) {
      this.events.diagnose(this.dataLane ? "lane-drop" : "signal-drop");
      this.events.onClose();
    }
  }

  dispose(): void { this.close(false); }
}

/** Start with one dedicated lane per side. Retries replace rather than add
 * sockets; adding lanes by default increased latency and join pressure. */
export class RelayLane {
  private line?: SocketLine;
  private attempts = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(
    private readonly url: string,
    private readonly join: Frame,
    private readonly changed: () => void,
    private readonly diagnose: LineEvents["diagnose"],
    private readonly onData?: (data: ArrayBuffer) => void,
  ) {
    this.open();
  }

  get ready(): boolean { return !!this.line?.ready; }
  get bufferedAmount(): number { return this.line?.bufferedAmount ?? 0; }

  send(data: Uint8Array<ArrayBuffer>): boolean {
    return this.line?.sendData(data) ?? false;
  }

  private open(): void {
    if (this.disposed) return;
    this.attempts++;
    try {
      this.line = new SocketLine(this.url, { ...this.join, type: "join-lane", lane: 1 }, {
        diagnose: this.diagnose,
        onData: this.onData,
        onMessage: (msg) => {
          if (msg.type === "error") {
            this.diagnose("lane-join");
            this.line?.dispose();
            this.line = undefined;
          }
          this.changed();
        },
        onClose: () => this.retry(),
      });
    } catch {
      this.diagnose("lane-join");
      this.retry();
    }
  }

  private retry(): void {
    this.line = undefined;
    this.changed();
    if (!this.disposed && this.attempts < 3) {
      this.timer = setTimeout(() => this.open(), this.attempts * 500);
    }
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.line?.dispose();
    this.line = undefined;
  }
}
