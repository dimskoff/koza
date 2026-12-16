// SPDX-License-Identifier: MPL-2.0
"use client";

import {
  Archive,
  File as FileIcon,
  FileText,
  Film,
  Fingerprint,
  Image as ImageIcon,
  Music,
} from "lucide-react";
import { useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { fileCategory, fmtEta, fmtSpeed, prettyPair, prettySize } from "./lib";

/* ── PeerSpin — searching ring ───────────────────────────────── */
export function PeerSpin({ size = 16 }: { size?: number }) {
  return (
    <span
      className="kz-spin-fast inline-block shrink-0 rounded-full border-2 border-white/10 border-t-[var(--kz-coral)]"
      style={{ width: size, height: size }}
      role="img"
      aria-label="Searching"
    />
  );
}

/* ── ScanSweep — slim indeterminate bar under the search line ── */
export function ScanSweep({ width = 168 }: { width?: number }) {
  return (
    <span
      className="relative block h-[3px] overflow-hidden rounded-full bg-white/[0.06]"
      style={{ width }}
      aria-hidden="true"
    >
      <span className="kz-sweep absolute inset-y-0 left-0 w-1/3 rounded-full bg-gradient-to-r from-transparent via-[var(--kz-coral)] to-transparent" />
    </span>
  );
}

/* ── PeerAvatar — initial disc ───────────────────────────────── */
export function PeerAvatar({ name, size = 44 }: { name: string; size?: number }) {
  return (
    <span
      className="flex shrink-0 items-center justify-center rounded-full border border-[rgba(255,99,99,0.3)] bg-[rgba(255,99,99,0.06)]"
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <span
        className="kz-mono font-medium uppercase text-[var(--kz-coral)]"
        style={{ fontSize: size * 0.36 }}
      >
        {name.charAt(0)}
      </span>
    </span>
  );
}

/** Session identity is not proof of the contents of a file. */
export function FingerprintHover({ fingerprint }: { fingerprint: string }) {
  const [open, setOpen] = useState(false);
  if (!fingerprint) return null;
  return (
    <>
      <button
        type="button"
        className="kz-mono inline-flex items-center gap-1 rounded-md p-1 text-[11px] text-[var(--kz-ash)] hover:bg-white/[0.04] hover:text-[var(--kz-mist)]"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-label="Show session ID"
      >
        <Fingerprint className="h-4 w-4 text-[var(--kz-coral)]" />
        <span className="hidden sm:inline">{fingerprint.slice(0, 9)}</span>
      </button>
      {open && (
        <Dialog label="Session ID" onClose={() => setOpen(false)}>
          <div className="kz-key m-auto w-full max-w-sm p-5">
            <h2 className="text-sm font-medium">Session ID</h2>
            <p className="kz-mono mt-3 select-all break-all text-sm">{fingerprint}</p>
            <p className="mt-3 text-xs leading-relaxed text-[var(--kz-ash)]">
              Compare this ID with the other person to identify the room. It is not a file checksum.
            </p>
            <button type="button" className="kz-neutral-btn mt-4 w-full p-2 text-sm" onClick={() => setOpen(false)}>Close</button>
          </div>
        </Dialog>
      )}
    </>
  );
}

/* ── TransferPanel — one honest transfer readout ─────────────── */
export interface PanelFile {
  name: string;
  size: number;
  done: number;
}

export function TransferPanel({
  pct,
  moved,
  total,
  bps,
  etaMs,
  files,
  doneLabel = "done",
  caption,
}: {
  pct: number;
  moved: number;
  total: number;
  bps: number;
  etaMs: number;
  files: PanelFile[];
  doneLabel?: string;
  caption?: string;
}) {
  const allDone = pct >= 100;
  return (
    <div className="kz-inset overflow-hidden">
      <span className="sr-only" role="status">{allDone ? "All bytes received" : moved > 0 ? "Receiving files" : "Waiting for file data"}</span>
      <div className="px-4 pb-3.5 pt-4">
        <div className="flex items-baseline justify-between gap-3">
          <p className="kz-mono text-[28px] font-medium leading-none tracking-tight text-[var(--kz-mist)]">
            {allDone ? 100 : Math.floor(pct)}
            <span className="text-[14px] text-[var(--kz-smoke)]">%</span>
          </p>
          <p className="kz-mono text-right text-[11.5px] leading-relaxed text-[var(--kz-smoke)]">
            {prettyPair(moved, total)}
            {" · "}
            <span className="text-[var(--kz-ash)]">{fmtSpeed(bps)}</span>
            {" · "}
            {allDone ? (
              <span className="text-emerald-400">{doneLabel}</span>
            ) : etaMs > 0 ? (
              <span className="text-[var(--kz-ash)]">{fmtEta(etaMs)} left</span>
            ) : (
              "estimating…"
            )}
          </p>
        </div>
        <div className="mt-3">
          <Progress
            aria-label="Overall transfer progress"
            value={Math.min(100, pct)}
            className="h-1.5"
            indicatorClassName={
              allDone
                ? "bg-none bg-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.5)]"
                : undefined
            }
          />
        </div>
        {caption && (
          <p className="kz-mono mt-2.5 text-[10.5px] uppercase tracking-wider text-[var(--kz-smoke)]">
            {caption}
          </p>
        )}
      </div>

      {/* per-file progress */}
      <ul
        className="divide-y divide-[var(--kz-hairline)] border-t border-[var(--kz-hairline)]"
        aria-label="File progress"
      >
        {files.map((f, i) => {
          const fPct = f.size > 0 ? Math.min(100, (f.done / f.size) * 100) : allDone ? 100 : 0;
          const fDone = f.size > 0 ? fPct >= 100 : f.done > 0 || allDone;
          return (
            <li key={`${f.name}-${i}`} className="px-4 py-2.5">
              <div className="flex items-baseline justify-between gap-3">
                <p className="kz-mono truncate text-[12.5px] text-[var(--kz-mist)]">{f.name}</p>
                <p className="kz-mono shrink-0 text-[11px] text-[var(--kz-smoke)]">
                  {fDone ? (
                    <span className="text-emerald-400">{doneLabel}</span>
                  ) : f.done > 0 ? (
                    `${Math.floor(fPct)}% · ${prettySize(f.done)}`
                  ) : (
                    prettySize(f.size)
                  )}
                </p>
              </div>
              <div className="mt-1.5">
                <Progress
                  aria-label={`Progress for ${f.name}, file ${i + 1}`}
                  value={fPct}
                  className="h-1"
                  indicatorClassName={
                    fDone ? "bg-none bg-emerald-400 shadow-none" : "shadow-none"
                  }
                />
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/* ── file glyph by extension ─────────────────────────────────── */
export function FileGlyph({ name }: { name: string }) {
  const cat = fileCategory(name);
  const cls =
    "flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[var(--kz-hairline)] bg-white/[0.04]";
  if (cat === "image")
    return (
      <span className={cls} aria-hidden="true">
        <ImageIcon className="h-4 w-4 text-[var(--kz-coral)]" />
      </span>
    );
  if (cat === "video")
    return (
      <span className={cls} aria-hidden="true">
        <Film className="h-4 w-4 text-[var(--kz-ash)]" />
      </span>
    );
  if (cat === "audio")
    return (
      <span className={cls} aria-hidden="true">
        <Music className="h-4 w-4 text-[var(--kz-ash)]" />
      </span>
    );
  if (cat === "archive")
    return (
      <span className={cls} aria-hidden="true">
        <Archive className="h-4 w-4 text-[var(--kz-ash)]" />
      </span>
    );
  if (cat === "doc")
    return (
      <span className={cls} aria-hidden="true">
        <FileText className="h-4 w-4 text-[var(--kz-ash)]" />
      </span>
    );
  return (
    <span className={cls} aria-hidden="true">
      <FileIcon className="h-4 w-4 text-[var(--kz-ash)]" />
    </span>
  );
}
