// SPDX-License-Identifier: MPL-2.0
/** Sender, lobby and receiver state machines. Each pair negotiates one RTC
 * channel and, when permitted, one authenticated WebSocket lane per side.
 * Binary frames use v2 (a 12-byte header within the 64 KiB message limit).
 * Route selection and control/data sockets live in transport-pair.ts. */
import { signalUrl } from "@/lib/site";
import { PairLink } from "./transport-pair";
import { FlowGate, TrafficMeter, type Route, type TransportEvents, type TransportMode } from "./transport-policy";
import { SocketLine, type Frame } from "./transport-socket";
import {
  CHUNK_SIZE,
  MAX_IN_FLIGHT,
  chunkCountOf,
  ContentDigest,
  freezeManifest,
  IncomingFile,
  type FileMeta,
  type FileSink,
  type VerifiedFile,
} from "./transfer-integrity";

export { chunkCountOf, signalUrl };
export type { TrafficStats, TransportMode } from "./transport-policy";

const HEADER_MAGIC = 0x4b4f5a41; // "KOZA"
const HEADER_BYTES = 12; // [magic: u32, fileIndex: u32, chunkSeq: u32]
const READ_BLOCK_SIZE = 64 * CHUNK_SIZE;
const CONFIRM_TIMEOUT_MS = 15_000;
const CONFIRM_RETRY_MS = 1_000;
const ACK_STEP = 512 * 1024;
const ACK_FLUSH_MS = 250;
const STALL_TIMEOUT_MS = 30_000;
// A gap has to remain recoverable when the contiguous ACK window is full.
// Reserve a bounded slice of the same peer budget for missing blocks.
const RETRY_BUDGET = 2 * 1024 * 1024;
const NACK_MAX_SEQS = Math.floor(RETRY_BUDGET / CHUNK_SIZE);
const DATA_WINDOW = MAX_IN_FLIGHT - RETRY_BUDGET;

/* Compute a deterministic transfer fingerprint (`XXXX·XXXX·XXXX·XXXX`)
   from room code and staged files so both peers can verify the session */
