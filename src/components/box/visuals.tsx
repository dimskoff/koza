// SPDX-License-Identifier: MPL-2.0
"use client";

import {
  Archive,
  Check,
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
        className="kz-mono inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center gap-2 rounded-lg px-2 text-[13px] text-[var(--kz-ash)] hover:bg-white/[0.05] hover:text-[var(--kz-mist)]"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-label="Show session ID"
      >
        <Fingerprint className="size-[18px] text-[var(--kz-ash)]" aria-hidden />
        <span className="hidden sm:inline">{fingerprint.slice(0, 9)}</span>
      </button>
      {open && (
        <Dialog label="Session ID" onClose={() => setOpen(false)}>
          <div className="kz-edge m-auto w-full max-w-sm p-6">
            <h2 className="flex items-center gap-2 text-lg font-semibold"><Fingerprint className="size-5 text-[var(--kz-coral)]" aria-hidden /> Session ID</h2>
            <p className="kz-mono mt-3 select-all break-all text-sm">{fingerprint}</p>
            <p className="mt-3 text-sm leading-relaxed text-[var(--kz-ash)]">
              Compare this ID with the other person to identify the room. It is not a file checksum.
            </p>
            <button type="button" className="kz-neutral-btn mt-5 min-h-11 w-full cursor-pointer p-2 text-sm" onClick={() => setOpen(false)}>Close</button>
          </div>
        </Dialog>
      )}
    </>
  );
}

/** Native checkbox semantics, shared by both ends of a transfer. */
export const boxSwitchClass =
  "relative h-6 w-10 shrink-0 cursor-pointer appearance-none rounded-full bg-white/20 transition-colors " +
  "before:absolute before:left-1 before:top-1 before:size-4 before:rounded-full before:bg-white before:transition-transform " +
  "checked:bg-[var(--kz-coral)] checked:before:translate-x-4 checked:before:bg-[#211110] " +
  "disabled:cursor-not-allowed disabled:opacity-65 forced-colors:appearance-auto forced-colors:before:hidden";

export interface PanelFile {
  name: string;
  size: number;
  done: number;
  verified?: boolean;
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
  const single = files.length === 1;
  return (
    <div>
      <span className="sr-only" role="status">{allDone ? "All bytes received" : moved > 0 ? "Receiving files" : "Waiting for file data"}</span>
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <p className="text-[40px] font-semibold leading-none tracking-tight text-[var(--kz-mist)] tabular-nums sm:text-5xl">
          {allDone ? 100 : Math.floor(pct)}<span className="ml-0.5 text-2xl text-[var(--kz-coral)]">%</span>
        </p>
        <div className="ms-auto text-right">
          <p className="text-[15px] font-medium tabular-nums">
            {allDone ? "All bytes received" : etaMs > 0 ? `${fmtEta(etaMs)} left` : "Estimating time…"}
          </p>
          <p className="mt-0.5 text-[13px] tabular-nums text-[var(--kz-ash)]">
            {prettyPair(moved, total)}{bps > 0 && <> · {fmtSpeed(bps)}</>}
          </p>
        </div>
      </div>
      <Progress aria-label="Overall transfer progress" value={Math.min(100, pct)}
        className="mt-4 h-2.5 bg-white/10" indicatorClassName="rounded-full bg-none bg-[var(--kz-coral)] shadow-none" />
      {caption && <p className="mt-2 text-[13px] leading-5 text-[var(--kz-ash)]">{caption}</p>}

      <ul className="kz-scroll mt-4 max-h-60 divide-y divide-[var(--kz-hairline)] overflow-y-auto" aria-label="File progress">
        {files.map((f, i) => {
          const fPct = f.size > 0 ? Math.min(100, (f.done / f.size) * 100) : f.verified || allDone ? 100 : 0;
          return (
            <li key={`${f.name}-${i}`} className="flex items-center gap-3 py-2.5">
              <FileGlyph name={f.name} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <p title={f.name} dir="auto" className="min-w-0 text-[15px] font-medium [overflow-wrap:anywhere]">{f.name}</p>
                  <span className="text-[13px] text-[var(--kz-ash)] tabular-nums">
                    {f.verified ? (
                      <span className="flex items-center gap-1 text-emerald-300"><Check className="size-4" aria-hidden /> Verified</span>
                    ) : fPct === 100 ? doneLabel : single || !f.done ? prettySize(f.size) : `${Math.floor(fPct)}% · ${prettySize(f.done)}`}
                  </span>
                </div>
                <Progress aria-label={`Progress for ${f.name}, file ${i + 1}`} value={fPct}
                  className={single ? "sr-only" : "mt-2 h-1"}
                  indicatorClassName={f.verified ? "bg-none bg-emerald-400 shadow-none" : "bg-none bg-[var(--kz-coral)] shadow-none"} />
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const fileIcons = { image: ImageIcon, video: Film, audio: Music, archive: Archive, doc: FileText, file: FileIcon };

export function FileGlyph({ name }: { name: string }) {
  const category = fileCategory(name);
  const Glyph = fileIcons[category as keyof typeof fileIcons] ?? FileIcon;
  return (
    <span className="flex size-10 shrink-0 items-center justify-center rounded-[10px] bg-white/[0.065] text-[var(--kz-ash)]" aria-hidden>
      <Glyph className="size-5" strokeWidth={1.7} />
    </span>
  );
}
