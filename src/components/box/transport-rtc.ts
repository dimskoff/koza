// SPDX-License-Identifier: MPL-2.0
import { getSite } from "@/lib/site";
import { iceDirectory, inspectRoute } from "./transport-ice";
import { DcFraming, messageLimit } from "./transport-framing";
import type { DiagnosticPhase, RtcRoute } from "./transport-policy";
import type { Frame } from "./transport-socket";

interface RtcEvents {
  signal(frame: Frame): void;
  control(frame: Frame): void;
  binary?(data: ArrayBuffer, route: RtcRoute): void;
  changed(): void;
  diagnose(phase: DiagnosticPhase): void;
}

const LEGACY_WAIT_MS = 850;
const LOW_WATERMARK = 512 * 1024;
const RESTART_DELAY_MS = 2_000;
const RELAY_CANDIDATE = /\btyp\s+relay\b/i;

/** One connection per pair. ICE restarts reuse it; an old offer, an expired
 * lookup or a late stats callback can never resurrect a disposed session. */
export class RtcChannel {
  private pc?: RTCPeerConnection;
  private dc?: RTCDataChannel;
  private route?: RtcRoute;
  private framing?: DcFraming;
  private framingTimer?: ReturnType<typeof setTimeout>;
  private started = false;
  private disposed = false;
  private failed = false;
  private restarted = false;
  private restartTimer?: ReturnType<typeof setTimeout>;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private checking?: Promise<void>;
  private revision = 0;
  private lastOffer?: string;
  private candidates: RTCIceCandidateInit[] = [];
  private denyRelay: boolean;

  constructor(
    private readonly role: "sender" | "receiver",
    private readonly directOnly: boolean,
    private readonly events: RtcEvents,
  ) {
    this.denyRelay = directOnly || getSite().localIceOnly;
  }

  get unavailable(): boolean { return this.failed; }
  get active(): boolean { return !!this.route && this.dc?.readyState === "open"; }
  get bufferedAmount(): number { return this.dc?.bufferedAmount ?? 0; }

  get negotiating(): boolean { return !!this.framing?.waiting; }

  wireBytes(frameBytes: number): number {
    return this.framing?.wireBytes(frameBytes, messageLimit(this.pc?.sctp?.maxMessageSize)) ?? 0;
  }

  send(data: Uint8Array<ArrayBuffer>): RtcRoute | undefined {
    const dc = this.dc;
    if (!dc || !this.active || !this.route || !this.framing || !this.wireBytes(data.byteLength)) return;
    try {
      this.framing.write(data, (packet) => dc.send(packet));
      return this.route;
    } catch {
      this.disable("rtc-send");
    }
  }

  sendControl(frame: Frame): boolean {
    if (!this.dc || !this.active) return false;
    try {
      const json = JSON.stringify(frame);
      if (new TextEncoder().encode(json).byteLength > messageLimit(this.pc?.sctp?.maxMessageSize)) return false;
      this.dc.send(json);
      return true;
    } catch {
      this.events.diagnose("signal-send");
      return false;
    }
  }

  private disable(reason: DiagnosticPhase): void {
    if (this.disposed || this.failed) return;
    this.failed = true;
    this.events.diagnose(reason);
    this.closePc();
    this.events.changed();
  }

  private current(pc: RTCPeerConnection): boolean {
    return this.pc === pc && !this.disposed && !this.failed;
  }

  async start(offer?: string): Promise<void> {
    if (this.started || this.disposed) return;
    this.started = true;
    this.lastOffer = offer;
    try {
      if (typeof RTCPeerConnection === "undefined") {
        this.disable("rtc-offer");
        return;
      }
      const iceServers = await iceDirectory.servers(
        getSite(), this.directOnly, () => { if (!this.disposed) this.events.diagnose("ice-config"); },
      );
      if (this.disposed || this.failed) return;
      const pc = new RTCPeerConnection({ iceServers });
      this.pc = pc;
      pc.onicecandidate = ({ candidate }) => {
        if (this.current(pc) && candidate && !(this.denyRelay && candidate.type === "relay")) {
          this.events.signal({ type: "ice", candidate: candidate.toJSON() });
        }
      };
      pc.onconnectionstatechange = pc.oniceconnectionstatechange = () => this.checkConnection(pc);
      if (this.role === "sender") {
        this.bind(pc, pc.createDataChannel("koza", { ordered: true }));
        await this.offer(pc, false);
      } else {
        pc.ondatachannel = ({ channel }) => {
          if (!this.current(pc) || this.dc) { channel.close(); return; }
          this.bind(pc, channel);
        };
        await this.accept(pc, "offer", offer ?? "");
      }
    } catch {
      this.disable(this.role === "sender" ? "rtc-offer" : "rtc-answer");
    }
  }

