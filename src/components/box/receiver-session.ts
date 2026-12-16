// SPDX-License-Identifier: MPL-2.0
import { BoxReceiver, saveBlob, type TrafficStats, type TransportMode } from "./webrtc";
import { failureMessage, inspectRoom, RoomError, type RoomAccess, type RoomOffer } from "./room-api";
import { diskSink, type FileSink, type VerifiedFile } from "./transfer-integrity";
import { SpeedMeter } from "./transfer-metrics";
import { atRoomExpiry } from "./room-lifetime";

const WAIT_FOR_SENDER_MS = 30_000;
const CHECK_SENDER_MS = 4_000;
const CONNECT_MS = 30_000;

type Stage = "linking" | "not-found" | "offer" | "unlocking" | "preparing" | "connecting"
  | "receiving" | "confirming" | "done" | "error" | "cancelled";

type SavePicker = (options: { suggestedName: string }) => Promise<FileSystemFileHandle>;

function picker(): SavePicker | undefined {
  return typeof window === "undefined" ? undefined
    : (window as Window & { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
}

export type StorageChoice = "download" | "review" | "disk";
export type ReceivedFile = VerifiedFile & { index: number };

export interface ReceiverView {
  stage: Stage;
  offer: RoomOffer | null;
  waiting: boolean;
  canWrite: boolean;
  error: string;
  transport: TransportMode | null;
  traffic: TrafficStats | null;
  progress: Readonly<Record<number, number>>;
  received: readonly ReceivedFile[];
  speed: number;
  elapsed: number;
  downloadRequested: boolean;
}

const initial: ReceiverView = {
  stage: "linking", offer: null, waiting: false, canWrite: false, error: "",
  transport: null, traffic: null, progress: {}, received: [],
  speed: 0, elapsed: 0, downloadRequested: false,
};

/** Only the current generation can publish an event. A retry or a terminal
 * state invalidates pending I/O before disposing the previous session. */
export class ReceiverSession {
  private view = initial;
  private listeners = new Set<() => void>();
  private generation = 0;
  private abort?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private cancelExpiry?: () => void;
  private clock?: ReturnType<typeof setInterval>;
  private engine?: BoxReceiver;
  private access?: RoomAccess;
  private code: string;

  constructor(code: string) { this.code = code.toUpperCase(); }

  snapshot = (): ReceiverView => this.view;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(patch: Partial<ReceiverView>): void {
    this.view = { ...this.view, ...patch };
    this.listeners.forEach((notify) => notify());
  }

  private release(): void {
    this.generation++;
    this.abort?.abort();
    this.abort = undefined;
    clearTimeout(this.timer);
    this.cancelExpiry?.();
    this.cancelExpiry = undefined;
    clearInterval(this.clock);
    this.engine?.dispose();
    this.engine = undefined;
    this.access = undefined;
  }

  dispose = (): void => {
    this.release();
    this.view = initial;
  };

  private watchExpiry(id: number, offer: RoomOffer) {
    this.cancelExpiry?.();
    this.cancelExpiry = atRoomExpiry(offer.deadline, () => {
      if (this.generation !== id) return;
      this.release();
      this.update({ stage: "not-found", offer: null, waiting: false, speed: 0 });
    });
  }

  cancel = (): void => {
    this.release();
    this.update({ stage: "cancelled", waiting: false, error: "", speed: 0 });
  };

  probe = (): void => {
    this.release();
    this.update(initial);
    void this.lookup(this.generation, performance.now() + WAIT_FOR_SENDER_MS);
  };

  unlock = (password: string): void => {
    if (this.view.stage !== "offer" || !this.view.offer?.locked || !password.trim()) return;
    this.release();
    this.watchExpiry(this.generation, this.view.offer);
    this.update({ stage: "unlocking", error: "" });
    void this.lookup(this.generation, performance.now() + WAIT_FOR_SENDER_MS, password.trim());
  };

  private async lookup(id: number, until: number, password?: string): Promise<void> {
    this.abort = new AbortController();
    try {
      const access = await inspectRoom(this.code, this.abort.signal, password);
      if (id !== this.generation) return;
      this.access = access;
      const offer = access.room;
      this.watchExpiry(id, offer);
      const waiting = !offer.online && !offer.reserved && performance.now() < until;
      this.update({ stage: "offer", offer, waiting, error: "", canWrite: !!picker() });
      if (waiting) {
        this.timer = setTimeout(() => {
          if (this.generation !== id) return;
          if (performance.now() >= until) {
            this.update({ waiting: false });
          } else {
            void this.lookup(id, until);
          }
        }, Math.min(CHECK_SENDER_MS, Math.max(0, until - performance.now())));
      } else if (access.tokenExpiresAt) {
        this.timer = setTimeout(() => {
          if (this.generation === id) this.probe();
        }, Math.max(0, access.tokenExpiresAt - Date.now()));
      }
    } catch (error) {
      if (id !== this.generation) return;
      if (error instanceof RoomError && (error.status === 404 || error.status === 410)) {
        this.update({ stage: "not-found", offer: null, waiting: false });
      } else if (password !== undefined && error instanceof RoomError && [401, 403].includes(error.status)) {
        this.update({ stage: "offer", error: "Wrong password. Try again." });
      } else {
        this.update({ stage: "error", waiting: false, error: failureMessage(error) });
      }
    }
  }

  start = async (choice: StorageChoice, directOnly: boolean): Promise<void> => {
    const access = this.access;
    if (this.view.stage !== "offer" || !access) return;
    const offer = access.room;
    if (offer.locked || offer.reserved || !offer.online || !offer.files.length) return;
    if ((offer.directOnly || directOnly) && typeof RTCPeerConnection !== "function") return;
    if (offer.deadline <= Date.now()) return this.probe();
    if (access.tokenExpiresAt && Date.now() >= access.tokenExpiresAt) return this.probe();

    this.release();
    const id = this.generation;
    this.watchExpiry(id, offer);
    this.update({ stage: "preparing", error: "" });
    let sink: FileSink | undefined;
    try {
      if (choice === "disk") {
        const save = picker();
        if (!save || offer.files.length !== 1) throw new Error("Direct saving is unavailable in this browser.");
        const handle = await save.call(window, { suggestedName: offer.files[0].name });
        if (id !== this.generation) return;
        sink = await diskSink(handle);
        if (id !== this.generation || (access.tokenExpiresAt && Date.now() >= access.tokenExpiresAt)) {
          await sink.abort();
          if (id === this.generation) this.probe();
          return;
        }
      }
      this.join(id, access, choice, directOnly, sink);
    } catch (error) {
      if (id !== this.generation) return;
      if (sink && !this.engine) void sink.abort().catch(() => { /* already closed */ });
      if (error instanceof DOMException && error.name === "AbortError") {
        this.probe();
      } else {
        this.release();
        this.update({ stage: "error", error: failureMessage(error) });
      }
    }
  };

  private join(id: number, access: RoomAccess, choice: StorageChoice, directOnly: boolean, sink?: FileSink): void {
    const offer = access.room;
    const meter = new SpeedMeter();
    const progress: Record<number, number> = {};
    let moved = 0;
    const current = () => this.generation === id;
    const fail = (reason: string) => {
      if (!current()) return;
      this.release();
      this.update({ stage: "error", error: reason, speed: 0, elapsed: meter.duration, progress: { ...progress } });
    };
    this.update({ stage: "connecting" });
    this.timer = setTimeout(() => fail("No file data arrived. Check that the sender is still online."), CONNECT_MS);
    this.clock = setInterval(() => {
      if (current()) this.update({ elapsed: meter.elapsed(), speed: meter.bps, progress: { ...progress } });
    }, 250);

    const engine = new BoxReceiver({
      manifest: offer.files,
      directOnly: directOnly || offer.directOnly,
      sink,
      onJoined: () => {},
      onPeerLeft: () => fail("The sender disconnected before the transfer was confirmed."),
      onChannelOpen: (mode) => { if (current() && mode) this.update({ transport: mode }); },
      onTraffic: (stats) => { if (current()) this.update({ traffic: { ...stats } }); },
      onFileStart: () => {
        if (!current()) return;
        clearTimeout(this.timer);
        this.update({ stage: "receiving" });
      },
      onProgress: (index, bytes) => {
        if (!current()) return;
        moved += bytes - (progress[index] ?? 0);
        progress[index] = bytes;
        meter.push(moved);
      },
      onFileDone: (index, file) => {
        if (!current()) return;
        progress[index] = file.size;
        this.update({ received: [...this.view.received, { ...file, index }], progress: { ...progress } });
      },
      onConfirming: () => {
        if (!current()) return;
        clearInterval(this.clock);
        this.update({ stage: "confirming", speed: 0, elapsed: meter.duration });
      },
      onAllDone: () => {
        if (!current()) return;
        const files = this.view.received;
        if (files.length !== offer.fileCount || moved !== offer.totalBytes) {
          fail("The complete offer could not be verified.");
          return;
        }
        this.release();
        let downloadRequested = false;
        if (choice === "download" && files.length === 1) {
          try {
            saveBlob(files[0].blob, files[0].name);
            downloadRequested = true;
          } catch { /* the manual Save button remains available */ }
        }
        this.update({ stage: "done", speed: 0, elapsed: meter.duration, progress: { ...progress }, downloadRequested });
      },
      onError: (reason) => fail(reason),
    });
    this.engine = engine;
    void engine.connect(this.code, access.receiverToken).catch(() => fail("Could not reach the signaling service."));
  }
}
