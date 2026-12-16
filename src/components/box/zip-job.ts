// SPDX-License-Identifier: MPL-2.0
import { buildZip, type ZipEntry, type ZipOptions } from "./zip";

/** CRC reads can take seconds on large files. Cancellation terminates the
 * worker rather than waiting for its current file or the entire ZIP. */
export async function zipInBackground(files: ZipEntry[], options: ZipOptions): Promise<Blob> {
  const { signal, onProgress } = options;
  signal?.throwIfAborted();
  if (typeof Worker === "undefined" || files.reduce((n, file) => n + file.blob.size, 0) < 1024 * 1024) {
    return buildZip(files, options);
  }
  const worker = new Worker(new URL("./zip-worker.ts", import.meta.url), { type: "module" });
  return new Promise<Blob>((resolve, reject) => {
    const stop = () => {
      signal?.removeEventListener("abort", cancel);
      worker.terminate();
    };
    const cancel = () => { stop(); reject(signal?.reason); };
    const fail = () => { stop(); reject(new Error("Could not build the archive. Save the files individually.")); };
    signal?.addEventListener("abort", cancel, { once: true });
    worker.onerror = fail;
    worker.onmessageerror = fail;
    worker.onmessage = ({ data }) => {
      if (data.blob instanceof Blob) {
        stop();
        resolve(data.blob);
      } else if (typeof data.progress === "number") {
        onProgress?.(data.progress);
      } else {
        fail();
      }
    };
    try {
      worker.postMessage(files);
    } catch { fail(); }
  });
}
