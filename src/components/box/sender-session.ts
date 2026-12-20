// SPDX-License-Identifier: MPL-2.0
import { BoxLobby, BoxSender } from "./webrtc";
import { PEER_NAMES, SpeedMeter } from "./lib";
import type { ReceiverRow } from "./ReceiversList";
import type { LiveRoom } from "./room-api";

interface Peer {
  row: ReceiverRow;
  engine: BoxSender;
  meter: SpeedMeter;
  release?: ReturnType<typeof setTimeout>;
}

export const receiving = (row: ReceiverRow) => row.status === "sending" || row.status === "connecting";

export interface SenderView {
  rows: ReceiverRow[];
  lobby: "opening" | "ready" | "retrying" | "offline";
  reason: string;
  remaining: number;
}

export const emptyView: SenderView = { rows: [], lobby: "opening", reason: "", remaining: 0 };

/** A single owner for all transports and timers belonging to an immutable room. */
export class SenderSession {
  readonly live: LiveRoom;
  private peers = new Map<string, Peer>();
  private lobby: BoxLobby | null = null;
  private state: SenderView["lobby"] = "opening";
  private reason = "";
  private counter = 0;
  private offset = Math.floor(Math.random() * PEER_NAMES.length);
  private timer: ReturnType<typeof setInterval>;
  private closed = false;
  private publish: (view: SenderView) => void;

  constructor(live: LiveRoom, publish: (view: SenderView) => void) {
    this.live = live;
    this.publish = publish;
    this.timer = setInterval(() => this.emit(), 250);
  }

  get activeCount() {
    return [...this.peers.values()].filter((p) => receiving(p.row)).length;
  }

  private emit(): void {
    if (this.closed) return;
    this.publish({
      rows: [...this.peers.values()].map(({ row, meter }) => ({
        ...row,
        bps: row.status === "sending" ? meter.bps : 0,
      })),
      lobby: this.state,
      reason: this.reason,
      remaining: Math.max(0, this.live.room.deadline - Date.now()),
    });
  }

  connect(): void {
    if (this.closed) return;
    this.lobby?.dispose();
    const update = (state: SenderView["lobby"], reason = "") => {
      if (this.closed || this.lobby !== lobby) return;
      this.state = state;
      this.reason = reason;
      this.emit();
    };
    const lobby: BoxLobby = new BoxLobby({
      onReady: () => update("ready"),
      onReconnecting: () => update("retrying"),
      onReceiverJoined: (id) => {
        if (this.lobby === lobby && !this.closed) this.join(id);
      },
      onReceiverLeft: (id) => {
        if (this.lobby !== lobby) return;
        const peer = this.peers.get(id);
        if (peer?.row.status === "connecting") {
          peer.row.status = "left";
          peer.engine.dispose();
          this.emit();
        }
      },
      // A broken lobby does not invalidate a working direct transfer.
      onError: (reason) => update("offline", reason),
    });
    this.lobby = lobby;
    update("opening");
    try {
      lobby.connect(this.live.room.code, this.live.token);
    } catch {
      update("offline", "Could not reach the signaling service.");
    }
  }

  private join(id: string): void {
    const old = this.peers.get(id);
    if (old && (receiving(old.row) || old.row.status === "done")) return;
    old?.engine.dispose();
    const n = old?.row.n ?? ++this.counter;
    const row: ReceiverRow = {
      peer: id, n, name: PEER_NAMES[(this.offset + n - 1) % PEER_NAMES.length],
      status: "connecting", moved: 0, bps: 0, transport: null,
    };
    const current = (): boolean => !this.closed && this.peers.get(id) === peer && receiving(row);
    const stop = (status: "left" | "failed", error?: string) => {
      if (!current()) return;
      row.status = status;
      row.error = error;
      engine.dispose();
      this.emit();
    };
    const engine: BoxSender = new BoxSender({
      directOnly: this.live.room.directOnly,
      onJoined: () => {},
      onPeerJoined: () => {},
      onPeerLeft: () => stop("left"),
      onTransportChange: (mode) => { if (current()) row.transport = mode; },
      onTraffic: (bytes) => { if (current()) row.traffic = { ...bytes }; },
      onChannelOpen: (mode) => {
        if (!current() || row.status !== "connecting") return;
        row.status = "sending";
        row.transport = mode;
        this.emit();
        void engine.sendFiles(this.live.files).catch((err: unknown) =>
          stop("failed", err instanceof Error ? err.message : "The transfer failed."),
        );
      },
      onProgress: (bytes) => {
        if (!current()) return;
        row.moved = bytes;
        peer.meter.push(bytes);
      },
      onFileQueued: () => {},
      onFileDone: () => {},
      onConfirming: () => {
        if (!current()) return;
        row.confirming = true;
        this.emit();
      },
      onAllDone: () => {
        if (!current()) return;
        row.status = "done";
        row.confirming = false;
        row.moved = this.live.room.totalBytes;
        this.emit();
        // Keep the receipt channel briefly available for duplicate final ACKs.
        peer.release = setTimeout(() => engine.dispose(), 3500);
      },
      onError: (reason) => reason === "no-peer" ? stop("left") : stop("failed", reason),
    });
    const peer: Peer = { row, engine, meter: new SpeedMeter() };
    this.peers.set(id, peer);
    this.emit();
    void engine.connect(this.live.room.code, this.live.token, id).catch(() =>
      stop("failed", "Could not reach the signaling service."),
    );
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.lobby?.dispose();
    this.lobby = null;
    for (const peer of this.peers.values()) {
      if (peer.release) clearTimeout(peer.release);
      peer.engine.dispose();
    }
    this.peers.clear();
  }
}
