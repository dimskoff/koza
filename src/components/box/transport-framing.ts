// SPDX-License-Identifier: MPL-2.0
import type { Frame } from "./transport-socket";

// Keep the v2 file header/sequence, SHA and retry offsets identical on RTC
// and WebSocket. A smaller SCTP message limit affects only this DC envelope.
export const BLOCK_LIMIT = 64 * 1024;
const FRAGMENT_MAGIC = 0x4b5a4631; // KZF1
const HEADER = 12; // magic, original frame length, offset (little endian)
const MIN_LIMIT = 128; // bound overhead, and leave room for sizing messages

function validLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= MIN_LIMIT && value <= BLOCK_LIMIT;
}

export function messageLimit(value?: number): number {
  // SCTP reports zero or Infinity when there is no negotiated limit.
  if (value === undefined || value === 0 || value === Infinity) return BLOCK_LIMIT;
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, BLOCK_LIMIT) : 0;
}

/** One receiver offer and one sender selection per ordered, reliable channel.
 * A v2-only peer simply ignores the optional JSON message. Until negotiated,
 * only native v2 blocks are legal. Never change envelopes during a retry. */
export class DcFraming {
  private selected?: number;
  private legacy = false;
  private partial?: Uint8Array<ArrayBuffer>;
  private offset = 0;

  constructor(private readonly role: "sender" | "receiver", private readonly local: number) {}

  get waiting(): boolean { return this.role === "sender" && !this.legacy && this.selected === undefined; }

  get offer(): Frame | undefined {
    if (this.role === "receiver" && validLimit(this.local)) {
      return { type: "dc-framing", v: 1, limit: this.local };
    }
  }

  useLegacy(): void { if (this.selected === undefined) this.legacy = true; }

  negotiate(msg: Frame): Frame | undefined {
    if (this.legacy || this.selected !== undefined || msg.type !== "dc-framing" || msg.v !== 1 ||
        !validLimit(msg.limit) || !validLimit(this.local)) return;
    const size = Math.min(this.local, msg.limit);
    if (this.role === "sender") {
      if (msg.size !== undefined) return;
      this.selected = size;
      return { type: "dc-framing", v: 1, limit: this.local, size };
    }
    if (msg.size === size) this.selected = size;
  }

  /** Include every envelope header in the queue reservation, never in the
   * user-facing file byte count. Return zero if no compatible frame fits. */
  wireBytes(length: number, current: number): number {
    if (this.waiting || length <= 0 || length > BLOCK_LIMIT) return 0;
    const size = this.selected ?? this.local;
    if (length <= size && length <= current) return length;
    if (!this.selected || size > current || length <= size) return 0;
    return length + Math.ceil(length / (size - HEADER)) * HEADER;
  }

  write(frame: Uint8Array<ArrayBuffer>, send: (bytes: Uint8Array<ArrayBuffer>) => void): void {
    if (!this.selected || frame.byteLength <= this.selected) return send(frame);
    const step = this.selected - HEADER;
    for (let offset = 0; offset < frame.byteLength; offset += step) {
      const part = frame.subarray(offset, offset + step);
      const packet = new Uint8Array(HEADER + part.byteLength);
      const view = new DataView(packet.buffer);
      view.setUint32(0, FRAGMENT_MAGIC, true);
      view.setUint32(4, frame.byteLength, true);
      view.setUint32(8, offset, true);
      packet.set(part, HEADER);
      send(packet);
    }
  }

  /** SCTP delivers this channel in order, so only one logical block can be
   * incomplete. No partial data is exposed to file integrity or progress. */
  read(data: ArrayBuffer): ArrayBuffer | undefined {
    const view = new DataView(data);
    if (data.byteLength < HEADER || data.byteLength > BLOCK_LIMIT) throw new Error("Invalid DC frame length");
    if (view.getUint32(0, true) !== FRAGMENT_MAGIC) {
      if (this.partial || (this.selected && data.byteLength > this.selected)) {
        throw new Error("Unexpected native DC block");
      }
      this.useLegacy();
      return data;
    }
    const size = this.selected;
    const length = view.getUint32(4, true);
    const offset = view.getUint32(8, true);
    if (!size || length <= size || length > BLOCK_LIMIT || offset !== this.offset ||
        (this.partial && this.partial.byteLength !== length) ||
        data.byteLength !== HEADER + Math.min(size - HEADER, length - offset)) {
      throw new Error("Invalid DC fragment");
    }
    this.partial ??= new Uint8Array(length);
    this.partial.set(new Uint8Array(data, HEADER), offset);
    this.offset += data.byteLength - HEADER;
    if (this.offset === length) {
      const completed = this.partial.buffer;
      this.partial = undefined;
      this.offset = 0;
      return completed;
    }
  }
}
