// SPDX-License-Identifier: MPL-2.0
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import contract from "../../../server/contract.json" with { type: "json" };

// The 12 byte frame header must fit in the common 64 KiB SCTP message limit.
export const CHUNK_SIZE = 64 * 1024 - 12;
export const MAX_IN_FLIGHT = 20 * 1024 * 1024;
export const MAX_FILES = contract.maxFilesPerRoom;
const COMPACT_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_CHUNKS = Math.ceil(MAX_IN_FLIGHT / CHUNK_SIZE);
export const chunkCountOf = (size: number) => Math.ceil(size / CHUNK_SIZE);
export type FileMeta = Readonly<{ name: string; size: number }>;

export function freezeManifest(files: readonly FileMeta[]): readonly FileMeta[] {
  if (!Array.isArray(files) || !files.length || files.length > MAX_FILES) {
    throw new Error("Invalid number of files in the offer.");
  }
  let total = 0;
  return Object.freeze(files.map((file: FileMeta) => {
    if (!file || typeof file.name !== "string" || !file.name.trim() || file.name.length > contract.maxFileNameLength ||
        file.name === "." || file.name === ".." || /[\\/\p{Cc}\p{Cs}]/u.test(file.name) ||
        !Number.isSafeInteger(file.size) || file.size < 0 || chunkCountOf(file.size) > 0x100000000 ||
        !Number.isSafeInteger(total + file.size)) {
      throw new Error("Invalid file name or size in the offer.");
    }
    total += file.size;
    return Object.freeze({ name: file.name, size: file.size });
  }));
}

export class ContentDigest {
  private hash = sha256.create();
  update(data: ArrayBuffer): void {
    this.hash.update(new Uint8Array(data));
  }
  finish(): string {
    return "sha256-v1:" + bytesToHex(this.hash.digest());
  }
}

export interface VerifiedFile extends FileMeta {
  type: string;
  blob: Blob;
  digest: string;
  saved: boolean;
}

// Direct writes are staged by the browser until close() commits the verified
// file. A cancelled or failed transfer aborts without replacing existing data.
export interface FileSink {
  write(bytes: ArrayBuffer): Promise<void>;
  commit(): Promise<Blob>;
  abort(): Promise<void>;
}

async function writeToDisk<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof DOMException && error.name === "QuotaExceededError") {
      throw new Error("Not enough storage to save this file. Free up space or choose another destination, then try again.");
    }
    throw error;
  }
}

export async function diskSink(handle: FileSystemFileHandle): Promise<FileSink> {
  const stream = await writeToDisk(() => handle.createWritable());
  return {
    write: (bytes) => writeToDisk(() => stream.write(bytes)),
    async commit() {
      await writeToDisk(() => stream.close());
      return handle.getFile();
    },
    abort: () => stream.abort(),
  };
}

export class IncomingFile {
  readonly expected: number;
  readonly name: string;
  readonly size: number;
  type = "application/octet-stream";
  metaReady = false;
  endSeen = false;
  finalized = false;
  readonly chunksMap = new Map<number, ArrayBuffer>();
  nextSeq = 0;
  maxSeq = -1;
  received = 0;
  lastChunkAt = Date.now();
  lastNackAt = 0;
  private digest = new ContentDigest();
  private expectedDigest?: string;
  private parts: Blob[] = [];
  private batch: ArrayBuffer[] = [];
  private batchBytes = 0;
  private writing = false;
  private aborted = false;
  private sink?: FileSink;

  constructor(meta: FileMeta, sink?: FileSink) {
    this.name = meta.name;
    this.size = meta.size;
    this.expected = chunkCountOf(this.size);
    this.sink = sink;
  }

  start(frame: Record<string, unknown>): void {
    if (frame.version !== 2 || frame.chunkSize !== CHUNK_SIZE ||
        frame.name !== this.name || frame.size !== this.size || frame.chunks !== this.expected) {
      throw new Error("File metadata differs from the accepted offer. Reopen the link with an up-to-date sender.");
    }
    const mime = typeof frame.mimeType === "string" ? frame.mimeType : "application/octet-stream";
    if (this.metaReady && mime !== this.type) throw new Error("File metadata changed.");
    this.type = mime;
    this.metaReady = true;
  }

  end(frame: Record<string, unknown>): void {
    if (frame.chunks !== this.expected || typeof frame.digest !== "string" ||
        !/^sha256-v1:[0-9a-f]{64}$/.test(frame.digest) ||
        (this.expectedDigest && frame.digest !== this.expectedDigest)) {
      throw new Error("Invalid file checksum or chunk count.");
    }
    this.expectedDigest = frame.digest;
    this.endSeen = true;
  }

  // Data can overtake the start frame. Validate against the accepted manifest
  // immediately, but do not write until the matching start has been checked.
  enqueue(seq: number, bytes: ArrayBuffer): void {
    if (!Number.isSafeInteger(seq) || seq < 0 || seq >= this.expected ||
        bytes.byteLength !== Math.min(this.size - seq * CHUNK_SIZE, CHUNK_SIZE)) {
      throw new Error("File block does not match the advertised length.");
    }
    if (seq < this.nextSeq || this.chunksMap.has(seq) || this.finalized || this.aborted) return;
    if (seq - this.nextSeq >= MAX_PENDING_CHUNKS) return;
    this.chunksMap.set(seq, bytes);
    this.maxSeq = Math.max(this.maxSeq, seq);
  }

  // ACK only the contiguous prefix consumed by the output, not queued bytes.
  // Leaving the current chunk in the map also deduplicates in-flight writes.
  async drain(onProgress: (delta: number) => void): Promise<VerifiedFile | undefined> {
    if (!this.metaReady || this.writing || this.aborted || this.finalized) return;
    this.writing = true;
    try {
      while (this.chunksMap.has(this.nextSeq)) {
        const part = this.chunksMap.get(this.nextSeq)!;
        this.digest.update(part);
        if (this.sink) {
          await this.sink.write(part);
          if (this.aborted) return;
        } else {
          this.batch.push(part);
          this.batchBytes += part.byteLength;
          if (this.batchBytes >= COMPACT_BYTES) this.compact();
        }
        this.chunksMap.delete(this.nextSeq++);
        this.received += part.byteLength;
        this.lastChunkAt = Date.now();
        onProgress(part.byteLength);
        if (this.aborted) return;
      }
      if (!this.endSeen || this.nextSeq !== this.expected) return;
      const digest = this.digest.finish();
      if (this.received !== this.size || digest !== this.expectedDigest) {
        throw new Error("File verification failed. Please retry the transfer.");
      }
      this.finalized = true;
      this.compact();
      const blob = this.sink ? await this.sink.commit() : new Blob(this.parts, { type: this.type });
      this.parts = [];
      if (this.aborted) return;
      if (blob.size !== this.size) throw new Error("The received file has the wrong size.");
      return { blob, name: this.name, type: this.type, size: this.size, saved: !!this.sink, digest };
    } finally {
      this.writing = false;
    }
  }

  private compact(): void {
    if (!this.batch.length) return;
    this.parts.push(new Blob(this.batch));
    this.batch = [];
    this.batchBytes = 0;
  }

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    this.chunksMap.clear();
    this.batch = [];
    this.parts = [];
    void this.sink?.abort().catch(() => { /* already closed or failed */ });
  }
}