  async receive(frame: Frame): Promise<void> {
    if (this.disposed || this.failed) return;
    const pc = this.pc;
    if (frame.type === "ice" && frame.candidate) {
      const candidate = frame.candidate as RTCIceCandidateInit;
      if (this.denyRelay && RELAY_CANDIDATE.test(candidate.candidate ?? "")) return;
      if (pc?.remoteDescription) await this.addIce(pc, candidate);
      else if (this.candidates.length < 256) this.candidates.push(candidate);
      return;
    }
    if (typeof frame.sdp !== "string") return;
    if (this.denyRelay && RELAY_CANDIDATE.test(frame.sdp)) {
      this.disable("rtc-remote");
      return;
    }
    if (this.role === "receiver" && frame.type === "offer") {
      if (!this.started) return this.start(frame.sdp);
      if (pc && !this.restarted && frame.sdp !== this.lastOffer && pc.signalingState === "stable") {
        this.restarted = true;
        await this.accept(pc, "offer", frame.sdp);
      }
    } else if (this.role === "sender" && frame.type === "answer" && pc?.signalingState === "have-local-offer") {
      await this.accept(pc, "answer", frame.sdp);
    }
  }

  private async offer(pc: RTCPeerConnection, restart: boolean): Promise<void> {
    try {
      const offer = await pc.createOffer({ iceRestart: restart });
      if (!this.current(pc)) return;
      await pc.setLocalDescription(offer);
      if (this.current(pc)) this.events.signal({ type: "offer", sdp: pc.localDescription?.sdp });
    } catch {
      this.disable("rtc-offer");
    }
  }

  private async accept(pc: RTCPeerConnection, type: "offer" | "answer", sdp: string): Promise<void> {
    try {
      await pc.setRemoteDescription({ type, sdp });
    } catch {
      this.disable("rtc-remote");
      return;
    }
    if (!this.current(pc)) return;
    for (const candidate of this.candidates.splice(0)) {
      if (!this.current(pc)) return;
      await this.addIce(pc, candidate);
    }
    if (type !== "offer" || !this.current(pc)) return;
    try {
      const answer = await pc.createAnswer();
      if (!this.current(pc)) return;
      await pc.setLocalDescription(answer);
      if (this.current(pc)) this.events.signal({ type: "answer", sdp: pc.localDescription?.sdp });
    } catch {
      this.disable("rtc-answer");
    }
  }

  private async addIce(pc: RTCPeerConnection, candidate: RTCIceCandidateInit): Promise<void> {
    try {
      await pc.addIceCandidate(candidate);
    } catch {
      // An unusable candidate is not fatal: another pair may still succeed.
      if (this.current(pc)) this.events.diagnose("ice-candidate");
    }
  }