export function computeTransferFingerprint(
  code: string,
  files: { name: string; size: number }[],
): string {
  const payload = `${code.toUpperCase()}|${files.map((f) => `${f.name}:${f.size}`).join("|")}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  let h3 = 0x9e3779b9;
  let h4 = 0x85ebca6b;
  for (let i = 0; i < payload.length; i++) {
    const c = payload.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((c << 3) | (c >>> 5)), 0x85ebca6b) >>> 0;
    h3 = Math.imul(h3 ^ (c + i), 0xc2b2ae35) >>> 0;
    h4 = Math.imul(h4 ^ (c * 31), 0x27d4eb2f) >>> 0;
  }
  const hex = (
    (h1 >>> 16).toString(16).padStart(4, "0") +
    (h2 >>> 16).toString(16).padStart(4, "0") +
    (h3 >>> 16).toString(16).padStart(4, "0") +
    (h4 >>> 16).toString(16).padStart(4, "0")
  ).toUpperCase();
  return `${hex.slice(0, 4)}·${hex.slice(4, 8)}·${hex.slice(8, 12)}·${hex.slice(12, 16)}`;
}

/* Pack 12-byte header + payload into a single Uint8Array<ArrayBuffer> */
function packChunkFrame(
  fileIndex: number,
  chunkSeq: number,
  sourceBuf: ArrayBuffer,
  byteOffset: number,
  byteLength: number,
): Uint8Array<ArrayBuffer> {
  const ab = new ArrayBuffer(HEADER_BYTES + byteLength);
  const frame = new Uint8Array(ab);
  const view = new DataView(ab);
  view.setUint32(0, HEADER_MAGIC, true);
  view.setUint32(4, fileIndex, true);
  view.setUint32(8, chunkSeq, true);
  frame.set(new Uint8Array(sourceBuf, byteOffset, byteLength), HEADER_BYTES);
  return frame;
}

export interface SenderEvents extends TransportEvents {
  onJoined(): void;
  onPeerJoined(): void;
  onPeerLeft(): void;
  onChannelOpen(mode: TransportMode): void;
  onTransportChange?(mode: TransportMode): void;
  onProgress(queuedBytes: number): void;
  onFileQueued(index: number): void;
  onFileDone(index: number): void;
  onConfirming?(): void;
  onAllDone(): void;
  onError(reason: string): void;
}

export class BoxSender {
  private readonly pair: PairLink;
  private readonly meter: TrafficMeter;
  private readonly gate = new FlowGate();
  private disposed = false;
  private failure?: Error;
  private started = false;
  private channelOpened = false;
  private queued = 0;
  private ackedBytes = 0;
  private lastPeerActivity = 0;
  private lastProgressAt = 0;
  private files: readonly File[] = [];
  private fileBase = 0;
  private fileStart?: Frame;
  private readonly doneFiles = new Set<number>();
  private readonly digests = new Map<number, string>();
  private confirming = false;
  private confirmed = false;
  private readonly missing = new Set<number>();
  private readonly retriedAt = new Map<number, number>();
  private retrying = false;

  constructor(private readonly ev: SenderEvents) {
    this.meter = new TrafficMeter(ev, (mode) => ev.onTransportChange?.(mode));
    this.pair = new PairLink("sender", !!ev.directOnly, this.meter, {
      joined: () => ev.onJoined(),
      peerJoined: () => ev.onPeerJoined(),
      disconnected: () => {
        if (this.disposed || this.confirmed) return;
        this.dispose();
        ev.onPeerLeft();
      },
      error: (reason) => this.fail(reason),
      control: (msg) => this.handleReceiverAck(msg),
      resume: () => { if (this.fileStart) this.pair.sendControl(this.fileStart); },
      changed: () => {
        this.gate.notify();
        if (!this.disposed && this.pair.ready && !this.channelOpened) {
          this.channelOpened = true;
          // Negotiated readiness is not proof of any payload's route.
          ev.onChannelOpen(this.meter.mode);
        }
      },
    });
  }

  get transportMode(): TransportMode { return this.meter.mode; }

  async connect(code: string, token: string, peer: string): Promise<void> {
    this.pair.connect(code, { token, peer });
  }

  private fail(reason: string): void {
    if (this.disposed || this.confirmed) return;
    this.failure = new Error(reason);
    this.dispose();
    this.ev.onError(reason);
  }

  private sendControl(payload: Frame): void {
    if (!this.pair.sendControl(payload)) throw new Error("The control channel closed.");
  }

  private assertProgress(): void {
    if (this.disposed) throw this.failure ?? new Error("Transfer cancelled.");
    const now = Date.now();
    if (now - this.lastProgressAt >= STALL_TIMEOUT_MS) {
      throw new Error(now - this.lastPeerActivity >= STALL_TIMEOUT_MS
        ? "The receiver stopped responding." : "No new file data was confirmed within 30 seconds.");
    }
  }

  private needsRetry(i: number, seq: number): boolean {
    const file = this.files[i];
    if (!file || this.disposed || this.doneFiles.size !== i || !this.fileStart) return false;
    const start = this.fileBase + seq * CHUNK_SIZE;
    const end = Math.min(start + CHUNK_SIZE, this.fileBase + file.size);
    return end <= this.queued && end > this.ackedBytes;
  }

  private async sendChunk(frame: Uint8Array<ArrayBuffer>, i: number, retrySeq?: number): Promise<void> {
    const bytes = frame.byteLength - HEADER_BYTES;
    for (;;) {
      if (retrySeq !== undefined && !this.needsRetry(i, retrySeq)) return;
      this.assertProgress();
      const withinWindow = retrySeq !== undefined || this.queued - this.ackedBytes + bytes <= DATA_WINDOW;
      if (withinWindow && this.pair.trySend(frame, bytes)) {
        if (retrySeq === undefined) this.queued += bytes;
        else this.retriedAt.set(retrySeq, Date.now());
        return;
      }
      await this.gate.wait(withinWindow ? this.pair.retryDelay : 250);
    }
  }

  private queueResend(i: number, seqs: unknown[]): void {
    const file = this.files[i];
    if (!file || this.doneFiles.size !== i) return;
    const total = chunkCountOf(file.size);
    for (const seq of seqs.slice(0, NACK_MAX_SEQS)) {
      if (typeof seq === "number" && Number.isInteger(seq) && seq >= 0 && seq < total &&
          this.needsRetry(i, seq) && this.missing.size < NACK_MAX_SEQS) this.missing.add(seq);
    }
    if (!this.retrying && this.missing.size) void this.resend();
  }

  private async resend(): Promise<void> {
    this.retrying = true;
    try {
      while (!this.disposed && this.missing.size) {
        const i = this.doneFiles.size;
        const seq = this.missing.values().next().value!;
        this.missing.delete(seq);
        if (!this.needsRetry(i, seq)) continue;
        const previous = this.retriedAt.get(seq);
        if (previous !== undefined && Date.now() - previous < 750) continue;
        if (previous === undefined && this.retriedAt.size >= NACK_MAX_SEQS) continue;
        const file = this.files[i];
        const start = seq * CHUNK_SIZE;
        const end = Math.min(file.size, start + CHUNK_SIZE);
        const buf = await file.slice(start, end).arrayBuffer();
        if (!this.needsRetry(i, seq)) continue;
        if (buf.byteLength !== end - start) throw new Error("The source file changed.");
        await this.sendChunk(packChunkFrame(i, seq, buf, 0, buf.byteLength), i, seq);
      }
    } catch (error) {
      this.fail(error instanceof Error ? error.message : "Could not re-read a missing file block.");
    } finally {
      this.retrying = false;
    }
  }

  async sendFiles(files: readonly File[]): Promise<void> {
    if (this.started || this.disposed) return;
    freezeManifest(files);
    this.started = true;
    this.files = Object.freeze([...files]);
    this.lastProgressAt = this.lastPeerActivity = Date.now();

    try {
      for (let i = 0; i < this.files.length; i++) {
        this.assertProgress();
        const file = this.files[i];
        const hash = new ContentDigest();
        const totalChunks = chunkCountOf(file.size);
        this.fileBase = this.queued;
        this.fileStart = {
          kind: "start", version: 2, chunkSize: CHUNK_SIZE, i, name: file.name,
          size: file.size, chunks: totalChunks, mimeType: file.type || "application/octet-stream",
          transport: this.meter.mode,
        };
        this.sendControl(this.fileStart);
        this.ev.onFileQueued(i);

        let seq = 0;
        for (let offset = 0; offset < file.size; offset += READ_BLOCK_SIZE) {
          this.assertProgress();
          const blockEnd = Math.min(file.size, offset + READ_BLOCK_SIZE);
          const block = await file.slice(offset, blockEnd).arrayBuffer();
          if (block.byteLength !== blockEnd - offset) throw new Error("The source file changed.");
          hash.update(block);
          for (let j = 0; j < block.byteLength; j += CHUNK_SIZE) {
            const len = Math.min(CHUNK_SIZE, block.byteLength - j);
            await this.sendChunk(packChunkFrame(i, seq++, block, j, len), i);
          }
        }

        this.meter.flush();
        const digest = hash.finish();
        this.digests.set(i, digest);
        const end = { kind: "end", i, chunks: totalChunks, digest };
        this.sendControl(end);
        let lastEndAt = Date.now();
        while (!this.doneFiles.has(i)) {
          this.assertProgress();
          if (Date.now() - lastEndAt >= CONFIRM_RETRY_MS) {
            this.sendControl(end);
            lastEndAt = Date.now();
          }
          await this.gate.wait(250);
        }
      }

      this.confirming = true;
      this.ev.onConfirming?.();
      const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
      let sentAt = 0;
      while (!this.confirmed) {
        if (this.disposed) throw this.failure ?? new Error("Transfer cancelled.");
        if (Date.now() >= deadline) throw new Error("Final confirmation timed out.");
        if (!sentAt || Date.now() - sentAt >= CONFIRM_RETRY_MS) {
          this.sendControl({ kind: "all-done", count: this.files.length, bytes: this.queued });
          sentAt = Date.now();
        }
        if (!this.confirmed) await this.gate.wait(CONFIRM_RETRY_MS);
      }
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  handleReceiverAck(msg: Frame): void {
    if (this.disposed) return;
    if (msg.kind === "all-done") {
      if (!this.confirming || msg.count !== this.files.length || msg.bytes !== this.queued ||
          this.doneFiles.size !== this.files.length) return;
      if (!this.pair.sendControl({ kind: "complete", count: this.files.length, bytes: this.queued })) {
        this.fail("Could not confirm transfer completion.");
        return;
      }
      if (!this.confirmed) {
        this.confirmed = true;
        this.gate.notify();
        this.meter.flush();
        this.ev.onAllDone();
      }
      return;
    }
    if (msg.kind === "done" && (msg.i !== this.doneFiles.size || msg.bytes !== this.queued ||
        typeof msg.digest !== "string" || msg.digest !== this.digests.get(this.doneFiles.size))) return;
    if (msg.kind !== "ack" && msg.kind !== "resend" && msg.kind !== "done") return;
    if (typeof msg.bytes !== "number" || !Number.isSafeInteger(msg.bytes) ||
        msg.bytes < 0 || msg.bytes > this.queued) return;
    this.lastPeerActivity = Date.now();
    if (msg.bytes > this.ackedBytes) {
      this.lastProgressAt = Date.now();
      this.ackedBytes = msg.bytes;
      for (const seq of this.retriedAt.keys()) {
        if (!this.needsRetry(this.doneFiles.size, seq)) this.retriedAt.delete(seq);
      }
      this.ev.onProgress(this.ackedBytes);
      this.gate.notify();
    }
    if (msg.kind === "resend" && typeof msg.i === "number" && Array.isArray(msg.seqs)) {
      this.queueResend(msg.i, msg.seqs);
    } else if (msg.kind === "done") {
      const i = this.doneFiles.size;
      this.doneFiles.add(i);
      this.fileStart = undefined;
      this.lastProgressAt = Date.now();
      this.missing.clear();
      this.retriedAt.clear();
      this.meter.flush();
      this.ev.onFileDone(i);
      this.gate.notify();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (!this.confirmed && !this.failure) this.meter.diagnose("cancelled");
    this.gate.notify();
    this.missing.clear();
    this.retriedAt.clear();
    this.files = [];
    this.pair.dispose();
  }
}

export interface LobbyEvents {
  onReady(): void;
  onReconnecting?(): void;
  onReceiverJoined(peer: string): void;
  onReceiverLeft(peer: string): void;
  onError(reason: string): void;
}

/** Losing room discovery must not tear down independently active pairs. */
export class BoxLobby {
  private socket?: SocketLine;
  private disposed = false;
  private reconnect?: ReturnType<typeof setTimeout>;
  private attempts = 0;
  private readonly peers = new Set<string>();

  constructor(private readonly ev: LobbyEvents) {}

  connect(code: string, token: string): void {
    if (this.disposed || this.socket) return;
    const retry = () => {
      if (this.disposed) return;
      this.socket = undefined;
      if (this.attempts >= 4) {
        this.ev.onError("Lobby unavailable; existing transfers can continue.");
        return;
      }
      if (!this.attempts) this.ev.onReconnecting?.();
      this.reconnect = setTimeout(() => this.connect(code, token), 500 * 2 ** this.attempts++);
    };
    const seen = (peer: unknown) => {
      if (typeof peer !== "string" || this.peers.has(peer)) return;
      this.peers.add(peer);
      this.ev.onReceiverJoined(peer);
    };
    try {
      this.socket = new SocketLine(signalUrl(), { type: "join", code, role: "sender", token }, {
        diagnose: (phase) => console.debug("[koza lobby]", phase),
        onClose: retry,
        onMessage: (msg) => {
          if (this.disposed) return;
          if (msg.type === "joined") {
            this.attempts = 0;
            this.ev.onReady();
            const waiting = new Set(Array.isArray(msg.receivers) ? msg.receivers : []);
            // The server lists only receivers without a sender. A missing one may
            // be pairing right now; its own socket reports a real departure.
            for (const peer of this.peers) if (!waiting.has(peer)) this.peers.delete(peer);
            waiting.forEach(seen);
          } else if (msg.type === "receiver-joined") {
            seen(msg.peer);
          } else if (msg.type === "receiver-left" && typeof msg.peer === "string" && this.peers.delete(msg.peer)) {
            this.ev.onReceiverLeft(msg.peer);
          } else if (msg.type === "error" || msg.type === "bye") {
            this.dispose();
            this.ev.onError(msg.reason === "server-draining" ? "Service restarting. New connections are paused."
              : msg.type === "bye" ? "The room was closed." : String(msg.reason ?? "signal error"));
          }
        },
      });
    } catch {
      retry();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.reconnect);
    this.socket?.dispose();
    this.peers.clear();
  }
}

export interface ReceiverEvents extends TransportEvents {
  manifest: readonly FileMeta[];
  /** A destination explicitly selected before the connection is opened. */
  sink?: FileSink;
  onJoined(): void;
  onPeerLeft(): void;
  onChannelOpen(mode?: TransportMode): void;
  onFileStart(index: number, meta: { name: string; size: number; type: string }): void;
  onProgress(index: number, bytes: number): void;
  onFileDone(index: number, file: VerifiedFile): void;
  onConfirming?(): void;
  onAllDone(): void;
  onError(reason: string): void;
}

export class BoxReceiver {
  private readonly pair: PairLink;
  private readonly meter: TrafficMeter;
  private readonly manifest: readonly FileMeta[];
  private readonly incoming = new Map<number, IncomingFile>();
  private readonly finalizedFiles = new Map<number, string>();
  private disposed = false;
  private confirmationStarted = 0;
  private lastConfirmation = 0;
  private complete = false;
  private totalReceived = 0;
  private lastTotalAcked = 0;
  private lastAckAt = 0;
  private lastProgressAt = 0;
  private firstEndAt = 0;
  private watchdog?: ReturnType<typeof setInterval>;

  constructor(private readonly ev: ReceiverEvents) {
    this.manifest = freezeManifest(ev.manifest);
    if (ev.sink && this.manifest.length !== 1) throw new Error("Choose one file to write directly.");
    this.meter = new TrafficMeter(ev, (mode) => ev.onChannelOpen(mode));
    this.pair = new PairLink("receiver", !!ev.directOnly, this.meter, {
      joined: () => {
        this.lastProgressAt = Date.now();
        ev.onJoined();
      },
      disconnected: () => {
        if (this.disposed || this.complete) return;
        this.dispose();
        ev.onPeerLeft();
      },
      error: (reason) => this.fail(new Error(reason)),
      control: (msg) => this.onControlFrame(msg),
      binary: (buf, route) => this.onBinaryChunk(buf, route),
      resume: () => this.flushAck(true),
    });
  }

  get transportMode(): TransportMode { return this.meter.mode; }

  async connect(code: string, receiverToken?: string): Promise<void> {
    if (this.disposed || this.watchdog) return;
    this.lastProgressAt = Date.now();
    this.watchdog = setInterval(() => this.tick(), ACK_FLUSH_MS);
    this.pair.connect(code, receiverToken ? { receiverToken } : {});
  }

  private getOrCreateEntry(index: number): IncomingFile {
    if (index !== this.finalizedFiles.size || !this.manifest[index]) {
      throw new Error("File not in the agreed transfer order.");
    }
    let entry = this.incoming.get(index);
    if (!entry) {
      entry = new IncomingFile(this.manifest[index], this.ev.sink);
      this.incoming.set(index, entry);
    }
    return entry;
  }

  private fail(error: unknown): void {
    if (this.disposed || this.complete) return;
    this.dispose();
    this.ev.onError(error instanceof Error ? error.message : "The file transfer failed.");
  }

  private sendAck(payload: Frame): void {
    if (!this.pair.sendControl(payload)) this.fail(new Error("The control channel closed."));
  }

  private flushAck(force = false): void {
    if (!force && this.totalReceived === this.lastTotalAcked) return;
    this.lastTotalAcked = this.totalReceived;
    this.lastAckAt = Date.now();
    this.sendAck({ kind: "ack", bytes: this.totalReceived });
  }

  private onControlFrame(msg: Record<string, unknown>): void {
    if (this.disposed || this.complete) return;
    try {
      if (msg.kind === "start" || msg.kind === "end") {
        if (typeof msg.i !== "number" || !Number.isSafeInteger(msg.i)) throw new Error("Invalid file index.");
        const i = msg.i;
        const prior = this.finalizedFiles.get(i);
        if (prior) {
          if (msg.kind === "end" && msg.digest === prior) {
            this.sendAck({ kind: "done", i, digest: prior, bytes: this.totalReceived });
          }
          return;
        }
        const cur = this.getOrCreateEntry(i);
        if (msg.kind === "start") {
          const first = !cur.metaReady;
          cur.start(msg);
          if (first) {
            this.lastProgressAt = Date.now();
            this.ev.onFileStart(i, { name: cur.name, size: cur.size, type: cur.type });
          }
        } else {
          if (!cur.endSeen) this.firstEndAt = Date.now();
          cur.end(msg);
        }
        this.drain(i, cur);
      } else if (msg.kind === "all-done" || msg.kind === "complete") {
        if (this.finalizedFiles.size !== this.manifest.length || msg.count !== this.manifest.length ||
            msg.bytes !== this.totalReceived) throw new Error("Transfer ended before every file was verified.");
        if (msg.kind === "all-done") {
          this.confirmReceipt();
        } else if (this.confirmationStarted && this.lastConfirmation) {
          this.complete = true;
          this.meter.flush();
          this.ev.onAllDone();
        }
      }
    } catch (error) {
      this.fail(error);
    }
  }

  private confirmReceipt(): void {
    this.lastConfirmation = Date.now();
    this.sendAck({ kind: "all-done", count: this.manifest.length, bytes: this.totalReceived });
  }

  private onBinaryChunk(buf: ArrayBuffer, route: Route): void {
    if (this.disposed || this.complete) return;
    try {
      if (buf.byteLength < HEADER_BYTES || buf.byteLength > HEADER_BYTES + CHUNK_SIZE) {
        throw new Error("Unexpected file block length.");
      }
      const view = new DataView(buf);
      if (view.getUint32(0, true) !== HEADER_MAGIC) throw new Error("Invalid file block header.");
      this.meter.record(route, buf.byteLength - HEADER_BYTES);
      const fileIndex = view.getUint32(4, true);
      const seq = view.getUint32(8, true);
      if (this.finalizedFiles.has(fileIndex)) return;
      const cur = this.getOrCreateEntry(fileIndex);
      cur.enqueue(seq, buf.slice(HEADER_BYTES));
      this.drain(fileIndex, cur);
    } catch (error) {
      this.fail(error);
    }
  }

  private drain(i: number, cur: IncomingFile): void {
    void cur.drain((delta) => {
      if (this.disposed) return;
      this.lastProgressAt = Date.now();
      this.totalReceived += delta;
      this.ev.onProgress(i, cur.received);
      if (this.totalReceived - this.lastTotalAcked >= ACK_STEP) this.flushAck();
    }).then((file) => {
      if (this.disposed || !file) return;
      this.finalizedFiles.set(i, file.digest);
      this.meter.flush();
      this.firstEndAt = 0;
      this.lastProgressAt = Date.now();
      this.incoming.delete(i);
      this.flushAck(true);
      this.sendAck({ kind: "done", i, digest: file.digest, bytes: this.totalReceived });
      if (this.disposed) return;
      this.ev.onFileDone(i, file);
      if (this.finalizedFiles.size === this.manifest.length) {
        this.confirmationStarted = Date.now();
        this.ev.onConfirming?.();
      }
    }).catch((error: unknown) => this.fail(error));
  }

  /** A control frame may overtake the data channel. Wait for the contiguous
   * prefix to stop moving, then request just the holes that still exist.
   * If a whole window vanished, probe its leading blocks even before end. */
  private requestMissing(i: number, cur: IncomingFile, now: number): void {
    if (!cur.metaReady || cur.finalized || cur.chunksMap.has(cur.nextSeq) || cur.nextSeq >= cur.expected) return;
    const { graceMs, retryMs } = this.pair.latency;
    const probe = !cur.endSeen && cur.maxSeq < cur.nextSeq;
    if (now - Math.max(cur.lastChunkAt, this.firstEndAt) < (probe ? Math.max(2_000, graceMs) : graceMs) ||
        now - cur.lastNackAt < retryMs) return;
    const upper = cur.endSeen || probe ? cur.expected - 1 : cur.maxSeq;
    const seqs: number[] = [];
    for (let s = cur.nextSeq; s <= upper && seqs.length < NACK_MAX_SEQS; s++) {
      if (!cur.chunksMap.has(s)) seqs.push(s);
    }
    if (!seqs.length) return;
    cur.lastNackAt = now;
    this.sendAck({ kind: "resend", i, seqs, bytes: this.totalReceived });
  }

  private tick(): void {
    if (this.disposed || this.complete) return;
    const now = Date.now();
    if (this.confirmationStarted) {
      if (now - this.confirmationStarted >= CONFIRM_TIMEOUT_MS) {
        this.fail(new Error("Files verified, but final confirmation timed out."));
      } else if (this.lastConfirmation && now - this.lastConfirmation >= CONFIRM_RETRY_MS) {
        this.confirmReceipt();
      }
      return;
    }
    if (now - this.lastProgressAt >= STALL_TIMEOUT_MS) {
      this.fail(new Error(this.incoming.size ? "File progress stopped. Please retry."
        : "The sender has not started the transfer. Check that their tab is open."));
      return;
    }
    if (now - this.lastAckAt >= ACK_FLUSH_MS) this.flushAck();
    // Liveness is not progress. An unchanged ACK never moves the stall deadline.
    if (now - this.lastAckAt >= 2_000 && this.incoming.size) this.flushAck(true);
    for (const [i, cur] of this.incoming) this.requestMissing(i, cur, now);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.ev.sink && !this.incoming.size && !this.finalizedFiles.size) {
      void this.ev.sink.abort().catch(() => { /* writer already closed */ });
    }
    for (const entry of this.incoming.values()) entry.abort();
    this.incoming.clear();
    clearInterval(this.watchdog);
    this.pair.dispose();
  }
}

/* Save a received blob to the user's device */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
