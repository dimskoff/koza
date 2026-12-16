// SPDX-License-Identifier: MPL-2.0
const WINDOW_MS = 2500;

/** Monotonic, byte-based samples. A stale non-zero rate must never imply progress. */
export class SpeedMeter {
  private samples: { t: number; bytes: number }[] = [];
  private firstByteAt?: number;
  private lastByteAt?: number;
  private lastBytes = 0;
  private smoothed = 0;

  push(totalBytes: number, now = performance.now()): number {
    if (totalBytes <= this.lastBytes) return this.rate(now);
    if (this.lastByteAt !== undefined && now - this.lastByteAt >= WINDOW_MS) {
      this.samples = [];
      this.smoothed = 0;
    }
    this.firstByteAt ??= now;
    this.lastByteAt = now;
    this.lastBytes = totalBytes;
    const tail = this.samples.at(-1);
    // Bound the meter to roughly 50 samples even on a very fast local link.
    if (tail && now - tail.t < 50 && this.samples.length > 1) {
      tail.bytes = totalBytes;
    } else {
      this.samples.push({ t: now, bytes: totalBytes });
    }
    while (this.samples.length > 1 && now - this.samples[0].t >= WINDOW_MS) {
      this.samples.shift();
    }
    const first = this.samples[0];
    const dt = now - first.t;
    if (dt >= 250) {
      const rate = ((totalBytes - first.bytes) * 1000) / dt;
      this.smoothed = this.smoothed ? this.smoothed * 0.68 + rate * 0.32 : rate;
    }
    return this.smoothed;
  }

  rate(now = performance.now()): number {
    if (this.lastByteAt === undefined || now - this.lastByteAt >= WINDOW_MS) return 0;
    return this.smoothed;
  }

  get bps(): number { return this.rate(); }

  elapsed(now = performance.now()): number {
    return this.firstByteAt === undefined ? 0 : Math.max(0, now - this.firstByteAt);
  }

  get duration(): number {
    return this.lastByteAt === undefined ? 0 : this.elapsed(this.lastByteAt);
  }
}
