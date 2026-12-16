// SPDX-License-Identifier: MPL-2.0
/* box — client-side transfer helpers & metrics */
import { roomUrlOf } from "@/lib/site";

export interface BoxFile {
  id: string;
  name: string;
  size: number;
  type: string;
}

export function shortLinkOf(code: string): string {
  return roomUrlOf(code);
}

export function prettySize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "-";
  if (ms < 1) return "<1 ms";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
}

/* human speed: 18.1 MiB/s · 940 KiB/s · 1.2 GiB/s */
export function fmtSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "—";
  const mb = 1024 * 1024;
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} B/s`;
  if (bytesPerSec < mb) return `${(bytesPerSec / 1024).toFixed(0)} KiB/s`;
  if (bytesPerSec < 1024 * mb) return `${(bytesPerSec / mb).toFixed(1)} MiB/s`;
  return `${(bytesPerSec / (1024 * mb)).toFixed(2)} GiB/s`;
}

/* compact pair for metric cells: "5.1 / 60.0 MiB" */
export function prettyPair(moved: number, total: number): string {
  const mb = 1024 * 1024;
  let scale = 1;
  let digits = 0;
  if (total >= 1024 * mb) {
    scale = 1024 * mb;
    digits = 2;
  } else if (total >= mb) {
    scale = mb;
    digits = 1;
  } else if (total >= 1024) {
    scale = 1024;
    digits = 1;
  }
  const unit =
    scale === 1024 * mb ? " GiB" : scale === mb ? " MiB" : scale === 1024 ? " KiB" : " B";
  return `${(moved / scale).toFixed(digits)} / ${(total / scale).toFixed(digits)}${unit}`;
}

/* human eta: 40s · 2m 40s · 1h 04m · — */
export function fmtEta(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${Math.max(1, s)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, "0")}m`;
}

export { SpeedMeter } from "./transfer-metrics";

export const PEER_NAMES = [
  "atlas",
  "vireo",
  "nomad",
  "kestrel",
  "lumen",
  "sable",
  "orion",
  "ember",
  "drift",
  "quill",
];

/* "nomad" → "Nomad" */
export const peerLabel = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

export function fileCategory(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "heic", "avif"].includes(ext)) return "image";
  if (["mp4", "mov", "webm", "avi", "mkv"].includes(ext)) return "video";
  if (["mp3", "wav", "flac", "ogg", "m4a"].includes(ext)) return "audio";
  if (["zip", "rar", "7z", "tar", "gz", "dmg", "iso"].includes(ext)) return "archive";
  if (["pdf", "doc", "docx", "txt", "md", "ppt", "pptx", "xls", "xlsx"].includes(ext)) return "doc";
  return "file";
}
