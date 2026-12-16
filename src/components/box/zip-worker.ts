// SPDX-License-Identifier: MPL-2.0
import { buildZip, type ZipEntry } from "./zip";

self.onmessage = async ({ data }: MessageEvent<ZipEntry[]>) => {
  try {
    const blob = await buildZip(data, {
      onProgress: (progress) => self.postMessage({ progress }),
    });
    self.postMessage({ blob });
  } catch {
    self.postMessage({ error: "Could not read all the files for this archive." });
  }
};
