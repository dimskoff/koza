// SPDX-License-Identifier: MPL-2.0
/* Minimal dependency-free ZIP writer (STORE, no compression).
 *
 * Received files are usually already compressed (archives, media), so
 * storing them is fast and costs nothing. The archive is assembled as a Blob
 * of references to the original blobs — no extra copy of the file data is
 * held in memory, only the small headers. Limited to classic ZIP (< 4 GiB per
 * file and in total); callers check `canZip` first. */

const ZIP_LIMIT = 0xffffffff;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export interface ZipEntry { name: string; blob: Blob }
export interface ZipOptions {
  signal?: AbortSignal;
  onProgress?(fraction: number): void;
}

async function crc32(blob: Blob, consumed: (delta: number) => void, signal?: AbortSignal): Promise<number> {
  let crc = 0xffffffff;
  const reader = blob.stream().getReader();
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      for (let i = 0; i < value.length; i++) {
        crc = CRC_TABLE[(crc ^ value[i]) & 0xff] ^ (crc >>> 8);
      }
      consumed(value.length);
    }
  } finally {
    if (signal?.aborted) await reader.cancel();
    reader.releaseLock();
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(d: Date): { time: number; date: number } {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

// Compare the names actually written, not the originals. Use portable names
// on case-insensitive, Unicode-normalizing and Windows filesystems.
export function uniqueNames(names: string[]): string[] {
  const used = new Set<string>();
  const encoder = new TextEncoder();
  return names.map((raw) => {
    let name = Array.from(raw.normalize("NFC"), (c) =>
      c.charCodeAt(0) < 32 || /[<>:"/\\|?*]/.test(c) ? "_" : c,
    ).join("").trim().replace(/[. ]+$/, "") || "file";
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = "_" + name;
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 && name.length - dot <= 32 ? name.slice(dot) : "";
    const stem = Array.from(ext ? name.slice(0, dot) : name);
    for (let n = 0; ; n++) {
      const suffix = n ? " (" + n + ")" + ext : ext;
      while (stem.length && encoder.encode(stem.join("") + suffix).length > 255) stem.pop();
      const candidate = (stem.join("") || "file") + suffix;
      const key = candidate.toLowerCase().normalize("NFC");
      if (!used.has(key)) {
        used.add(key);
        return candidate;
      }
    }
  });
}

export function canZip(files: readonly { blob: Blob }[]): boolean {
  // Classic ZIP: two headers and two UTF-8 filenames (<=255 bytes) per entry.
  const total = files.reduce((a, f) => a + f.blob.size + 30 + 46 + 2 * 255, 22);
  return files.length > 0 && files.length < 65535 && total < ZIP_LIMIT;
}

export async function buildZip(files: readonly ZipEntry[], options: ZipOptions = {}): Promise<Blob> {
  const { signal, onProgress } = options;
  signal?.throwIfAborted();
  if (!canZip(files)) throw new Error("Too large for a classic ZIP archive.");
  const total = files.reduce((n, file) => n + file.blob.size, 0);
  let read = 0;
  let previous = 0;
  const consumed = (delta: number) => {
    read += delta;
    const fraction = read / total;
    if (fraction - previous >= 0.01) {
      previous = fraction;
      onProgress?.(fraction);
    }
  };
  const enc = new TextEncoder();
  const names = uniqueNames(files.map((f) => f.name));
  const { time, date } = dosDateTime(new Date());
  const parts: BlobPart[] = [];
  const central: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;

  for (let i = 0; i < files.length; i++) {
    const nameBytes = new Uint8Array(enc.encode(names[i]));
    const { blob } = files[i];
    const crc = await crc32(blob, consumed, signal);
    signal?.throwIfAborted();
    const size = blob.size;

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true); // version needed
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint16(8, 0, true); // STORE
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, size, true);
    local.setUint32(22, size, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true);
    parts.push(local.buffer, nameBytes, blob);

    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true); // version made by
    cd.setUint16(6, 20, true);
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(10, 0, true);
    cd.setUint16(12, time, true);
    cd.setUint16(14, date, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, size, true);
    cd.setUint32(24, size, true);
    cd.setUint16(28, nameBytes.length, true);
    cd.setUint32(42, offset, true);
    const entry = new Uint8Array(46 + nameBytes.length);
    entry.set(new Uint8Array(cd.buffer), 0);
    entry.set(nameBytes, 46);
    central.push(entry);

    offset += 30 + nameBytes.length + size;
  }

  const cdSize = central.reduce((a, c) => a + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);

  onProgress?.(1);
  return new Blob([...parts, ...central, end.buffer], { type: "application/zip" });
}
