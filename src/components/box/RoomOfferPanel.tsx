// SPDX-License-Identifier: MPL-2.0
"use client";

import { useState } from "react";
import { useHydrated } from "@/lib/use-hydrated";
import { Clock3, Download, KeyRound, Lock, RotateCcw, X } from "lucide-react";
import { boxSwitchClass, FileGlyph, PeerSpin } from "./visuals";
import { prettySize } from "./lib";
import type { ReceiverSession, ReceiverView } from "./receiver-session";
import type { RoomOffer } from "./room-api";

export function RoomOfferPanel({ session, view, offer }: {
  session: ReceiverSession;
  view: ReceiverView;
  offer: RoomOffer;
}) {
  const hydrated = useHydrated();
  const canDirect = hydrated && typeof RTCPeerConnection === "function";
  const [password, setPassword] = useState("");
  const [directOnly, setDirectOnly] = useState(offer.directOnly);
  const single = offer.files.length === 1;
  const canSaveToDisk = single && view.canWrite;
  const unlocking = view.stage === "unlocking";
  const directUnavailable = offer.directOnly && hydrated && !canDirect;
  const ready = !directUnavailable && !offer.locked && !offer.reserved && offer.online;
  const relayNoteId = directOnly ? undefined : "box-receiver-transport-note";

  const expires = new Date(offer.expiresAt);
  const localTime = expires.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const expiryLabel = expires.toDateString() === new Date().toDateString()
    ? localTime
    : `${expires.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${localTime}`;
  const expiry = (
    <span className="inline-flex items-center gap-1.5 text-[13px] leading-5 text-[var(--kz-ash)]">
      <Clock3 className="size-4 shrink-0 text-[var(--kz-smoke)]" aria-hidden />
      <span>Expires <time dateTime={expires.toISOString()} title={expires.toLocaleString()}>{expiryLabel}</time></span>
    </span>
  );
  const bytes = prettySize(offer.totalBytes);

  return (
    <div className="space-y-5 sm:space-y-6">
      <div>
        {(!single || offer.locked) && !offer.reserved && (
          <p className="flex items-center gap-2 text-base font-semibold">
            {offer.locked && <Lock className="size-4 text-[var(--kz-coral)]" aria-hidden />}
            {offer.fileCount} file{offer.fileCount === 1 ? "" : "s"}
            <span className="font-normal text-[var(--kz-ash)]">· {bytes}</span>
          </p>
        )}
        {offer.files.length > 0 && (
          <ul className={single ? "" : "kz-scroll mt-3 max-h-52 divide-y divide-[var(--kz-hairline)] overflow-y-auto pe-1"}
            aria-label="Incoming files">
            {offer.files.map((file, i) => (
              <li key={i} className={single ? "flex items-center gap-3" : "flex items-center gap-3 py-2.5"}>
                <FileGlyph name={file.name} />
                <div className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                  <p dir="auto" className="min-w-0 text-[15px] font-medium [overflow-wrap:anywhere] sm:text-base">{file.name}</p>
                  <span className="kz-mono shrink-0 text-[13px] text-[var(--kz-ash)]">{prettySize(file.size)}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
        {!ready && <p className="mt-3">{expiry}</p>}
      </div>
      {directUnavailable ? (
        <p role="alert" className="border-t border-[var(--kz-hairline)] pt-4 text-sm leading-relaxed text-[var(--kz-ash)]">
          This room requires a direct WebRTC connection. Open it in a browser with WebRTC support. No file data was relayed.
        </p>
      ) : offer.reserved || !offer.online ? (
        <div className="space-y-4 border-t border-[var(--kz-hairline)] pt-4">
          <p role="status" className="flex items-start gap-2 text-sm leading-relaxed text-[var(--kz-ash)]">
            {view.waiting && <PeerSpin size={16} />}
            {offer.reserved ? "No files have been offered in this room."
              : view.waiting ? "Checking for the sender for up to 30 seconds…"
              : "Ask the sender to reopen this line, then check again."}
          </p>
          <button className="kz-neutral-btn flex h-11 w-full cursor-pointer items-center justify-center gap-2 text-sm"
            onClick={view.waiting ? session.cancel : session.probe}>
            {view.waiting ? <X className="size-4" aria-hidden /> : <RotateCcw className="size-4" aria-hidden />}
            {view.waiting ? "Cancel" : "Check again"}
          </button>
        </div>
      ) : offer.locked ? (
        <form className="space-y-3 border-t border-[var(--kz-hairline)] pt-5" onSubmit={(event) => {
          event.preventDefault();
          session.unlock(password);
          setPassword("");
        }}>
          <label htmlFor="box-lock" className="block text-[15px] font-medium">Enter the password to see the file names</label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <div className="kz-inset flex min-w-0 flex-1 items-center gap-2.5 px-3.5">
              <KeyRound className="size-[18px] shrink-0 text-[var(--kz-smoke)]" aria-hidden />
              <input id="box-lock" data-testid="box-password" value={password} type="password" autoComplete="off"
                aria-label="Room password" placeholder="Room password" disabled={unlocking}
                aria-invalid={Boolean(view.error)} aria-describedby={view.error ? "box-lock-error" : undefined}
                onChange={(e) => setPassword(e.target.value)}
                className="h-12 min-w-0 flex-1 bg-transparent text-base text-[var(--kz-mist)] placeholder:text-[var(--kz-smoke)]" />
            </div>
            <button type="submit" data-testid="box-unlock" disabled={!password.trim() || unlocking}
              className="kz-cta flex h-12 shrink-0 cursor-pointer items-center justify-center px-6 text-[15px] disabled:cursor-not-allowed disabled:opacity-60">
              {unlocking ? "Unlocking…" : "Unlock"}
            </button>
          </div>
          {view.error && <p id="box-lock-error" role="alert" className="text-sm text-[var(--kz-coral)]">{view.error}</p>}
        </form>
      ) : (
        <>
          <div className="border-t border-[var(--kz-hairline)] pt-1.5">
            <div className="flex flex-wrap items-center justify-between gap-x-3">
              {expiry}
              <label className="ms-auto flex min-h-11 cursor-pointer items-center gap-2 text-sm font-medium has-disabled:cursor-default">
                Direct only
                <input type="checkbox" className={boxSwitchClass} checked={directOnly}
                  disabled={offer.directOnly || !canDirect} data-testid="box-direct-only"
                  aria-describedby={relayNoteId}
                  onChange={(e) => setDirectOnly(e.target.checked)} />
              </label>
            </div>
            {relayNoteId && (
              <p id={relayNoteId} className="text-[13px] leading-5 text-[var(--kz-ash)]">
                {hydrated && !canDirect ? "Receiving sends file data through a relay."
                  : "Receiving allows a relay to carry file data if needed."}
              </p>
            )}
          </div>
          <div>
            <button type="button" data-testid="box-receive" onClick={() => void session.start("review", directOnly)}
              aria-describedby={relayNoteId ? `${relayNoteId} box-review-note` : "box-review-note"}
              className="kz-cta flex min-h-12 w-full cursor-pointer items-center justify-center gap-2 px-3 py-2 text-[15px]">
              <Download className="size-[18px] shrink-0" aria-hidden />
              {single ? "Receive file" : "Receive files"}
            </button>
            <div className="mt-1 flex flex-wrap items-center justify-between gap-x-3">
              <p id="box-review-note" className="py-2 text-[13px] leading-5 text-[var(--kz-ash)]">
                Review here, then save.
              </p>
              {canSaveToDisk && (
                <button type="button" data-testid="box-save-disk" onClick={() => void session.start("disk", directOnly)}
                  aria-describedby={relayNoteId}
                  className="inline-flex min-h-11 cursor-pointer items-center rounded-md text-[13px] text-[var(--kz-ash)] underline decoration-[var(--kz-smoke)] underline-offset-4 hover:text-[var(--kz-mist)]">
                  Save to disk
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
