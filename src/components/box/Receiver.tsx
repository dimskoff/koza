// SPDX-License-Identifier: MPL-2.0
"use client";

import { useEffect, useMemo, useSyncExternalStore } from "react";
import { ArrowRight, RotateCcw, Timer, TriangleAlert, X } from "lucide-react";
import { KozaToaster } from "../KozaToaster";
import { switchTo, useTransferGuard } from "../transition";
import { Skeleton } from "@/components/ui/skeleton";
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
      files={offer.files.map((file, i) => ({ ...file, done: progress[i] ?? 0 }))}
      doneLabel="bytes received"
      caption={`${view.received.length} of ${offer.fileCount} verified · keep this tab open`}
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
      <main className="flex flex-1 flex-col items-center justify-center px-4 py-8">
        <h1 className="text-balance text-center text-3xl font-medium tracking-tight text-[var(--kz-mist)] sm:text-4xl"
          aria-live="polite">
          {heading}<span className="text-[var(--kz-coral)]">.</span>
        </h1>
        <div className="kz-edge mt-7 w-full max-w-xl overflow-hidden">
          <div className="kz-mono flex flex-wrap items-center justify-between gap-2 border-b border-[var(--kz-hairline)] px-5 py-3 text-[11px] text-[var(--kz-ash)]">
            <span className="shrink-0 select-all uppercase tracking-wider">Room {code.toUpperCase()}</span>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {offer?.fingerprint && <FingerprintHover fingerprint={offer.fingerprint} />}
              {(active || stage === "done" || view.traffic) && <TransportBadge mode={view.transport} traffic={view.traffic} />}
              {stage === "receiving" && view.elapsed > 0 && (
                <span className="flex items-center gap-1">
                  <Timer className="h-3.5 w-3.5" /> {fmtDuration(view.elapsed)}
                </span>
              )}
            </div>
          </div>
          <div className="space-y-4 p-5 sm:p-6">
            {(stage === "linking" || stage === "preparing" || stage === "connecting") && (
              <div className="space-y-3">
                <Skeleton className="h-12 w-full rounded-xl bg-white/[0.05]" />
                <div className="flex items-center justify-center gap-2 text-sm text-[var(--kz-ash)]">
                  <PeerSpin size={13} /> {heading}…
                </div>
              </div>
            )}
            {(stage === "offer" || stage === "unlocking") && offer && (
              <RoomOfferPanel key={offer.code + String(offer.locked)} offer={offer} session={session} view={view} />
            )}
            {(stage === "receiving" || stage === "confirming") && <ProgressPanel view={view} />}
            {(active || stage === "unlocking" || stage === "linking") && (
              <button onClick={session.cancel} data-testid="box-cancel"
                className="kz-ghost-btn flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-xl border border-[var(--kz-hairline)] text-sm">
                <X className="h-4 w-4" /> Cancel
              </button>
            )}
            {ended && (
              <div className="space-y-4">
                {stage !== "cancelled" && (
                  <div className="kz-inset flex items-start gap-3 p-4 text-sm leading-relaxed" role="alert">
                    <TriangleAlert className="h-5 w-5 shrink-0 text-[var(--kz-coral)]" />
                    <p className="min-w-0 break-words">
                      {stage === "not-found" ? "This room is closed or expired. Ask the sender for a new link." : view.error}
                    </p>
                  </div>
                )}
                <div className="grid gap-3 sm:grid-cols-2">
                  <button onClick={session.probe}
                    className="kz-neutral-btn flex h-12 cursor-pointer items-center justify-center gap-2 text-sm">
                    <RotateCcw className="h-4 w-4" /> Check again
                  </button>
                  <button onClick={() => switchTo("box")}
                    className="kz-ghost-btn flex h-12 cursor-pointer items-center justify-center gap-2 rounded-xl border border-[var(--kz-hairline)] text-sm">
                    Open Box <ArrowRight className="h-4 w-4" />
                  </button>
                </div>
              </div>
            )}
            {(stage === "done" || ended) && view.received.length > 0 && (
              <ReceivedFiles view={view} code={code.toUpperCase()} release={session.probe} />
            )}
          </div>
        </div>
      </main>
      <BoxFooter />
    </div>
  );
}
