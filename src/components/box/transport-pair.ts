// SPDX-License-Identifier: MPL-2.0
import { signalUrl } from "@/lib/site";
import { GapDelay, TrafficMeter, type Route } from "./transport-policy";
import { RtcChannel } from "./transport-rtc";
import { RelayLane, SocketLine, type Frame } from "./transport-socket";

interface PairEvents {
  joined(): void;
  peerJoined?(): void;
  disconnected(): void;
  error(reason: string): void;
  control(frame: Frame): void;
  binary?(data: ArrayBuffer, route: Route): void;
  changed?(): void;
  resume(): void;
}

const DIRECT_GRACE_MS = 350;
const SETUP_TIMEOUT_MS = 20_000;
const QUEUE_LIMIT = 2 * 1024 * 1024;

/** The primary socket carries control only; the negotiated data channel can
 * carry control too if signaling is interrupted mid-transfer. */
export class PairLink {
  readonly latency = new GapDelay();
  private main?: SocketLine;
  private lane?: RelayLane;
  private rtc?: RtcChannel;
  private disposed = false;
  private paired = false;
  private dcOnly = false;
  private receiverLaneReady = false;
  private allowFallback = false;
  private fallback?: ReturnType<typeof setTimeout>;
  private setup?: ReturnType<typeof setTimeout>;
  private directOnly: boolean;
  private limitReported = false;

  constructor(
    private readonly role: "sender" | "receiver",
    directOnly: boolean,
    private readonly meter: TrafficMeter,
    private readonly events: PairEvents,
  ) {
    this.directOnly = directOnly;
  }

  connect(code: string, auth: Frame): void {
    if (this.main || this.disposed) return;
    try {
      const url = signalUrl();
      this.main = new SocketLine(url, {
        type: "join", code, role: this.role, ...auth, directOnly: this.directOnly,
      }, {
        diagnose: this.meter.diagnose,
        onRtt: (ms) => this.latency.sample(ms),
        onMessage: (msg) => {
          if (msg.type === "joined") this.joined(url, code, auth, msg);
          else this.handle(msg);
        },
        onClose: () => this.signalLost(false),
      });
      if (this.role === "sender") {
        this.setup = setTimeout(() => this.events.error(this.directOnly
          ? "No verified direct connection. No file data was relayed."
          : "Could not establish a data channel. Please reconnect."), SETUP_TIMEOUT_MS);
      }
    } catch {
      this.events.error("Could not open the signaling connection.");
    }
  }

  private joined(url: string, code: string, auth: Frame, msg: Frame): void {
    if (this.rtc || this.disposed) return;
    this.directOnly ||= msg.directOnly === true || msg.transport === "direct-only";
    this.rtc = new RtcChannel(this.role, this.directOnly, {
      signal: (frame) => this.main?.send(frame),
      changed: this.changed,
      binary: this.events.binary,
      control: this.events.control,
      diagnose: this.meter.diagnose,
    });
    if (!this.directOnly) {
      const laneAuth = this.role === "sender"
        ? { token: auth.token, peer: auth.peer }
        : { laneToken: msg.laneToken, peer: msg.peer };
      this.lane = new RelayLane(
        url, { code, role: this.role, ...laneAuth }, this.changed, this.meter.diagnose,
        (data) => this.events.binary?.(data, "ws"),
      );
    }
    this.events.joined();
    if (Number(msg.peers) >= 2) this.startOnce();
  }

  private startOnce(): void {
    if (this.disposed || this.paired || this.role !== "sender" || !this.rtc) return;
    this.paired = true;
    this.events.peerJoined?.();
    if (!this.directOnly) {
      this.fallback = setTimeout(() => {
        this.allowFallback = true;
        this.changed();
      }, DIRECT_GRACE_MS);
    }
    void this.rtc.start();
  }

  private handle(msg: Frame): void {
    if (this.disposed) return;
    switch (msg.type) {
      case "error": this.events.error(String(msg.reason ?? "signal error")); break;
      case "peer-joined":
      case "peer-ready": this.startOnce(); break;
      case "lane-ready":
        this.receiverLaneReady = Number(msg.lanes) > 0;
        this.changed();
        break;
      case "peer-left": this.signalLost(true); break;
      case "bye": this.events.disconnected(); break;
      case "xfer": this.events.control(msg); break;
      case "offer":
      case "answer":
      case "ice": void this.rtc?.receive(msg); break;
    }
  }

  private signalLost(peerLeft: boolean): void {
    if (this.disposed || this.dcOnly) return;
    if (this.rtc?.active) {
      this.dcOnly = true;
      this.lane?.dispose();
      this.events.resume(); // replay metadata or advertise the consumed prefix
      this.changed();
    } else if (peerLeft) {
      this.events.disconnected();
    } else {
      this.events.error("Signaling disconnected and no WebRTC channel is available.");
    }
  }

  private changed = (): void => {
    if (this.disposed) return;
    if (this.rtc?.unavailable && (this.directOnly || this.dcOnly)) {
      this.events.error(this.directOnly ? "The direct path is unavailable. No relay was used."
        : "The data channel was lost after signaling disconnected.");
      return;
    }
    if (this.ready) clearTimeout(this.setup);
    this.events.changed?.();
  };

  private get relayReady(): boolean {
    return !this.directOnly && !this.dcOnly && !!this.lane?.ready && this.receiverLaneReady
      && (this.allowFallback || !!this.rtc?.unavailable);
  }

  get ready(): boolean {
    return this.paired && !this.disposed && (!!this.rtc?.active || this.relayReady);
  }

  sendControl(payload: Frame): boolean {
    if (this.disposed) return false;
    const frame = { ...payload, type: "xfer" };
    if (!this.dcOnly && this.main?.send(frame)) return true;
    return !!this.rtc?.sendControl(frame);
  }

  /** Select, reserve and send in one turn, identically for originals and retries.
   * A full DataChannel is not permission to leak the next frame to a relay. */
  trySend(frame: Uint8Array<ArrayBuffer>, payloadBytes: number): boolean {
    if (!this.ready || !this.rtc) return false;
    const buffered = this.rtc.bufferedAmount + (this.lane?.bufferedAmount ?? 0);
    if (buffered + frame.byteLength > QUEUE_LIMIT) return false;
    if (this.rtc.active) {
      if (this.rtc.negotiating) return false;
      const wireBytes = this.rtc.wireBytes(frame.byteLength);
      if (wireBytes) {
        if (buffered + wireBytes > QUEUE_LIMIT) return false;
        const route = this.rtc.send(frame);
        if (!route) return false;
        this.meter.record(route, payloadBytes);
        return true;
      }
      if (!this.limitReported) {
        this.limitReported = true;
        this.meter.diagnose("rtc-limit");
      }
      if (this.directOnly || this.dcOnly) throw new Error("This direct channel cannot fit a file block.");
    }
    if (!this.relayReady || !this.lane?.send(frame)) return false;
    this.meter.record("ws", payloadBytes);
    return true;
  }

  /** DC exposes bufferedamountlow. Browser WebSockets require a bounded poll. */
  get retryDelay(): number {
    return this.rtc?.active && !this.lane?.bufferedAmount ? 250 : 25;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.fallback);
    clearTimeout(this.setup);
    this.main?.dispose();
    this.lane?.dispose();
    this.rtc?.dispose();
    this.meter.flush();
  }
}
