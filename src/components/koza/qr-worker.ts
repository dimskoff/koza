// SPDX-License-Identifier: MPL-2.0
import qrcode from "qrcode-generator";

qrcode.stringToBytes = qrcode.stringToBytesFuncs["UTF-8"];

self.onmessage = ({ data }: MessageEvent<unknown>) => {
  try {
    if (typeof data !== "string" || !data || data.length > 2048) throw new Error("Invalid QR text");
    const qr = qrcode(0, "M");
    qr.addData(data);
    qr.make();
    const modules = qr.getModuleCount();
    const quiet = 4;
    const square: string[] = [];
    for (let y = 0; y < modules; y++) {
      for (let x = 0; x < modules; x++) {
        if (qr.isDark(y, x)) square.push(`M${x + quiet} ${y + quiet}h1v1h-1z`);
      }
    }
    self.postMessage({ grid: modules + quiet * 2, path: square.join("") });
  } catch {
    self.postMessage({ error: "Could not generate the QR code." });
  }
};
