// SPDX-License-Identifier: MPL-2.0
"use client";

import { useEffect, useMemo, useSyncExternalStore } from "react";
import { ArrowRight, Hash, RotateCcw, Timer, TriangleAlert, X } from "lucide-react";
import { KozaToaster } from "../KozaToaster";
import { switchTo, useTransferGuard } from "../transition";
import { BoxFooter, BoxNav } from "./Sections";
import { FingerprintHover, PeerSpin, TransferPanel } from "./visuals";
import { TransportBadge } from "./TransportBadge";
import { fmtDuration } from "./lib";
import { ReceiverSession, type ReceiverView } from "./receiver-session";
import { RoomOfferPanel } from "./RoomOfferPanel";
import { ReceivedFiles } from "./ReceivedFiles";

const headings: Record<ReceiverView["stage"], string> = {
  linking: "Opening line",
  "not-found": "Line closed",
  offer: "Ready to receive",
  unlocking: "Unlocking room",
  preparing: "Preparing transfer",
  connecting: "Connecting to sender",
  receiving: "Receiving files",
  confirming: "Confirming receipt",
  done: "Transfer complete",
  error: "Transfer interrupted",
  cancelled: "Transfer cancelled",
};

function ProgressPanel({ view }: { view: ReceiverView }) {
  const { offer, progress, speed } = view;
  if (!offer) return null;
  const total = offer.totalBytes;
  const moved = Object.values(progress).reduce((n, size) => n + size, 0);
  const pct = total > 0 ? Math.min(100, (moved / total) * 100) : view.received.length === offer.fileCount ? 100 : 0;
  return (
    <TransferPanel pct={pct} moved={moved} total={total} bps={speed}
      etaMs={speed > 0 ? ((total - moved) / speed) * 1000 : 0}
      files={offer.files.map((file, i) => ({
        ...file, done: progress[i] ?? 0, verified: view.received.some((result) => result.index === i),
      }))}
      doneLabel="bytes received"
      caption={`${view.received.length} of ${offer.fileCount} verified`}
    />
  );
}

export function Receiver({ code }: { code: string }) {
  const session = useMemo(() => new ReceiverSession(code), [code]);
  const view = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot);
  const { stage, offer } = view;
  const active = ["preparing", "connecting", "receiving", "confirming"].includes(stage);
  const ended = stage === "error" || stage === "not-found" || stage === "cancelled";
  const heading = stage === "offer" && offer && !offer.online
    ? view.waiting ? "Waiting for sender" : "Sender offline"
    : headings[stage];

  const split = heading.lastIndexOf(" ");

  useEffect(() => {
    session.probe();
    const restore = (event: PageTransitionEvent) => { if (event.persisted) session.probe(); };
    window.addEventListener("pagehide", session.dispose);
    window.addEventListener("pageshow", restore);
    return () => {
      window.removeEventListener("pagehide", session.dispose);
      window.removeEventListener("pageshow", restore);
      session.dispose();
    };
  }, [session]);
  useTransferGuard(active, "Leave this page? The current transfer will stop.");

  return (
    <div className="kz-root flex min-h-dvh flex-col">
      <KozaToaster />
      <BoxNav />
      <main className="kz-main">
        <h1 className="kz-headline" aria-live="polite">
          {heading.slice(0, split)}{" "}
          <span>{heading.slice(split + 1)}.</span>
        </h1>
        <div className="kz-edge kz-container mt-8 w-full">
          <div className="flex min-h-14 flex-wrap items-center justify-between gap-x-3 border-b border-[var(--kz-hairline)] px-4 py-1.5 sm:px-6">
            <div className="flex min-w-0 items-center gap-2 text-sm text-[var(--kz-ash)]">
              <Hash className="size-4 shrink-0 text-[var(--kz-smoke)]" aria-hidden />
              Room
              <span className="kz-mono select-all break-all font-medium tracking-wide text-[var(--kz-mist)]">
                {code.toUpperCase()}
              </span>
            </div>
            {offer?.fingerprint && <FingerprintHover fingerprint={offer.fingerprint} />}
          </div>
          <div className="space-y-5 p-4 sm:space-y-6 sm:p-6">
            {(stage === "linking" || stage === "preparing" || stage === "connecting") && (
              <div role="status" className="flex items-center justify-center gap-3 py-5 text-sm text-[var(--kz-ash)]">
                <PeerSpin size={18} />
                {stage === "linking" ? "Checking room availability…"
                  : stage === "preparing" ? "Waiting for a save location…"
                  : "Waiting for the first file…"}
              </div>
            )}
            {(stage === "offer" || stage === "unlocking") && offer && (
              <RoomOfferPanel key={offer.code + String(offer.locked)} offer={offer} session={session} view={view} />
            )}
            {(stage === "receiving" || stage === "confirming") && <ProgressPanel view={view} />}
            {ended && (
              <div className="space-y-5">
                {stage !== "cancelled" && (
                  <div className="flex items-start gap-3 text-[15px] leading-relaxed text-[var(--kz-ash)]" role="alert">
                    <TriangleAlert className="mt-0.5 size-5 shrink-0 text-[var(--kz-coral)]" aria-hidden />
                    <p className="min-w-0 break-words">
                      {stage === "not-found" ? "This room is closed or expired. Ask the sender for a new link." : view.error}
                    </p>
                  </div>
                )}
                <div className="grid gap-3 sm:grid-cols-2">
                  <button onClick={session.probe}
                    className="kz-neutral-btn flex h-12 cursor-pointer items-center justify-center gap-2 text-[15px]">
                    <RotateCcw className="size-4" aria-hidden /> Check again
                  </button>
                  <button onClick={() => switchTo("box")}
                    className="kz-ghost-btn flex h-12 cursor-pointer items-center justify-center gap-2 border border-[var(--kz-hairline)] text-[15px]">
                    Open Box <ArrowRight className="size-4" aria-hidden />
                  </button>
                </div>
              </div>
            )}
            {(stage === "done" || ended) && view.received.length > 0 && (
              <ReceivedFiles view={view} code={code.toUpperCase()} release={session.probe} />
            )}
            {(active || stage === "done" || view.traffic) && (
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 empty:hidden">
                <TransportBadge mode={view.transport} traffic={view.traffic} />
                {stage === "receiving" && view.elapsed > 0 && (
                  <span className="flex items-center gap-1.5 text-[13px] tabular-nums text-[var(--kz-ash)]">
                    <Timer className="size-4" aria-hidden /> {fmtDuration(view.elapsed)} elapsed
                  </span>
                )}
              </div>
            )}
            {(active || stage === "unlocking" || stage === "linking") && (
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-[var(--kz-hairline)] pt-3">
                <span className="text-[13px] text-[var(--kz-ash)]">Keep this tab open.</span>
                <button onClick={session.cancel} data-testid="box-cancel"
                  className="kz-ghost-btn flex h-11 cursor-pointer items-center justify-center gap-1.5 px-3 text-sm font-medium">
                  <X className="size-4" aria-hidden /> Cancel
                </button>
              </div>
            )}
          </div>
        </div>
      </main>
      <BoxFooter />
    </div>
  );
}