  private bind(pc: RTCPeerConnection, dc: RTCDataChannel): void {
    this.dc = dc;
    dc.binaryType = "arraybuffer";
    dc.bufferedAmountLowThreshold = LOW_WATERMARK;
    dc.onbufferedamountlow = () => { if (this.current(pc)) this.events.changed(); };
    dc.onopen = () => {
      if (!this.current(pc)) return;
      if (!this.framing) {
        this.framing = new DcFraming(this.role, messageLimit(pc.sctp?.maxMessageSize));
        const offer = this.framing.offer;
        if (offer) {
          try { dc.send(JSON.stringify(offer)); }
          catch { this.disable("rtc-send"); return; }
        }
        if (this.framing.waiting) {
          this.framingTimer = setTimeout(() => {
            if (!this.current(pc)) return;
            this.framing?.useLegacy();
            this.events.changed();
          }, LEGACY_WAIT_MS);
        }
      }
      const ice = pc.sctp?.transport?.iceTransport;
      if (ice) ice.onselectedcandidatepairchange = () => this.checkConnection(pc);
      this.checkConnection(pc);
    };
    dc.onclose = dc.onerror = () => { if (this.current(pc)) this.disable("rtc-send"); };
    dc.onmessage = ({ data }) => {
      if (!this.current(pc) || !this.framing) return;
      // Process the framing handshake and fragments synchronously, in DC
      // order. Route classification may be pending while the first block arrives.
      let deliver: () => void;
      if (typeof data === "string") {
        let frame: Frame;
        try { frame = JSON.parse(data); }
        catch { this.events.diagnose("signal-frame"); return; }
        if (frame?.type === "dc-framing") {
          const selection = this.framing.negotiate(frame);
          if (selection) {
            clearTimeout(this.framingTimer);
            try { dc.send(JSON.stringify(selection)); }
            catch { this.disable("rtc-send"); return; }
            this.events.changed();
          }
          return;
        }
        if (frame?.type !== "xfer") return;
        deliver = () => { if (this.current(pc)) this.events.control(frame); };
      } else {
        if (!(data instanceof ArrayBuffer)) return;
        let block: ArrayBuffer | undefined;
        try { block = this.framing.read(data); }
        catch { this.disable("rtc-limit"); return; }
        if (!block) return;
        deliver = () => {
          if (this.current(pc) && (this.route || !this.denyRelay)) {
            this.events.binary?.(block, this.route ?? "unknown");
          }
        };
      }
      if (this.checking) void this.checking.then(deliver);
      else deliver();
    };
    if (dc.readyState === "open") dc.onopen(new Event("open"));
  }

  private checkConnection(pc: RTCPeerConnection): void {
    if (!this.current(pc)) return;
    clearTimeout(this.refreshTimer);
    const revision = ++this.revision;
    const down = [pc.connectionState, pc.iceConnectionState].some((s) =>
      s === "failed" || s === "disconnected" || s === "closed");
    if (down) {
      this.route = undefined;
      this.events.changed();
      if (this.role === "sender" && !this.restarted && !this.restartTimer) {
        this.restartTimer = setTimeout(() => {
          if (!this.current(pc) || this.active || pc.signalingState !== "stable") return;
          this.restarted = true;
          void this.offer(pc, true);
        }, RESTART_DELAY_MS);
      }
      return;
    }
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    if (this.dc?.readyState !== "open") return;
    this.route = undefined;
    this.checking = inspectRoute(pc).catch((): RtcRoute => "unknown").then((route) => {
      if (!this.current(pc) || revision !== this.revision) return;
      this.checking = undefined;
      if (route === "unknown") this.events.diagnose("ice-stats");
      if (route === "turn" && this.denyRelay) {
        this.disable("rtc-remote");
        return;
      }
      if (!this.directOnly || route === "direct") this.route = route;
      // Some engines publish selected-pair stats shortly after the channel opens.
      if (route === "unknown") {
        this.refreshTimer = setTimeout(() => this.checkConnection(pc), 1_000);
      }
      this.events.changed();
    });
  }

  private closePc(): void {
    clearTimeout(this.framingTimer);
    this.framing = undefined;
    clearTimeout(this.restartTimer);
    clearTimeout(this.refreshTimer);
    const pc = this.pc;
    this.pc = undefined;
    this.route = undefined;
    this.candidates = [];
    if (pc) {
      pc.onicecandidate = pc.onconnectionstatechange = pc.oniceconnectionstatechange = pc.ondatachannel = null;
      const ice = pc.sctp?.transport?.iceTransport;
      if (ice) ice.onselectedcandidatepairchange = null;
    }
    if (this.dc) {
      this.dc.onopen = this.dc.onclose = this.dc.onerror = this.dc.onmessage = this.dc.onbufferedamountlow = null;
      this.dc.close();
      this.dc = undefined;
    }
    pc?.close();
  }

  dispose(): void {
    this.disposed = true;
    this.closePc();
  }
}
